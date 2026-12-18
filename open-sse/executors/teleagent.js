import crypto from "node:crypto";
import { BaseExecutor } from "./base.js";
import { PROVIDERS } from "../config/providers.js";
import { proxyAwareFetch } from "../utils/proxyFetch.js";
import {
  TELEAGENT_BODY_HASH_ENCODING,
  TELEAGENT_CHAT_URL,
  TELEAGENT_DEFAULT_APP_VERSION,
  TELEAGENT_DIGEST_ENCODING,
  TELEAGENT_GATEWAY_API_KEY_ENV,
  TELEAGENT_HEADER_NAMES,
  TELEAGENT_PATH_PREFIX,
  TELEAGENT_ROUTE_TARGET,
  TELEAGENT_RUN_UNIT_TYPE,
  TELEAGENT_SIGNATURE_ENCODING,
  TELEAGENT_SIGN_DOMAIN,
  TELEAGENT_SIGN_VERSION,
  TELEAGENT_TIMEOUT_MS,
  TELEAGENT_TOKEN_REFRESH_URL,
  TELEAGENT_TS_UNIT,
  resolveTeleagentGatewayApiKey,
} from "../config/teleagentConfig.js";

// TeleAgent 聊天网关执行器。
//
// 两段 HMAC 全部在 buildHeaders() 内完成：base.js:174-201 的每个尝试都会
// 重新 buildUrl → transformRequest → buildHeaders → JSON.stringify(body) → fetch，
// 因此 nonce/ts 天然是 per-attempt，且签名读到的 body 与发送的是同一个对象。
// 签名实现是纯函数，便于单测用「反算实际字节」验证不是自证。

const AUTH_TOKEN_TYPE = "uc_auth_token_ty";
const MAX_SAFE_ERROR_LENGTH = 600;

function hmac(algorithm, key, message, encoding) {
  return crypto.createHmac(algorithm, key).update(message, "utf8").digest(encoding);
}

function digestToKey(digest, encoding) {
  if (encoding === "base64") return Buffer.from(digest, "base64");
  if (encoding === "base64url") return Buffer.from(digest, "base64url");
  return Buffer.from(digest, "hex");
}

/**
 * 判断一个值是否 TeleAgent 的 SSO JWT。
 *
 * 两种 SSO 形态：
 *   1. Web SSO（浏览器登录）：payload 有 tokenType = "uc_auth_token_ty"
 *   2. 客户端 SSO（v3.x token.json 解出）：payload 没有 tokenType 字段，
 *      但有 tenant + accountId + userId —— magpie PROTOCOL.md 用它签名聊天网关
 *
 * 门户 operationToken 也是三段 JWT，但 tokenType = "portal"；
 * 绝不能把它当聊天凭据使用（TA-REQ-003）。
 */
export function isTeleagentSsoJwt(token) {
  if (typeof token !== "string") return false;
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) return false;
  try {
    const normalized = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const payload = JSON.parse(Buffer.from(normalized, "base64").toString("utf8"));
    // Web SSO：tokenType 明确为 uc_auth_token_ty
    if (payload?.tokenType === AUTH_TOKEN_TYPE) return true;
    // tokenType 存在但不是 uc_auth_token_ty → portal 等非聊天 token
    if (payload?.tokenType) return false;
    // 客户端 SSO：没有 tokenType 但有 tenant + accountId/userId
    // （magpie 签名用的就是这种 JWT 的第三段当 HMAC key）
    return Boolean(payload?.tenant && (payload?.accountId || payload?.userId));
  } catch {
    return false;
  }
}

/**
 * 两段 HMAC 的纯函数实现。
 *
 * 第一段：key = JWT 第三段，msg = `superagent-auth-v1/{token}/{installId}/{ts}/{nonce}`
 * 第二段：key = 第一段摘要，msg =
 *   `superagent-auth-v1\n{METHOD}\n{pathname}\n{ts}\n{nonce}\n{appVersion}\n{sha256hex(bodyStr)}`
 *
 * 编码/单位来自 teleagentConfig 的 D-16 常量；真机核对后只改常量。
 */
export function signTeleagent({
  token,
  installId,
  ts,
  nonce,
  method = "POST",
  pathname,
  appVersion = TELEAGENT_DEFAULT_APP_VERSION,
  bodyStr = "",
}) {
  if (typeof token !== "string" || token.split(".").length !== 3 || !token.split(".")[2]) {
    throw teleagentError("TELEAGENT_SSO_MISSING", 401, "TeleAgent SSO JWT is missing or malformed");
  }
  if (!installId) {
    throw teleagentError("TELEAGENT_INSTALL_ID_MISSING", 400, "TeleAgent installId is missing");
  }
  if (!pathname || !pathname.startsWith(TELEAGENT_PATH_PREFIX)) {
    throw teleagentError(
      "TELEAGENT_PATH_INVALID",
      500,
      `TeleAgent upstream pathname must start with ${TELEAGENT_PATH_PREFIX} (got ${pathname || "empty"})`,
    );
  }

  const messageOne = `${TELEAGENT_SIGN_DOMAIN}/${token}/${installId}/${ts}/${nonce}`;
  const digestOne = hmac("sha256", Buffer.from(token.split(".")[2], "utf8"), messageOne, TELEAGENT_DIGEST_ENCODING);
  const bodyHash = crypto.createHash("sha256").update(bodyStr, "utf8").digest(TELEAGENT_BODY_HASH_ENCODING);
  const messageTwo = [
    TELEAGENT_SIGN_DOMAIN,
    String(method || "POST").toUpperCase(),
    pathname,
    String(ts),
    String(nonce),
    String(appVersion || TELEAGENT_DEFAULT_APP_VERSION),
    bodyHash,
  ].join("\n");
  // 第二段 key：magpie sign.mjs 直接用 k1（hex 字符串）当 HMAC key，
  // 不是 digestToKey 转成 Buffer——两种 key 算法结果完全不同！
  const signature = hmac("sha256", digestOne, messageTwo, TELEAGENT_SIGNATURE_ENCODING);
  return { signature, digestOne, bodyHash, messageTwo };
}

function teleagentError(code, status, message) {
  const error = new Error(message);
  error.code = code;
  error.teleagentCode = code;
  error.status = status;
  return error;
}

function upstreamCode(payload) {
  const raw = payload?.code ?? payload?.error?.code ?? payload?.errorCode;
  const numeric = Number(raw);
  return Number.isFinite(numeric) ? numeric : null;
}

function upstreamMessage(payload, fallback) {
  const text = payload?.message || payload?.msg || payload?.error?.message || payload?.error || fallback || "";
  return String(text).replace(/[\r\n]+/g, " ").slice(0, MAX_SAFE_ERROR_LENGTH);
}

function jsonErrorResponse(status, message, code, type = "upstream_error") {
  return new Response(JSON.stringify({ error: { message, type, code } }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

export class TeleagentExecutor extends BaseExecutor {
  constructor() {
    super("teleagent", PROVIDERS.teleagent);
    this.noAuth = false;
  }

  buildUrl() {
    const url = TELEAGENT_CHAT_URL;
    let pathname = "";
    try {
      pathname = new URL(url).pathname;
    } catch {
      throw teleagentError("TELEAGENT_URL_INVALID", 500, `TeleAgent upstream URL is invalid: ${url}`);
    }
    if (!pathname.startsWith(TELEAGENT_PATH_PREFIX)) {
      throw teleagentError(
        "TELEAGENT_PATH_INVALID",
        500,
        `TeleAgent upstream pathname must start with ${TELEAGENT_PATH_PREFIX} (got ${pathname}); url=${url}`,
      );
    }
    return url;
  }

  transformRequest(model, body) {
    // 只做原样返回：任何随机字段/时间戳都会让「签名 body」与「发送 body」不同。
    return body;
  }

  buildHeaders(credentials, stream = true, url = TELEAGENT_CHAT_URL, model, body) {
    // gateway apiKey 变为可选：SSO JWT (X-Token) 是聊天网关主鉴权，
    // Authorization: Bearer <apiKey> 仅用于让上游识别"官方客户端形态"。
    // 缺失时跳过该头请求仍可发出（上游会把它当作未识别客户端处理）。
    const apiKey = resolveTeleagentGatewayApiKey(process.env, credentials);

    const token = credentials?.accessToken;
    if (!isTeleagentSsoJwt(token)) {
      throw teleagentError(
        "TELEAGENT_SSO_MISSING",
        401,
        "TeleAgent connection has no valid SSO JWT (chat login). The portal operationToken is not a chat credential.",
      );
    }

    const psd = credentials?.providerSpecificData || {};
    if (!psd.deviceId) {
      throw teleagentError("TELEAGENT_DEVICE_ID_MISSING", 400, "TeleAgent connection is missing deviceId");
    }
    if (!psd.installId) {
      throw teleagentError("TELEAGENT_INSTALL_ID_MISSING", 400, "TeleAgent connection is missing installId");
    }

    const appVersion = psd.appVersion || TELEAGENT_DEFAULT_APP_VERSION;
    const now = Date.now();
    const ts = TELEAGENT_TS_UNIT === "milliseconds" ? now : Math.floor(now / 1000);
    const nonce = crypto.randomUUID();
    const pathname = new URL(url).pathname;
    const bodyStr = JSON.stringify(body);
    const { signature } = signTeleagent({
      token,
      installId: psd.installId,
      ts,
      nonce,
      method: "POST",
      pathname,
      appVersion,
      bodyStr,
    });

    // 基础 headers（任何情况下都必需）
    const headers = {
      [TELEAGENT_HEADER_NAMES.contentType]: "application/json",
      [TELEAGENT_HEADER_NAMES.accept]: stream ? "text/event-stream" : "application/json",
      [TELEAGENT_HEADER_NAMES.token]: token,
      [TELEAGENT_HEADER_NAMES.appVersion]: appVersion,
      [TELEAGENT_HEADER_NAMES.routeTarget]: TELEAGENT_ROUTE_TARGET,
      [TELEAGENT_HEADER_NAMES.deviceId]: psd.deviceId,
      [TELEAGENT_HEADER_NAMES.installId]: psd.installId,
      [TELEAGENT_HEADER_NAMES.timestamp]: String(ts),
      [TELEAGENT_HEADER_NAMES.nonce]: nonce,
      [TELEAGENT_HEADER_NAMES.signature]: signature,
      [TELEAGENT_HEADER_NAMES.signVersion]: TELEAGENT_SIGN_VERSION,
      [TELEAGENT_HEADER_NAMES.runUnitType]: TELEAGENT_RUN_UNIT_TYPE,
    };
    // apiKey 可选：存在时才加 Authorization 头
    if (apiKey) {
      headers[TELEAGENT_HEADER_NAMES.authorization] = `Bearer ${apiKey}`;
    }
    return headers;
  }

  async execute(args) {
    try {
      return await super.execute(args);
    } catch (error) {
      // 凭据/配置类错误直接给出可行动状态，而不是被上层统一吞成 502。
      if (error?.teleagentCode) {
        return {
          response: jsonErrorResponse(
            error.status || 500,
            error.message,
            error.teleagentCode,
            error.status === 401 ? "authentication_error" : "configuration_error",
          ),
          url: TELEAGENT_CHAT_URL,
          headers: {},
          transformedBody: args?.body || {},
        };
      }
      throw error;
    }
  }

  /**
   * 聊天 JWT 续期：X-Token 必须是 SSO JWT，绝不复用门户 operationToken。
   *
   * token-refresh 端点归聊天网关 /superCowork/sapi 管辖，与 chat/completions
   * 同属一个鉴权域——所以它也需要完整的网关 apiKey + device/installId + 两段
   * HMAC 签名，缺任何一个都会被网关直接 401。
   *
   * 只返回新 accessToken/expiresIn；operationToken 保持不变（TA-REQ-003）。
   */
  async refreshCredentials(credentials, log, proxyOptions = null) {
    // SSO JWT 缺失直接返回 invalid_grant：上层会标记 needs-reauth。
    const token = credentials?.accessToken;
    if (!isTeleagentSsoJwt(token)) {
      return { error: "invalid_grant", status: 401, message: "TeleAgent SSO JWT missing; re-authorization required" };
    }
    const psd = credentials?.providerSpecificData || {};

    // gateway apiKey 变为可选（与 buildHeaders 对齐）：缺失时跳过 Authorization 头。
    const apiKey = resolveTeleagentGatewayApiKey(process.env, credentials);
    if (!psd.deviceId || !psd.installId) {
      return {
        error: "configuration_error",
        status: 400,
        message: "TeleAgent connection 缺少 deviceId / installId，无法调 token-refresh。",
      };
    }

    const appVersion = psd.appVersion || TELEAGENT_DEFAULT_APP_VERSION;
    const ts = TELEAGENT_TS_UNIT === "milliseconds" ? Date.now() : Math.floor(Date.now() / 1000);
    const nonce = crypto.randomUUID();
    // token-refresh 端点的 body 是空 JSON 对象（参考实现）。
    const body = {};
    const bodyStr = JSON.stringify(body);
    const pathname = new URL(TELEAGENT_TOKEN_REFRESH_URL).pathname;
    const { signature } = signTeleagent({
      token,
      installId: psd.installId,
      ts,
      nonce,
      method: "POST",
      pathname,
      appVersion,
      bodyStr,
    });

    let response;
    try {
      response = await proxyAwareFetch(
        TELEAGENT_TOKEN_REFRESH_URL,
        {
          method: "POST",
          headers: Object.fromEntries([
            [TELEAGENT_HEADER_NAMES.contentType, "application/json"],
            [TELEAGENT_HEADER_NAMES.accept, "application/json"],
            // apiKey 可选：缺失时跳过 Authorization
            ...(apiKey ? [[TELEAGENT_HEADER_NAMES.authorization, `Bearer ${apiKey}`]] : []),
            [TELEAGENT_HEADER_NAMES.token, token],
            [TELEAGENT_HEADER_NAMES.appVersion, appVersion],
            [TELEAGENT_HEADER_NAMES.routeTarget, TELEAGENT_ROUTE_TARGET],
            [TELEAGENT_HEADER_NAMES.deviceId, psd.deviceId],
            [TELEAGENT_HEADER_NAMES.installId, psd.installId],
            [TELEAGENT_HEADER_NAMES.timestamp, String(ts)],
            [TELEAGENT_HEADER_NAMES.nonce, nonce],
            [TELEAGENT_HEADER_NAMES.signature, signature],
            [TELEAGENT_HEADER_NAMES.signVersion, TELEAGENT_SIGN_VERSION],
            [TELEAGENT_HEADER_NAMES.runUnitType, TELEAGENT_RUN_UNIT_TYPE],
            ["X-OS-Type", process.platform],
            ["User-Agent", "super-agent/1.0"],
          ]),
          body: bodyStr,
          signal: AbortSignal.timeout(TELEAGENT_TIMEOUT_MS),
        },
        proxyOptions,
      );
    } catch (error) {
      log?.warn?.("TOKEN", `teleagent refresh network error: ${error?.message || error}`);
      return { error: "refresh_failed", status: 0, message: error?.message || "network error" };
    }

    const text = await response.text().catch(() => "");
    let payload = null;
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
    const code = upstreamCode(payload);
    const data = payload?.data || payload || {};
    const nextToken = data.accessToken || data.access_token || data.token || "";

    if (!response.ok || !nextToken) {
      const unrecoverable = response.status === 401 || (code !== null && code >= 40112 && code <= 40116);
      log?.warn?.("TOKEN", `teleagent refresh failed: HTTP ${response.status}${code !== null ? ` code=${code}` : ""}`);
      return {
        error: unrecoverable ? "invalid_grant" : "refresh_failed",
        status: response.status,
        code,
        message: upstreamMessage(payload, `HTTP ${response.status}`),
      };
    }

    return {
      accessToken: String(nextToken),
      expiresIn: Number(data.expiresIn) || undefined,
      expiresAt: data.absoluteExpiresAt || data.expiresAt || undefined,
    };
  }

  parseError(response, bodyText) {
    let payload = null;
    try {
      payload = JSON.parse(bodyText);
    } catch {
      payload = null;
    }
    const status = response?.status || 502;
    const code = upstreamCode(payload);
    const rawMessage = upstreamMessage(payload, `HTTP ${status}`);

    if (status === 401 && code === 40104) {
      return {
        status: 401,
        message: `TeleAgent 客户端版本或签名协议已变更（appVersion 不匹配）。请更新 10Router 或改用默认版本后重试。上游原文：${rawMessage}`,
        code: "protocol_mismatch",
        teleagentCode: code,
      };
    }
    if (status === 401) {
      return {
        status: 401,
        message: `TeleAgent 登录已过期（SSO JWT 无效）。已停止自动重试，请点「重新授权」；门户签到凭据不受影响。上游原文：${rawMessage}`,
        code: "invalid_api_key",
        teleagentCode: code,
      };
    }
    if (code === 40109 || code === 40110) {
      return {
        status: 403,
        message:
          code === 40109
            ? "该账号已被 TeleAgent 封禁，无法继续使用。请到天翼 AI 官方渠道申诉；10Router 已停止自动重试和签到。"
            : "该账号已被 TeleAgent 停用，无法继续使用。请到天翼 AI 官方渠道申诉。",
        code: "account_restricted",
        teleagentCode: code,
      };
    }
    if (code === 40105) {
      return {
        status: 403,
        message: "请求被 TeleAgent 风控拦截（疑似自动化）。已暂停该渠道，请勿高频重试。",
        code: "account_restricted",
        teleagentCode: code,
      };
    }
    if (status === 402 || code === 4029 || /积分不足|余额不足|insufficient.*(quota|credit|balance)/i.test(rawMessage)) {
      return {
        status: 402,
        message: `TeleAgent 积分不足。签到可领取每日积分；余额恢复后会自动重试。上游原文：${rawMessage}`,
        code: "payment_required",
        teleagentCode: code,
      };
    }
    if (status === 403) {
      return {
        status: 403,
        message: `该账号无权调用该模型或该操作被上游拒绝（403）。请在 TeleAgent 客户端确认套餐权限。上游原文：${rawMessage}`,
        code: "model_not_allowed",
        teleagentCode: code,
      };
    }
    if (status === 404 || (status === 400 && /model/i.test(rawMessage))) {
      return {
        status: 403,
        message: `该账号无权调用该模型（上游返回 ${status}）。请换一个模型或确认套餐权限。上游原文：${rawMessage}`,
        code: "model_not_allowed",
        teleagentCode: code,
      };
    }
    return { status, message: rawMessage, code: code === null ? undefined : String(code), teleagentCode: code };
  }
}

export const __test__ = {
  AUTH_TOKEN_TYPE,
  digestToKey,
  hmac,
  isTeleagentSsoJwt,
  signTeleagent,
  teleagentError,
};

export default TeleagentExecutor;
