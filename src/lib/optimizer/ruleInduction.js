// AI 规则归纳：只做结构化规则描述归纳，输出经严格校验后才可编译为规则候选。
// 禁止 AI 输出裸正则、禁止自动产出 exclude/excludeAll。

// 允许的错误类别（auth 归一为 auth_or_forbidden）。
// 允许 AI 归纳的错误类别；burst_rate_limit 与引擎侧 autoClassifyError
// 产出的 category 保持一致，让 AI 归纳的规则能正确命中突发保护文案。
export const INDUCTION_CATEGORIES = Object.freeze([
  "burst_rate_limit",
  "short_rate_limit",
  "queue",
  "quota_exhausted",
  "auth_or_forbidden",
  "transport",
  "server_error",
  "unknown",
]);

// 允许 AI 输出的动作：高风险动作必须人工确认，AI 不得直接产出。
export const INDUCTION_ACTIONS = Object.freeze(["cooldown", "avoid", "observe"]);

// 最低置信度阈值。
export const INDUCTION_MIN_CONFIDENCE = 0.6;

// 构造 AI 归纳提示词（只给签名、少量样本与可选历史统计，不给全量日志）。
export function buildInductionPrompt({ signature, samples = [], historyStats = null } = {}) {
  // 系统提示：约束输出 JSON schema 与禁止项。
  const system = [
    "你是路由错误模式归纳助手，只输出 JSON，不要输出任何解释或 markdown。",
    "输出 schema: { category, action, match: { status: number[], bodyContains: string[], bodyNotContains: string[] }, extract: { retryAfterFrom: \"auto\"|\"header\"|\"body\"|\"none\" }, confidence: number, reason: string }",
    `category 必须是：${INDUCTION_CATEGORIES.join(" | ")}。`,
    `action 必须是：${INDUCTION_ACTIONS.join(" | ")}；禁止输出 exclude/excludeAll。`,
    "禁止输出 bodyRegex/正则；bodyContains 中的每条关键词必须原样出现在给定样本里。",
    "confidence 范围 0-1，不确定时给低分。",
    // unknown 签名专门指导：必须提取 bodyContains，不要留空。
    "重要：即使 category 选 unknown，也必须根据样本里的错误消息提取具体的 bodyContains 关键词（如 invalid parameter / model not found / bad request 等），不要留空 bodyContains。",
    "unknown 签名可能带 status 后缀（如 unknown_s400, unknown_s404），把后缀中的数字写入 match.status，同时根据错误性质选动作：客户端参数/内容问题选 observe，服务端/网关问题选 cooldown。",
    "category 选 unknown 时，优先尝试根据样本中的错误类型归入更具体的类别（如 408/422/424/428 归 transport，5xx 归 server_error），只有确实无法归类时才保留 unknown。",
  ].join("\n");
  // 用户输入只保留签名、最多 5 条样本与历史统计。
  const user = JSON.stringify({ signature, samples: samples.slice(0, 5), historyStats });
  // 返回 OpenAI 兼容 messages。
  return [{ role: "system", content: system }, { role: "user", content: user }];
}

// 从模型回复文本中解析 JSON（允许包在 ```json 代码块里，失败返回 null）。
export function parseInductionJson(content) {
  // 非字符串返回 null。
  if (typeof content !== "string") return null;
  // 去掉 markdown 代码块包裹。
  const cleaned = content.replace(/```(?:json)?/gi, "").replace(/```/g, "").trim();
  // 直接尝试解析。
  try {
    return JSON.parse(cleaned);
  } catch {
    // 尝试截取第一个大括号到最后一个大括号之间的内容。
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start < 0 || end <= start) return null;
    try {
      return JSON.parse(cleaned.slice(start, end + 1));
    } catch {
      return null;
    }
  }
}

// 判断关键词是否出现在任一样本中（忽略大小写）。
function appearsInSamples(keyword, samples) {
  // 样本统一转小写。
  const loweredSamples = samples.map((sample) => String(sample || "").toLowerCase());
  // 关键词统一小写。
  const target = String(keyword || "").toLowerCase();
  // 任一包含即通过。
  return loweredSamples.some((sample) => sample.includes(target));
}

// 校验并规范化 AI 归纳输出，失败返回 { ok:false, errors }。
export function validateInductionOutput(output, samples = []) {
  // 错误列表。
  const errors = [];
  // 输出必须是对象。
  if (!output || typeof output !== "object" || Array.isArray(output)) return { ok: false, errors: ["output_not_object"] };
  // 禁止裸正则字段。
  if (output.match && (output.match.bodyRegex || output.bodyRegex || output.regex)) errors.push("body_regex_forbidden");
  // 动作校验：AI 不得产出 exclude/excludeAll，也不得自造其他动作。
  const action = String(output.action || "").toLowerCase();
  if (!INDUCTION_ACTIONS.includes(action)) errors.push("action_not_allowed");
  // 类别校验：auth 归一为 auth_or_forbidden。
  let category = String(output.category || "").toLowerCase();
  if (category === "auth") category = "auth_or_forbidden";
  if (!INDUCTION_CATEGORIES.includes(category)) errors.push("category_not_allowed");
  // 置信度校验。
  const confidence = Number(output.confidence);
  if (!Number.isFinite(confidence) || confidence < INDUCTION_MIN_CONFIDENCE || confidence > 1) errors.push("confidence_out_of_range");
  // 匹配条件校验。
  const match = output.match && typeof output.match === "object" ? output.match : {};
  // status 必须是非空 4xx/5xx 数组。
  const statuses = Array.isArray(match.status) ? match.status.map((value) => Number(value)).filter((value) => Number.isInteger(value) && value >= 400 && value <= 599) : [];
  if (!statuses.length) errors.push("status_invalid");
  // bodyContains 最多 5 条且必须出现在样本中（防幻觉）。
  const bodyContains = Array.isArray(match.bodyContains) ? match.bodyContains.map((value) => String(value)).filter(Boolean).slice(0, 5) : [];
  if (bodyContains.length > 5) errors.push("body_contains_too_many");
  for (const keyword of bodyContains) {
    // 有关键词但样本中不存在时判定为幻觉。
    if (samples.length && !appearsInSamples(keyword, samples)) errors.push(`body_contains_not_in_samples:${keyword}`);
  }
  // bodyNotContains 可选。
  const bodyNotContains = Array.isArray(match.bodyNotContains) ? match.bodyNotContains.map((value) => String(value)).filter(Boolean).slice(0, 5) : [];
  // headerContains 可选。
  const headerContains = Array.isArray(match.headerContains) ? match.headerContains.map((value) => String(value)).filter(Boolean).slice(0, 5) : [];
  // extract 只允许白名单字段。
  const extractRaw = output.extract && typeof output.extract === "object" ? output.extract : {};
  const retryFrom = ["auto", "header", "body", "none"].includes(extractRaw.retryAfterFrom) ? extractRaw.retryAfterFrom : "auto";
  // 有错误时返回失败。
  if (errors.length) return { ok: false, errors };
  // 返回规范化的结构化规则描述。
  return {
    ok: true,
    rule: {
      category,
      action,
      confidence,
      match: { status: statuses, bodyContains, bodyNotContains, headerContains },
      extract: { ...(retryFrom ? { retryAfterFrom: retryFrom } : {}), ...(extractRaw.path ? { path: String(extractRaw.path) } : {}) },
      reason: typeof output.reason === "string" ? output.reason.slice(0, 500) : "",
    },
  };
}
