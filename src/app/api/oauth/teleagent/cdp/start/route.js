// POST /api/oauth/teleagent/cdp/start
//
// 纯浏览器（服务在本机）路径：起一个临时 profile 的 Chrome，带
// --remote-debugging-port=0，由服务端通过 CDP 每秒读 HttpOnly Cookie。
// 找不到 Chrome 直接 400 + TELEAGENT_CHROME_NOT_FOUND。

import { NextResponse } from "next/server";
import {
  CDP_ERROR_CODES,
  startTeleagentCdpSession,
  TeleagentCdpError,
} from "@/sse/services/teleagentCdp.js";

export async function POST() {
  try {
    const session = await startTeleagentCdpSession();
    return NextResponse.json({ ok: true, ...session });
  } catch (error) {
    const code = error instanceof TeleagentCdpError ? error.code : CDP_ERROR_CODES.START_FAILED;
    const status = code === CDP_ERROR_CODES.ALREADY_RUNNING ? 409 : 400;
    return NextResponse.json(
      { ok: false, code, error: error?.message || "临时 Chrome 启动失败" },
      { status },
    );
  }
}
