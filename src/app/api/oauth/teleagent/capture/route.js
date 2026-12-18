// POST /api/oauth/teleagent/capture?ot=<one-time-token>
//
// 书签（在 agent.teleai.com.cn 页面执行）跨站投递 Cookie 的唯一入口。
// 鉴权就是一次性 ot：不依赖 SameSite 会话 Cookie，重放/过期直接拒绝。
// 响应只回 captureId/布尔量，绝不回显凭据。CORS 仅放行 TeleAgent 域与本机。

import { NextResponse } from "next/server";
import {
  authorizeTeleagentCapture,
  failTeleagentCapture,
  storeTeleagentCapture,
} from "../captureStore.js";

const CORS_OK = (origin) =>
  /^https:\/\/([a-z0-9-]+\.)*teleai\.com\.cn$/i.test(String(origin || "")) ||
  /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(String(origin || ""));

function corsHeaders(request) {
  const origin = request.headers.get("origin");
  if (!CORS_OK(origin)) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Credentials": "false",
    "Access-Control-Allow-Private-Network": "true",
    Vary: "Origin",
  };
}

export async function OPTIONS(request) {
  return new Response(null, {
    status: 204,
    headers: {
      ...corsHeaders(request),
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Allow-Private-Network": "true",
      "Access-Control-Max-Age": "86400",
    },
  });
}

function credentialFromBody(body) {
  const cookie = String(body?.cookie || body?.cookieHeader || "").trim();
  if (cookie) return cookie;
  const parts = [];
  if (body?.accessToken) parts.push(`accessToken=${body.accessToken}`);
  if (body?.operationToken) parts.push(`operationToken=${body.operationToken}`);
  if (body?.operToken) parts.push(`operToken=${body.operToken}`);
  if (body?.userId) parts.push(`userId=${body.userId}`);
  return parts.join("; ");
}

export async function POST(request) {
  const headers = corsHeaders(request);
  const ot = new URL(request.url).searchParams.get("ot") || "";
  const captureId = authorizeTeleagentCapture(ot);
  if (!captureId) {
    return NextResponse.json(
      { error: "Invalid or expired capture token. Re-open the connection dialog." },
      { status: 401, headers },
    );
  }

  let body;
  try {
    body = await request.json();
  } catch {
    body = null;
  }
  const credential = credentialFromBody(body);
  if (!credential) {
    failTeleagentCapture(captureId, "empty credential");
    return NextResponse.json({ error: "No TeleAgent cookie/token in the request" }, { status: 400, headers });
  }

  const stored = storeTeleagentCapture(captureId, credential);
  if (!stored) {
    return NextResponse.json({ error: "Capture session expired" }, { status: 410, headers });
  }
  return NextResponse.json({ ok: true, captureId }, { headers });
}
