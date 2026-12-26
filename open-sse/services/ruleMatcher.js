// 结构化规则匹配器：只支持 status/bodyContains/bodyNotContains/headerContains，不编译裸正则。
// 冲突优先级：user 命名空间 > template > 自动生成 > 其他；同来源按 confidence/hitCount/createdAt。
import { getHeaderValue } from "./errorSignature.js";

// 解析规则的结构化匹配条件：支持对象或 JSON 字符串。
export function parseRuleMatch(rule) {
  // 空规则没有匹配条件。
  if (!rule) return {};
  // matchJson 可能是已解析对象或 JSON 字符串。
  const raw = rule.matchJson ?? rule.match ?? {};
  // 字符串先尝试解析，失败按空条件处理。
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw) || {};
    } catch {
      return {};
    }
  }
  // 对象直接返回。
  return raw && typeof raw === "object" ? raw : {};
}

// 把事件文本转成小写，便于包含匹配。
// 同时拼接归一化文本与原始正文：数字/时长/UUID 在归一化文本中已变成占位符，
// 只匹配归一化文本会让含这些片段的关键词永远不命中（P0-8）。
function lowerText(event) {
  const parts = [event?.normalizedText, event?.rawText, event?.rawLine]
    .filter((part) => typeof part === "string" && part);
  return parts.join("\n").toLowerCase();
}

// 判断事件请求头是否包含某个 "key: value" 子串（忽略大小写）。
function headerIncludes(headers, needle) {
  // 空条件视为不匹配。
  const target = String(needle || "").trim().toLowerCase();
  if (!target) return false;
  // 空请求头不匹配。
  if (!headers) return false;
  // "name: value" 形式拆分后逐段做包含判断。
  const colon = target.indexOf(":");
  if (colon > 0) {
    // 提取头名与期望值并做宽松对比。
    const name = target.slice(0, colon).trim();
    const expected = target.slice(colon + 1).trim();
    const actual = getHeaderValue(headers, name).toLowerCase();
    if (!actual) return false;
    // 期望值为空视为仅要求头存在。
    return expected ? actual.includes(expected) : true;
  }
  // 没有冒号时退化为把请求头序列化后做包含判断。
  const serialized = typeof headers === "object" && !Array.isArray(headers) && typeof headers.get !== "function"
    ? Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join("\n").toLowerCase()
    : "";
  // 返回是否包含目标文本。
  return serialized.includes(target);
}

// 单条规则匹配：provider、status、bodyContains、bodyNotContains、headerContains 全部满足才命中。
export function matchRule(rule, event) {
  // 规则缺少 provider 或无法精确匹配供应商时直接不命中。
  if (!rule || !rule.provider) return false;
  // 供应商必须与事件的规范供应商一致。
  if (rule.provider !== event?.providerCanonical) return false;
  // 模型级作用域：规则显式限定模型时，事件模型必须匹配（完整 ID 或裸模型名）。
  if (String(rule.scope || "").toLowerCase() === "model" && rule.model) {
    // 事件缺少模型时无法证明命中，按不匹配处理。
    if (!event?.model) return false;
    // 统一小写并比较完整 ID 或裸模型名。
    const target = String(rule.model).toLowerCase();
    const actual = String(event.model).toLowerCase();
    const bare = (value) => (value.includes("/") ? value.slice(value.lastIndexOf("/") + 1) : value);
    if (actual !== target && bare(actual) !== bare(target)) return false;
  }
  // 读取结构化条件。
  const match = parseRuleMatch(rule);
  // status 条件非空时必须包含事件状态码；同时兼容单个数字与数字字符串。
  const statusList = match.status == null ? [] : (Array.isArray(match.status) ? match.status : [match.status]);
  if (statusList.length) {
    // 统一转数字比较，避免字符串/数字差异。
    const statuses = statusList.map((value) => Number(value));
    if (!statuses.includes(Number(event?.status))) return false;
  }
  // 读取事件文本用于包含判断。
  const text = lowerText(event);
  // bodyContains 非空时至少命中一个关键词。
  if (Array.isArray(match.bodyContains) && match.bodyContains.length) {
    // 任一关键词出现即通过本项。
    if (!match.bodyContains.some((keyword) => text.includes(String(keyword).toLowerCase()))) return false;
  }
  // bodyNotContains 非空时任意关键词出现即拒绝。
  if (Array.isArray(match.bodyNotContains) && match.bodyNotContains.length) {
    // 命中排除词直接失败。
    if (match.bodyNotContains.some((keyword) => text.includes(String(keyword).toLowerCase()))) return false;
  }
  // headerContains 非空时至少命中一个请求头条件。
  if (Array.isArray(match.headerContains) && match.headerContains.length) {
    // 任一请求头条件命中即通过。
    if (!match.headerContains.some((needle) => headerIncludes(event?.headers, needle))) return false;
  }
  // 所有条件通过视为命中。
  return true;
}

// 计算规则来源优先级：数值越小优先级越高。
export function rulePriority(rule) {
  // 用户手动创建永远最高。
  if (rule?.namespace === "user") return 1;
  // 系统预置模板其次。
  if (rule?.source === "template") return 2;
  // 冷启动与 AI 自动归纳再次。
  if (rule?.source === "cold_start" || rule?.source === "auto") return 3;
  // 其余低优先级。
  return 4;
}

// 比较两条规则的冲突排序：优先级、置信度、命中数、创建时间。
export function compareRules(left, right) {
  // 先比较来源优先级。
  const priorityDiff = rulePriority(left) - rulePriority(right);
  if (priorityDiff !== 0) return priorityDiff;
  // 置信度高的靠前。
  const confidenceDiff = (Number(right?.confidence) || 0) - (Number(left?.confidence) || 0);
  if (confidenceDiff !== 0) return confidenceDiff;
  // 命中次数多的靠前。
  const hitDiff = (Number(right?.hitCount) || 0) - (Number(left?.hitCount) || 0);
  if (hitDiff !== 0) return hitDiff;
  // 创建更晚的靠前：同置信度/命中数时给新规则让位，避免老规则长期锁死（P1-7）。
  return String(right?.createdAt || "").localeCompare(String(left?.createdAt || ""));
}

// 匹配候选规则并返回按冲突优先级排序的命中列表。
export function matchRules(rules = [], event) {
  // 过滤掉未命中与非法规则。
  const hits = [];
  for (const rule of Array.isArray(rules) ? rules : []) {
    // 未命中跳过。
    if (!matchRule(rule, event)) continue;
    // 命中记录，保持原始规则与排序依据。
    hits.push(rule);
  }
  // 按冲突矩阵排序，取最强规则为第一位。
  hits.sort(compareRules);
  // 返回排序后的命中列表。
  return hits;
}

// 多规则聚合：取最强一条，其余作为冲突记录返回，不叠加动作。
export function resolveBestRule(rules = [], event) {
  // 执行匹配与排序。
  const hits = matchRules(rules, event);
  // 没有命中时返回空结果。
  if (!hits.length) return { rule: null, conflicts: [] };
  // 其余命中只记录 id，便于 trace 审计。
  const conflicts = hits.slice(1).map((rule) => rule.ruleId ?? rule.id ?? null).filter(Boolean);
  // 返回最强规则与冲突列表。
  return { rule: hits[0], conflicts };
}
