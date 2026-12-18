// TeleAgent 连接落库的唯一实现（三条接入路径共用）。
//
// commit 路由、桌面客户端导入、浏览器会话捕获都调用这里，避免三份「校验 + 去重 +
// 身份复用 + 命名」逻辑漂移。只写 providerConnections.data，不建表不加列。

import {
  createProviderConnection,
  getProviderConnectionById,
  getProviderConnections,
  updateProviderConnection,
} from "@/lib/localDb";
import { TELEAGENT_DEFAULT_APP_VERSION, TELEAGENT_RISK_NOTICE_VERSION } from "open-sse/config/teleagentConfig.js";
import {
  buildTeleagentCredentialCookie,
  maskTeleagentUserId,
  readTeleagentCredential,
} from "./teleagentCredential.js";
import {
  resolveTeleagentIdentity,
  sanitizeTeleagentAppVersion,
} from "./teleagentIdentity.js";

export const TELEAGENT_AUTH_VERSION = "v1";
export const TELEAGENT_SOURCES = new Set(["browser-session", "desktop-client", "paste"]);

function connectionError(status, code, message) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  return error;
}

/**
 * 规整风险同意记录：版本必须等于当前文案版本，确认时间必须可解析。
 * 已存在记录时（重新授权）补 renewedAt，首次连接不写。
 */
export function normalizeTeleagentRiskNotice(input, existing = null, now = new Date().toISOString()) {
  if (!input || typeof input !== "object") return existing || null;
  const version = String(input.version || "");
  const agreedAt = String(input.agreedAt || "");
  if (version !== TELEAGENT_RISK_NOTICE_VERSION) return existing || null;
  if (!agreedAt || Number.isNaN(new Date(agreedAt).getTime())) return existing || null;
  return {
    version,
    agreedAt,
    source: String(input.source || existing?.source || ""),
    ...(existing ? { renewedAt: now } : {}),
  };
}

export function safeTeleagentConnection(connection) {
  const cred = readTeleagentCredential(connection);
  const psd = connection.providerSpecificData || {};
  return {
    id: connection.id,
    provider: "teleagent",
    name: connection.name,
    authType: connection.authType,
    isActive: connection.isActive !== false,
    hasSso: cred.hasSso,
    hasPortal: cred.hasPortal,
    // 纯门户连接只能签到/查积分；聊天路由与 /v1/models 都按这个标记降级。
    chatEnabled: cred.hasSso && psd.chatEnabled !== false,
    riskNotice: psd.riskNotice || null,
    portalUserIdMasked: maskTeleagentUserId(cred.portalUserId),
    deviceId: psd.deviceId || "",
    installId: psd.installId || "",
    appVersion: psd.appVersion || TELEAGENT_DEFAULT_APP_VERSION,
    authMethod: psd.authMethod || "",
    authVersion: psd.authVersion || TELEAGENT_AUTH_VERSION,
    testStatus: connection.testStatus || "unknown",
  };
}

/**
 * 写入/更新一条 TeleAgent 连接。
 *
 * 不负责获取凭据，只负责校验与持久化；失败抛 {status, code}。
 */
export async function upsertTeleagentConnection({
  ssoToken = "",
  portalToken = "",
  operToken = "",
  portalUserId = "",
  source,
  connectionId = null,
  deviceId,
  installId,
  appVersion,
  cookieSlot = null,
  riskNotice = null,
} = {}) {
  if (!TELEAGENT_SOURCES.has(source)) {
    throw connectionError(400, "TELEAGENT_SOURCE_INVALID", "source must be browser-session, desktop-client or paste");
  }

  let existing = null;
  if (connectionId) {
    existing = await getProviderConnectionById(connectionId);
    if (!existing || existing.provider !== "teleagent") {
      throw connectionError(404, "TELEAGENT_CONNECTION_NOT_FOUND", "Target connection is not a TeleAgent connection");
    }
  }

  const existingCred = existing ? readTeleagentCredential(existing) : null;
  const effectiveSso = ssoToken || existingCred?.ssoToken || "";
  const effectivePortal = portalToken || existingCred?.portalToken || "";
  if (!effectiveSso && !effectivePortal) {
    throw connectionError(
      400,
      "TELEAGENT_CREDENTIAL_MISSING",
      "No TeleAgent credential found — provide an SSO JWT / operationToken / Cookie",
    );
  }
  // 纯门户 token 允许落库，但显式降级为「仅签到」：chatEnabled=false 让列表、
  // /v1/models 与聊天路由都能一致地跳过它。真正调用缺 SSO 时仍由执行器抛
  // TELEAGENT_SSO_MISSING（错误码保留，用于调用路径而不是保存路径）。
  const chatEnabled = Boolean(effectiveSso);

  const accountId = String(portalUserId || existingCred?.portalUserId || "");
  if (!accountId) {
    throw connectionError(
      400,
      "TELEAGENT_ACCOUNT_UNKNOWN",
      "Could not determine the TeleAgent account id from the credential",
    );
  }

  const existingPsd = existing?.providerSpecificData || {};
  const identity = resolveTeleagentIdentity({
    existing: existingPsd,
    client: { deviceId, installId },
    accountKey: accountId,
  });
  if (!identity.deviceId || !identity.installId) {
    throw connectionError(
      400,
      "TELEAGENT_IDENTITY_FAILED",
      "Could not establish a stable TeleAgent device identity",
    );
  }

  const nextAppVersion = sanitizeTeleagentAppVersion(
    appVersion || existingPsd.appVersion,
    TELEAGENT_DEFAULT_APP_VERSION,
  );
  const now = new Date().toISOString();
  const slot = Number.isInteger(Number(cookieSlot)) && Number(cookieSlot) >= 1 ? Number(cookieSlot) : null;
  const nextRiskNotice = normalizeTeleagentRiskNotice(riskNotice, existingPsd.riskNotice, now);
  const providerSpecificData = {
    ...existingPsd,
    ...(slot ? { cookieSlot: slot } : {}),
    portalToken: effectivePortal,
    operToken: operToken || existingPsd.operToken || "",
    portalUserId: accountId,
    authMethod: source,
    authVersion: TELEAGENT_AUTH_VERSION,
    deviceId: identity.deviceId,
    installId: identity.installId,
    appVersion: nextAppVersion,
    connectedAt: existingPsd.connectedAt || now,
    lastVerifiedAt: now,
    legacyPortalAsChat: false,
    chatEnabled,
    ...(nextRiskNotice ? { riskNotice: nextRiskNotice } : {}),
  };
  const apiKey = effectivePortal
    ? buildTeleagentCredentialCookie({
        portalToken: effectivePortal,
        operToken: providerSpecificData.operToken,
        portalUserId: accountId,
      })
    : "";

  let targetId = connectionId;
  if (!targetId) {
    const pool = await getProviderConnections({ provider: "teleagent" });
    const hit = (pool || []).find((c) => {
      if (c.providerSpecificData?.portalUserId !== accountId) return false;
      if (!slot) return true;
      return Number(c.providerSpecificData?.cookieSlot) === slot;
    });
    if (hit) targetId = hit.id;
  }

  if (targetId) {
    const updated = await updateProviderConnection(targetId, {
      accessToken: effectiveSso,
      apiKey,
      providerSpecificData,
      // 凭据刚通过 CDP/粘贴/桌面路径拿到，理论上可用。
      // 第一次请求失败会由 chatCore / baseExecutor 覆盖成 error / needs-reauth。
      testStatus: "active",
      resetErrorState: true,
    });
    if (!updated) {
      throw connectionError(404, "TELEAGENT_CONNECTION_NOT_FOUND", "Target connection no longer exists");
    }
    return { created: false, connection: updated };
  }

  const created = await createProviderConnection({
    provider: "teleagent",
    authType: "cookie",
    name: `TeleAgent ${maskTeleagentUserId(accountId)}`.trim(),
    accessToken: effectiveSso,
    apiKey,
    priority: 1,
    isActive: true,
    // 新连接：凭据刚拿到，理论上可用；首请求失败再降级。
    testStatus: "active",
    providerSpecificData,
  });
  return { created: true, connection: created };
}
