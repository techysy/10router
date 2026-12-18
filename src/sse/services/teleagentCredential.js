// TeleAgent 凭据读取的唯一入口。
//
// 两种 token 必须分开（TA-REQ-003）：
//   - SSO JWT：聊天网关 X-Token，落在连接顶层 accessToken；
//   - 门户 operationToken：只用于签到/积分，落在 psd.portalToken。
// 历史连接把 operationToken 存在 accessToken / apiKey 里，读取时仍需兼容，但
// 绝不能把门户 token 当成可用聊天凭据返回（迁移 015 负责清理这类旧行）。
//
// 签到、校验、执行器共用本模块，禁止再各写一套 Cookie 字符串解析。

import { isTeleagentSsoJwt } from "open-sse/executors/teleagent.js";

function unquote(value) {
  const text = String(value || "").trim();
  return /^".*"$/.test(text) ? text.slice(1, -1) : text;
}

export function decodeTeleagentJwtPayload(token) {
  const payload = String(token || "").split(".")[1];
  if (!payload) return null;
  try {
    const normalized = payload.replace(/-/g, "+").replace(/_/g, "/");
    return JSON.parse(Buffer.from(normalized, "base64").toString("utf8"));
  } catch {
    return null;
  }
}

function parseCookieJar(raw) {
  const jar = {};
  const text = String(raw || "").replace(/^cookie:\s*/i, "").trim();
  if (!/(?:^|[;\s])(operationToken|operToken|userId|x-token|accessToken)\s*=/i.test(text)) {
    return jar;
  }
  for (const chunk of text.split(/[;\n]/)) {
    const idx = chunk.indexOf("=");
    if (idx <= 0) continue;
    const name = chunk.slice(0, idx).trim();
    const value = unquote(chunk.slice(idx + 1));
    if (name && value) jar[name] = value;
  }
  return jar;
}

function userIdFromToken(token) {
  const claims = decodeTeleagentJwtPayload(token) || {};
  const userInfo = claims.userInfo || claims.user || {};
  return String(
    claims.userId
    || claims.accountId
    || claims.uid
    || userInfo.userId
    || userInfo.accountId
    || "",
  );
}

/** 发给门户的 Cookie 只带参考实现里的两个键；userId 走独立请求头。 */
export function buildTeleagentRequestCookie({ portalToken, operToken }) {
  const parts = [];
  if (operToken) parts.push(`operToken=${operToken}`);
  if (portalToken) parts.push(`operationToken=${portalToken}`);
  return parts.join("; ");
}

/** 落库兼容串（签到/导出/旧 UI 依赖）；只写不读，读取以结构化字段为准。 */
export function buildTeleagentCredentialCookie({ portalToken, operToken, portalUserId }) {
  if (!portalToken) return "";
  const parts = [`operationToken=${portalToken}`];
  if (operToken) parts.push(`operToken=${operToken}`);
  if (portalUserId) parts.push(`userId=${portalUserId}`);
  return parts.join("; ");
}

/**
 * 解析粘贴的凭据（完整 Cookie 头 / 裸 token / Cookie-Editor JSON 对象）。
 * 返回结构里 `operationToken` 是历史兼容别名，等于 portalToken。
 */
export function parseTeleagentCredential(input) {
  const raw = typeof input === "string" ? input.trim() : "";
  if (!raw) {
    return {
      ssoToken: "",
      portalToken: "",
      operToken: "",
      portalUserId: "",
      cookieHeader: "",
      operationToken: "",
      userId: "",
    };
  }

  let jar = parseCookieJar(raw);
  if (!Object.keys(jar).length && /^[[{]/.test(raw)) {
    try {
      const parsed = JSON.parse(raw);
      const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed.cookies) ? parsed.cookies : [];
      jar = Object.fromEntries(
        list
          .filter((c) => c && c.name && c.value !== undefined)
          .map((c) => [String(c.name), String(c.value)]),
      );
    } catch {
      jar = {};
    }
  }

  const cookieAccess = jar.accessToken || jar["x-token"] || "";
  const cookieOperation = jar.operationToken || "";
  const bare = raw.replace(/^bearer\s+/i, "").trim();

  let ssoToken = "";
  let portalToken = "";
  if (isTeleagentSsoJwt(cookieAccess)) ssoToken = cookieAccess;
  if (cookieOperation) portalToken = cookieOperation;
  if (!Object.keys(jar).length) {
    if (isTeleagentSsoJwt(bare)) ssoToken = bare;
    else portalToken = bare;
  }
  if (isTeleagentSsoJwt(portalToken)) {
    // Cookie 里把 SSO 写进 operationToken 的旧导出：按真实类型归位。
    ssoToken = ssoToken || portalToken;
    portalToken = "";
  }

  const portalUserId = String(
    jar.userId
    || userIdFromToken(portalToken)
    || userIdFromToken(ssoToken)
    || "",
  );

  return {
    ssoToken,
    portalToken,
    operToken: jar.operToken || "",
    portalUserId,
    cookieHeader: buildTeleagentRequestCookie({ portalToken, operToken: jar.operToken || "" }),
    // 历史兼容字段（旧签到测试/调用方）；新代码只用 portalToken。
    operationToken: portalToken,
    userId: portalUserId,
  };
}

/**
 * 从连接读取归一化凭据。
 * 优先级：结构化 psd 字段 > 旧 apiKey/accessToken 兼容解析。
 */
export function readTeleagentCredential(connection) {
  const psd = connection?.providerSpecificData || {};
  const legacy = parseTeleagentCredential(connection?.apiKey || "");
  const accessToken = typeof connection?.accessToken === "string" ? connection.accessToken : "";
  const accessTokenIsSso = isTeleagentSsoJwt(accessToken);

  const ssoToken = accessTokenIsSso ? accessToken : legacy.ssoToken || "";
  const portalToken = psd.portalToken || legacy.portalToken || "";
  const operToken = psd.operToken || legacy.operToken || "";
  const portalUserId = String(psd.portalUserId || legacy.portalUserId || "");

  return {
    ssoToken,
    portalToken,
    operToken,
    portalUserId,
    hasSso: Boolean(ssoToken),
    hasPortal: Boolean(portalToken),
    // accessToken 存在但不是 SSO：迁移 015 之前的「门户当聊天 JWT」旧行。
    legacyPortalAsChat: Boolean(accessToken) && !accessTokenIsSso,
    cookieHeader: buildTeleagentRequestCookie({ portalToken, operToken }),
  };
}

export function maskTeleagentUserId(userId) {
  const value = String(userId || "");
  if (value.length >= 7) return `${value.slice(0, 3)}****${value.slice(-3)}`;
  if (value.length >= 4) return `${value.slice(0, 1)}****${value.slice(-1)}`;
  return value ? "****" : "";
}
