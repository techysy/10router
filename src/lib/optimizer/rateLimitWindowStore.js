// 限流窗口存储：进程内热状态 + SQLite 持久化。
// 热路径只读内存；写库异步、fail-open，不阻塞请求。重启后由 hydrateRateLimitWindows 恢复。
// 只保存归一化字段（见 rateLimitSignals.js），不保存响应头原文或响应体。
import { extractRateLimitObservations } from "./rateLimitSignals.js";
import {
  normalizeRateLimitPredictionPolicy,
  noteRateLimitOutcome,
  getAimdSnapshot,
  applyAimdSnapshot,
  setAimdChangeListener,
  clearAimdMemory,
} from "./rateLimitPrediction.js";

// 使用 Symbol.for 防止开发模式热重载产生多份状态。
const STATE_KEY = Symbol.for("10router.rateLimitWindowStore.v1");

// 获取全局窗口状态。
function getState() {
  if (!globalThis[STATE_KEY]) {
    globalThis[STATE_KEY] = {
      // 键：provider|accountId|model|dimension → 窗口观测。
      windows: new Map(),
      // 是否已完成一次启动恢复。
      hydrated: false,
      // 进行中的恢复 Promise，避免并发重复读库。
      hydrating: null,
      // 串行化写库，避免并发 upsert 交错。
      writeChain: Promise.resolve(),
      // 最近一次持久化错误，供诊断读取（不回传原始异常内容）。
      lastError: null,
    };
  }
  return globalThis[STATE_KEY];
}

// 窗口键。
function windowKey(window) {
  return `${window.provider}|${window.accountId || ""}|${window.model || ""}|${window.dimension}`;
}

// ── AIMD 持久化状态（与窗口状态分离）─────────────────────────────
// AIMD 变化频密但数值变化慢，落库防抖，避免每次 429/2xx 都全量序列化写库。
const AIMD_STATE_KEY = Symbol.for("10router.rateLimitAimdStore.v1");
// 防抖窗口：该时间内的多次 AIMD 变化合并为一次写库。
const AIMD_SAVE_DEBOUNCE_MS = 15 * 1000;

// 获取全局 AIMD 持久化状态。
function getAimdStoreState() {
  if (!globalThis[AIMD_STATE_KEY]) {
    globalThis[AIMD_STATE_KEY] = {
      hydrated: false,
      hydrating: null,
      writeChain: Promise.resolve(),
      lastError: null,
      dirty: false,
      saveTimer: null,
      listenerRegistered: false,
    };
  }
  return globalThis[AIMD_STATE_KEY];
}

// 异步写库并裁剪；调用方不需要 await。
function persistAimdNow() {
  const store = getAimdStoreState();
  if (!store.dirty) return Promise.resolve();
  store.dirty = false;
  const rows = getAimdSnapshot();
  // 没有 AIMD 条目时无需写库。
  if (!rows.length) return Promise.resolve();
  store.writeChain = store.writeChain
    .then(async () => {
      const repo = await import("@/lib/db/repos/rateLimitAimdRepo.js");
      // 容量/保留期取策略默认值（与窗口裁剪同口径）。
      const defaults = normalizeRateLimitPredictionPolicy({});
      await repo.upsertRateLimitAimd(rows);
      await repo.pruneRateLimitAimd({
        now: Date.now(),
        retentionMs: defaults.retentionHours * 60 * 60 * 1000,
        maxRows: defaults.maxWindows,
      });
      store.lastError = null;
    })
    .catch((error) => {
      // 只记录简短原因，持久化失败不影响请求与内存预测。
      store.lastError = String(error?.message || error || "aimd_persist_failed").slice(0, 200);
    });
  return store.writeChain;
}

// 防抖调度：多次变化合并为一次写库；timer 不阻止进程退出。
function scheduleAimdPersist() {
  const store = getAimdStoreState();
  store.dirty = true;
  if (store.saveTimer) return;
  store.saveTimer = setTimeout(() => {
    store.saveTimer = null;
    persistAimdNow().catch(() => {});
  }, AIMD_SAVE_DEBOUNCE_MS);
  if (store.saveTimer && typeof store.saveTimer.unref === "function") store.saveTimer.unref();
}

// 启动/首次访问时从 SQLite 恢复 AIMD；幂等、fail-open。
function hydrateAimd() {
  const store = getAimdStoreState();
  if (store.hydrated) return Promise.resolve();
  if (store.hydrating) return store.hydrating;
  store.hydrating = (async () => {
    try {
      const repo = await import("@/lib/db/repos/rateLimitAimdRepo.js");
      const rows = await repo.listRateLimitAimd();
      applyAimdSnapshot(rows);
      store.hydrated = true;
      store.lastError = null;
    } catch (error) {
      // 读库失败保持未恢复状态，下一次访问或启动可重试。
      store.lastError = String(error?.message || error || "aimd_hydrate_failed").slice(0, 200);
    } finally {
      store.hydrating = null;
    }
  })();
  return store.hydrating;
}

// 确保 AIMD 变更监听已注册（只注册一次）。
function ensureAimdListener() {
  const store = getAimdStoreState();
  if (store.listenerRegistered) return;
  setAimdChangeListener(scheduleAimdPersist);
  store.listenerRegistered = true;
}

// 保留期与容量对应的毫秒/条数。
function limitsFromPolicy(policy) {
  const normalized = normalizeRateLimitPredictionPolicy(policy || {});
  return {
    retentionMs: normalized.retentionHours * 60 * 60 * 1000,
    maxWindows: normalized.maxWindows,
  };
}

// 按保留期与容量裁剪内存窗口。
function pruneMemory(nowMs, limits) {
  const state = getState();
  const cutoff = nowMs - limits.retentionMs;
  for (const [key, window] of state.windows) {
    if (Number(window.observedAt) < cutoff) state.windows.delete(key);
  }
  // 仍超容量时按观测时间从旧到新删除。
  if (state.windows.size <= limits.maxWindows) return;
  const ordered = [...state.windows.entries()].sort((left, right) => Number(left[1].observedAt) - Number(right[1].observedAt));
  const excess = state.windows.size - limits.maxWindows;
  for (let index = 0; index < excess; index += 1) {
    const entry = ordered[index];
    if (entry) state.windows.delete(entry[0]);
  }
}

// 异步写库并裁剪；调用方不需要 await。
function persistWindows(rows, limits, nowMs) {
  const state = getState();
  state.writeChain = state.writeChain
    .then(async () => {
      const repo = await import("@/lib/db/repos/rateLimitWindowsRepo.js");
      await repo.upsertRateLimitWindows(rows);
      await repo.pruneRateLimitWindows({ now: nowMs, retentionMs: limits.retentionMs, maxRows: limits.maxWindows });
      state.lastError = null;
    })
    .catch((error) => {
      // 只记录简短原因，持久化失败不影响请求与内存预测。
      state.lastError = String(error?.message || error || "persist_failed").slice(0, 200);
    });
  return state.writeChain;
}

/**
 * 记录一批归一化窗口：先更新内存，再异步持久化。
 * @param {Array<object>} observations
 * @param {{ policy?: object, now?: number }} [options]
 * @returns {Promise<void>} 写库完成（热路径可忽略）
 */
export function recordRateLimitObservations(observations = [], options = {}) {
  try {
    const list = Array.isArray(observations) ? observations.filter((item) => item?.provider && item?.dimension) : [];
    if (!list.length) return Promise.resolve();
    const nowMs = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
    const limits = limitsFromPolicy(options.policy);
    const state = getState();
    const rows = [];
    for (const observation of list) {
      const key = windowKey(observation);
      const previous = state.windows.get(key);
      // 旧观测不回退新观测。
      const observedAt = Number(observation.observedAt) || nowMs;
      if (previous && Number(previous.observedAt) > observedAt) continue;
      const next = { ...observation, observedAt };
      state.windows.set(key, next);
      rows.push(next);
    }
    pruneMemory(nowMs, limits);
    // 没有任何新行时不必写库。
    if (!rows.length) return Promise.resolve();
    return persistWindows(rows, limits, nowMs);
  } catch {
    return Promise.resolve();
  }
}

/**
 * 一次上游响应（成功或失败）的采集入口：提取窗口、更新 AIMD、异步落库。
 * 所有异常都被吞掉，绝不进入请求主流程。
 * @param {object} input 同 extractRateLimitObservations，另加 policy
 */
export function observeRateLimitResponse(input = {}) {
  try {
    const nowMs = Number.isFinite(Number(input.now)) ? Number(input.now) : Date.now();
    // 先提取窗口，供 AIMD 获得明确的 Retry-After/reset 等待时长。
    const observations = extractRateLimitObservations({ ...input, now: nowMs });
    // 取所有观测里最长的等待/重置距离，用于 429 分桶与恢复点计算。
    const explicitRetryAfterMs = observations.reduce((max, item) => {
      const retryAfterMs = Number(item?.retryAfterMs) > 0 ? Number(item.retryAfterMs) : 0;
      const resetAtMs = Number(item?.resetAtMs) > nowMs ? Number(item.resetAtMs) - nowMs : 0;
      return Math.max(max, retryAfterMs, resetAtMs);
    }, 0);
    // 注册 AIMD 持久化监听（只一次），确保 429/2xx 变化会异步落库。
    ensureAimdListener();
    // 更新 AIMD 与验证计数，保证无头的 429 也按默认短窗口参与退化估计。
    noteRateLimitOutcome({
      provider: input.provider,
      model: input.model,
      status: input.status,
      now: nowMs,
      // 采样窗口随策略配置，AIMD 加性增长每窗口最多一次。
      sampleSeconds: input.policy?.sampleSeconds,
      retryAfterMs: explicitRetryAfterMs > 0 ? explicitRetryAfterMs : undefined,
    });
    // 没有窗口信号时不写库。
    if (!observations.length) return Promise.resolve();
    return recordRateLimitObservations(observations, { policy: input.policy, now: nowMs });
  } catch {
    return Promise.resolve();
  }
}

/**
 * 启动/首次访问时从 SQLite 恢复窗口；幂等、fail-open。
 */
export function hydrateRateLimitWindows() {
  const state = getState();
  // 已恢复或正在恢复时复用同一结果。
  if (state.hydrated) return Promise.resolve(state.windows.size);
  if (state.hydrating) return state.hydrating;
  state.hydrating = (async () => {
    try {
      const repo = await import("@/lib/db/repos/rateLimitWindowsRepo.js");
      const rows = await repo.listRateLimitWindows();
      const nowMs = Date.now();
      for (const row of rows) {
        // 只恢复仍然有效且不为空的窗口。
        if (!row?.provider || !row?.dimension) continue;
        if (!Number(row.observedAt)) continue;
        const key = windowKey(row);
        const previous = state.windows.get(key);
        // 内存里已有更新的观测时不覆盖。
        if (previous && Number(previous.observedAt) >= Number(row.observedAt)) continue;
        state.windows.set(key, { ...row });
      }
      // 恢复后按默认容量/保留期裁剪一次。
      pruneMemory(nowMs, limitsFromPolicy({}));
      state.hydrated = true;
      state.lastError = null;
      // 同步恢复 AIMD 退化估计，保证首个预测使用重启前的 cwnd。
      await hydrateAimd();
      return state.windows.size;
    } catch (error) {
      // 读库失败保持未恢复状态，下一次访问或启动可重试。
      state.lastError = String(error?.message || error || "hydrate_failed").slice(0, 200);
      return state.windows.size;
    } finally {
      state.hydrating = null;
    }
  })();
  return state.hydrating;
}

/**
 * 读取窗口快照；未恢复时触发一次后台恢复（不阻塞本次读取）。
 * @param {{ provider?: string, model?: string }} [filter]
 */
export function getRateLimitWindows(filter = {}) {
  const state = getState();
  // 首次访问尝试后台恢复，失败不影响本次空结果。
  if (!state.hydrated && !state.hydrating) hydrateRateLimitWindows();
  const provider = typeof filter.provider === "string" ? filter.provider : "";
  const model = typeof filter.model === "string" ? filter.model : "";
  return [...state.windows.values()].filter((window) => {
    if (provider && window.provider !== provider) return false;
    if (model && window.model && window.model !== model) return false;
    return true;
  });
}

/**
 * 供前置决策使用：返回全部窗口数组（同步、只读副本）。
 */
export function getRateLimitWindowSnapshot() {
  return [...getState().windows.values()].map((window) => ({ ...window }));
}

// 读取持久化状态（诊断用，不含窗口内容）。
export function getRateLimitWindowStoreStatus() {
  const state = getState();
  return {
    windows: state.windows.size,
    hydrated: state.hydrated,
    lastError: state.lastError,
  };
}

// 只清内存、保留数据库：供“进程重启后从库恢复”的测试与手动重载使用。
export function resetRateLimitWindowsMemory() {
  const state = getState();
  state.windows.clear();
  state.hydrated = false;
  state.hydrating = null;
}

// 清空内存与数据库（测试/手动重置）。
export async function clearAllRateLimitWindows() {
  const state = getState();
  state.windows.clear();
  state.hydrated = false;
  try {
    const repo = await import("@/lib/db/repos/rateLimitWindowsRepo.js");
    await repo.clearRateLimitWindows();
  } catch {
    // 数据库不可用时只清内存。
  }
}

// 读取 AIMD 持久化状态（诊断用，不含内容）。
export function getRateLimitAimdStatus() {
  const store = getAimdStoreState();
  return {
    hydrated: store.hydrated,
    dirty: store.dirty,
    lastError: store.lastError,
    // 内存 AIMD 条目数由预测模块统计（只读副本）。
    aimdTrackedModels: getAimdSnapshot().length,
  };
}

// 只清 AIMD 内存、保留数据库：供“进程重启后从库恢复”的测试使用。
export function resetRateLimitAimdMemory() {
  const store = getAimdStoreState();
  store.hydrated = false;
  store.hydrating = null;
  store.dirty = false;
  if (store.saveTimer) {
    clearTimeout(store.saveTimer);
    store.saveTimer = null;
  }
  clearAimdMemory();
}

// 清空 AIMD 内存与数据库（测试/手动重置）。
export async function clearRateLimitAimd() {
  const store = getAimdStoreState();
  store.hydrated = false;
  store.dirty = false;
  if (store.saveTimer) {
    clearTimeout(store.saveTimer);
    store.saveTimer = null;
  }
  clearAimdMemory();
  try {
    const repo = await import("@/lib/db/repos/rateLimitAimdRepo.js");
    await repo.clearRateLimitAimd();
  } catch {
    // 数据库不可用时只清内存。
  }
}
