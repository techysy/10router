// Per-client flood guard for GET /api/usage/quotas — shared by the middleware
// guard (src/dashboardGuard.js) and the route itself, so both count against ONE
// budget per client no matter which layer refuses first.
//
// Why the middleware needs it: an old dashboard tab (≤1.8.7-test.10) keyed its
// load effect on a fresh array from each response, so every answer triggered the
// next request (~260 req/s measured). The route-level guard (1423dd5bb) already
// answers 429 before any DB read — but every storm request still ran the whole
// guard first: settings read + session JWT verify + virtual-key AES decrypt.
// That alone pinned ~half a core while the flood was being refused. Checking
// the budget at the TOP of proxy() turns a refused request into a Map lookup
// and a 429 — no settings read, no crypto.
//
// 429 also BREAKS the old client's self-exciting loop: it only re-fires after a
// successful response lands in setConnections.

export const RATE_LIMIT_WINDOW_MS = 10_000;
export const RATE_LIMIT_MAX = 30; // per client per window (≈3/s sustained)
const rateBuckets = new Map(); // client key → { windowStart, count }

// Client identity for bucketing, in trust order:
//  1. x-10r-real-ip — only when custom-server.js proved it stamped the header
//     (per-process peer token; see src/lib/auth/trustedPeer.js). Under a loopback
//     reverse proxy this is the real end-user, not the proxy hop.
//  2. the TCP socket address on the route's raw request (unspoofable —
//     custom-server.js strips attacker-controlled forwarding headers).
//  3. a shared "unknown" bucket (tests, exotic adapters without either signal).
// A bare client-supplied x-real-ip is deliberately NOT trusted here.
export function clientKey(request, { trustedPeer = false } = {}) {
  const stamped = trustedPeer ? request?.headers?.get?.("x-10r-real-ip") : null;
  return stamped
    || request?.socket?.remoteAddress
    || "unknown";
}

export function rateLimited(key, now = Date.now()) {
  let bucket = rateBuckets.get(key);
  if (!bucket || now - bucket.windowStart >= RATE_LIMIT_WINDOW_MS) {
    bucket = { windowStart: now, count: 0 };
    rateBuckets.set(key, bucket);
    // Bound the map: idle clients expire naturally on their next call, but a
    // spray of spoofed keys must not grow it without limit.
    if (rateBuckets.size > 1024) {
      for (const [k, b] of rateBuckets) {
        if (now - b.windowStart >= RATE_LIMIT_WINDOW_MS) rateBuckets.delete(k);
      }
    }
  }
  bucket.count += 1;
  return bucket.count > RATE_LIMIT_MAX;
}

export const FLOOD_RESPONSE_INIT = {
  status: 429,
  headers: { "Retry-After": String(Math.ceil(RATE_LIMIT_WINDOW_MS / 1000)) },
};
export const FLOOD_ERROR_BODY = { error: "Too many quota overview requests — slow down" };

export const __test__ = { rateBuckets };