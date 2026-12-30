import { NextResponse } from "next/server";
import { getSettings, validateApiKey } from "@/lib/localDb";
import { buildLoginRedirectUrl } from "@/shared/utils/loginRedirect";
import { verifyDashboardAuthToken, isDashboardAuthConfigured } from "@/lib/auth/dashboardSession";
import { hasTrustedPeerHeaders } from "@/lib/auth/trustedPeer";
import { readDashboardPassword } from "@/lib/auth/authHeaders";
// The guard and the routes that re-check the token themselves share one
// value-comparing definition — see src/lib/auth/cliToken.js.
import { hasValidCliToken } from "@/lib/auth/cliToken";
import { clientKey, rateLimited, FLOOD_RESPONSE_INIT, FLOOD_ERROR_BODY } from "@/lib/quotaFloodGuard";

// Issue #210: every /dashboard auth failure redirects to /login through this
// single helper. Two properties matter to the client router cache:
//  - `Cache-Control: no-store`: Next.js caches the 307 per route segment, and
//    a redirect fetched while the session was dead kept being replayed after
//    re-login ("quota tracker bounces back to /login no matter how many times
//    you log in; only a hard refresh recovers"). Marking it no-store keeps the
//    redirect out of the router cache.
//  - `?next=<original path>`: lets the login page send the operator back to
//    the page they asked for instead of always landing on /dashboard
//    (resolveLoginNext validates it against open redirects on the client).
function redirectToLogin(request) {
  return NextResponse.redirect(buildLoginRedirectUrl(request.url), {
    headers: { "Cache-Control": "no-store" },
  });
}

// Public API paths — no auth required (LLM API has its own key auth inside handler).
const PUBLIC_API_PATHS = [
  "/api/health",
  "/api/locale",
  "/api/auth/login",
  "/api/auth/logout",
  "/api/auth/status",
  "/api/auth/oidc",
  "/api/auth/saml",
  // Pre-flight dashboard-password check for gated UI flows (same exposure
  // class as /api/auth/login; leaks nothing but ok).
  "/api/auth/verify-password",
  "/api/settings/require-login",
];

// Reachable without a session only from THIS machine (or with one from
// anywhere). Issue #9 item 11: /api/version and /api/init used to be public, so
// any remote caller could fingerprint the exact build and update state without
// authenticating. The consumers are all local — the CLI's stale-server probe and
// doctor reach http://127.0.0.1:<port>/api/version, desktop/main.js polls it for
// the update check — while the dashboard's Changelog modal fetches it with the
// user's session cookie, which the normal auth branch covers.
//
// NOTE: /api/version/shutdown and /api/version/update match this prefix too. They
// are listed in ALWAYS_PROTECTED, which is evaluated first, so they keep
// requiring a token.
const LOCAL_OR_AUTH_API_PATHS = [
  "/api/version",
  "/api/init",
  // 会话池（#150）：本机壳（CLI token）或已登录会话可达；站点表只回显 provider/
  // 槽位元数据，capture 落库走连接写路径，clear 删行——均需本机信任。
  // 注意：放在 LOCAL_OR_AUTH 而非 PUBLIC——捕获的 cookie 会落库，不能匿名可达。
  "/api/cookie-sites",
  // `10router verify --marker`: reports whether a literal occurs in this build's
  // client bundle — information the (unauthenticated) static assets already
  // carry — and nothing else. Loopback so it works for an instance whose data
  // dir is not the one the CLI derives its token from (isolated port, tests,
  // portable), where auto-derivation cannot produce the right token.
  "/api/build/marker",
];

// Public top-level prefixes (LLM API endpoints with their own API key auth).
// Public top-level prefixes (LLM API endpoints with their own API key auth).
// Keep root-level rewrites here too: middleware runs before Next.js rewrites,
// so "/responses" (rewritten to /api/v1/responses) would otherwise fall
// through the guard's catch-all and reach the LLM handler without a key.
const PUBLIC_PREFIXES = ["/v1", "/v1beta", "/api/v1", "/api/v1beta", "/codex", "/responses"];

// Always require JWT token regardless of requireLogin setting
const ALWAYS_PROTECTED = [
  "/api/shutdown",
  "/api/settings/database",
  "/api/version/shutdown",
  "/api/version/update",
  // Triggers the desktop shell's update flow via a data-dir marker — a
  // state-changing handoff that only the operator should be able to fire.
  "/api/version/shell-update",
  // Same-origin proxy to the loopback-only fnOS management panel (:20125),
  // which can restart, upload-overwrite, and upgrade the server.
  "/api/fnos-panel",
  "/api/oauth/cursor/auto-import",
  "/api/oauth/kiro/auto-import",
  "/api/oauth/zed/auto-import",
  "/api/oauth/xiaomi-mimo/desktop-status",
  "/api/oauth/xiaomi-mimo/desktop-kill",
  // Reads MiMo Desktop's local auth.json and returns the full sk- key —
  // credential-bearing like cursor/kiro auto-import, so it must never slip
  // through the requireLogin=false catch-all.
  "/api/oauth/xiaomi-mimo/auto-import",
  // OAuth credentials transfer: export dumps live tokens (encrypted by a
  // user passphrase AFTER the guard), import writes them. Even with
  // requireLogin=false these must demand credentials (export re-checks the
  // dashboard password inside). Exceptions, both passing to the route's own
  // re-auth: same-machine requests, and requests carrying the dashboard
  // password header — see the transfer branches in proxy().
  "/api/oauth/transfer/",
];

// Require auth, but allow through if requireLogin is disabled
const PROTECTED_API_PATHS = [
  "/api/settings",
  "/api/keys",
  "/api/providers",
  "/api/provider-nodes",
  "/api/proxy-pools",
  "/api/combos",
  "/api/models",
  "/api/usage",
  "/api/oauth",
  "/api/cloud",
  "/api/media-providers",
  "/api/pricing",
  "/api/tags",
  "/api/cli-tools",
  "/api/mcp",
  "/api/translator",
  "/api/tunnel",
];

// Routes that spawn child processes or read host secrets — restrict to localhost.
const LOCAL_ONLY_PATHS = [
  "/api/cli-tools/cowork-settings",
  "/api/cli-tools/antigravity-mitm",
  "/api/mcp/",
  "/api/tunnel/tailscale-install",
  "/api/tunnel/tailscale-enable",
  "/api/tunnel/tailscale-disable",
  "/api/tunnel/tailscale-check",
  "/api/tunnel/enable",
  "/api/tunnel/disable",
  "/api/oauth/cursor/auto-import",
  "/api/oauth/kiro/auto-import",
  "/api/oauth/zed/auto-import",
  // Host-secret reader (MiMo Desktop auth.json) — remote/LAN calls must never
  // reach it, matching the cursor/kiro auto-import siblings. desktop-status /
  // desktop-kill join them: process control on the host machine is exactly the
  // "spawn-capable" class this list exists for.
  "/api/oauth/xiaomi-mimo/auto-import",
  "/api/oauth/xiaomi-mimo/desktop-status",
  "/api/oauth/xiaomi-mimo/desktop-kill",
  "/api/auth/reset-password",
  "/api/headroom/start",
  "/api/headroom/stop",
  "/api/headroom/proxy",
];

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

// Accepts a Host header, a URL hostname or a raw socket address. Splitting on the first
// colon only works for IPv4 and would reduce every IPv6 form to "", so a dual-stack
// listener handing back ::ffff:127.0.0.1 would not read as loopback.
export function extractHostname(h) {
  if (!h) return "";
  let name = String(h).trim().toLowerCase();
  if (name.startsWith("[")) {
    const end = name.indexOf("]");
    if (end === -1) return "";
    name = name.slice(1, end);
  } else if (name.indexOf(":") !== -1 && name.indexOf(":") === name.lastIndexOf(":")) {
    name = name.slice(0, name.indexOf(":"));
  }
  if (name.startsWith("::ffff:")) name = name.slice(7);
  return name;
}

export function isLoopbackHostname(h) {
  const name = extractHostname(h);
  return LOOPBACK_HOSTS.has(name);
}

export function getTrustedHosts() {
  const list = new Set(LOOPBACK_HOSTS);
  if (process.env.TRUSTED_HOSTS) {
    for (const h of process.env.TRUSTED_HOSTS.split(",")) {
      const trimmed = extractHostname(h.trim());
      if (trimmed) list.add(trimmed);
    }
  }
  // Same fallback pair oidc.js/saml.js honor: NEXT_PUBLIC_BASE_URL is the
  // documented deployment env — a passwordless setup binding it to a LAN
  // hostname must still pass the Host check when browsed from the host itself.
  for (const env of [process.env.BASE_URL, process.env.NEXT_PUBLIC_BASE_URL]) {
    if (!env) continue;
    try {
      const u = new URL(env);
      const h = extractHostname(u.hostname);
      if (h) list.add(h);
    } catch {}
  }
  return list;
}

export function isAllowedHost(host) {
  const h = extractHostname(host);
  if (!h) return false;
  return getTrustedHosts().has(h);
}

function isLoopbackPeer(request) {
  if (hasTrustedPeerHeaders(request)) {
    return isLoopbackHostname(request.headers.get("x-10r-real-ip"));
  }
  // Bare `next dev` forks its server, so the wrapper never loads and no peer address
  // reaches us. Host is spoofable, so this stays confined to development.
  if (process.env.NODE_ENV === "development") {
    return isLoopbackHostname(request.headers.get("host"));
  }
  return false;
}

export function isLocalRequest(request) {
  // Stamped by custom-server.js when forwarding headers exist: request came through
  // a reverse proxy, so the loopback socket is the proxy hop, not the end-user.
  if (request.headers.get("x-10r-via-proxy")) return false;
  if (!isLoopbackPeer(request)) return false;

  // Issue #43 item 1: Host header validation against DNS rebinding attacks.
  // An external browser navigated to an attacker-controlled domain whose DNS
  // resolves to 127.0.0.1 hits the local socket with TCP peer 127.0.0.1, but
  // carries Host: attacker-domain.com. Demanding that Host matches a trusted
  // local hostname or TRUSTED_HOSTS ensures DNS rebinding cannot masquerade
  // as a trusted loopback call to bypass passwordless local access.
  const host = request.headers.get("host");
  if (host && !isAllowedHost(host)) return false;

  const origin = request.headers.get("origin");
  if (origin) {
    try {
      if (!isLoopbackHostname(new URL(origin).hostname)) return false;
    } catch { return false; }
  }
  return true;
}

function isPublicLlmApi(pathname) {
  return PUBLIC_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

function extractApiKey(request) {
  const authHeader = request.headers.get("Authorization");
  if (authHeader?.startsWith("Bearer ")) return authHeader.slice(7);
  const apiKeyHeader = request.headers.get("x-api-key");
  if (apiKeyHeader) return apiKeyHeader;
  const googleApiKeyHeader = request.headers.get("x-goog-api-key");
  if (googleApiKeyHeader) return googleApiKeyHeader;
  return request.nextUrl.searchParams?.get("key") || null;
}

async function hasValidApiKey(request) {
  const apiKey = extractApiKey(request);
  if (!apiKey) return false;
  return await validateApiKey(apiKey);
}

async function canAccessPublicLlmApi(request) {
  if (isLocalRequest(request)) return true;
  if (await hasValidCliToken(request)) return true;
  return await hasValidApiKey(request);
}

async function canAccessLocalOnlyRoute(request) {
  if (await hasValidCliToken(request)) return true;
  // Browser on host: loopback Host + Origin (blocks tunnel/CSRF) + auth (JWT or requireLogin=false)
  if (isLocalRequest(request) && await isAuthenticated(request)) return true;
  return false;
}

async function hasValidToken(request) {
  const token = request.cookies.get("auth_token")?.value;
  return await verifyDashboardAuthToken(token);
}

// Read settings directly from DB to avoid self-fetch deadlock in proxy
async function loadSettings() {
  try {
    return await getSettings();
  } catch {
    return null;
  }
}

async function isAuthenticated(request) {
  if (await hasValidToken(request)) return true;
  const settings = await loadSettings();
  if (settings && settings.requireLogin === false) return true;
  // Bootstrap state: no password hash, no INITIAL_PASSWORD, no SSO — there is no
  // secret a remote client could ever present, so remote clients are refused
  // (401 / login redirect) rather than handed a default. The operator on the
  // machine itself is let in so a password can be set; without this the guard
  // would deadlock the first-run experience (login needs a password, setting a
  // password needs auth). See dashboardSession.isDashboardAuthConfigured.
  if (!isDashboardAuthConfigured(settings) && isLocalRequest(request)) return true;
  return false;
}

function isPublicApi(pathname) {
  if (isPublicLlmApi(pathname)) return true;
  return PUBLIC_API_PATHS.some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

export const __test__ = {
  isLocalRequest,
  isPublicLlmApi,
  extractApiKey,
  canAccessPublicLlmApi,
  canAccessLocalOnlyRoute,
};

export async function proxy(request) {
  const { pathname } = request.nextUrl;

  // Quota-overview flood guard — the FIRST thing, before any settings read or
  // session/key crypto. The route-level guard (same shared budget) already
  // refuses storms before DB work, but every refused request still paid the
  // full guard: settings read + JWT verify + virtual-key AES decrypt — half a
  // core for pure refusals while a stale tab storms at ~260 req/s. Here a
  // refused request is a Map lookup and a 429. GET only (the route's only
  // verb); the shared bucket means guard + route count as one budget.
  if (request.method === "GET" && pathname === "/api/usage/quotas") {
    if (rateLimited(clientKey(request, { trustedPeer: hasTrustedPeerHeaders(request) }))) {
      return NextResponse.json(FLOOD_ERROR_BODY, FLOOD_RESPONSE_INIT);
    }
  }

  // "Dashboard: local-only" (Settings → Security, off by default).
  // Refuses non-loopback traffic to the management surface — dashboard HTML,
  // /api/* incl. providers / keys / usage. The LLM API is deliberately exempt:
  // it authenticates with per-key credentials and serving it over the LAN is the
  // product's main scenario, so this switch is about the admin UI and the
  // upstream credentials behind it, not about the gateway itself. Checked before
  // anything else so a remote caller cannot probe which routes exist.
  if (!isPublicLlmApi(pathname)) {
    const settings = await loadSettings();
    if (settings?.dashboardLocalOnly === true && !isLocalRequest(request)) {
      return NextResponse.json(
        { error: "The dashboard is set to local-only access (Settings → Security). Turn it off from the machine running 10Router to manage it remotely." },
        { status: 403 },
      );
    }
  }

  // Xiaomi Desktop credential detection + process control, from the machine
  // itself. auto-import is credential-BEARING (returns the Desktop sk- key) and
  // sits in BOTH the local-only and always-protected lists, so it must never
  // slip through the requireLogin=false catch-all — but those same gates lock
  // the LOCAL operator (no JWT on a免密 deployment) out of detecting their own
  // Desktop, which is what the modal's whole flow needs. This branch must sit
  // ABOVE the local-only gate (which answers 403 to remote and would otherwise
  // run first); same-machine requests pass, remote/LAN/CSRF fall through to
  // the gates' 403/401. desktop-status/desktop-kill ride along (status is
  // harmless; kill only ever targets this machine's own Desktop).
  if (
    (pathname === "/api/oauth/xiaomi-mimo/auto-import" ||
      pathname === "/api/oauth/xiaomi-mimo/desktop-status" ||
      (pathname === "/api/oauth/xiaomi-mimo/desktop-kill" && request.method === "POST")) &&
    isLocalRequest(request) &&
    (await isAuthenticated(request))
  ) {
    return NextResponse.next();
  }

  // Local-only gate for spawn-capable / host-secret routes.
  if (LOCAL_ONLY_PATHS.some((p) => pathname.startsWith(p))) {
    if (!(await canAccessLocalOnlyRoute(request))) {
      return NextResponse.json({ error: "Local only: CLI token required" }, { status: 403 });
    }
  }

  // Writes under /api/cli-tools/* reconfigure coding CLIs ON THE HOST: files
  // under the operator's home dir (~/.claude/settings.json, ~/.codex/…), with
  // an `env` the caller chooses — a remote session editing those repoints the
  // operator's own tools. Reads stay reachable for remote dashboards (status
  // pages); a write belongs to the machine itself, like the routes above.
  // cowork-mcp-tools is a fetch, not a host write, so it keeps its own guard.
  if (request.method !== "GET" && pathname.startsWith("/api/cli-tools/") && pathname !== "/api/cli-tools/cowork-mcp-tools") {
    if (!(await canAccessLocalOnlyRoute(request))) {
      return NextResponse.json({ error: "Local only: CLI token required" }, { status: 403 });
    }
  }

  // Usage-import self-serve: POST with explicit credentials (dashboard password
  // or virtual proxy key) is passed through to the route, which verifies them
  // itself — the guard's cookie/CLI-token check can't see these. Must sit above
  // the ALWAYS_PROTECTED prefix match on /api/settings/database.
  if (
    request.method === "POST" &&
    pathname === "/api/settings/database/import-usage" &&
    (readDashboardPassword(request) || extractApiKey(request))
  ) {
    return NextResponse.next();
  }

  // OAuth transfer IMPORT/EXPORT from the machine itself. The route is the real
  // authorization: import proves the export passphrase (GCM tag), export
  // re-authenticates the dashboard password (verifyDashboardPassword) and the
  // dump is additionally sealed under the user's own passphrase. With
  // requireLogin=false the local operator has no JWT to present, so the
  // ALWAYS_PROTECTED match below would lock them out of their own transfer
  // dialog entirely (import e.g. a CreditDaddy / 10router file; export MiMo
  // Desktop credentials). Loopback peer + loopback Origin (isLocalRequest)
  // keeps tunnels, LAN and cross-site pages out.
  if (
    request.method === "POST" &&
    (pathname === "/api/oauth/transfer/import" || pathname === "/api/oauth/transfer/export") &&
    isLocalRequest(request) &&
    (await isAuthenticated(request))
  ) {
    return NextResponse.next();
  }

  // IMPORT on a passwordless deployment (issue #104): requireLogin=false with no
  // dashboard credential of its own means verify-password and the password
  // header above are unusable by design — there is no password to know. The
  // route's own authorization is the transfer passphrase's GCM tag (an attacker
  // without it cannot forge a valid blob), so passing the guard through is safe:
  // these same LAN callers already reach every sibling /api/oauth/* write via
  // the requireLogin=false catch-all. Export stays ALWAYS_PROTECTED — it dumps
  // live tokens, and a passwordless deployment cannot re-auth anyone.
  // NOTE: this must sit ABOVE the local transfer branch — isAuthenticated()
  // returns true for ANY caller once requireLogin is off, so the local-only
  // condition there can never be met remotely and this case needs its own.
  if (
    request.method === "POST" &&
    pathname === "/api/oauth/transfer/import"
  ) {
    const settings = await loadSettings();
    if (settings && settings.requireLogin === false && !isDashboardAuthConfigured(settings)) {
      return NextResponse.next();
    }
  }

  // Same two paths carrying an explicit dashboard password header: the guard's
  // cookie/CLI-token checks cannot see a header credential, but the ROUTE is
  // the real authorization — export re-authenticates the password
  // (verifyDashboardPassword), import is sealed by the transfer passphrase's
  // GCM tag. requireLogin=false deployments (LAN/NAS) have no JWT by design,
  // and their remote operator's transfer dialog — plus CreditDaddy's remote
  // channel — otherwise dies at this guard with 401 before the route's own
  // re-auth ever runs. Same self-authenticating pattern as the import-usage
  // branch above; cross-site pages cannot forge the custom header without a
  // preflight this guard never grants, and a guessed password still fails the
  // route's bcrypt check. No header → ALWAYS_PROTECTED as before.
  if (
    request.method === "POST" &&
    (pathname === "/api/oauth/transfer/import" || pathname === "/api/oauth/transfer/export") &&
    readDashboardPassword(request)
  ) {
    return NextResponse.next();
  }

  // Always protected - require valid JWT or local CLI token (machineId-based).
  if (ALWAYS_PROTECTED.some((p) => pathname.startsWith(p))) {
    if ((await hasValidCliToken(request)) || (await hasValidToken(request)))
      return NextResponse.next();
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  if (isPublicLlmApi(pathname)) {
    if (await canAccessPublicLlmApi(request)) return NextResponse.next();
    return NextResponse.json({ error: "API key required for remote API access" }, { status: 401 });
  }

  // Version/init info: local callers (CLI, tray, same-machine dashboard) as
  // before, plus any authenticated session — but no longer an open book to the
  // network (issue #9, item 11).
  if (LOCAL_OR_AUTH_API_PATHS.some((p) => pathname === p || pathname.startsWith(`${p}/`))) {
    if (isLocalRequest(request) || (await hasValidCliToken(request)) || (await isAuthenticated(request))) {
      return NextResponse.next();
    }
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  // Read-only provider quota overview for external dashboards (e.g. CreditDaddy):
  // a dashboard virtual key (sk-…) is enough, the same trust level as the
  // usage-import self-serve path. GET only; the route returns no credentials.
  if (request.method === "GET" && pathname === "/api/usage/quotas" && (await hasValidApiKey(request))) {
    return NextResponse.next();
  }

  // Quota PUSH counterpart of the line above: external companion apps (e.g.
  // CreditDaddy) post parsed quota NUMBERS for display-only cards. POST/DELETE
  // on /api/external-quota/<source> passes with a virtual key or the CLI
  // token; the route verifies again itself — under requireLogin=false the
  // catch-all below would let any LAN writer through unauthenticated, and the
  // payload whitelist (src/lib/externalQuota.js) is what keeps this path
  // display-only. GET on the prefix stays behind the normal auth (dashboard).
  if (
    (request.method === "POST" || request.method === "DELETE") &&
    pathname.startsWith("/api/external-quota/") &&
    ((await hasValidApiKey(request)) || (await hasValidCliToken(request)))
  ) {
    return NextResponse.next();
  }

  // Agent-managed custom provider write (POST create node / add connection) may
  // use a dashboard virtual key, so remote agents (e.g. CreditDaddy's account
  // sync) can self-serve connections without a CLI token. Only the bare root
  // paths + POST match; list/update/delete on [id] routes stay protected.
  // (issue #38: this used to live inside the ALWAYS_PROTECTED branch, which
  // never matches these paths, so the exception was dead code and every
  // remote virtual-key write fell through to the deny-by-default 401.)
  if (
    request.method === "POST" &&
    (pathname === "/api/provider-nodes" || pathname === "/api/providers") &&
    (await hasValidApiKey(request))
  ) {
    return NextResponse.next();
  }

  // DuMate bookmarklet cookie-import: the cross-site POST from *.baidu.com
  // cannot carry the SameSite=Lax session cookie, so it replays the one-time
  // `ot` token issued to an authenticated session by import-init. The ROUTE is
  // the real authorization — it consumes the single-use token (10 min TTL) and
  // rejects anything else. Same self-authenticating pattern as the
  // transfer/import branches above.
  if (
    pathname === "/api/oauth/dumate/import" &&
    (request.method === "OPTIONS" ||
      (request.method === "POST" && new URL(request.url).searchParams.get("ot")))
  ) {
    return NextResponse.next();
  }

  // WPS 灵犀 bookmarklet session-capture: same one-time-ot pattern as the
  // DuMate branch above — the cross-site POST from lingxi.kdocs.cn replays the
  // ot minted by /api/oauth/lingxi/import-init, and the route consumes it.
  if (
    pathname === "/api/oauth/lingxi/import" &&
    (request.method === "OPTIONS" ||
      (request.method === "POST" && new URL(request.url).searchParams.get("ot")))
  ) {
    return NextResponse.next();
  }

  // Deny-by-default for /api/* — public allow-list bypasses, everything else requires auth.
  if (pathname.startsWith("/api/")) {
    if (isPublicApi(pathname)) return NextResponse.next();
    if (await hasValidCliToken(request) || await isAuthenticated(request))
      return NextResponse.next();
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  // Protect all dashboard routes
  if (pathname.startsWith("/dashboard")) {
    let requireLogin = true;
    let tunnelDashboardAccess = true;
    let dashboardSettings = null;

    try {
      const settings = await loadSettings();
      dashboardSettings = settings;
      if (settings) {
        requireLogin = settings.requireLogin !== false;
        tunnelDashboardAccess = settings.tunnelDashboardAccess === true;

        // Block tunnel/tailscale access if disabled (redirect to login)
        if (!tunnelDashboardAccess) {
          const host = (request.headers.get("host") || "").split(":")[0].toLowerCase();
          const tunnelHost = settings.tunnelUrl ? new URL(settings.tunnelUrl).hostname.toLowerCase() : "";
          const tailscaleHost = settings.tailscaleUrl ? new URL(settings.tailscaleUrl).hostname.toLowerCase() : "";
          if ((tunnelHost && host === tunnelHost) || (tailscaleHost && host === tailscaleHost)) {
            return redirectToLogin(request);
          }
        }
      }
    } catch {
      // On error, keep defaults (require login, block tunnel)
    }

    // If login not required, allow through
    if (!requireLogin) return NextResponse.next();

    // Bootstrap state (see isAuthenticated): with nothing configured at all, a
    // remote client has no secret to present — it gets the login page, which
    // explains that the first password has to be set on the machine itself. The
    // loopback operator is let straight in so they *can* set one. This HTML
    // branch reads the cookie directly rather than going through
    // isAuthenticated, so it needs its own copy of the rule.
    if (!isDashboardAuthConfigured(dashboardSettings) && isLocalRequest(request)) {
      return NextResponse.next();
    }

    // Verify JWT token
    const token = request.cookies.get("auth_token")?.value;
    if (token) {
      if (await verifyDashboardAuthToken(token)) {
        return NextResponse.next();
      } else {
        return redirectToLogin(request);
      }
    }

    return redirectToLogin(request);
  }

  // Redirect / to /dashboard if logged in, or /dashboard if it's the root
  if (pathname === "/") {
    return NextResponse.redirect(new URL("/dashboard", request.url));
  }

  return NextResponse.next();
}
