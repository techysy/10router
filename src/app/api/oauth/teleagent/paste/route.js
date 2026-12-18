// POST /api/oauth/teleagent/paste
//
// 粘贴路径的解析/预览：只返回布尔量与脱敏账号，不回显 token。真正的落库在
// /api/oauth/teleagent/commit（同一份解析器），避免 UI 自己拆 Cookie。
//
// 接受 JSON {credential}、text/plain Cookie 头、Cookie-Editor JSON 数组。

import { NextResponse } from "next/server";
import {
  maskTeleagentUserId,
  parseTeleagentCredential,
} from "@/sse/services/teleagentCredential.js";

async function readRaw(request) {
  const type = request.headers.get("content-type") || "";
  if (type.includes("application/json")) {
    try {
      const body = await request.json();
      return String(body?.credential || body?.cookie || body?.apiKey || "");
    } catch {
      return "";
    }
  }
  return request.text();
}

export async function POST(request) {
  const raw = await readRaw(request);
  if (!raw.trim()) {
    return NextResponse.json({ error: "Empty credential" }, { status: 400 });
  }

  const parsed = parseTeleagentCredential(raw);
  if (!parsed.ssoToken && !parsed.portalToken) {
    return NextResponse.json(
      { error: "Unrecognized credential — expected an SSO JWT, operationToken, or TeleAgent Cookie" },
      { status: 400 },
    );
  }
  if (!parsed.portalUserId) {
    return NextResponse.json(
      { error: "Could not determine the TeleAgent account id from the credential" },
      { status: 400 },
    );
  }

  return NextResponse.json({
    ok: true,
    hasSso: Boolean(parsed.ssoToken),
    hasPortal: Boolean(parsed.portalToken),
    operToken: Boolean(parsed.operToken),
    portalUserIdMasked: maskTeleagentUserId(parsed.portalUserId),
    warnings: parsed.ssoToken
      ? []
      : ["SSO JWT missing — this credential can only be used for daily check-in, not chat."],
  });
}
