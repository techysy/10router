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
import { TELEAGENT_DEFAULT_APP_VERSION } from "open-sse/config/teleagentConfig.js";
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
  if (!effectiveSso) {
    throw connectionError(
      400,
      "TELEAGENT_SSO_MISSING",
      "SSO JWT missing — portal token alone can check in but cannot chat. Use browser login or desktop import.",
    );
  }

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
      testStatus: "unknown",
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
    testStatus: "unknown",
    providerSpecificData,
  });
  return { created: true, connection: created };
}
