// GET /api/oauth/teleagent/cdp/status?sessionId=...
//
// 只回状态/错误码/已保存的连接摘要，不回任何 Cookie 或 token。

import { NextResponse } from "next/server";
import { getTeleagentCdpStatus } from "@/sse/services/teleagentCdp.js";

export async function GET(request) {
  const sessionId = new URL(request.url).searchParams.get("sessionId") || "";
  if (!sessionId) return NextResponse.json({ error: "sessionId is required" }, { status: 400 });
  return NextResponse.json({ ok: true, sessionId, ...getTeleagentCdpStatus(sessionId) });
}
