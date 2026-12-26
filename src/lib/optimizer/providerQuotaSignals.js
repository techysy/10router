// 供应商级额度信号（P2b）：从连接行三字段计算 L0 额度耗尽与 L2 余量/过期紧迫。
import { normalizeRateLimitProvider } from "open-sse/services/modelRateLimitCooldown.js";

// 配额数据新鲜度阈值：10 分钟（比后台 SWR 的 15 分钟更保守，留 5 分钟安全边际）。
export const QUOTA_FRESH_MS = 10 * 60 * 1000;
// 储值余额折算余量的默认阈值。
export const DEFAULT_CREDIT_BALANCE_THRESHOLD = 1000;
// 过期紧迫的观察窗口：72 小时。
const EXPIRY_HORIZON_MS = 72 * 60 * 60 * 1000;

// 金额/比率夹取到 0-1。
function clamp01(value) {
  // 转数值。
  const numeric = Number(value);
  // 非法值返回 0。
  if (!Number.isFinite(numeric)) return 0;
  // 夹取范围。
  return Math.min(1, Math.max(0, numeric));
}

// 判断连接行是否具备完整三字段（任一 undefined 视为未落库）。
export function hasCompleteQuotaFields(connection) {
  // 连接必须是对象。
  if (!connection || typeof connection !== "object") return false;
  // 三字段都必须已写入（允许 null/false/0，但不允许 undefined）。
  return connection.aggregateRemainingRatio !== undefined
    && connection.hasRecurringWindow !== undefined
    && connection.creditBalance !== undefined;
}

// 判断连接行的配额数据是否仍在 10 分钟新鲜期内。
export function isQuotaFresh(connection, nowMs = Date.now()) {
  // 读取检查时间。
  const checked = connection?.quotaCheckedAt ? new Date(connection.quotaCheckedAt).getTime() : NaN;
  // 无效时间视为不新鲜。
  if (!Number.isFinite(checked)) return false;
  // 10 分钟内视为新鲜。
  return nowMs - checked <= QUOTA_FRESH_MS;
}

// L0 专用：账号级额度耗尽判定（字段不全时由调用方走兜底，不调用本函数做剔除）。
export function isAccountQuotaExhausted(connection, creditBalanceThreshold = DEFAULT_CREDIT_BALANCE_THRESHOLD) {
  // 1) 储值余额 > 0 必须最先判，优先于「无存活包」。
  if (Number(connection?.creditBalance) > 0) return false;
  // 2) 无任何有分母包且无周期窗口、无储值 → 无存活额度（不读取 earliestPackageRemaining）。
  if (connection?.aggregateRemainingRatio == null
    && connection?.hasRecurringWindow !== true
    && !(Number(connection?.creditBalance) > 0)) return true;
  // 3) 账号级聚合余量 <= 0（只对有分母的包）→ 耗尽。
  const aggregate = connection?.aggregateRemainingRatio;
  // 有聚合值且 <= 0 判耗尽。
  if (aggregate != null && Number(aggregate) <= 0) return true;
  // 4) 周期窗口不判耗尽（等重置），只交给 L2。
  return false;
}

// 计算单个账号的 L2 余量值（0-1）与过期紧迫值（0-1）；缺失返回 null。
function quotaValuesForConnection(connection, nowMs, threshold) {
  // 先算余量项：有分母包用聚合余量。
  let quotaRemaining = null;
  // 聚合余量是数字则使用。
  if (typeof connection.aggregateRemainingRatio === "number" && Number.isFinite(connection.aggregateRemainingRatio)) {
    // 夹取到 0-1。
    quotaRemaining = clamp01(connection.aggregateRemainingRatio);
  } else if (Number(connection.creditBalance) > 0) {
    // 无有分母包但有储值余额时按阈值折算。
    quotaRemaining = Math.min(1, Number(connection.creditBalance) / threshold);
  }
  // 再算过期紧迫项：仅对未耗尽且未来到期的存活包生效。
  let expiryUrgency = null;
  // 读取最早到期时间。
  const expiryMs = connection.earliestPackageExpiry ? new Date(connection.earliestPackageExpiry).getTime() : NaN;
  // 未来到期才计算紧迫度。
  if (Number.isFinite(expiryMs) && expiryMs > nowMs) {
    // 剩余小时数。
    const hoursLeft = (expiryMs - nowMs) / (60 * 60 * 1000);
    // clamp(1 - hoursLeft / 72, 0, 1)。
    expiryUrgency = clamp01(1 - hoursLeft / 72);
  }
  // 返回两个因子值。
  return { quotaRemaining, expiryUrgency };
}

/**
 * 纯函数：把同一供应商的连接行汇总为供应商级额度信号，便于单测。
 * @param {Array<object>} connections 连接行
 * @param {{ nowMs?: number, creditBalanceThreshold?: number }} options
 */
export function summarizeProviderQuota(connections = [], options = {}) {
  // 当前时间。
  const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
  // 储值余额阈值。
  const threshold = Number(options.creditBalanceThreshold) > 0
    ? Number(options.creditBalanceThreshold)
    : DEFAULT_CREDIT_BALANCE_THRESHOLD;
  // 只取启用账号。
  const active = (Array.isArray(connections) ? connections : []).filter((conn) => conn && conn.isActive !== false);
  // 无启用账号不做供应商级判定。
  if (!active.length) {
    // 返回空信号。
    return { quotaExhausted: false, quotaRemaining: null, expiryUrgency: null, quotaCheckedAt: null, hasCompleteFields: false };
  }
  // 所有启用账号都具备完整三字段才算字段齐全。
  const allComplete = active.every((conn) => hasCompleteQuotaFields(conn));
  // 任一账号字段缺失时 L0 走兜底不判耗尽（宁可不剔，也不误剔）。
  const quotaExhausted = allComplete && active.every((conn) => isAccountQuotaExhausted(conn, threshold));
  // 仅统计字段完整、新鲜且未耗尽的账号参与 L2 计算。
  const usable = active.filter((conn) => hasCompleteQuotaFields(conn)
    && isQuotaFresh(conn, nowMs)
    && !isAccountQuotaExhausted(conn, threshold));
  // 余量值累加。
  let remainingSum = 0;
  // 有值账号数。
  let remainingCount = 0;
  // 最大过期紧迫值（最快到期的存活包）。
  let expiryUrgency = null;
  // 最新的检查时间戳。
  let latestCheckedAt = 0;
  // 遍历可用账号。
  for (const conn of usable) {
    // 计算单账号因子。
    const values = quotaValuesForConnection(conn, nowMs, threshold);
    // 有分母或储值折算值才累计。
    if (typeof values.quotaRemaining === "number") {
      // 累加余量。
      remainingSum += values.quotaRemaining;
      // 计数加一。
      remainingCount += 1;
    }
    // 有过期紧迫则取最大值（最快到期）。
    if (typeof values.expiryUrgency === "number") {
      // 取较大紧迫度。
      expiryUrgency = expiryUrgency === null ? values.expiryUrgency : Math.max(expiryUrgency, values.expiryUrgency);
    }
    // 记录最新检查时间。
    const checked = new Date(conn.quotaCheckedAt).getTime();
    // 有效则更新。
    if (Number.isFinite(checked)) latestCheckedAt = Math.max(latestCheckedAt, checked);
  }
  // 返回供应商级信号。
  return {
    quotaExhausted,
    // 多个账号可用时取平均余量。
    quotaRemaining: remainingCount > 0 ? remainingSum / remainingCount : null,
    // 最快到期账号的紧迫值。
    expiryUrgency,
    // 最新检查时间（ISO 或 null）。
    quotaCheckedAt: latestCheckedAt > 0 ? new Date(latestCheckedAt).toISOString() : null,
    // 字段完整性标记。
    hasCompleteFields: allComplete,
  };
}

/**
 * 异步读取候选模型涉及供应商的额度信号；读不到数据库时返回空 Map（走兜底）。
 * @param {string[]} models 候选模型列表
 * @param {{ connections?: Array<object>, nowMs?: number, creditBalanceThreshold?: number }} options
 * @returns {Promise<Map<string, object>>}
 */
export async function readProviderQuotaSignals(models = [], options = {}) {
  // 按供应商收集，避免重复计算。
  const providers = new Set();
  // 遍历候选模型。
  for (const model of Array.isArray(models) ? models : []) {
    // 规范化供应商。
    const provider = normalizeRateLimitProvider(model);
    // 有效才加入。
    if (provider) providers.add(provider);
  }
  // 无供应商直接返回空表。
  if (!providers.size) return new Map();
  // 优先使用调用方注入的连接列表。
  let connections = options.connections;
  // 未注入时读取数据库。
  if (!Array.isArray(connections)) {
    try {
      // 动态导入避免无数据库环境初始化。
      const { getProviderConnections } = await import("@/lib/localDb");
      // 读取全部连接。
      connections = await getProviderConnections();
    } catch {
      // 读不到连接表时返回空表，L0/L2 自动降级。
      return new Map();
    }
  }
  // 结果映射。
  const signals = new Map();
  // 逐个供应商汇总。
  for (const provider of providers) {
    // 过滤同供应商连接。
    const rows = connections.filter((conn) => conn && normalizeRateLimitProvider(conn.provider) === provider);
    // 汇总为供应商级信号。
    signals.set(provider, summarizeProviderQuota(rows, options));
  }
  // 返回信号表。
  return signals;
}
