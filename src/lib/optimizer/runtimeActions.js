// 运行时策略动作与用户覆盖的纯数据辅助函数；不修改任何组合配置。

// AI 禁止伪造的可信内部身份前缀（规则引擎用）。
const TRUSTED_PREFIXES = ["entry:", "time:", "line:", "stats:"];

// AI 允许的事件身份前缀；不在此范围内的一律过滤。
const ALLOWED_AI_PREFIXES = ["ai:", "trace:", "run:", "external:", "manual:"];

// 计算建议的事件身份。规则建议（source=rule）可返回规则内部可信身份；
// AI 建议只能使用允许的 AI 前缀，伪造可信前缀或无身份时用服务端 seed 派生。
export function getSuggestionEventKey(suggestion = {}, seed = null) {
  // 显式事件键优先；先判断来源防止 AI 伪造内部可信前缀。
  if (suggestion.eventKey) {
    const key = String(suggestion.eventKey).slice(0, 240);
    // 显式规则来源，或未声明来源但键是规则可信前缀 → 信任。
    if (suggestion.source === "rule" || (!suggestion.source && TRUSTED_PREFIXES.some((p) => key.startsWith(p)))) return key;
    // AI 建议只允许在白名单内。
    if (ALLOWED_AI_PREFIXES.some((p) => key.startsWith(p))) return key;
    return null;
  }
  // 其次读取证据中的事件键；同样规则信任、AI 受限。
  if (suggestion.evidence?.eventKey) {
    const key = String(suggestion.evidence.eventKey).slice(0, 240);
    if (suggestion.source === "rule" || (!suggestion.source && TRUSTED_PREFIXES.some((p) => key.startsWith(p)))) return key;
    if (ALLOWED_AI_PREFIXES.some((p) => key.startsWith(p))) return key;
    return null;
  }
  // 兼容旧建议的证据键集合；只对规则来源信任。
  const evidenceKeys = Array.isArray(suggestion.evidenceKeys) ? suggestion.evidenceKeys.filter(Boolean) : [];
  if (evidenceKeys.length && (suggestion.source === "rule" || !suggestion.source)) return evidenceKeys.join(",").slice(0, 240);
  // AI 来源无显式事件身份 → 用服务端 seed 派生可信身份。
  if (suggestion.source === "ai" && seed) {
    return `ai:${seed}:${suggestion.model || "unknown"}`.slice(0, 240);
  }
  // 没有事件身份且不是规则来源时返回 null，交由调用方保守跳过。
  return null;
}

// 判断同一目标、同一事件是否已有用户覆盖。
export function isMatchingUserOverride(overrides = [], candidate = {}) {
  // 计算候选事件键。
  const eventKey = getSuggestionEventKey(candidate);
  // 查找完全匹配的覆盖记录。
  return overrides.some((override) => {
    // 兼容旧 status='override' 与迁移后的 active + user 命名空间覆盖记录。
    const overrideStatus = override.status === "override" || (override.status === "active" && (override.namespace === "user" || override.namespace == null));
    // 只接受覆盖类型的审计记录。
    if (override.type !== "user_override" || !overrideStatus) return false;
    // 模型必须一致。
    if (override.model !== candidate.model) return false;
    // 事件必须一致，避免屏蔽未来的新故障。
    if (override.evidence?.eventKey !== eventKey) return false;
    // 组合范围必须精确匹配。
    if (candidate.comboName || override.comboName) return override.comboName === candidate.comboName && override.scope === "combo";
    // 适配器范围只匹配适配器。
    if (candidate.scope === "adapter" || override.scope === "adapter") return override.scope === "adapter";
    // 其他范围要求完全一致。
    return override.scope === candidate.scope;
  });
}
