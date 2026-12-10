// Issue #210 — "after logging in, the Quota tracker keeps bouncing back to
// /login": the guard's 307 to /login is cached by the Next.js client router
// per route segment and replayed after re-login, so re-logging in never helps
// and only a hard refresh (which clears the cache) recovers.
//
// Fix contract pinned here:
//  1. Every /dashboard 307 to /login carries `Cache-Control: no-store`, so
//     the redirect is never written into the router cache in the first place.
//  2. The redirect carries `?next=<original path>`, and the login page
//     navigates back to it after a successful login (validated against open
//     redirects by resolveLoginNext).
import { describe, it, expect, vi, beforeEach } from "vitest";
import fs from "node:fs";

import { resolveLoginNext, buildLoginRedirectUrl } from "../../src/shared/utils/loginRedirect.js";

const mocks = vi.hoisted(() => ({
  nextResponse: Symbol("next"),
  jsonResponse: vi.fn((body, init) => ({
    status: init?.status || 200,
    body,
  })),
  getSettings: vi.fn(),
  validateApiKey: vi.fn(),
  getConsistentMachineId: vi.fn(),
  verifyDashboardAuthToken: vi.fn(),
  isDashboardAuthConfigured: vi.fn(() => true),
}));

vi.mock("next/server", () => ({
  NextResponse: {
    next: vi.fn(() => mocks.nextResponse),
    json: mocks.jsonResponse,
    redirect: vi.fn((url, init) => ({ status: 307, url, ...(init || {}) })),
  },
}));

vi.mock("@/lib/localDb", () => ({
  getSettings: mocks.getSettings,
  validateApiKey: mocks.validateApiKey,
}));

vi.mock("@/shared/utils/machineId", () => ({
  getConsistentMachineId: mocks.getConsistentMachineId,
}));

vi.mock("@/lib/auth/dashboardSession", () => ({
  verifyDashboardAuthToken: mocks.verifyDashboardAuthToken,
  isDashboardAuthConfigured: mocks.isDashboardAuthConfigured,
}));

const { proxy } = await import("../../src/dashboardGuard.js");

const PEER_TOKEN = "peer-token-fixture";

function request(pathname, headers = {}) {
  const normalizedHeaders = new Headers(headers);
  return {
    nextUrl: { pathname, searchParams: new URL(`http://localhost${pathname}`).searchParams },
    headers: normalizedHeaders,
    cookies: { get: vi.fn(() => undefined) },
    url: `http://localhost${pathname}`,
  };
}

// A request that actually came through custom-server.js: peer IP stamped from the TCP
// socket and proven by the per-process secret.
function localRequest(pathname, headers = {}) {
  return request(pathname, { "x-10r-peer-token": PEER_TOKEN, "x-10r-real-ip": "127.0.0.1", ...headers });
}

describe("issue #210: resolveLoginNext validates the post-login return target", () => {
  it("falls back to /dashboard when next is absent or not a string", () => {
    for (const next of [null, undefined, "", 42, {}]) {
      expect(resolveLoginNext(next)).toBe("/dashboard");
    }
  });

  it("accepts same-site /dashboard paths unchanged", () => {
    expect(resolveLoginNext("/dashboard/quota")).toBe("/dashboard/quota");
    expect(resolveLoginNext("/dashboard")).toBe("/dashboard");
    expect(resolveLoginNext("/dashboard/")).toBe("/dashboard/");
  });

  it("trims surrounding whitespace", () => {
    expect(resolveLoginNext("  /dashboard/quota  ")).toBe("/dashboard/quota");
  });

  it("rejects off-site and non-dashboard targets (no open redirect)", () => {
    for (const next of [
      "https://evil.example/",
      "//evil.example/",
      "http://localhost/dashboard",
      "/login",
      "/dashboard\\..\\..\\etc",
      "dashboard/quota",
    ]) {
      expect(resolveLoginNext(next)).toBe("/dashboard");
    }
  });
});

describe("issue #210: buildLoginRedirectUrl preserves the original path as ?next=", () => {
  it("builds /login?next=<encoded pathname> on the same origin", () => {
    const url = buildLoginRedirectUrl("http://localhost:20128/dashboard/quota");

    expect(url.origin).toBe("http://localhost:20128");
    expect(url.pathname).toBe("/login");
    expect(url.searchParams.get("next")).toBe("/dashboard/quota");
    expect(url.href).toContain("/login?next=%2Fdashboard%2Fquota");
  });
});

describe("issue #210: dashboard guard login redirects are uncached and carry ?next=", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.TENROUTER_PEER_TOKEN = PEER_TOKEN;
    mocks.getSettings.mockResolvedValue({ requireLogin: true });
    mocks.validateApiKey.mockResolvedValue(false);
    mocks.getConsistentMachineId.mockResolvedValue("cli-token");
    mocks.verifyDashboardAuthToken.mockResolvedValue(false);
    mocks.isDashboardAuthConfigured.mockReturnValue(true);
  });

  it("session-less /dashboard/quota → 307 /login?next=... with Cache-Control: no-store", async () => {
    const response = await proxy(request("/dashboard/quota", { host: "router.example.com" }));

    expect(response.status).toBe(307);
    expect(String(response.url)).toContain("/login?next=%2Fdashboard%2Fquota");
    expect(response.headers["Cache-Control"]).toBe("no-store");
  });

  it("invalid-token request gets the same uncached redirect", async () => {
    const req = request("/dashboard/quota", { host: "router.example.com" });
    req.cookies.get = vi.fn(() => ({ value: "stale-token" }));

    const response = await proxy(req);

    expect(response.status).toBe(307);
    expect(String(response.url)).toContain("/login?next=%2Fdashboard%2Fquota");
    expect(response.headers["Cache-Control"]).toBe("no-store");
  });

  it("a valid token still passes through untouched", async () => {
    mocks.verifyDashboardAuthToken.mockResolvedValue(true);
    const req = request("/dashboard/quota", { host: "router.example.com" });
    req.cookies.get = vi.fn(() => ({ value: "valid-token" }));

    const response = await proxy(req);

    expect(response).toBe(mocks.nextResponse);
  });

  it("the tunnel-blocked branch redirect is uncached too", async () => {
    mocks.getSettings.mockResolvedValue({
      requireLogin: true,
      tunnelDashboardAccess: false,
      tunnelUrl: "https://tun.example.com",
    });

    const response = await proxy(request("/dashboard/quota", { host: "tun.example.com" }));

    expect(response.status).toBe(307);
    expect(String(response.url)).toContain("/login?next=%2Fdashboard%2Fquota");
    expect(response.headers["Cache-Control"]).toBe("no-store");
  });
});

describe("issue #210: login page and guard wiring", () => {
  const loginSource = fs.readFileSync(new URL("../../src/app/login/page.js", import.meta.url), "utf8");
  const guardSource = fs.readFileSync(new URL("../../src/dashboardGuard.js", import.meta.url), "utf8");

  it("the guard never emits a bare /login redirect without no-store", () => {
    expect(guardSource).not.toMatch(/NextResponse\.redirect\(new URL\("\/login", request\.url\)\)/);
    expect(guardSource).toMatch(/Cache-Control["']?\s*:\s*["']no-store["']/);
  });

  it("the login page reads ?next= and navigates to the validated target", () => {
    expect(loginSource).toMatch(/URLSearchParams\(window\.location\.search\)\.get\("next"\)/);
    expect(loginSource).toMatch(/window\.location\.assign\(resolveLoginNext\(next\)\)/);
  });

  it("the login page no longer hardcodes the /dashboard landing", () => {
    expect(loginSource).toContain("@/shared/utils/loginRedirect");
    expect(loginSource).not.toMatch(/window\.location\.assign\("\/dashboard"\)/);
  });
});
