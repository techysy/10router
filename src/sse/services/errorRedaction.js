// 上游错误响应统一脱敏。
//
// 上游把 `operationToken=...`、JWT、Cookie、apiKey、Authorization 原样写进
// error.message，再被 10Router 回给前端。这里在宿主层统一出口做一次掩码，
// 各路由不再各写一套。
//
// 只处理「错误」响应：JSON 仅在 status >= 400 时脱敏；SSE 只改 error 事件，
// 正常模型输出原样透传，避免误伤正文。

const SECRET_KEYS = new Set([
  "authorization",
  "cookie",
  "set-cookie",
  "jwt",
  "secret",
  "password",
  "credential",
  "credentials",
  "session",
  "sessionid",
  "session_id",
]);

function isSecretKey(key) {
  const normalized = String(key || "").toLowerCase();
  if (!normalized) return false;
  if (SECRET_KEYS.has(normalized)) return true;
  // accessToken / refreshToken / ssoToken / portalToken / operationToken /
  // operToken / x-token 等；`token_type`、`max_tokens` 不会命中。
  if (normalized.endsWith("token")) return true;
  return normalized === "api_key" || normalized === "apikey" || normalized === "api-key";
}

const SECRET_PAIR_RE = /\b(operationToken|operToken|accessToken|refreshToken|idToken|ssoToken|x-token|token|jwt|cookie|api[_-]?key|apikey|authorization)\b(\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s,;&)}\]]+)/gi;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}\b/g;

/** 掩码一段文本里的凭据形态（用于错误消息、纯文本错误体）。 */
export function redactSecrets(text) {
  if (typeof text !== "string" || !text) return text;
  return text
    .replace(SECRET_PAIR_RE, (_match, name, separator) => `${name}${separator}***`)
    .replace(BEARER_RE, "Bearer ***")
    .replace(JWT_RE, "***");
}

/** 递归脱敏错误体：敏感 key 直接置 ***，字符串值再走一遍文本掩码。 */
export function redactErrorValue(value, depth = 0) {
  if (depth > 12) return value;
  if (typeof value === "string") return redactSecrets(value);
  if (Array.isArray(value)) return value.map((item) => redactErrorValue(item, depth + 1));
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = isSecretKey(key) ? "***" : redactErrorValue(item, depth + 1);
    }
    return out;
  }
  return value;
}

function isErrorEvent(data) {
  if (!data || typeof data !== "object") return false;
  return Boolean(data.error) || data.type === "error" || data.type === "response.failed";
}

function redactSseLine(line) {
  if (!line.startsWith("data:")) return line;
  const payload = line.slice(5).trim();
  if (!payload || payload === "[DONE]") return line;
  try {
    const data = JSON.parse(payload);
    if (isErrorEvent(data)) return `data: ${JSON.stringify(redactErrorValue(data))}`;
  } catch {
    // 非 JSON 的 data 行不是结构化错误，保持原样。
  }
  return line;
}

function redactedHeaders(headers) {
  const next = new Headers(headers);
  // 重新编码后长度会变，带着旧值会让客户端截断或报错。
  next.delete("content-length");
  next.delete("content-encoding");
  return next;
}

function redactSseBody(body) {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";
  return body.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop();
      for (const line of lines) controller.enqueue(encoder.encode(`${redactSseLine(line)}\n`));
    },
    flush(controller) {
      buffer += decoder.decode();
      if (buffer) controller.enqueue(encoder.encode(redactSseLine(buffer)));
    },
  }));
}

function redactJsonBody(body) {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";
  return body.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true });
    },
    flush(controller) {
      buffer += decoder.decode();
      let output = buffer;
      try {
        output = JSON.stringify(redactErrorValue(JSON.parse(buffer)));
      } catch {
        output = redactSecrets(buffer);
      }
      controller.enqueue(encoder.encode(output));
    },
  }));
}

/**
 * 统一出口：包装回给前端的 Response，错误体里的凭据一律掩码。
 * 成功 JSON / 二进制响应原样返回，不改变流式行为。
 */
export function redactUpstreamErrorResponse(response) {
  if (!response || typeof response !== "object" || !response.body) return response;
  const contentType = String(response.headers?.get?.("content-type") || "").toLowerCase();
  if (contentType.includes("text/event-stream")) {
    return new Response(redactSseBody(response.body), {
      status: response.status,
      statusText: response.statusText,
      headers: redactedHeaders(response.headers),
    });
  }
  if (response.status >= 400 && contentType.includes("json")) {
    return new Response(redactJsonBody(response.body), {
      status: response.status,
      statusText: response.statusText,
      headers: redactedHeaders(response.headers),
    });
  }
  return response;
}

/** 给各模态 handler 套同一层脱敏，避免每个路由各写一套。 */
export function withErrorRedaction(handler) {
  return async (...args) => redactUpstreamErrorResponse(await handler(...args));
}
