// 模型推荐标签与价格标签的取值集合与归一化。
// 标签键 = 模型名（去供应商前缀、小写），跨供应商共享。
// 仅用于模型工具页的展示、人工标注与组合推荐排序降权。

// 推荐标签取值：日常主力 / 推荐备选 / 复杂任务 / 严控。
export const MODEL_ROLE_TAGS = ["daily_main", "backup", "complex", "restricted"];

// 价格标签取值：免费 / 性价比高 / 偏贵 / 高耗费 / 不推荐。
export const MODEL_PRICE_TAGS = ["free", "value", "premium", "expensive", "not_recommended"];

// 中文短标签（两字）。
export const ROLE_SHORT_ZH = {
  daily_main: "主力",
  backup: "备选",
  complex: "复杂",
  restricted: "严控",
};

// 英文短标签（紧凑版）。
export const ROLE_SHORT_EN = {
  daily_main: "Main",
  backup: "Alt",
  complex: "Cplx",
  restricted: "Lock",
};

// 中文短价格标签（两字）。
export const PRICE_SHORT_ZH = {
  free: "免费",
  value: "划算",
  premium: "偏贵",
  expensive: "高耗",
  not_recommended: "不推",
};

// 英文短价格标签（紧凑版）。
export const PRICE_SHORT_EN = {
  free: "Free",
  value: "Deal",
  premium: "Prmy",
  expensive: "Hgh",
  not_recommended: "No",
};

// 按模型名（去掉供应商前缀、忽略大小写）匹配的预置标签。
// 来源：2026-12-21 成本面板统计——单次成本 = 总成本 ÷ 请求数。
// 用户在模型工具里手动设置的标签优先于这里的预置值。
const DEFAULT_MODEL_TAG_RULES = {
  // 日常主力：性价比最高，单次 ¥0.0069。
  "deepseek-v4.1-flash": { role: "daily_main", price: "value" },
  // 推荐备选：单次 ¥0.0122～¥0.0187。
  "deepseek-flash": { role: "backup", price: "value" },
  "deepseek-v4-flash-1017": { role: "backup", price: "value" },
  "minimax-m3.1-flash": { role: "backup", price: "value" },
  // 复杂任务：单次 ¥0.0321，跨系统规划与难 bug 性价比好。
  "deepseek-v4-pro": { role: "complex", price: "value" },
  // 严控：单次成本高或总成本失控。
  "glm-5.3-flash": { role: "restricted", price: "expensive" },
  "glm-5.4": { role: "restricted", price: "expensive" },
  "glm-5.3": { role: "restricted", price: "premium" },
  "auto": { role: "restricted", price: "expensive" },
  "minimax-m4.1": { role: "restricted", price: "premium" },
  "minimax-m2.7": { role: "restricted", price: "premium" },
  "qwen3.8-max": { role: "restricted", price: "not_recommended" },
  // 标 free 却产生费用，计费异常待核查。
  "glm-5.3-free": { role: "restricted", price: "not_recommended" },
  // 免费池：请求计费为 0，用于检索、分类、摘要、格式化等低风险任务。
  "openrouter 0.1": { role: "backup", price: "free" },
  "openrouter-latest": { role: "backup", price: "free" },
  "zai-glm-5.3-flash": { role: "backup", price: "free" },
  "sn-qwen3-max": { role: "backup", price: "free" },
  "space-x2.6": { role: "backup", price: "free" },
  "drea-v2.0": { role: "backup", price: "free" },
  "typesafety-1.13": { role: "backup", price: "free" },
};

// 角色标签的优先级数值（越小越优先）。
// 中性档（3）表示「未打标」，位于正向标签与负面标签之间：正向标签优先，
// 未打标居中不因缺标签被整体压后，负面标签（restricted）排最后以在其它选择存在时避让。
const ROLE_PRIORITY = {
  daily_main: 0,
  backup: 1,
  complex: 2,
  // restricted 是负面标签，排未打标之后。
  restricted: 4,
};

// 价格标签的优先级数值（越小越优先）。
// 中性档（3）为「未打标」；expensive / not_recommended 是负面标签，排最后。
const PRICE_PRIORITY = {
  free: 0,
  value: 1,
  premium: 2,
  // expensive / not_recommended 是负面标签，排未打标之后。
  expensive: 4,
  not_recommended: 5,
};

// 未打标 / 该维度未设置时的中性优先级：位于正向标签（0-2）与负面标签（4+）之间。
const NEUTRAL_PRIORITY = 3;

// 负面角色标签：组合生成时在存在其它候选的情况下应避让。
export const NEGATIVE_ROLE_TAGS = Object.freeze(new Set(["restricted"]));
// 负面价格标签：高耗费或不推荐，同样在存在其它候选时避让。
export const NEGATIVE_PRICE_TAGS = Object.freeze(new Set(["expensive", "not_recommended"]));

// 取模型 ID 中的模型名部分（去掉供应商前缀）。
export function modelNamePart(modelId) {
  // 非字符串直接返回空串。
  if (typeof modelId !== "string") return "";
  // 清理首尾空白。
  const value = modelId.trim();
  // 找到第一个斜杠；没有斜杠时整串就是模型名。
  const separator = value.indexOf("/");
  // 返回斜杠后的部分。
  return separator < 0 ? value : value.slice(separator + 1);
}

// 把模型 ID 归一成标签存储键 = 小写模型名。
export function normalizeModelTagKey(modelId) {
  // 取模型名并统一小写。
  return modelNamePart(modelId).toLowerCase();
}

// 读取模型的预置标签；未命中规则返回 null。
export function defaultModelTag(modelId) {
  // 取模型名并统一小写，规则表键同样小写。
  const key = normalizeModelTagKey(modelId);
  // 未命中返回 null。
  if (!key || !DEFAULT_MODEL_TAG_RULES[key]) return null;
  // 返回规则副本，避免调用方误改常量。
  return { ...DEFAULT_MODEL_TAG_RULES[key] };
}

// 解析模型最终生效的标签：用户手动设置优先，其次预置值。
// 兼容旧的完整 modelId 键（作为 fallback），同时优先按模型名键查找。
export function resolveModelTag(modelId, userTags) {
  // 归一化键（模型名小写）。
  const nameKey = normalizeModelTagKey(modelId);
  // 兼容旧完整 modelId 键。
  const fullKey = typeof modelId === "string" ? modelId.trim() : "";
  // 读取用户标签容器。
  const tags = userTags && typeof userTags === "object" ? userTags : null;
  // 先按模型名键查。
  const manualByName = nameKey && tags ? tags[nameKey] : null;
  // 兼容旧完整 modelId 键。
  const manualByFull = fullKey && fullKey !== nameKey && tags ? tags[fullKey] : null;
  // 有手动条目时返回手动值。
  if (manualByName && typeof manualByName === "object") return { role: manualByName.role || null, price: manualByName.price || null };
  if (manualByFull && typeof manualByFull === "object") return { role: manualByFull.role || null, price: manualByFull.price || null };
  // 否则回退到预置值。
  const preset = defaultModelTag(modelId);
  // 预置值不存在时返回空标签。
  return preset || { role: null, price: null };
}

// 计算模型的标签优先级分数（越小越优先）。
// role 维度权重更高，用作组合推荐的候选排序辅助。
// 未打标或该维度未设置时返回中性档（3），不因缺标签被压到末尾。
export function modelTagPriority(tag) {
  // 无标签时返回中性档。
  if (!tag || typeof tag !== "object") return { roleRank: NEUTRAL_PRIORITY, priceRank: NEUTRAL_PRIORITY };
  // 角色标签优先级；未设置该维度时按中性处理。
  const roleRank = tag.role && ROLE_PRIORITY[tag.role] != null ? ROLE_PRIORITY[tag.role] : NEUTRAL_PRIORITY;
  // 价格标签优先级；未设置该维度时按中性处理。
  const priceRank = tag.price && PRICE_PRIORITY[tag.price] != null ? PRICE_PRIORITY[tag.price] : NEUTRAL_PRIORITY;
  // 返回双维度排名。
  return { roleRank, priceRank };
}

// 判断模型标签是否属于负面标签（严控 / 高耗费 / 不推荐）。
// 组合生成在存在其它候选时优先避让这类模型，全部为负面时才允许作为兜底入选。
export function isNegativeModelTag(tag) {
  // 无标签不视为负面。
  if (!tag || typeof tag !== "object") return false;
  // 负面角色标签命中即视为负面。
  if (tag.role && NEGATIVE_ROLE_TAGS.has(tag.role)) return true;
  // 负面价格标签命中即视为负面。
  if (tag.price && NEGATIVE_PRICE_TAGS.has(tag.price)) return true;
  // 其余标签（含未打标）不算负面。
  return false;
}

// 归一化逐模型标签：键改为模型名小写；保留合法枚举值。
export function normalizeModelTags(raw) {
  // 非对象输入视为没有标签。
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  // 最多保留 500 个模型，避免设置无限膨胀。
  const result = {};
  for (const [modelId, value] of Object.entries(raw).slice(0, 500)) {
    // 键必须是非空、长度受限的模型 ID。
    if (typeof modelId !== "string" || !modelId.trim()) continue;
    // 值必须是对象。
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    // 只保留合法枚举值；缺失或非法则跳过该维度。
    const role = MODEL_ROLE_TAGS.includes(value.role) ? value.role : null;
    const price = MODEL_PRICE_TAGS.includes(value.price) ? value.price : null;
    // 键归一成模型名小写（跨供应商共享）。
    const key = normalizeModelTagKey(modelId) || modelId.trim().toLowerCase().slice(0, 200);
    // 保留全空条目：显式清空用于覆盖预置标签。
    result[key] = { role, price };
  }
  return result;
}
