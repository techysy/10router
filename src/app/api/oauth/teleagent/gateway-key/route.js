// GET/POST /api/oauth/teleagent/gateway-key
//
// GET  ?connectionId=  读已存到连接里的网关 apiKey（用于回填输入框）
// GET  (无参数)         尝试从本机 TeleAgent 客户端自动读取
// POST {connectionId, apiKey} 保存到 providerSpecificData（加密 JSON）
//
// 这个值只是让上游识别「官方客户端形态」，不是账号密码；仍然按密钥处理。

import { NextResponse } from "next/server";
import { getProviderConnectionById } from "@/lib/localDb";
import {
  maskTeleagentGatewayKey,
  readTeleagentGatewayKeyFromClient,
  saveTeleagentGatewayKey,
} from "@/sse/services/teleagentGatewayKey.js";

export async function GET(request) {
  const connectionId = new URL(request.url).searchParams.get("connectionId") || "";
  if (connectionId) {
    const connection = await getProviderConnectionById(connectionId);
    if (!connection || connection.provider !== "teleagent") {
      return NextResponse.json({ error: "Target connection is not a TeleAgent connection" }, { status: 404 });
    }
    const key = String(connection.providerSpecificData?.gatewayApiKey || "");
    return NextResponse.json({
      ok: true,
      found: Boolean(key),
      apiKey: key,
      masked: maskTeleagentGatewayKey(key),
      source: key ? "connection" : "",
    });
  }

  const detected = readTeleagentGatewayKeyFromClient();
  return NextResponse.json({
    ok: true,
    found: Boolean(detected.key),
    apiKey: detected.key,
    masked: maskTeleagentGatewayKey(detected.key),
    source: detected.source,
  });
}

export async function POST(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const connectionId = String(body?.connectionId || "");
  const apiKey = String(body?.apiKey || "").trim();
  if (!connectionId) return NextResponse.json({ error: "connectionId is required" }, { status: 400 });
  if (!apiKey) return NextResponse.json({ error: "apiKey is required" }, { status: 400 });

  const result = await saveTeleagentGatewayKey(connectionId, apiKey);
  if (!result) {
    return NextResponse.json(
      { error: "Target connection is not a TeleAgent connection" },
      { status: 404 },
    );
  }
  return NextResponse.json({ ok: true, masked: maskTeleagentGatewayKey(apiKey) });
}
