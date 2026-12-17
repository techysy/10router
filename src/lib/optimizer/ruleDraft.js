// 用户草稿规则输入校验：结构化匹配条件（禁止裸正则）+ 类别/动作白名单。
import { INDUCTION_CATEGORIES } from "./ruleInduction.js";

// 用户规则允许的动作集合（含手动高风险动作）。
export const USER_RULE_ACTIONS = ["cooldown", "avoid", "prefer", "exclude", "excludeAll", "observe", "pause"];

// 校验并规范化用户提交的结构化匹配条件；禁止裸正则。
export function normalizeRuleMatch(input = {}) {
  // 错误列表。
  const errors = [];
  // 禁止裸正则字段。
  if (input.bodyRegex || input.regex) errors.push("body_regex_forbidden");
  // status 只接受 4xx/5xx 整数数组。
  const status = Array.isArray(input.status) ? input.status.map((value) => Number(value)).filter((value) => Number.isInteger(value) && value >= 400 && value <= 599) : [];
  // 字符串数组字段统一裁剪并限制数量。
  const toStrList = (value) => (Array.isArray(value) ? value.map((item) => String(item || "").trim()).filter(Boolean).slice(0, 10) : []);
  const bodyContains = toStrList(input.bodyContains);
  const bodyNotContains = toStrList(input.bodyNotContains);
  const headerContains = toStrList(input.headerContains);
  // 至少需要一个有效条件，避免匹配全部请求的规则。
  if (!status.length && !bodyContains.length && !headerContains.length) errors.push("match_condition_required");
  // 返回校验结果。
  if (errors.length) return { ok: false, errors };
  return { ok: true, match: { status, bodyContains, bodyNotContains, headerContains } };
}

// 校验并规范化一条草稿规则（用于 tester / replay，不落库）。
export function normalizeDraftRule(input = {}) {
  // 收集基础字段。
  const provider = String(input.provider || "").trim();
  const category = String(input.category || "").trim();
  const action = String(input.action || "").trim();
  // 错误列表。
  const errors = [];
  // 必填字段校验。
  if (!provider) errors.push("provider_required");
  if (!INDUCTION_CATEGORIES.includes(category)) errors.push("category_not_allowed");
  if (!USER_RULE_ACTIONS.includes(action)) errors.push("action_not_allowed");
  // 匹配条件校验。
  const matchCheck = normalizeRuleMatch(input.match || {});
  if (!matchCheck.ok) errors.push(...matchCheck.errors);
  // 有错误时返回失败。
  if (errors.length) return { ok: false, errors };
  // extract 仅保留对象形式。
  const extract = input.extract && typeof input.extract === "object" && !Array.isArray(input.extract) ? input.extract : {};
  // confidence 数值化并钳制 0-1。
  const confidenceRaw = Number(input.confidence);
  const confidence = Number.isFinite(confidenceRaw) ? Math.min(1, Math.max(0, confidenceRaw)) : 1;
  // 返回规范化草稿规则。
  return {
    ok: true,
    rule: {
      provider,
      category,
      action,
      match: matchCheck.match,
      extract,
      confidence,
      signature: String(input.signature || "").trim() || null,
    },
  };
}
