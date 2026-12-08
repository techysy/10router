import { NextResponse } from "next/server";
import { createProviderConnection } from "@/models";
import { exchangeLoomyWechatLogin } from "@/lib/oauth/providers/loomyWechat";
import { smsRateLimit } from "@/lib/auth/smsRateLimiter";
import { getClientIp } from "@/lib/auth/loginLimiter";

export const dynamic = "force-dynamic";

// POST /api/oauth/loomy/wechat-login {callback} — 用户粘贴官网微信回调地址，
// 服务端取 code → workspace cookie → 2.0 Core credential，落 loomy 连接。
// 限流：扫码登录是一次性交互，单 IP 10 次/10 分钟足够防爆破。
export async function POST(request) {
  try {
    const { callback } = await request.json().catch(() => ({}));
    const limited = smsRateLimit(`loomy-wechat-login:ip:${getClientIp(request)}`, 10, 10 * 60 * 1000);
    if (!limited.ok) {
      return NextResponse.json({ error: "尝试过于频繁，请稍后再试", retryAfter: limited.retryAfterSeconds }, { status: 429 });
    }
    const { credential, userId } = await exchangeLoomyWechatLogin(callback);
    const name = userId ? `Loomy (${userId.slice(-8)})` : "Loomy (微信)";
    const connection = await createProviderConnection({
      provider: "loomy",
      authType: "apikey",
      name,
      apiKey: credential.session,
      isActive: true,
      providerSpecificData: {
        userId: userId || null,
        loomyCoreSession: credential,
        loginAt: new Date().toISOString(),
        credentialSource: "wechat-qr",
      },
    });
    return NextResponse.json({ success: true, connection });
  } catch (e) {
    return NextResponse.json({ error: e.message, ...(e.needPhone ? { needPhone: true } : {}) }, { status: 400 });
  }
}
