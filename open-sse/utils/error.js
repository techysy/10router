import { ERROR_TYPES, DEFAULT_ERROR_MESSAGES } from "../config/errorConfig.js";
import { withRealnameHint, withAccessPolicyHint, withInsufficientBalanceHint, withAccountBlockHint, isInsufficientBalanceText } from "../services/accountFallback.js";

/**
 * Build OpenAI-compatible error response body
 * @param {number} statusCode - HTTP status code
 * @param {string} message - Error message
 * @returns {object} Error response object
 */
export function buildErrorBody(statusCode, message) {
  const errorInfo = ERROR_TYPES[statusCode] || 
    (statusCode >= 500 
      ? { type: "server_error", code: "internal_server_error" }
      : { type: "invalid_request_error", code: "" });

  return {
    type: "error",
    error: {
      message: message || DEFAULT_ERROR_MESSAGES[statusCode] || "An error occurred",
      type: errorInfo.type,
      code: errorInfo.code
    }
  };
}

/**
 * Create error Response object (for non-streaming)
 * @param {number} statusCode - HTTP status code
 * @param {string} message - Error message
 * @returns {Response} HTTP Response object
 */
export function errorResponse(statusCode, message, extraHeaders = null) {
  return new Response(JSON.stringify(buildErrorBody(statusCode, message)), {
    status: statusCode,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
      ...extraHeaders
    }
  });
}

/**
 * Write error to SSE stream (for streaming)
 * @param {WritableStreamDefaultWriter} writer - Stream writer
 * @param {number} statusCode - HTTP status code
 * @param {string} message - Error message
 */
export async function writeStreamError(writer, statusCode, message) {
  const errorBody = buildErrorBody(statusCode, message);
  const encoder = new TextEncoder();
  await writer.write(encoder.encode(`data: ${JSON.stringify(errorBody)}\n\n`));
}

/**
 * Parse upstream provider error response
 * @param {Response} response - Fetch response from provider
 * @param {object} [executor] - Optional executor with parseError() override for provider-specific parsing
 * @returns {Promise<{statusCode: number, message: string, resetsAtMs?: number}>}
 */

// Google surfaces (Gemini Code Assist / Antigravity cloudcode-pa) answer a flagged
// account with 403 VALIDATION_REQUIRED and bury the only actionable part — a one-click
// "Verify your account" URL — inside the error JSON (BaseExecutor.parseError passes the
// raw body through verbatim). Surface the URL instead of the JSON wall.
const VALIDATION_REASON_MARKER = "VALIDATION_REQUIRED";
const VALIDATION_URL_RE = /"validation_url"\s*:\s*"([^"]+)"/;

export function buildAccountValidationMessage(bodyText) {
  if (!bodyText || !bodyText.includes(VALIDATION_REASON_MARKER)) return null;
  const match = VALIDATION_URL_RE.exec(bodyText);
  if (!match) return null;
  let url = match[1];
  try {
    url = JSON.parse(`"${url}"`); // unescape \/ and friends from the JSON encoding
  } catch { /* keep the raw capture — still a usable URL */ }
  // Place the actionable URL upfront so even if the error text is sliced/truncated,
  // the verification link remains intact and reachable.
  return (
    `Google requires account verification (VALIDATION_REQUIRED): ${url} `
    + "(Complete 'Verify your account' in a browser signed in to the affected account, or check 18+ age verification at https://myaccount.google.com/age-verification)"
  );
}

/**
 * BaseExecutor.parseError (and several overrides) hand the raw response body
 * back as the "message" — for OpenAI-compatible gateways that is a JSON wall
 * the user cannot act on (live case: Oxion 503 `service_upgrading`, whose
 * dashboard showed `[503]: {"error":{"code":...,"message":"Our service is
 * being upgraded…"}}` verbatim). When the text parses as JSON and carries a
 * human message inside, unwrap just that message; anything else (non-JSON,
 * JSON without a message field) returns null and keeps the raw text.
 *
 * Numeric business codes are preserved as a `[code]` prefix: ERROR_RULES text
 * rules match on the message substring, and the raw wall used to carry them
 * (CodeBuddy `{"code":11133,…}` being the load-bearing case — losing the code
 * would silently change that account's cooldown behavior). String codes like
 * `service_upgrading` are machine enums no rule matches on, so they do not
 * pollute the friendly text. Exported for unit tests.
 */
export function unwrapJsonErrorMessage(bodyText) {
  if (!bodyText || typeof bodyText !== "string") return null;
  const trimmed = bodyText.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
  let json;
  try {
    json = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!json || typeof json !== "object") return null;
  const human = json.error?.message ?? json.message ?? json.msg
    ?? (typeof json.error === "string" ? json.error : null);
  if (typeof human !== "string" || !human.trim()) return null;
  const code = json.code ?? json.error?.code;
  if (typeof code === "number" || (typeof code === "string" && /^\d+$/.test(code))) {
    return human.toLowerCase().includes(String(code)) ? human : `[${code}] ${human}`;
  }
  return human;
}

// 地区重定向检测（issue #101）：部分供应商端点按网络地区重定向
// （agent.minimax.io 在 CN 网络 307 → CN 域名家族）。fetch 自动跟随重定向，
// 把 host 绑定的签名头/与地区不匹配的 token 重放到重定向后的站点上——
// 失败表现与「token 过期」一模一样，但重登录永远无效。识别 host 变化，
// 把真正的原因说出来，而不是甩锅给 token。
export function geoRedirectNote(requestedUrl, response) {
  try {
    if (!response || !response.url) return null;
    const from = new URL(requestedUrl).host;
    const to = new URL(response.url).host;
    if (from === to) return null;
    if (response.status && response.status < 400) return null; // 跟随后仍成功的重定向链不算
    return `上游端点 ${from} 在当前网络被重定向到 ${to}（地区限制），鉴权因此在错误的站点上失败——请为本连接配置代理后重试（与 token 是否有效无关）。`;
  } catch {
    return null;
  }
}

export async function parseUpstreamError(response, executor = null, requestedUrl = null) {
  // Geo 短路（issue #101）：先于任何「token 失效」类消息，也先于调用方的
  // 401 自动刷新——网络问题不该轮换 token。
  const geo = requestedUrl ? geoRedirectNote(requestedUrl, response) : null;
  if (geo) return { statusCode: response.status, message: geo };
  let bodyText = "";
  try {
    bodyText = await response.text();
  } catch {
    bodyText = "";
  }

  const validationMessage = buildAccountValidationMessage(bodyText);

  // Let executor-specific parser extract provider-specific fields (e.g. codex resetsAtMs)
  if (executor && typeof executor.parseError === "function") {
    try {
      const parsed = executor.parseError(response, bodyText);
      if (parsed && typeof parsed === "object") {
        const msg = validationMessage
          || unwrapJsonErrorMessage(parsed.message)
          || parsed.message
          || DEFAULT_ERROR_MESSAGES[response.status]
          || `Upstream error: ${response.status}`;
        return {
          statusCode: parsed.status || response.status,
          message: msg,
          resetsAtMs: parsed.resetsAtMs,
          // #147：Google 伪 429 标记穿透给 chat 层（渠道暂停、禁止换号）
          unattributed429: parsed.unattributed429,
        };
      }
    } catch { /* fall through to default parsing */ }
  }

  if (validationMessage) {
    return { statusCode: response.status, message: validationMessage };
  }

  let message = "";
  try {
    const json = JSON.parse(bodyText);
    // CodeBuddy / Tencent 11133 or model provider errors often carry human-friendly tips in displayTips / displayMsg
    if (json?.code === 11133 || json?.displayTips || json?.displayMsg) {
      const tip = json.displayTips?.zh || json.displayTips?.en || json.displayTips?.["zh-hant"];
      const msg = json.displayMsg?.zh || json.displayMsg?.en || json.displayMsg?.["zh-hant"] || json.msg || json.message;
      if (tip) {
        message = `${msg ? `${msg}：` : ""}${tip}`;
      } else if (msg) {
        message = msg;
      }
    }
    if (!message) {
      message = json.error?.message || json.message || json.msg || json.error || bodyText;
    }
    // Preserve a numeric business code (e.g. CodeBuddy 11140) as a "[code] "
    // prefix, same contract as unwrapJsonErrorMessage: ERROR_RULES text rules
    // match on the message substring, and 403 [11140] "request illegal" is
    // told apart from 11128 "request illegal" only by that code. Without it
    // the account-level block lost its code and fell into the 11128 channel rule.
    const code = json?.code ?? json?.error?.code;
    if (
      (typeof code === "number" || (typeof code === "string" && /^\d+$/.test(code)))
      && typeof message === "string"
      && !message.includes(String(code))
    ) {
      message = `[${code}] ${message}`;
    }
  } catch {
    message = bodyText;
  }

  const messageStr = typeof message === "string" ? message : JSON.stringify(message);
  const finalMessage = messageStr || DEFAULT_ERROR_MESSAGES[response.status] || `Upstream error: ${response.status}`;

  return { statusCode: response.status, message: finalMessage };
}

/**
 * Create error result for chatCore handler
 * @param {number} statusCode - HTTP status code
 * @param {string} message - Error message
 * @param {number} [resetsAtMs] - Optional precise cooldown expiry (ms epoch) for provider-specific quota errors
 * @param {object} [flags] - Extra classification flags threaded to the fallback
 *   layer; today `{ unattributed429?: boolean }` (#147 Google 伪 429 → 渠道暂停)。
 * @returns {{ success: false, status: number, error: string, response: Response, resetsAtMs?: number }}
 */
export function createErrorResult(statusCode, message, resetsAtMs, extraHeaders = null, flags = null) {
  return {
    success: false,
    status: statusCode,
    error: message,
    resetsAtMs,
    ...(flags?.unattributed429 ? { unattributed429: true } : {}),
    // #176: upstream never answered at all (transport exception from
    // executor.execute — connect timeout / fetch failed / proxy dead). Distinct
    // from a REAL 502 body, which went through parseUpstreamError and carries no
    // flag; the combo transport breaker counts only this kind.
    ...(flags?.transport ? { transport: true } : {}),
    response: errorResponse(statusCode, message, extraHeaders)
  };
}

// #176: stamp a finished Response as "this seat died at the TRANSPORT layer".
// A Symbol because the seat loop is the only reader: a plain property would
// ride JSON clones and leak into client-visible shapes. Set by the account
// loop in src/sse/handlers/chat.js, read by the combo seat loop in
// open-sse/services/combo.js (the transport breaker).
export const TRANSPORT_FAULT = Symbol.for("10router:transport-fault");

export function markTransportFault(response, isFault = true) {
  if (!response || typeof response !== "object" || !isFault) return response;
  try {
    Object.defineProperty(response, TRANSPORT_FAULT, { value: true, configurable: true, enumerable: false });
  } catch { /* frozen response — the breaker simply won't count it */ }
  return response;
}

export function isTransportFault(response) {
  return response?.[TRANSPORT_FAULT] === true;
}

/**
 * Create unavailable response when all accounts are rate limited
 * @param {number} statusCode - Original error status code
 * @param {string} message - Error message (without retry info)
 * @param {string} retryAfter - ISO timestamp when earliest account becomes available
 * @param {string} retryAfterHuman - Human-readable retry info e.g. "reset after 30s"
 * @returns {Response}
 */
export function unavailableResponse(statusCode, message, retryAfter, retryAfterHuman, extraHeaders = null) {
  const retryAfterSec = Math.max(Math.ceil((new Date(retryAfter).getTime() - Date.now()) / 1000), 1);
  // For permanent issues like insufficient balance (402), do not append misleading
  // countdown. Routed through the shared predicate so every balance shape the
  // gateway knows about (incl. TokenRouter's credit-limit / gift-balance wording)
  // hides the countdown — an inline copy here would drift from it again.
  const isBalanceIssue = statusCode === 402 || isInsufficientBalanceText(message);
  const msg = (isBalanceIssue || !retryAfterHuman) ? message : `${message} (${retryAfterHuman})`;
  return new Response(
    JSON.stringify({
      type: "error",
      error: {
        type: statusCode >= 500 ? "api_error" : "invalid_request_error",
        message: msg,
      },
    }),
    {
      status: statusCode,
      headers: {
        ...extraHeaders,
        "Content-Type": "application/json",
        // Intentionally mis-cased to prevent duplicate headers: the gateway's
        // own cooldown must win over any forwarded upstream retry-after.
        ...(!isBalanceIssue ? { "retry-after": String(retryAfterSec) } : {})
      }
    }
  );
}

/**
 * Format provider error with context
 * @param {Error} error - Original error
 * @param {string} provider - Provider name
 * @param {string} model - Model name
 * @param {number|string} statusCode - HTTP status code or error code
 * @returns {string} Formatted error message
 */
export function formatProviderError(error, provider, model, statusCode) {
  const code = statusCode || error.code || "FETCH_FAILED";
  const message = error.message || "Unknown error";
  // Expose low-level cause (e.g. UND_ERR_SOCKET, ECONNRESET, ETIMEDOUT) for diagnosing fetch failures
  const causeCode = error.cause?.code;
  const causeMsg = error.cause?.message;
  const causeStr = causeCode || causeMsg ? ` (cause: ${[causeCode, causeMsg].filter(Boolean).join(": ")})` : "";
  const base = `[${code}]: ${message}${causeStr}`;
  // An upstream real-name (实名) gate is a CONFIGURATION state, not a quota or a
  // fault: the raw English JSON names no action the user can take, and 403's
  // OpenAI-compatible type ("insufficient_quota") actively misleads them into
  // topping up. Appending the go-and-do-this explanation here covers every core
  // (chat / embeddings / image / video / systemone) at once — they all build
  // their client-facing string through this function. Non-matching messages
  // pass through byte-for-byte.
  const withHint = withRealnameHint(base, provider);
  const withPolicy = withInsufficientBalanceHint(withAccessPolicyHint(withHint), provider);
  // 403 [11140] 账号级风控：提示这是单账号被标记（停用该连接即可），不是额度、
  // 不是 token 过期。只在状态码 403 且消息带 11140 码时追加。
  return withAccountBlockHint(withPolicy, statusCode);
}
