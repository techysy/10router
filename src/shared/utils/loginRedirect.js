// Issue #210 — login-redirect helpers.
//
// The dashboard guard answers unauthenticated /dashboard requests with a 307
// to /login. The Next.js client router caches that redirect **per route
// segment**, so a redirect fetched while the session was dead keeps being
// replayed after re-login ("quota tracker bounces back to /login no matter
// how many times you log in; only a hard refresh recovers"). Two parts of the
// fix live here:
//
//  1. `buildLoginRedirectUrl` — the guard builds every /login redirect through
//     this so the redirect always carries `Cache-Control: no-store` (see
//     dashboardGuard) and `?next=<original path>`, letting the login page send
//     the operator back to the page they asked for instead of always landing
//     on /dashboard.
//
//  2. `resolveLoginNext` — validates a `next` value before it is used as a
//     navigation target. Only same-site `/dashboard…` paths pass; anything
//     off-site (`https://`, protocol-relative `//`, another host) or malformed
//     falls back to `/dashboard`, so the `?next=` parameter cannot become an
//     open redirect.

export const DASHBOARD_LANDING = "/dashboard";

/**
 * Resolve the post-login landing target from a `?next=` value.
 * Accepts only a same-site path under /dashboard (no backslashes, no other
 * hosts); anything else falls back to /dashboard.
 *
 * @param {unknown} next - raw `next` query value
 * @returns {string} a safe navigation target
 */
export function resolveLoginNext(next) {
  if (typeof next !== "string") return DASHBOARD_LANDING;
  const trimmed = next.trim();
  if (
    trimmed === DASHBOARD_LANDING ||
    trimmed.startsWith(`${DASHBOARD_LANDING}/`) ||
    trimmed.startsWith(`${DASHBOARD_LANDING}?`)
  ) {
    return trimmed;
  }
  return DASHBOARD_LANDING;
}

/**
 * Build the /login redirect URL for an unauthenticated dashboard request:
 * same origin as the request, `?next=<encoded pathname>` preserved.
 * Callers must pass the response `init` with `Cache-Control: no-store`
 * (see dashboardGuard) — a redirect without it can be cached and replayed by
 * the client router cache.
 *
 * @param {string} requestUrl - the full request URL being redirected from
 * @returns {URL} /login?next=... on the same origin
 */
export function buildLoginRedirectUrl(requestUrl) {
  const url = new URL("/login", requestUrl);
  url.searchParams.set("next", new URL(requestUrl).pathname);
  return url;
}
