// POST /api/oauth/teleagent/commit
//
// 三条接入路径（浏览器会话 / 本机客户端 / 粘贴）在各自 endpoint 完成读取与校验，
// 最终都调用这里落库。只接受结构化字段或原始 Cookie 串；不会自动在路径之间切换。
//
// 安全：响应不回任何 token；apiKey 兼容串落库后由 provider 路由脱敏。

import { NextResponse } from "next/server";
import { TELEAGENT_RISK_NOTICE_VERSION } from "open-sse/config/teleagentConfig.js";
import {
  parseTeleagentCredential,
} from "@/sse/services/teleagentCredential.js";
import {
  safeTeleagentConnection,
  upsertTeleagentConnection,
} from "@/sse/services/teleagentConnection.js";
import {
  clearTeleagentCapture,
  peekTeleagentCaptureCredential,
} from "../captureStore.js";
import {
  readTeleagentGatewayKeyFromClient,
  saveTeleagentGatewayKey,
} from "@/sse/services/teleagentGatewayKey.js";

export async function POST(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  // 风险同意必须由服务端强制：只靠 UI 勾选可以被直接 POST 绕过。
  const riskNotice = body?.riskNotice;
  const riskVersion = String(riskNotice?.version || "");
  const agreedAt = String(riskNotice?.agreedAt || "");
  if (riskVersion !== TELEAGENT_RISK_NOTICE_VERSION || !agreedAt || Number.isNaN(new Date(agreedAt).getTime())) {
    return NextResponse.json(
      {
        error: "风险确认缺失或版本不匹配：请先阅读并勾选风险说明，再保存连接。",
        code: "TELEAGENT_RISK_NOTICE_REQUIRED",
      },
      { status: 400 },
    );
  }
  const source = String(body?.source || "paste");

  const captureId = String(body?.captureId || "");
  let capturedCredential = "";
  if (captureId) {
    capturedCredential = peekTeleagentCaptureCredential(captureId) || "";
    if (!capturedCredential) {
      return NextResponse.json(
        { error: "Capture session expired or empty — re-open the connection dialog", code: "TELEAGENT_CAPTURE_EXPIRED" },
        { status: 410 },
      );
    }
  }

  const rawCredential = capturedCredential || body?.credential || body?.cookie || body?.apiKey || "";
  const parsed = rawCredential
    ? parseTeleagentCredential(rawCredential)
    : { ssoToken: "", portalToken: "", operToken: "", portalUserId: "" };

  try {
    const result = await upsertTeleagentConnection({
      ssoToken: String(body?.ssoToken || parsed.ssoToken || ""),
      portalToken: String(body?.portalToken || parsed.portalToken || ""),
      operToken: String(body?.operToken || parsed.operToken || ""),
      portalUserId: String(body?.portalUserId || parsed.portalUserId || ""),
      source,
      connectionId: body?.connectionId || null,
      deviceId: body?.deviceId,
      installId: body?.installId,
      appVersion: body?.appVersion,
      riskNotice: { version: riskVersion, agreedAt, source },
    });
    // 只有落库成功才消费捕获会话；失败时保留，允许用户重试而不丢 token。
    if (captureId) clearTeleagentCapture(captureId);
    // 网关 apiKey 是可选的「客户端形态」字段，失败不阻断连接保存。
    const gatewayKey = String(body?.gatewayApiKey || "").trim()
      || readTeleagentGatewayKeyFromClient().key;
    if (gatewayKey) {
      await saveTeleagentGatewayKey(result.connection.id, gatewayKey).catch(() => null);
    }
    return NextResponse.json({
      ok: true,
      created: result.created,
      connection: safeTeleagentConnection(result.connection),
    });
  } catch (error) {
    return NextResponse.json(
      { error: error?.message || "Failed to save the TeleAgent connection", code: error?.code },
      { status: error?.status || 500 },
    );
  }
}
