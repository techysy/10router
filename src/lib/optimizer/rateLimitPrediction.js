// 限流预测（第一阶段）：只使用确定性信号，不引入 ML。
// 有明确 remaining/reset 时算出「剩余可请求次数 / 距重置时间」；没有这些头时退化到
// 滑动窗口 + AIMD 估计，默认保守（无证据就不干预）。
// 预测只做前置保护：软降权（后置候选）或复用现有供应商冷却账本写一条短冷却，
// 真正的失败仍走原有错误处理与冷却逻辑。
import { normalizeRateLimitProvider } from "open-sse/services/modelRateLimitCooldown.js";

// 默认策略：默认开启，可随时整体关闭；所有阈值都偏保守。
export const DEFAULT_RATE_LIMIT_PREDICTION_POLICY = Object.freeze({
  // 总开关：关闭后不采集决策、不降权、不写冷却。
  enabled: true,
  // 接近阈值时把候选整体后置（软降权），不剔除。
  deferEnabled: true,
  // remaining <= minRemaining 视为接近耗尽。
  minRemaining: 1,
  // remaining / limit <= minRemainingRatio 视为接近耗尽（0-1）。
  minRemainingRatio: 0.1,
  // 距重置时间超过该值时不因“接近阈值”后置，避免过早惩罚长窗口。
  horizonSeconds: 60,
  // remaining 明确为 0 时写一条短冷却（复用现有供应商冷却表）。
  // 默认关闭：软降权已能避免多数 429，写冷却会改写现有 429 账本的展示字段。
  shortCooldownEnabled: false,
  // 短冷却时长上限；实际取 min(该值, 距重置时间)。
  shortCooldownSeconds: 15,
  // 滑动窗口 / AIMD 采样窗口（秒）。
  sampleSeconds: 300,
  // 持久化容量上限（行）。
  maxWindows: 500,
  // 保留期（小时）。
  retentionHours: 168,
});

// AIMD 初始/上下界（请求数估计），数值小、变化慢，避免抖动。
const AIMD_INITIAL_CWND = 4;
const AIMD_MIN_CWND = 1;
const AIMD_MAX_CWND = 64;
const AIMD_INCREASE = 1;
const AIMD_DECREASE = 0.5;
// 单个模型的采样事件上限，防止长跑进程无限增长。
const AIMD_MAX_EVENTS = 64;
// 短时拥堵的 Retry-After 上限：不超过该值的 429 视为瞬时拥堵。
const AIMD_SHORT_CONGESTION_MAX_MS = 10 * 1000;
// 短时拥堵的最长软后置窗口，避免秒级拥堵被放大成分钟级降权。
const AIMD_SHORT_DEFER_CAP_MS = 30 * 1000;
// 长时封禁阈值：超过该等待时长已由硬冷却接管，AIMD 不再叠加软后置。
const AIMD_LONG_BAN_MIN_MS = 5 * 60 * 1000;
// 无 Retry-After 的 429 默认软后置窗口，替代固定 5 分钟采样窗口。
const AIMD_UNKNOWN_DEFER_MS = 30 * 1000;
// 降权后判定“误判”的观察窗口：该窗口内成功且没再出现 429 记为误判。
const PREDICTION_VERIFY_MS = 120000;

// 使用 Symbol.for 防止开发模式热重载产生多份状态。
const STATE_KEY = Symbol.for("10router.rateLimitPrediction.v1");

// 获取全局预测状态。
function getState() {
  if (!globalThis[STATE_KEY]) {
    globalThis[STATE_KEY] = {
      // AIMD 估计：键为 `provider|modelPart`。
      aimd: new Map(),
      // 已应用但尚未验证的预测：键为完整模型 ID。
      pending: new Map(),
      // 观测计数器：命中/避免的 429、误判提前降权。
      stats: {
        deferred: 0,
        shortCooldowns: 0,
        avoided429: 0,
        confirmed429: 0,
        falsePositives: 0,
        saturated: 0,
        recovered: 0,
      },
    };
  }
  return globalThis[STATE_KEY];
}

// 数值夹取。
function boundedNumber(value, fallback, min, max, integer = false) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  const normalized = integer ? Math.round(numeric) : numeric;
  return Math.min(max, Math.max(min, normalized));
}

/**
 * 规范化预测配置；非法值回退默认并夹取到安全范围。
 * @param {object} [raw]
 */
export function normalizeRateLimitPredictionPolicy(raw = {}) {
  const input = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const defaults = DEFAULT_RATE_LIMIT_PREDICTION_POLICY;
  return {
    enabled: input.enabled !== false,
    deferEnabled: input.deferEnabled !== false,
    minRemaining: boundedNumber(input.minRemaining, defaults.minRemaining, 0, 100000, true),
    minRemainingRatio: boundedNumber(input.minRemainingRatio, defaults.minRemainingRatio, 0, 1),
    horizonSeconds: boundedNumber(input.horizonSeconds, defaults.horizonSeconds, 5, 3600, true),
    shortCooldownEnabled: input.shortCooldownEnabled === true,
    shortCooldownSeconds: boundedNumber(input.shortCooldownSeconds, defaults.shortCooldownSeconds, 1, 300, true),
    sampleSeconds: boundedNumber(input.sampleSeconds, defaults.sampleSeconds, 30, 3600, true),
    maxWindows: boundedNumber(input.maxWindows, defaults.maxWindows, 10, 5000, true),
    retentionHours: boundedNumber(input.retentionHours, defaults.retentionHours, 1, 720, true),
  };
}

// 模型 ID 的模型段。
function modelPart(model) {
  if (typeof model !== "string") return "";
  const text = model.trim();
  if (!text) return "";
  return text.includes("/") ? text.slice(text.lastIndexOf("/") + 1) : text;
}

// AIMD 键。
function aimdKey(provider, model) {
  return `${provider}|${modelPart(model)}`;
}

// 读取或初始化模型级 AIMD 状态。
function aimdEntry(provider, model) {
  const key = aimdKey(provider, model);
  const state = getState();
  let entry = state.aimd.get(key);
  if (!entry) {
    entry = { cwnd: AIMD_INITIAL_CWND, events: [], lastRateLimitAt: 0, lastGrowthAt: 0 };
    state.aimd.set(key, entry);
  }
  return entry;
}

// 裁剪采样事件到采样窗口内，并限制总条数。
function pruneEvents(entry, nowMs, sampleMs) {
  const cutoff = nowMs - sampleMs;
  entry.events = entry.events.filter((event) => event.at >= cutoff).slice(-AIMD_MAX_EVENTS);
  return entry.events;
}

/**
 * 记录一次上游结果，更新 AIMD 与预测验证计数；纯内存、失败不影响请求。
 * @param {{ provider: string, model: string, status: number, now?: number }} input
 */
export function noteRateLimitOutcome(input = {}) {
  try {
    // 供应商别名归一化；未知供应商仍保留原值用于本地估计，避免统计静默失效。
    const provider = normalizeRateLimitProvider(input.provider || input.model)
      || String(input.provider || "").trim();
    if (!provider) return;
    const nowMs = Number.isFinite(Number(input.now)) ? Number(input.now) : Date.now();
    const status = Number(input.status) || 0;
    const entry = aimdEntry(provider, input.model);
    // 只有 429 算限流失败；2xx 才算成功，非 429 的 5xx 不再被误记为成功。
    const failed = status === 429;
    const succeeded = status > 0 && status < 400;
    // 明确的等待时长（来自 Retry-After / reset 头），供 429 分桶。
    const explicitRetryAfter = Number(input.retryAfterMs);
    const retryAfterMs = Number.isFinite(explicitRetryAfter) && explicitRetryAfter > 0
      ? Math.round(explicitRetryAfter)
      : null;
    // 采样窗口：加性增长每个窗口最多一次，避免同窗口内“越成功容量越大”自证。
    const sampleMs = Number.isFinite(Number(input.sampleSeconds)) && Number(input.sampleSeconds) > 0
      ? Number(input.sampleSeconds) * 1000
      : DEFAULT_RATE_LIMIT_PREDICTION_POLICY.sampleSeconds * 1000;
    // 记录采样事件；429 额外带上 Retry-After 供后续按桶计算恢复点。
    const event = { at: nowMs, ok: succeeded, rateLimited: failed };
    if (failed && retryAfterMs) event.retryAfterMs = retryAfterMs;
    entry.events.push(event);
    // AIMD：429 乘性回退；成功在每个采样窗口内最多加性增长一次。
    if (failed) {
      entry.cwnd = Math.max(AIMD_MIN_CWND, Math.floor(entry.cwnd * AIMD_DECREASE));
      entry.lastRateLimitAt = nowMs;
      entry.lastGrowthAt = nowMs;
      entry.lastRetryAfterMs = retryAfterMs;
    } else if (succeeded && nowMs - Number(entry.lastGrowthAt || 0) >= sampleMs) {
      entry.cwnd = Math.min(AIMD_MAX_CWND, entry.cwnd + AIMD_INCREASE);
      entry.lastGrowthAt = nowMs;
    }
    // 取最长采样窗口裁剪，具体预测时再按策略窗口过滤。
    pruneEvents(entry, nowMs, 3600 * 1000);
    // 验证已应用的预测：429 记命中，成功且窗口内无 429 记误判。
    const fullModel = `${provider}/${modelPart(input.model)}`;
    const pending = getState().pending.get(fullModel);
    if (pending) {
      if (failed) {
        getState().stats.confirmed429 += 1;
        getState().pending.delete(fullModel);
      } else if (status > 0 && status < 400 && nowMs - pending.at <= PREDICTION_VERIFY_MS) {
        getState().stats.falsePositives += 1;
        getState().pending.delete(fullModel);
      }
    }
    // AIMD 已变化，通知持久化层（防抖落库，不阻塞本次调用）。
    if (aimdChangeListener) aimdChangeListener();
  } catch {
    // 统计失败忽略。
  }
}

// 判断窗口是否接近阈值。
function isNearThreshold(window, policy) {
  const remaining = Number(window?.remaining);
  if (!Number.isFinite(remaining)) return false;
  // 明确耗尽永远算接近阈值。
  if (remaining <= 0) return true;
  // 绝对剩余次数阈值。
  if (remaining <= policy.minRemaining) return true;
  // 相对余量阈值。
  const limit = Number(window?.limit);
  if (Number.isFinite(limit) && limit > 0 && remaining / limit <= policy.minRemainingRatio) return true;
  return false;
}

/**
 * 对单条窗口做确定性预测。
 * @returns {{ action: "allow"|"defer"|"cooldown", reason: string, remaining: number|null, limit: number|null, msToReset: number|null, source: string }}
 */
export function predictWindowDecision(window, options = {}) {
  const policy = options.policy || DEFAULT_RATE_LIMIT_PREDICTION_POLICY;
  const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
  const allow = (reason) => ({
    action: "allow",
    reason,
    remaining: Number.isFinite(Number(window?.remaining)) ? Number(window.remaining) : null,
    limit: Number.isFinite(Number(window?.limit)) ? Number(window.limit) : null,
    msToReset: Number.isFinite(Number(window?.resetAtMs)) && Number(window.resetAtMs) > nowMs
      ? Number(window.resetAtMs) - nowMs
      : null,
    source: window?.source || "",
  });
  // 关闭策略时不做任何判断。
  if (!policy?.enabled) return allow("disabled");
  if (!window) return allow("no_window");
  const remaining = Number(window.remaining);
  // 字段缺失与 0 要区分：null 表示没有明确剩余次数，不能当成耗尽。
  const hasRemaining = window.remaining !== null && window.remaining !== undefined && Number.isFinite(remaining);
  const resetAt = Number(window.resetAtMs);
  const msToReset = Number.isFinite(resetAt) && resetAt > nowMs ? resetAt - nowMs : null;
  // 明确 remaining：完全确定性。
  if (hasRemaining) {
    if (remaining <= 0) {
      return {
        action: "cooldown",
        reason: "exhausted",
        remaining,
        limit: Number.isFinite(Number(window.limit)) ? Number(window.limit) : null,
        msToReset,
        source: window.source || "",
      };
    }
    // 接近阈值且重置在预测窗口内 → 软降权。
    if (isNearThreshold(window, policy) && (msToReset === null || msToReset <= policy.horizonSeconds * 1000)) {
      return {
        action: "defer",
        reason: "near_threshold",
        remaining,
        limit: Number.isFinite(Number(window.limit)) ? Number(window.limit) : null,
        msToReset,
        source: window.source || "",
      };
    }
    return allow("ample");
  }
  // 只有 reset（例如 Retry-After）而没有剩余次数：重置临近时保守后置。
  if (msToReset !== null && msToReset <= policy.horizonSeconds * 1000) {
    return {
      action: "defer",
      reason: "reset_soon",
      remaining: null,
      limit: Number.isFinite(Number(window.limit)) ? Number(window.limit) : null,
      msToReset,
      source: window.source || "",
    };
  }
  return allow("no_remaining");
}

// AIMD 退化判断：没有明确头时的保守估计。
function predictFromAimd(provider, model, options = {}) {
  const policy = options.policy || DEFAULT_RATE_LIMIT_PREDICTION_POLICY;
  const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
  const state = getState();
  const entry = state.aimd.get(aimdKey(provider, model));
  // 无任何采样时保持放行（首个请求不能被预测拦住）。
  if (!entry || entry.events.length === 0) {
    return { action: "allow", reason: "no_samples", remaining: null, limit: null, msToReset: null, source: "aimd", cwnd: null };
  }
  // 只读过滤当前采样窗口，避免评估时改写事件导致恢复点丢失。
  const sampleMs = policy.sampleSeconds * 1000;
  const events = entry.events.filter((event) => event.at >= nowMs - sampleMs).slice(-AIMD_MAX_EVENTS);
  // 只统计 2xx 成功事件；非 429 的 5xx 不再抬高成功数。
  const successes = events.filter((event) => event.ok).length;
  // 最近的 429 事件决定软后置窗口，旧 429 不再固定压制整个采样窗口。
  const latestRateLimited = [...events].reverse().find((event) => event.rateLimited);
  if (latestRateLimited) {
    // 读取该次 429 的明确等待时长。
    const retryAfterMs = Number(latestRateLimited.retryAfterMs) || 0;
    // 长等待已由硬冷却接管，AIMD 不再叠加数分钟软降权。
    if (retryAfterMs > AIMD_LONG_BAN_MIN_MS) {
      return { action: "allow", reason: "aimd_long_ban_hard_cooldown", remaining: null, limit: null, msToReset: null, source: "aimd", cwnd: entry.cwnd, retryAfterMs };
    }
    // 短时拥堵遇到后续成功立即恢复，不必等满窗口。
    const recoveredBySuccess = retryAfterMs > 0
      && retryAfterMs <= AIMD_SHORT_CONGESTION_MAX_MS
      && events.some((event) => event.ok && event.at > latestRateLimited.at);
    // 按 Retry-After 分桶：短桶封顶 30s，中桶取明确等待时长，未知按保守 30s。
    const deferWindowMs = retryAfterMs > 0
      ? (retryAfterMs <= AIMD_SHORT_CONGESTION_MAX_MS
        ? Math.min(AIMD_SHORT_DEFER_CAP_MS, Math.max(1000, retryAfterMs))
        : retryAfterMs)
      : AIMD_UNKNOWN_DEFER_MS;
    // 本次软后置截止时间。
    const deadline = latestRateLimited.at + deferWindowMs;
    // 仍在后置窗口内且未被成功信号证明恢复时软降权。
    if (!recoveredBySuccess && nowMs < deadline) {
      return {
        action: "defer",
        reason: "aimd_recent_429",
        remaining: 0,
        limit: null,
        msToReset: deadline - nowMs,
        source: "aimd",
        cwnd: entry.cwnd,
        retryAfterMs: retryAfterMs || null,
      };
    }
    // 同一 429 只记录一次恢复事件，供离线观测。
    if (!latestRateLimited.recoveredAt) {
      latestRateLimited.recoveredAt = nowMs;
      state.stats.recovered += 1;
    }
  }
  // 饱和信号只记录、不参与后置排序：默认 cwnd=4 时 8 次成功不代表上游限流。
  if (successes >= Math.max(1, entry.cwnd) * 2) {
    // 每个采样窗口最多计数一次，避免每次评估重复累加。
    if (!entry.lastSaturatedAt || nowMs - entry.lastSaturatedAt >= sampleMs) {
      entry.lastSaturatedAt = nowMs;
      state.stats.saturated += 1;
    }
    return { action: "allow", reason: "aimd_window_saturated", remaining: null, limit: null, msToReset: null, source: "aimd", cwnd: entry.cwnd };
  }
  return { action: "allow", reason: "aimd_ok", remaining: null, limit: null, msToReset: null, source: "aimd", cwnd: entry.cwnd };
}

// 从候选模型对应的一批窗口里挑最紧急的决策。
function decisionForModel(model, options = {}) {
  const provider = normalizeRateLimitProvider(model);
  if (!provider) return { action: "allow", reason: "unknown_provider", remaining: null, limit: null, msToReset: null, source: "" };
  const part = modelPart(model);
  const windows = (options.windows || []).filter((window) => window.provider === provider
    && (!window.model || window.model === part || window.model === model));
  // 逐条预测，取最紧急动作；首条窗口的 allow 结论也要保留。
  const rank = { allow: 0, defer: 1, cooldown: 2 };
  let best = { action: "allow", reason: "no_window", remaining: null, limit: null, msToReset: null, source: "" };
  for (let index = 0; index < windows.length; index += 1) {
    const decision = predictWindowDecision(windows[index], options);
    if (index === 0 || rank[decision.action] > rank[best.action]) best = decision;
  }
  // 明确剩余充足（ample）时直接放行；仅 reset 窗口或没有窗口时仍用 AIMD 补充近期 429 信号。
  if (best.action === "allow" && best.reason !== "ample") {
    const aimd = predictFromAimd(provider, model, options);
    // 两种覆盖条件：
    // 1. AIMD 给出了更紧急的动作（allow → defer/cooldown）；
    // 2. 动作同为 allow 但 AIMD 提供了有效 reason，覆盖初始占位 "no_window"。
    const shouldOverride = rank[aimd.action] > rank[best.action]
      || (aimd.action === "allow" && aimd.reason !== "no_samples"
        && (best.reason === "no_window" || best.reason === "no_samples"));
    if (shouldOverride) best = aimd;
  }
  return best;
}

/**
 * 对候选模型应用预测：只做软降权排序，不剔除任何候选。
 * 返回的 cooldowns 由调用方决定是否写入现有供应商冷却账本。
 * @param {string[]} models 已排序候选
 * @param {{ policy?: object, windows?: Array<object>, nowMs?: number }} options
 */
export function evaluateRateLimitPrediction(models = [], options = {}) {
  const policy = normalizeRateLimitPredictionPolicy(options.policy || {});
  const list = Array.isArray(models) ? models.filter((model) => typeof model === "string" && model.trim()) : [];
  // 关闭或不满足任何动作时原样返回。
  if (!policy.enabled || !list.length) {
    return { models: list, changed: false, deferred: [], cooldowns: [], decisions: new Map(), policy };
  }
  const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
  const decisions = new Map();
  const deferred = [];
  const cooldowns = [];
  for (const model of list) {
    const decision = decisionForModel(model, { ...options, policy, nowMs });
    decisions.set(model, decision);
    // 软降权覆盖两种动作：接近阈值（defer）与明确耗尽（cooldown 也可先避开）。
    if ((decision.action === "defer" || decision.action === "cooldown") && policy.deferEnabled) {
      deferred.push({ model, ...decision });
      // 明确 remaining=0 的后置属于确定性避让，单独计数（避免 429 的预测动作）。
      if (decision.remaining === 0) getState().stats.avoided429 += 1;
    }
    if (decision.action === "cooldown" && policy.shortCooldownEnabled) {
      // 短冷却只覆盖「明确耗尽」；时长取 min(配置, 距重置)，避免把长额度窗口锁死。
      const capMs = policy.shortCooldownSeconds * 1000;
      const cooldownMs = decision.msToReset === null ? capMs : Math.max(1000, Math.min(capMs, decision.msToReset));
      cooldowns.push({ model, cooldownMs, ...decision });
    }
  }
  // 被预测命中的模型整体后置，保持原有相对顺序；其余候选顺序不变。
  const deferredSet = new Set(deferred.map((item) => item.model));
  const ordered = [...list.filter((model) => !deferredSet.has(model)), ...list.filter((model) => deferredSet.has(model))];
  const changed = ordered.some((model, index) => model !== list[index]);
  // 记录应用次数，供面板/诊断读取；同时登记待验证，供误判/命中统计。
  if (deferred.length) {
    getState().stats.deferred += deferred.length;
    markPredictionDeferred(deferred.map((item) => item.model), nowMs);
  }
  return { models: ordered, changed, deferred, cooldowns, decisions, policy };
}

// 标记一次短冷却已写入现有账本；exhausted 表示确定性耗尽（避免了一次必然 429）。
export function markPredictionCooldown(input = {}) {
  getState().stats.shortCooldowns += 1;
  if (input.exhausted) getState().stats.avoided429 += 1;
  // 应用到账本的时间由调用方注入，测试可复现；缺省用真实时间。
  const at = Number.isFinite(Number(input.now)) ? Number(input.now) : Date.now();
  if (input.model) getState().pending.set(input.model, { at, action: "cooldown" });
}

// 标记一次软降权已应用，供后续成功/429 判定误判/命中。
export function markPredictionDeferred(models = [], nowMs = Date.now()) {
  // 时间由调用方注入，保证与决策使用同一时钟。
  const at = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  for (const model of Array.isArray(models) ? models : []) {
    if (typeof model === "string" && model) getState().pending.set(model, { at, action: "defer" });
  }
}

// 读取观测计数（只读副本）。
export function getRateLimitPredictionStats() {
  const state = getState();
  return {
    ...state.stats,
    aimdTrackedModels: state.aimd.size,
    pendingVerifications: state.pending.size,
  };
}

// 测试/手动重置用：清空 AIMD 与计数，不影响持久化窗口。
export function resetRateLimitPredictionState() {
  const state = getState();
  state.aimd.clear();
  state.pending.clear();
  state.stats = { deferred: 0, shortCooldowns: 0, avoided429: 0, confirmed429: 0, falsePositives: 0, saturated: 0, recovered: 0 };
}

// ── AIMD 持久化桥接 ───────────────────────────────────────────────
// 纯内存模块不直接依赖数据库；由 rateLimitWindowStore 注册监听并在
// 每次 AIMD 变化后异步、防抖落库。失败不影响请求热路径。
let aimdChangeListener = null;

/**
 * 注册 AIMD 状态变更监听（仅注册一个；传 null 清除）。
 * @param {(() => void) | null} listener
 */
export function setAimdChangeListener(listener) {
  aimdChangeListener = typeof listener === "function" ? listener : null;
}

/**
 * 序列化全部 AIMD 条目（只读副本），供持久化。
 * @returns {Array<object>}
 */
export function getAimdSnapshot() {
  const state = getState();
  const rows = [];
  for (const [key, entry] of state.aimd) {
    // 键为 `provider|modelPart`；只按第一个分隔符拆分，防止模型名含 `|`。
    const sep = key.indexOf("|");
    if (sep < 0) continue;
    rows.push({
      provider: key.slice(0, sep),
      model: key.slice(sep + 1),
      cwnd: entry.cwnd,
      events: Array.isArray(entry.events) ? entry.events.slice() : [],
      lastRateLimitAt: Number(entry.lastRateLimitAt) || 0,
      lastGrowthAt: Number(entry.lastGrowthAt) || 0,
      lastRetryAfterMs: entry.lastRetryAfterMs === undefined ? null : entry.lastRetryAfterMs,
      lastSaturatedAt: Number(entry.lastSaturatedAt) || 0,
    });
  }
  return rows;
}

// 只清 AIMD 内存条目，保留 pending 与观测计数（供“重启后从库恢复”测试）。
export function clearAimdMemory() {
  getState().aimd.clear();
}

/**
 * 从持久化行恢复 AIMD 状态；只补不存在的键，避免覆盖更新的内存状态。
 * @param {Array<object>} rows
 * @returns {number} 恢复后的 AIMD 条目数
 */
export function applyAimdSnapshot(rows = []) {
  const state = getState();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row?.provider) continue;
    const key = `${row.provider}|${row.model || ""}`;
    if (state.aimd.has(key)) continue;
    const entry = {
      cwnd: boundedNumber(row.cwnd, AIMD_INITIAL_CWND, AIMD_MIN_CWND, AIMD_MAX_CWND, true),
      events: Array.isArray(row.events)
        ? row.events.filter((event) => event && Number.isFinite(Number(event.at))).slice(-AIMD_MAX_EVENTS)
        : [],
      lastRateLimitAt: Number(row.lastRateLimitAt) || 0,
      lastGrowthAt: Number(row.lastGrowthAt) || 0,
    };
    if (row.lastRetryAfterMs !== null && row.lastRetryAfterMs !== undefined) {
      entry.lastRetryAfterMs = Number(row.lastRetryAfterMs) || null;
    }
    if (row.lastSaturatedAt) entry.lastSaturatedAt = Number(row.lastSaturatedAt) || 0;
    state.aimd.set(key, entry);
  }
  return state.aimd.size;
}
