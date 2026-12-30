import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

const PROXY_PREFIX = "/api/fnos-panel";
const DEFAULT_PANEL_PORT = 20125;

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

export function isFnosPanelEnabled() {
  return process.env.INSTALL_CHANNEL === "fpk";
}

export function resolvePanelPort(rawPort = process.env.PANEL_PORT) {
  const n = Number(rawPort);
  if (Number.isInteger(n) && n >= 1 && n <= 65535) return n;
  return DEFAULT_PANEL_PORT;
}

export function resolvePanelTarget(pathSegments = [], search = "", rawPort = process.env.PANEL_PORT) {
  const port = resolvePanelPort(rawPort);
  const origin = `http://127.0.0.1:${port}`;
  const segments = Array.isArray(pathSegments) ? pathSegments : [];
  for (const seg of segments) {
    const s = String(seg);
    let decoded = s;
    try {
      decoded = decodeURIComponent(s);
    } catch {
      return null;
    }
    if (decoded === ".." || decoded === "." || decoded.includes("/") || decoded.includes("\\") || decoded.includes("\0")) {
      return null;
    }
  }
  const pathname = segments.length ? `/${segments.map((s) => encodeURIComponent(String(s))).join("/")}` : "/";
  const target = new URL(`${pathname}${search || ""}`, origin);
  if (target.origin !== origin) return null;
  return target;
}

export function rewritePanelHtml(html, prefix = PROXY_PREFIX) {
  let out = String(html || "");
  out = out.replaceAll('"/api/', `"${prefix}/api/`);
  out = out.replaceAll("'/api/", `'${prefix}/api/`);
  out = out.replaceAll('src="/logo.png"', `src="${prefix}/logo.png"`);
  out = out.replaceAll("src='/logo.png'", `src='${prefix}/logo.png'`);
  if (out.includes("<head>") && !out.includes(`<base href="${prefix}/">`)) {
    out = out.replace("<head>", `<head><base href="${prefix}/">`, 1);
  }
  return out;
}

function buildUpstreamHeaders(request, target) {
  const headers = new Headers(request.headers);
  for (const key of Array.from(headers.keys())) {
    if (HOP_BY_HOP_HEADERS.has(key.toLowerCase())) headers.delete(key);
  }
  // Never forward 10Router session credentials or caller-supplied panel tokens
  headers.delete("cookie");
  headers.delete("authorization");
  headers.delete("x-panel-token");
  headers.set("host", target.host);
  const panelToken = process.env.PANEL_TOKEN || "";
  if (panelToken) headers.set("x-panel-token", panelToken);
  return headers;
}

async function handleProxy(request, context) {
  if (!isFnosPanelEnabled()) {
    return NextResponse.json(
      { error: "fnOS management panel proxy is only available on fpk installations" },
      { status: 404 },
    );
  }

  const params = context?.params ? await context.params : {};
  const pathSegments = params?.path || [];
  const { search } = new URL(request.url);
  const target = resolvePanelTarget(pathSegments, search);
  if (!target) {
    return NextResponse.json({ error: "Invalid panel path" }, { status: 400 });
  }

  const method = request.method;
  const hasBody = !["GET", "HEAD"].includes(method);

  try {
    const upstream = await fetch(target, {
      method,
      headers: buildUpstreamHeaders(request, target),
      body: hasBody ? request.body : undefined,
      duplex: hasBody ? "half" : undefined,
      redirect: "manual",
    });

    const headers = new Headers(upstream.headers);
    for (const key of Array.from(headers.keys())) {
      if (HOP_BY_HOP_HEADERS.has(key.toLowerCase())) headers.delete(key);
    }
    headers.set("cache-control", "no-store");
    headers.set("x-frame-options", "SAMEORIGIN");
    headers.set("content-security-policy", "frame-ancestors 'self'");

    const contentType = (upstream.headers.get("content-type") || "").toLowerCase();
    if (contentType.includes("text/html")) {
      headers.delete("content-length");
      const html = rewritePanelHtml(await upstream.text(), PROXY_PREFIX);
      return new NextResponse(html, { status: upstream.status, headers });
    }

    return new NextResponse(upstream.body, { status: upstream.status, headers });
  } catch (error) {
    return NextResponse.json(
      {
        error: "Management panel is unreachable",
        detail: error?.message || String(error),
      },
      { status: 502, headers: { "cache-control": "no-store" } },
    );
  }
}

export const GET = handleProxy;
export const POST = handleProxy;
export const PUT = handleProxy;
export const PATCH = handleProxy;
export const DELETE = handleProxy;
export const HEAD = handleProxy;
export const OPTIONS = handleProxy;
