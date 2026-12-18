// POST /api/oauth/teleagent/desktop/import
//
// 从本机已登录的 TeleAgent 客户端读取凭据并落库。失败按 code 返回可行动信息：
//   DESKTOP_UNSUPPORTED / NOT_INSTALLED / NO_SESSION / KEYCHAIN_DENIED /
//   DECRYPT_FAILED / TOKEN_INVALID
//
// 沙箱无法验证真实 Keychain/DPAPI；这条路径必须在桌面机上人工验收。

import { NextResponse } from "next/server";
import {
  DESKTOP_ERROR_CODES,
  readTeleagentDesktopCredential,
  TeleagentDesktopError,
} from "@/sse/services/teleagentDesktop.js";
import {
  safeTeleagentConnection,
  upsertTeleagentConnection,
} from "@/sse/services/teleagentConnection.js";
import {
  readTeleagentGatewayKeyFromClient,
  saveTeleagentGatewayKey,
} from "@/sse/services/teleagentGatewayKey.js";

const STATUS_BY_CODE = {
  [DESKTOP_ERROR_CODES.UNSUPPORTED]: 400,
  [DESKTOP_ERROR_CODES.NOT_INSTALLED]: 404,
  [DESKTOP_ERROR_CODES.NO_SESSION]: 409,
  [DESKTOP_ERROR_CODES.KEYCHAIN_DENIED]: 403,
  [DESKTOP_ERROR_CODES.DECRYPT_FAILED]: 422,
  [DESKTOP_ERROR_CODES.TOKEN_INVALID]: 422,
};

export async function POST(request) {
  let body = {};
  try {
    body = await request.json();
  } catch {
    body = {};
  }

  let read;
  try {
    read = await readTeleagentDesktopCredential();
  } catch (error) {
    const code = error instanceof TeleagentDesktopError ? error.code : DESKTOP_ERROR_CODES.DECRYPT_FAILED;
    // 临时 debug：把 cause 也返回（上线前删掉）
    const detail = error?.cause?.message ? ` | cause: ${error.cause.message}` : "";
    return NextResponse.json(
      { error: (error?.message || "Failed to read the TeleAgent client session") + detail, code },
      { status: STATUS_BY_CODE[code] || 500 },
    );
  }

  try {
    const result = await upsertTeleagentConnection({
      ...read,
      source: "desktop-client",
      connectionId: body?.connectionId || null,
      riskNotice: body?.riskNotice || null,
    });
    // 能从同一台机器读到网关 apiKey 就自动补上；读不到不阻断连接。
    const gateway = body?.gatewayApiKey
      ? { key: String(body.gatewayApiKey) }
      : readTeleagentGatewayKeyFromClient();
    if (gateway?.key) {
      await saveTeleagentGatewayKey(result.connection.id, gateway.key).catch(() => null);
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
