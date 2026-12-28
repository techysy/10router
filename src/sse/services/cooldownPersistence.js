// 冷却跨重启持久化：把仍在生效的 provider/model 冷却写入 KV，启动时重建。
// 只覆盖会造成“重启后立刻重踩”的四类：传输类首字节超时、渠道风控、无凭据、额度耗尽。
// 短时 429 等分钟级窗口气冷不做持久化，避免把瞬时限流放大成跨重启锁。
import { listProviderRateLimits, restoreModelCooldown, restoreProviderCooldown } from "open-sse/services/modelRateLimitCooldown.js";

// KV 作用域与键：单一快照，写入为幂等覆盖。
const STORE_SCOPE = "modelCooldowns";
const STORE_KEY = "snapshot";

// 需要跨重启保留的类别（与错误路由的分类名一致）。
export const PERSISTED_COOLDOWN_CATEGORIES = Object.freeze([
  "transport",
  "channel_risk",
  "no_credentials",
  "quota_exhausted",
]);

// 判断一条记录是否属于需要持久化的类别。
function isPersistedCategory(category) {
  return PERSISTED_COOLDOWN_CATEGORIES.includes(String(category || "").toLowerCase());
}

/**
 * 生成可序列化的冷却快照；只取未过期且属于持久化类别的窗口。
 * @param {number} nowMs 当前时间
 * @returns {Array<{provider:string, model?:string, expiresAt:number, category:string, status:number, scope:string, scopeKind:string}>}
 */
export function snapshotCooldowns(nowMs = Date.now()) {
  const rows = [];
  for (const record of listProviderRateLimits({ now: nowMs })) {
    const category = String(record.lastCategory || "").toLowerCase();
    if (!isPersistedCategory(category)) continue;
    const scopeKind = record.lastScopeKind === "account" ? "account" : "provider";
    // 半开状态且探测租约仍在途时也写入快照，重启后继续占用同一租约。
    const halfOpenLeased = record.cooldownStatus === "open" && Number(record.probeLeaseUntil) > nowMs;
    // provider 级窗口：未过期，或半开且租约在途。
    if (Number(record.expiresAt) > nowMs || halfOpenLeased) {
      rows.push({
        provider: record.provider,
        expiresAt: Number(record.expiresAt),
        category,
        status: Number(record.lastStatus) || 0,
        scope: "provider",
        scopeKind,
        // 持久化冷却状态与探测租约，重启后半开状态不丢；过期租约在恢复时自动清空。
        cooldownStatus: record.cooldownStatus || null,
        probeLeaseId: halfOpenLeased ? record.probeLeaseId : null,
        probeLeaseUntil: halfOpenLeased ? Number(record.probeLeaseUntil) : 0,
        cooldownMs: Number(record.cooldownMs) || 0,
        probes: Number(record.probes) || 0,
        probeFailures: Number(record.probeFailures) || 0,
      });
    }
    // 模型级窗口：restoreModelCooldown 只写 modelUntil，不升级为整组剔除。
    for (const [model, until] of Object.entries(record.modelUntil || {})) {
      if (Number(until) > nowMs) {
        rows.push({
          provider: record.provider,
          model,
          expiresAt: Number(until),
          category,
          status: Number(record.lastStatus) || 0,
          scope: "model",
          scopeKind,
        });
      }
    }
  }
  return rows;
}

/**
 * 把快照重建进内存冷却表（模拟/真实重启后的预热）。
 * 过期行直接跳过；恢复入口自身还有 24h 硬上限。
 * @param {Array<object>} rows snapshotCooldowns() 的输出
 * @param {{ nowMs?: number }} options
 * @returns {number} 成功恢复的条数
 */
export function restoreCooldowns(rows, { nowMs = Date.now() } = {}) {
  let restored = 0;
  for (const row of Array.isArray(rows) ? rows : []) {
    // 空行跳过。
    if (!row) continue;
    // 行到期时间。
    const expiresAt = Number(row.expiresAt) || 0;
    // 是否已过期。
    const expired = !(expiresAt > nowMs);
    // 半开带租约的行允许过期恢复；其余过期行（含旧版无状态行）跳过。
    const halfOpenRestore = row.scope !== "model" && row.cooldownStatus === "open" && Boolean(row.probeLeaseId);
    // 过期且非半开恢复时跳过。
    if (expired && !halfOpenRestore) continue;
    // 公共恢复参数，携带状态与租约字段。
    const common = {
      expiresAt,
      category: row.category,
      status: row.status,
      source: "restart_restore",
      scopeKind: row.scopeKind === "account" ? "account" : "provider",
      cooldownStatus: row.cooldownStatus || null,
      probeLeaseId: row.probeLeaseId || null,
      probeLeaseUntil: Number(row.probeLeaseUntil) || 0,
      cooldownMs: Number(row.cooldownMs) || 0,
      probes: Number(row.probes) || 0,
      probeFailures: Number(row.probeFailures) || 0,
      now: nowMs,
    };
    if (row.scope === "model" && row.model) {
      if (restoreModelCooldown(row.model, { ...common, provider: row.provider })) restored += 1;
    } else if (row.provider) {
      if (restoreProviderCooldown(row.provider, common)) restored += 1;
    }
  }
  return restored;
}

// 惰性获取 KV；测试与纯策略路径不会触发 SQLite 初始化。
async function getStore() {
  const { makeKv } = await import("@/lib/db/helpers/kvStore.js");
  return makeKv(STORE_SCOPE);
}

// 启动预热：读取上次进程留下的快照并重建。失败时保持空冷却（fail-open）。
export async function warmCooldownsFromStore() {
  try {
    const store = await getStore();
    const rows = await store.get(STORE_KEY, []);
    return restoreCooldowns(rows);
  } catch {
    return 0;
  }
}

// 立即持久化当前快照；失败静默（持久化不能影响请求路径）。
export async function persistCooldownSnapshot() {
  try {
    const store = await getStore();
    await store.set(STORE_KEY, snapshotCooldowns());
    return true;
  } catch {
    return false;
  }
}

// 去抖句柄：短时间多次写冷却只落盘一次。
let persistTimer = null;

// 请求路径上的去抖持久化（2s），避免每条 504 都写一次数据库。
export function scheduleCooldownPersist() {
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    void persistCooldownSnapshot();
  }, 2000);
  if (typeof persistTimer?.unref === "function") persistTimer.unref();
}

// 测试用：清掉待执行的去抖任务，避免跨用例串状态。
export function resetCooldownPersistTimer() {
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = null;
}
