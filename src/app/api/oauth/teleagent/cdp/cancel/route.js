// POST /api/oauth/teleagent/cdp/cancel
//
// 用户返回/关闭弹窗时终止临时 Chrome 并删除 profile，避免残留后台窗口。

import { NextResponse } from "next/server";
import { cancelTeleagentCdpSession } from "@/sse/services/teleagentCdp.js";

export async function POST(request) {
  const body = await request.json().catch(() => ({}));
  const sessionId = String(body?.sessionId || "");
  if (!sessionId) return NextResponse.json({ error: "sessionId is required" }, { status: 400 });
  return NextResponse.json({ ok: true, cancelled: cancelTeleagentCdpSession(sessionId) });
}
