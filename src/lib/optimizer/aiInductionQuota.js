// AI 归纳配额与防抖：每日调用上限 + 单签名重试次数与退避间隔（Phase 2.7）。

// 每日 AI 归纳调用上限。
export const DEFAULT_AI_DAILY_LIMIT = 100;

// 同一签名两次 AI 尝试的最小间隔（1 小时）。
export const AI_MIN_RETRY_INTERVAL_MS = 60 * 60 * 1000;

// 同一签名最多允许的 AI 尝试次数。
export const AI_MAX_ATTEMPTS_PER_SIGNATURE = 3;

// 进程内每日配额计数：YYYY-MM-DD → 已用次数。
const dailyQuota = new Map();

// 判断某条未知签名是否允许发起 AI 归纳（纯函数便于单测）。
export function canAttemptAiInduction({
  record,
  nowMs = Date.now(),
  quotaUsed = 0,
  dailyLimit = DEFAULT_AI_DAILY_LIMIT,
  retryIntervalMs = AI_MIN_RETRY_INTERVAL_MS,
  maxAttempts = AI_MAX_ATTEMPTS_PER_SIGNATURE,
} = {}) {
  // 缺少记录不允许尝试。
  if (!record) return { allowed: false, reason: "missing_record" };
  // 超过最大尝试次数后不再调 AI。
  if ((Number(record.aiAttemptCount) || 0) >= maxAttempts) return { allowed: false, reason: "max_attempts" };
  // 距离上次尝试不足退避间隔时跳过。
  const lastAt = Date.parse(record.lastAiAttemptAt || "");
  if (Number.isFinite(lastAt) && nowMs - lastAt < retryIntervalMs) return { allowed: false, reason: "backoff" };
  // 当日配额耗尽时拒绝。
  if (Number(quotaUsed) >= Number(dailyLimit)) return { allowed: false, reason: "daily_quota" };
  // 全部通过。
  return { allowed: true, reason: "ok" };
}

// 消耗一次当日 AI 配额（按 UTC 日期分桶，可注入 store 便于测试）。
export function consumeAiDailyQuota({ nowMs = Date.now(), limit = DEFAULT_AI_DAILY_LIMIT, store = dailyQuota } = {}) {
  // 当日日期键。
  const dateKey = new Date(nowMs).toISOString().slice(0, 10);
  // 读取已用次数。
  const used = Number(store.get(dateKey) || 0);
  // 超过上限返回拒绝且不累加。
  if (used >= limit) return { allowed: false, used, limit, dateKey };
  // 扣减一次配额（写入已用+1）。
  store.set(dateKey, used + 1);
  // 返回允许与当前用量。
  return { allowed: true, used: used + 1, limit, dateKey };
}

// 查询当日已用配额次数。
export function getAiQuotaUsed({ nowMs = Date.now(), store = dailyQuota } = {}) {
  // 当日日期键。
  const dateKey = new Date(nowMs).toISOString().slice(0, 10);
  // 返回已用次数。
  return Number(store.get(dateKey) || 0);
}

// 清空配额计数（测试用）。
export function resetAiQuotaStore(store = dailyQuota) {
  // 清空 Map。
  store.clear();
}
