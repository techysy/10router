// 规则模板库：人类预置的通用错误模板，未知签名优先走模板匹配，命中则无需 AI 归纳。
// 模板只产出结构化 match 条件与动作，不写裸正则。

// 模板定义列表：status 任一命中 + 正文关键词任一命中即命中模板。
export const RULE_TEMPLATES = Object.freeze([
  // 突发保护（斜率限流）：必须排在 short_rate_limit 之前，否则 RequestBurstTooFast 中的 rate 会被通用限流先吃掉。
  { templateId: "tpl-burst-rate-limit", category: "burst_rate_limit", action: "cooldown", status: [429], keywords: ["requestbursttoofast", "system protection triggered", "limit_burst_rate", "突发保护", "请求量激增", "burst too fast"], confidence: 0.95, extract: {} },
  // 上游明确“该模型没有可用供应商”（ZhipuAI 400 实测文案）：模型与渠道配置不匹配，
  // 属于模型级有界避让，必须排在通用 400/额度模板之前，禁止交给 AI 归纳。
  { templateId: "tpl-model-no-provider", category: "unsupported_model", action: "avoid", status: [400], keywords: ["has no provider supported", "no provider supported", "没有可用的供应商", "无可用供应商"], confidence: 0.95, ttlMs: 15 * 60 * 1000, extract: {} },
  // 模型被上游暂停/下线（“已暂停使用，恢复时间另行通知” / “paused until further notice”）：
  // 是模型可用性而非额度耗尽，按模型不可用做有界避让，不能落进 quota_exhausted 的 24h 冷却。
  { templateId: "tpl-model-paused", category: "model_unavailable", action: "avoid", status: [400, 404], keywords: ["已暂停使用", "paused until further notice", "is paused"], confidence: 0.95, ttlMs: 30 * 60 * 1000, extract: {} },
  // 中文/英文短时限流。
  { templateId: "tpl-short-rate-limit", category: "short_rate_limit", action: "cooldown", status: [429], keywords: ["too many requests", "rate limit", "rate_limit", "请求过于频繁", "服务繁忙", "模型服务当前繁忙", "限流"], confidence: 0.9, extract: { retryAfterFrom: "auto" } },
  // 排队限流（含 qoder 文案与 operation_in_progress）。
  { templateId: "tpl-queue-throttle", category: "queue", action: "cooldown", status: [409, 429], keywords: ["queue throttle", "throttle", "isqueued", "排队", "operation_in_progress", "parallel_limit"], confidence: 0.85, extract: { retryAfterFrom: "auto" } },
  // 配额/余额耗尽。
  { templateId: "tpl-quota-exhausted", category: "quota_exhausted", action: "cooldown", status: [402, 429, 403], keywords: ["quota", "insufficient balance", "insufficient_quota", "usage limit", "余额不足", "额度耗尽", "额度不足", "credit"], confidence: 0.9, extract: { retryAfterFrom: "body" } },
  // 授权/权限失败。
  { templateId: "tpl-auth-forbidden", category: "auth_or_forbidden", action: "cooldown", status: [401, 403], keywords: ["unauthorized", "invalid api key", "invalid token", "token expired", "forbidden", "permission denied", "鉴权失败", "未授权"], confidence: 0.85, extract: {} },
  // 网络/连接层超时。
  { templateId: "tpl-transport-timeout", category: "transport", action: "cooldown", status: [0, 408, 502, 504], keywords: ["fetch failed", "econnreset", "etimedout", "socket hang up", "timeout", "timed out", "network error", "connection reset"], confidence: 0.8, extract: {} },
  // 上游服务端错误。
  { templateId: "tpl-server-error", category: "server_error", action: "cooldown", status: [500, 502, 503, 504], keywords: ["internal server error", "bad gateway", "service unavailable", "gateway timeout", "overloaded", "服务不可用"], confidence: 0.8, extract: {} },
  // 上下文超长（客户端参数问题，只观察不降权）。
  { templateId: "tpl-context-length", category: "unknown", action: "observe", status: [400], keywords: ["context length", "context_length_exceeded", "maximum context", "token limit", "too many tokens"], confidence: 0.85, extract: {} },
  // 内容安全拦截（只观察，关闭 autoban 时可避免误伤）。
  { templateId: "tpl-content-policy", category: "unknown", action: "observe", status: [400, 403], keywords: ["content policy", "content_filter", "safety", "violates", "敏感内容"], confidence: 0.8, extract: {} },
  // 模型不存在/下线（观察，不自动降权）。
  { templateId: "tpl-model-not-found", category: "unknown", action: "observe", status: [404, 410], keywords: ["model not found", "no such model", "model does not exist", "模型不存在", "model gone", "deleted"], confidence: 0.85, extract: {} },
  // 请求参数缺失/格式错误（400/422 通用）：归为 parameter_mismatch，只观察不冷却、不 fallback。
  { templateId: "tpl-invalid-parameter", category: "parameter_mismatch", action: "observe", status: [400, 422], keywords: ["invalid parameter", "invalid request", "missing parameter", "required field", "bad request", "malformed", "invalid option", "invalid value", "unsupported parameter", "unrecognized", "reasoning_effort", "参数错误", "缺少参数", "参数无效", "不支持的参数", "选项无效"], confidence: 0.7, extract: {} },
  // 请求内容不支持/不可处理（416/422 等）。
  { templateId: "tpl-content-unsupported", category: "unknown", action: "observe", status: [415, 416, 422], keywords: ["unsupported", "not supported", "unprocessable", "content type", "requested range"], confidence: 0.7, extract: {} },
  // 客户端提前断开连接（498）。
  { templateId: "tpl-client-disconnect", category: "transport", action: "observe", status: [498], keywords: ["client closed", "client disconnected", "connection closed"], confidence: 0.75, extract: {} },
  // 供应商网关层错误（527/529/540/545/548/555/563/581/585 等边缘状态码）。
  { templateId: "tpl-provider-gateway", category: "server_error", action: "cooldown", status: [527, 529, 540, 545, 548, 555, 563, 581, 585], keywords: ["upstream", "origin", "gateway", "edge", "proxy", "provider"], confidence: 0.75, extract: {} },
]);

// 从请求头和文本中忽略大小写查找模板关键词，返回第一个命中的关键词。
function findKeyword(keywords, text) {
  // 统一小写文本。
  const lowered = String(text || "").toLowerCase();
  // 按模板顺序查找首个出现的关键词。
  for (const keyword of keywords) {
    // 小写关键词做包含判断。
    if (lowered.includes(String(keyword).toLowerCase())) return keyword;
  }
  // 未命中返回空。
  return null;
}

// 模板匹配：返回首个命中的候选规则结构，未命中返回 null。
export function matchTemplate(event = {}) {
  // 规范供应商。
  const provider = event.providerCanonical || event.provider;
  // 非 2xx 才参与模板匹配（status 为 0 表示网络层错误）。
  const status = Number(event.status ?? event.statusCode) || 0;
  // 事件文本统一来源。
  const text = String(event.normalizedText ?? event.rawText ?? event.rawLine ?? "");
  // 依次遍历模板。
  for (const template of RULE_TEMPLATES) {
    // status 条件必须命中（事件 status 为 0 时只匹配包含 0 的模板）。
    if (!template.status.includes(status)) continue;
    // 查找命中的关键词。
    const keyword = findKeyword(template.keywords, text);
    // 关键词未命中跳过该模板。
    if (!keyword) continue;
    // 返回结构化候选规则。
    return {
      provider,
      category: template.category,
      action: template.action,
      signature: event.signature,
      source: "template",
      confidence: template.confidence,
      match: { status: [status], bodyContains: [keyword], bodyNotContains: [], headerContains: [] },
      extract: template.extract || {},
      reason: `template:${template.templateId}`,
    };
  }
  // 所有模板都未命中。
  return null;
}
