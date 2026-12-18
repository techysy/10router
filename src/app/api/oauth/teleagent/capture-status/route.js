// GET /api/oauth/teleagent/capture-status?captureId=...
//
// 面板轮询：只返回 pending/captured/failed/expired 与脱敏账号，不回 token。

import { NextResponse } from "next/server";
import { getTeleagentCaptureStatus } from "../captureStore.js";

export async function GET(request) {
  const captureId = new URL(request.url).searchParams.get("captureId") || "";
  if (!captureId) return NextResponse.json({ error: "captureId is required" }, { status: 400 });
  return NextResponse.json({ ok: true, captureId, ...getTeleagentCaptureStatus(captureId) });
}
