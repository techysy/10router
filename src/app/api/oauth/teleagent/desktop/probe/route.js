// GET /api/oauth/teleagent/desktop/probe
//
// 探测本机是否安装 TeleAgent 客户端、是否有可读会话。只做只读检查，不触发
// Keychain/DPAPI 解密（避免一打开弹窗）；真正解密在 import。

import { NextResponse } from "next/server";
import { probeTeleagentDesktop } from "@/sse/services/teleagentDesktop.js";

export async function GET() {
  return NextResponse.json(probeTeleagentDesktop());
}
