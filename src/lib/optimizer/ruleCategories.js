// 错误类别集合：实时解析与历史流水线共用，避免两处硬编码。

// 限流类类别：只驱动冷却/校准，不生成持久规则。
export const RATE_LIMIT_CATEGORIES = Object.freeze(["short_rate_limit", "quota_exhausted", "queue"]);

// 判断类别是否为限流类。
export function isRateLimitCategory(category) {
  return RATE_LIMIT_CATEGORIES.includes(String(category || "").toLowerCase());
}
