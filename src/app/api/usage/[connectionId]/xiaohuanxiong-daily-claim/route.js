// Ensure proxyFetch is loaded to patch globalThis.fetch
import "open-sse/index.js";

import { getProviderConnectionById } from "@/lib/localDb";
import { claimXiaohuanxiong } from "@/sse/services/xiaohuanxiongCheckin.js";

export const dynamic = "force-dynamic";

// POST /api/usage/[connectionId]/xiaohuanxiong-daily-claim — 连接卡「每日领积分」按钮
// 签到流程：首调（无 captchaParam）先查 setting_info 权威判已领，未领才走 prepare +
// claim；服务端返回 need_captcha 时把 claimToken 回给前端，前端弹阿里云滑块后带
// captchaParam + 同一 claimToken 再调一次。1000204 直接归为 already，不再重复弹滑块。
export async function POST(request, { params }) {
  try {
    const { connectionId } = await params;
    const connection = await getProviderConnectionById(connectionId);
    if (!connection) return Response.json({ error: "Connection not found" }, { status: 404 });
    if (connection.provider !== "xiaohuanxiong") {
      return Response.json({ error: "Daily points claim is only available for 商汤小浣熊 connections." }, { status: 400 });
    }
    let body = {};
    try { body = (await request.json()) || {}; } catch { /* 空 body = 首调 */ }
    const captchaParam = typeof body.captchaParam === "string" ? body.captchaParam : "";
    const claimToken = typeof body.claimToken === "string" ? body.claimToken : null;
    return Response.json(await claimXiaohuanxiong(connection, { captchaParam, claimToken }));
  } catch (error) {
    console.warn(`[Xiaohuanxiong Daily Claim] ${error.message}`);
    return Response.json({ claimed: false, outcome: "failed", points: 0, balance: null, message: error?.message || "领取失败" }, { status: 500 });
  }
}
