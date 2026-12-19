// 错误类别集合：实时解析与历史流水线共用，避免两处硬编码。

// 限流类类别：只驱动冷却/校准，不生成持久规则；burst_rate_limit 归入此类，
// 短冷却（默认 8–30s）与普通指数退避的 429 区别对待。
export const RATE_LIMIT_CATEGORIES = Object.freeze(["burst_rate_limit", "short_rate_limit", "quota_exhausted", "queue"]);

// 判断类别是否为限流类。
export function isRateLimitCategory(category) {
  return RATE_LIMIT_CATEGORIES.includes(String(category || "").toLowerCase());
}
