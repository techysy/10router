// POST /api/oauth/teleagent/session-capture
//
// 桌面壳在 TeleAgent 登录窗关闭后收割持久分区全量 Cookie，上报到这里。
// 鉴权：本机 CLI token（x-10r-cli-token，guard 已验真伪）。
//
// 与 cookie-sites 的通用收割不同：TeleAgent 的 Cookie 里同时有门户
// operationToken 和聊天 SSO JWT，必须分开落库，不能只塞 apiKey。
// captureId 存在时复用面板刚建的捕获会话，落库后面板轮询即可看到 captured。

import { NextResponse } from "next/server";
import {
  clearTeleagentCapture,
  createTeleagentCaptureSession,
  getTeleagentCaptureRiskNotice,
  peekTeleagentCaptureCredential,
  storeTeleagentCapture,
} from "../captureStore.js";
import { parseTeleagentCredential } from "@/sse/services/teleagentCredential.js";
import {
  safeTeleagentConnection,
  upsertTeleagentConnection,
} from "@/sse/services/teleagentConnection.js";
import {
  readTeleagentGatewayKeyFromClient,
  saveTeleagentGatewayKey,
} from "@/sse/services/teleagentGatewayKey.js";

function authorized(request) {
  return Boolean(request.headers.get("x-10r-cli-token") || request.headers.get("x-9r-cli-token"));
}

export async function POST(request) {
  if (!authorized(request)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const body = await request.json().catch(() => ({}));
  const cookie = String(body?.cookie || "").trim();
  if (!cookie) return NextResponse.json({ error: "cookie 不能为空" }, { status: 400 });

  const slot = Math.min(Math.max(Number(body?.slot) || 1, 1), 6);
  let captureId = String(body?.captureId || "");
  if (!captureId) {
    captureId = createTeleagentCaptureSession().captureId;
  }
  if (!storeTeleagentCapture(captureId, cookie, { slot })) {
    return NextResponse.json({ error: "Capture session expired" }, { status: 410 });
  }
  const raw = peekTeleagentCaptureCredential(captureId);
  if (!raw) return NextResponse.json({ error: "Capture session expired" }, { status: 410 });

  const parsed = parseTeleagentCredential(raw);
  if (!parsed.ssoToken && !parsed.portalToken) {
    return NextResponse.json(
      { error: "TeleAgent cookie does not contain a recognizable SSO/portal token" },
      { status: 400 },
    );
  }

  try {
    const result = await upsertTeleagentConnection({
      ssoToken: parsed.ssoToken,
      portalToken: parsed.portalToken,
      operToken: parsed.operToken,
      portalUserId: parsed.portalUserId,
      source: "browser-session",
      cookieSlot: slot,
      riskNotice: getTeleagentCaptureRiskNotice(captureId),
    });
    clearTeleagentCapture(captureId);
    // 桌面壳与客户端同机：能读到网关 apiKey 就一并补上。
    const gateway = readTeleagentGatewayKeyFromClient();
    if (gateway.key) {
      await saveTeleagentGatewayKey(result.connection.id, gateway.key).catch(() => null);
    }
    return NextResponse.json({
      ok: true,
      captureId,
      created: result.created,
      connection: safeTeleagentConnection(result.connection),
    });
  } catch (error) {
    return NextResponse.json(
      { error: error?.message || "Failed to save the TeleAgent connection", code: error?.code, captureId },
      { status: error?.status || 500 },
    );
  }
}
