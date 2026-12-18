// POST /api/oauth/teleagent/commit
//
// 三条接入路径（浏览器会话 / 本机客户端 / 粘贴）在各自 endpoint 完成读取与校验，
// 最终都调用这里落库。只接受结构化字段或原始 Cookie 串，不接受「只有 SPA 状态」
// 的提交；不会自动在路径之间切换（TA-REQ-006）。
//
// 安全：响应不回任何 token；apiKey 兼容串落库后由 provider 路由脱敏。

import { NextResponse } from "next/server";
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
  parseTeleagentCredential,
  readTeleagentCredential,
} from "@/sse/services/teleagentCredential.js";
import {
  resolveTeleagentIdentity,
  sanitizeTeleagentAppVersion,
} from "@/sse/services/teleagentIdentity.js";

const SOURCES = new Set(["browser-session", "desktop-client", "paste"]);
const AUTH_VERSION = "v1";

function safeConnection(connection) {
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
    authVersion: psd.authVersion || AUTH_VERSION,
    testStatus: connection.testStatus || "unknown",
  };
}

export async function POST(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const rawCredential = body?.credential || body?.cookie || body?.apiKey || "";
  const parsed = rawCredential
    ? parseTeleagentCredential(rawCredential)
    : { ssoToken: "", portalToken: "", operToken: "", portalUserId: "" };

  const ssoToken = String(body?.ssoToken || parsed.ssoToken || "");
  const portalToken = String(body?.portalToken || parsed.portalToken || "");
  const operToken = String(body?.operToken || parsed.operToken || "");
  const source = String(body?.source || "paste");
  const connectionId = body?.connectionId || null;

  if (!SOURCES.has(source)) {
    return NextResponse.json({ error: "source must be browser-session, desktop-client or paste" }, { status: 400 });
  }

  let existing = null;
  if (connectionId) {
    existing = await getProviderConnectionById(connectionId);
    if (!existing || existing.provider !== "teleagent") {
      return NextResponse.json({ error: "Target connection is not a TeleAgent connection" }, { status: 404 });
    }
  }

  const existingCred = existing ? readTeleagentCredential(existing) : null;
  const effectiveSso = ssoToken || existingCred?.ssoToken || "";
  const effectivePortal = portalToken || existingCred?.portalToken || "";
  if (!effectiveSso && !effectivePortal) {
    return NextResponse.json(
      { error: "No TeleAgent credential found — provide an SSO JWT / operationToken / Cookie" },
      { status: 400 },
    );
  }
  if (!ssoToken && !existingCred?.hasSso) {
    return NextResponse.json(
      {
        error: "SSO JWT missing — portal token alone can check in but cannot chat. Use browser login or desktop import.",
        code: "TELEAGENT_SSO_MISSING",
      },
      { status: 400 },
    );
  }

  const portalUserId = String(
    body?.portalUserId
    || parsed.portalUserId
    || existingCred?.portalUserId
    || "",
  );
  if (!portalUserId) {
    return NextResponse.json(
      { error: "Could not determine the TeleAgent account id from the credential" },
      { status: 400 },
    );
  }

  const existingPsd = existing?.providerSpecificData || {};
  const identity = resolveTeleagentIdentity({
    existing: existingPsd,
    client: { deviceId: body?.deviceId, installId: body?.installId },
    accountKey: portalUserId,
  });
  if (!identity.deviceId || !identity.installId) {
    return NextResponse.json({ error: "Could not establish a stable TeleAgent device identity" }, { status: 400 });
  }

  const appVersion = sanitizeTeleagentAppVersion(
    body?.appVersion || existingPsd.appVersion,
    TELEAGENT_DEFAULT_APP_VERSION,
  );
  const now = new Date().toISOString();
  const providerSpecificData = {
    ...existingPsd,
    portalToken: effectivePortal,
    operToken,
    portalUserId,
    authMethod: source,
    authVersion: AUTH_VERSION,
    deviceId: identity.deviceId,
    installId: identity.installId,
    appVersion,
    connectedAt: existingPsd.connectedAt || now,
    lastVerifiedAt: now,
    legacyPortalAsChat: false,
  };
  // 没有门户 token 的纯聊天连接不写兼容串，避免把 SSO 误当门户凭据。
  const apiKey = effectivePortal
    ? buildTeleagentCredentialCookie({ portalToken: effectivePortal, operToken, portalUserId })
    : "";

  let targetId = connectionId;
  if (!targetId) {
    const pool = await getProviderConnections({ provider: "teleagent" });
    const hit = (pool || []).find((c) => c.providerSpecificData?.portalUserId === portalUserId);
    if (hit) targetId = hit.id;
  }

  try {
    if (targetId) {
      const updated = await updateProviderConnection(targetId, {
        accessToken: effectiveSso,
        apiKey,
        providerSpecificData,
        testStatus: "unknown",
        resetErrorState: true,
      });
      return NextResponse.json({ ok: true, created: false, connection: safeConnection(updated) });
    }

    const created = await createProviderConnection({
      provider: "teleagent",
      authType: "cookie",
      name: `TeleAgent ${maskTeleagentUserId(portalUserId)}`.trim(),
      accessToken: effectiveSso,
      apiKey,
      priority: 1,
      isActive: true,
      testStatus: "unknown",
      providerSpecificData,
    });
    return NextResponse.json({ ok: true, created: true, connection: safeConnection(created) });
  } catch (error) {
    return NextResponse.json(
      { error: error?.message || "Failed to save the TeleAgent connection" },
      { status: 500 },
    );
  }
}
