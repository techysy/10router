/**
 * Resolve custom headers for specific endpoints on compatible nodes.
 *
 * Background (Issue #92):
 * Certain upstream providers (such as iFlytek Loomy, custom internal gateways, etc.) require
 * different authentication headers for different endpoints:
 *   - POST /chat/completions -> Authorization: Bearer <token>
 *   - GET /models -> token: <token> (sending Bearer returns 100002 "missing token")
 *
 * This utility allows declaring an `authHeaders` template object on provider nodes or connections:
 * {
 *   "models": {
 *     "token": "{apiKey}"
 *   }
 * }
 *
 * When an endpoint template matches:
 * 1. Placeholders `{apiKey}` and `{token}` are replaced with the actual API key.
 * 2. If the template defines custom authentication headers and does NOT explicitly include
 *    "Authorization", the default "Authorization: Bearer <key>" is stripped so upstream
 *    gateways won't fail due to unexpected headers.
 *
 * ⚠️ Issue #180: only the "models" endpoint is consumed today — every call site passes
 * "models" and nothing on the request path reads "chat" / "responses" keys. Such keys
 * used to be accepted, persisted and echoed back while silently doing nothing (and
 * being wiped on the next UI save). Save paths normalize through
 * normalizeAuthHeaders() so unknown endpoint keys are dropped loudly instead.
 */

// Endpoints that actually consume authHeaders at request time. Extend this list
// together with wiring the endpoint into the executor request path — a key here
// promises the key works.
export const AUTH_HEADER_ENDPOINTS = ["models"];

export function resolveEndpointAuthHeaders(authHeaders, endpoint, apiKey, defaultHeaders = {}) {
  const template = authHeaders?.[endpoint];
  if (!template || typeof template !== "object" || Object.keys(template).length === 0) {
    return { ...defaultHeaders };
  }

  const resolved = { ...defaultHeaders };
  const key = apiKey || "";

  // If the template specifies headers without an Authorization header,
  // strip standard Authorization to prevent conflicting authentication middleware
  const hasExplicitAuth = Object.keys(template).some(
    (k) => k.toLowerCase() === "authorization"
  );
  if (!hasExplicitAuth) {
    delete resolved["Authorization"];
    delete resolved["authorization"];
  }

  for (const [headerName, headerValue] of Object.entries(template)) {
    if (typeof headerValue === "string") {
      resolved[headerName] = headerValue
        .replaceAll("{apiKey}", key)
        .replaceAll("{token}", key);
    } else if (headerValue != null) {
      resolved[headerName] = String(headerValue);
    }
  }

  return resolved;
}

/**
 * Keep only endpoint keys that are actually consumed (see AUTH_HEADER_ENDPOINTS),
 * dropping anything else instead of persisting a key that looks wired up but is
 * never read on the request path (issue #180). Values that are not plain objects
 * are dropped too — resolveEndpointAuthHeaders ignores them anyway.
 */
export function normalizeAuthHeaders(authHeaders) {
  if (!authHeaders || typeof authHeaders !== "object") return null;
  const out = {};
  for (const endpoint of AUTH_HEADER_ENDPOINTS) {
    const template = authHeaders[endpoint];
    if (template && typeof template === "object") out[endpoint] = template;
  }
  return Object.keys(out).length ? out : null;
}

/**
 * Endpoint keys that normalization would drop — surfaced to the caller as a
 * warning so an API-written "authHeaders.responses" fails visibly, not silently.
 */
export function droppedAuthHeaderEndpoints(authHeaders) {
  if (!authHeaders || typeof authHeaders !== "object") return [];
  return Object.keys(authHeaders).filter((endpoint) => !AUTH_HEADER_ENDPOINTS.includes(endpoint));
}

/**
 * One shared warning string for save responses so an API-written unknown key
 * fails visibly instead of silently doing nothing (issue #180).
 */
export function authHeadersDropWarning(droppedEndpoints) {
  return `authHeaders 目前只实现 models 端点（chat / responses 等键在请求期不会被读取），已忽略未知端点键：${droppedEndpoints.join(", ")}`;
}
