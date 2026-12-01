import crypto from "crypto";
import { FREEBUFF_CONFIG } from "open-sse/config/freebuff.js";

// Freebuff — the CLI's device-code login (freebuff.com, no OAuth client).
// 1. POST /api/auth/cli/code {fingerprintId}
//    → {fingerprintId, fingerprintHash, loginUrl:"https://freebuff.com/login?auth_code=…", expiresAt, expiresInMs}
// 2. The user opens loginUrl and signs in (Google/GitHub; new accounts may be
//    asked to verify a phone number on the site).
// 3. GET /api/auth/cli/status?fingerprintId&fingerprintHash&expiresAt
//    → 401 {"error":"Authentication failed"} until approved, then
//      {user:{id, name, email, authToken, fingerprintId, fingerprintHash, …}}
// The three poll parameters ride in device_code (base64url JSON), so the
// dashboard's generic device-code polling needs no extra fields.
const headers = { "Content-Type": "application/json", Accept: "application/json" };

export function newFreebuffFingerprint() {
  return `${FREEBUFF_CONFIG.fingerprintPrefix}${crypto.randomBytes(6).toString("base64url").slice(0, 8)}`;
}

export function packFreebuffDeviceCode({ fingerprintId, fingerprintHash, expiresAt }) {
  return Buffer.from(JSON.stringify({ f: fingerprintId, h: fingerprintHash, e: String(expiresAt) })).toString("base64url");
}

export function unpackFreebuffDeviceCode(code) {
  try {
    const o = JSON.parse(Buffer.from(String(code), "base64url").toString("utf8"));
    if (o?.f && o?.h && o?.e) return { fingerprintId: o.f, fingerprintHash: o.h, expiresAt: o.e };
  } catch {
    // fall through
  }
  return null;
}

const freebuff = {
  config: FREEBUFF_CONFIG,
  flowType: "device_code",
  requestDeviceCode: async (config) => {
    const fingerprintId = newFreebuffFingerprint();
    const res = await fetch(config.loginCodeUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({ fingerprintId }),
      signal: AbortSignal.timeout(config.requestTimeoutMs),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.loginUrl || !data?.fingerprintHash || !data?.expiresAt) {
      throw new Error(`Freebuff login code failed: ${data?.error || data?.message || res.status}`);
    }
    const expiresInMs = Number(data.expiresInMs) || Number(data.expiresAt) - Date.now();
    return {
      device_code: packFreebuffDeviceCode({
        fingerprintId: data.fingerprintId || fingerprintId,
        fingerprintHash: data.fingerprintHash,
        expiresAt: data.expiresAt,
      }),
      // No user code: the one-time auth_code is inside the login URL.
      verification_uri: data.loginUrl,
      verification_uri_complete: data.loginUrl,
      interval: config.pollInterval / 1000,
      expires_in: expiresInMs > 0 ? Math.floor(expiresInMs / 1000) : undefined,
    };
  },
  pollToken: async (config, deviceCode) => {
    const p = unpackFreebuffDeviceCode(deviceCode);
    if (!p) return { ok: false, data: { error: "invalid_device_code" } };
    if (Number(p.expiresAt) && Date.now() > Number(p.expiresAt)) {
      return { ok: false, data: { error: "expired_token", error_description: "Freebuff login link expired; start again" } };
    }
    const url = new URL(config.loginStatusUrl);
    url.searchParams.set("fingerprintId", p.fingerprintId);
    url.searchParams.set("fingerprintHash", p.fingerprintHash);
    url.searchParams.set("expiresAt", p.expiresAt);
    const res = await fetch(url, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(config.requestTimeoutMs) });
    const data = await res.json().catch(() => ({}));
    const user = data?.user;
    if (res.ok && typeof user?.authToken === "string" && user.authToken) {
      return {
        ok: true,
        data: {
          access_token: user.authToken,
          user: { id: user.id, name: user.name, email: user.email },
          fingerprintId: user.fingerprintId || p.fingerprintId,
        },
      };
    }
    // The official CLI keeps polling through 401 "Authentication failed"
    // (not signed in yet) and through transient 5xx / 429.
    if (res.status === 401 || res.status === 429 || res.status >= 500 || (res.ok && !user)) {
      return { ok: true, data: { error: res.status === 429 ? "slow_down" : "authorization_pending" } };
    }
    return { ok: false, data: { error: data?.error || `http_${res.status}`, error_description: data?.message } };
  },
  mapTokens: (tokens) => ({
    accessToken: tokens.access_token,
    // Long-lived account token: no expiry clock and no refresh endpoint.
    expiresIn: undefined,
    email: tokens.user?.email || undefined,
    name: tokens.user?.name || undefined,
    displayName: tokens.user?.name || tokens.user?.email || undefined,
    providerSpecificData: {
      userId: String(tokens.user?.id || ""),
      fingerprintId: tokens.fingerprintId || "",
    },
  }),
};

export default freebuff;
