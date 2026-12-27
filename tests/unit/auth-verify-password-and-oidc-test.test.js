/**
 * Two auth hardenings of 2026-12-28:
 *
 *   - POST /api/auth/verify-password is public and checks the dashboard
 *     password. It had no lockout, so it was a password oracle at line speed
 *     that bypassed the progressive limiter /api/auth/login uses. It now
 *     shares that limiter (same IP bucket).
 *
 *   - POST /api/auth/oidc/test takes an issuer from the body and, when the
 *     body omitted `clientSecret`, fell back to the STORED client secret —
 *     posting it to whatever token endpoint the caller-typed issuer named.
 *     The stored secret may now only travel to the stored issuer.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  jsonResponse: vi.fn((body, init) => ({ status: init?.status || 200, body, headers: init?.headers || {} })),
  verifyDashboardPassword: vi.fn(),
  verifyDashboardAuthToken: vi.fn(),
  checkLock: vi.fn(),
  recordFail: vi.fn(),
  recordSuccess: vi.fn(),
  getClientIp: vi.fn(() => "203.0.113.9"),
  getSettings: vi.fn(),
  fetchOidcDiscovery: vi.fn(),
  getPublicOrigin: vi.fn(() => "http://localhost:20128"),
  probeOidcClientSecret: vi.fn(),
}));

vi.mock("next/server", () => ({ NextResponse: { json: mocks.jsonResponse, redirect: vi.fn(), next: vi.fn() } }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => ({ value: "jwt" }) }) }));
vi.mock("@/lib/auth/dashboardSession", () => ({
  verifyDashboardPassword: mocks.verifyDashboardPassword,
  verifyDashboardAuthToken: mocks.verifyDashboardAuthToken,
}));
vi.mock("@/lib/auth/loginLimiter", () => ({
  checkLock: mocks.checkLock,
  recordFail: mocks.recordFail,
  recordSuccess: mocks.recordSuccess,
  getClientIp: mocks.getClientIp,
}));
vi.mock("@/lib/localDb", () => ({ getSettings: mocks.getSettings }));
vi.mock("@/lib/auth/oidc", () => ({
  fetchOidcDiscovery: mocks.fetchOidcDiscovery,
  getPublicOrigin: mocks.getPublicOrigin,
  probeOidcClientSecret: mocks.probeOidcClientSecret,
}));

const { POST: verifyPassword } = await import("../../src/app/api/auth/verify-password/route.js");
const { POST: oidcTest } = await import("../../src/app/api/auth/oidc/test/route.js");

const post = (body) => ({ headers: new Headers(), json: async () => body });

describe("POST /api/auth/verify-password — behind the login limiter", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.checkLock.mockReturnValue({ locked: false });
  });

  it("a wrong password is recorded as a failure for that IP", async () => {
    mocks.verifyDashboardPassword.mockResolvedValue(false);
    const res = await verifyPassword(post({ password: "nope" }));
    expect(res.status).toBe(401);
    expect(mocks.recordFail).toHaveBeenCalledWith("203.0.113.9");
    expect(mocks.recordSuccess).not.toHaveBeenCalled();
  });

  it("the right password clears the bucket", async () => {
    mocks.verifyDashboardPassword.mockResolvedValue(true);
    const res = await verifyPassword(post({ password: "yes" }));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
    expect(mocks.recordSuccess).toHaveBeenCalledWith("203.0.113.9");
  });

  it("a locked-out IP gets 429 before any password check", async () => {
    mocks.checkLock.mockReturnValue({ locked: true, retryAfter: 120 });
    const res = await verifyPassword(post({ password: "yes" }));
    expect(res.status).toBe(429);
    expect(res.headers["Retry-After"]).toBe("120");
    expect(mocks.verifyDashboardPassword).not.toHaveBeenCalled();
  });
});

describe("POST /api/auth/oidc/test — the stored secret only goes to the stored issuer", () => {
  const STORED_ISSUER = "https://idp.example.com";
  const EVIL_ISSUER = "https://evil.example.com";

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.verifyDashboardAuthToken.mockResolvedValue(true);
    mocks.getSettings.mockResolvedValue({ requireLogin: true, oidcIssuerUrl: STORED_ISSUER, oidcClientId: "client-1", oidcClientSecret: "stored-secret" });
    mocks.fetchOidcDiscovery.mockImplementation(async (issuer) => ({
      authorization_endpoint: `${issuer}/auth`,
      token_endpoint: `${issuer}/token`,
      jwks_uri: `${issuer}/jwks`,
    }));
    mocks.probeOidcClientSecret.mockResolvedValue({ tested: false });
  });

  const probedWith = () => mocks.probeOidcClientSecret.mock.calls[0]?.[0];

  it("a caller-typed issuer without a secret sends NO secret", async () => {
    const res = await oidcTest(post({ issuerUrl: EVIL_ISSUER }));
    expect(res.status).toBe(200);
    expect(mocks.fetchOidcDiscovery).toHaveBeenCalledWith(EVIL_ISSUER);
    expect(probedWith()).toMatchObject({ tokenEndpoint: `${EVIL_ISSUER}/token`, clientSecret: "" });
  });

  it("no issuer in the body: the stored issuer gets the stored secret", async () => {
    await oidcTest(post({}));
    expect(mocks.fetchOidcDiscovery).toHaveBeenCalledWith(STORED_ISSUER);
    expect(probedWith()).toMatchObject({ tokenEndpoint: `${STORED_ISSUER}/token`, clientSecret: "stored-secret" });
  });

  it("typing the stored issuer verbatim still reuses the stored secret", async () => {
    await oidcTest(post({ issuerUrl: STORED_ISSUER }));
    expect(probedWith()).toMatchObject({ clientSecret: "stored-secret" });
  });

  it("a typed secret is used as typed, for any issuer", async () => {
    await oidcTest(post({ issuerUrl: EVIL_ISSUER, clientSecret: "typed-secret" }));
    expect(probedWith()).toMatchObject({ clientSecret: "typed-secret" });
  });
});
