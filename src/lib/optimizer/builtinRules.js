// 内置自动分类规则目录：`auto:<category>` 由引擎自动分类器直接生效，不落规则表。
// 这些模板只能查看，不能删除/编辑；“清空学习规则”也只处理数据库里的学习规则。
import { CATEGORY_COOLDOWN_DEFAULTS } from "open-sse/services/errorRouter.js";

// 内置规则 id 前缀。
export const BUILTIN_RULE_PREFIX = "auto:";

// 判断是否内置自动分类规则 id。
export function isBuiltinRuleId(ruleId) {
  return String(ruleId || "").startsWith(BUILTIN_RULE_PREFIX);
}

// 构造内置规则 id。
export function buildBuiltinRuleId(category) {
  return `${BUILTIN_RULE_PREFIX}${category}`;
}

// 规则管理页可选的类别集合：以内置分类器的类别为准，避免 UI 与引擎漂移。
export const RULE_CATEGORIES = Object.freeze(Object.keys(CATEGORY_COOLDOWN_DEFAULTS));

// 判断类别是否受支持。
export function isSupportedCategory(category) {
  return RULE_CATEGORIES.includes(String(category || ""));
}

// 生成内置规则列表；hits/lastHitAt 来自错误事件表的按 matchedRuleId 聚合。
export function listBuiltinRules(stats = {}) {
  return Object.entries(CATEGORY_COOLDOWN_DEFAULTS).map(([category, config]) => {
    const ruleId = buildBuiltinRuleId(category);
    const stat = stats[ruleId] || {};
    return {
      ruleId,
      provider: null,
      model: null,
      category,
      action: "cooldown",
      cooldownMs: Number(config.baseSeconds) * 1000,
      source: "builtin",
      namespace: "builtin",
      enabled: true,
      builtin: true,
      editable: false,
      deletable: false,
      createdAt: null,
      hitCount: Number(stat.hits) || 0,
      lastHitAt: stat.lastHitAt || null,
    };
  });
}
