// POST /api/oauth/teleagent/capture-init
//
// 仪表盘会话（已鉴权）生成一次性 ot + captureId，并返回可拖到书签栏的
// javascript: 代码。ot 只出现在已登录仪表盘的响应里，跨站书签用它换取
// 一次性写入权限。

import { NextResponse } from "next/server";
import { createTeleagentCaptureSession } from "../captureStore.js";

function bookmarklet(origin, ot) {
  const endpoint = `${origin}/api/oauth/teleagent/capture?ot=${encodeURIComponent(ot)}`;
  const code = [
    "javascript:(()=>{",
    "const f=async()=>{",
    "const r=await fetch(" + JSON.stringify(endpoint) + ",{method:'POST',",
    "headers:{'Content-Type':'application/json'},credentials:'omit',",
    "body:JSON.stringify({cookie:document.cookie,url:location.href})});",
    "const j=await r.json().catch(()=>({}));",
    "alert(r.ok?'TeleAgent 凭据已发送到 10Router':'发送失败: '+(j.error||r.status));",
    "};f().catch(e=>alert('发送失败: '+e.message));",
    "})()",
  ].join("");
  return { code, endpoint };
}

export async function POST(request) {
  // 风险同意随捕获会话保存在服务端，桌面壳 session-capture 落库时一并写入。
  const body = await request.json().catch(() => ({}));
  const session = createTeleagentCaptureSession({ riskNotice: body?.riskNotice || null });
  const origin = new URL(request.url).origin;
  const link = bookmarklet(origin, session.ot);
  return NextResponse.json({
    ok: true,
    captureId: session.captureId,
    ot: session.ot,
    expiresAt: session.expiresAt,
    bookmarklet: link.code,
    endpoint: link.endpoint,
  });
}
