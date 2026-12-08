import { NextResponse } from "next/server";
import { createLoomyWechatQr } from "@/lib/oauth/providers/loomyWechat";

export const dynamic = "force-dynamic";

/** POST /api/oauth/loomy/wechat-qr — 取 Loomy 2.0 官网微信扫码授权地址（无需登录）。 */
export async function POST() {
  try {
    return NextResponse.json({ success: true, ...(await createLoomyWechatQr()) });
  } catch (e) {
    return NextResponse.json({ error: e.message }, { status: 400 });
  }
}
