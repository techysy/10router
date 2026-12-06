import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Flood guard at the TOP of the middleware guard: a storm on GET
// /api/usage/quotas must be refused with 429 BEFORE any settings read, JWT
// verify or virtual-key AES decrypt — the route-level refusal alone still paid
// the full guard per request (measured ~half a core of pure refusals).

const mocks = vi.hoisted(() => ({
  nextResponse: Symbol("next"),
  jsonResponse: vi.fn((body, init) => ({ status: init?.status || 200, body, headers: init?.headers })),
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
    redirect: vi.fn((url) => ({ status: 307, url })),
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

const PEER = "peer-token-fixture";

function req(pathname, ip, { method = "GET", cookie } = {}) {
  return {
    nextUrl: { pathname, searchParams: new URL(`http://x${pathname}`).searchParams },
    headers: new Headers({ "x-10r-peer-token": PEER, "x-10r-real-ip": ip, host: "nas.local:20127" }),
    cookies: { get: vi.fn(() => (cookie ? { value: cookie } : undefined)) },
    url: `http://nas.local${pathname}`,
    method,
  };
}

async function load() {
  vi.resetModules();
  const guard = await import("../../src/dashboardGuard.js");
  const flood = await import("../../src/lib/quotaFloodGuard.js");
  return { proxy: guard.proxy, flood };
}

describe("middleware quota flood guard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.TENROUTER_PEER_TOKEN = PEER;
    mocks.getSettings.mockResolvedValue({ requireLogin: true });
    mocks.validateApiKey.mockResolvedValue(true);
    mocks.getConsistentMachineId.mockResolvedValue("cli-token");
    mocks.verifyDashboardAuthToken.mockResolvedValue(true);
  });
  afterEach(() => vi.useRealTimers());

  it("refuses a storm with 429 + Retry-After before any settings/JWT/key work", async () => {
    const { proxy } = await load();
    let ok = 0, limited = 0;
    for (let i = 0; i < 40; i++) {
      const res = await proxy(req("/api/usage/quotas", "10.0.0.9", { cookie: "jwt" }));
      if (res === mocks.nextResponse) ok++;
      else {
        limited++;
        expect(res.status).toBe(429);
        expect(res.headers["Retry-After"]).toBeTruthy();
        expect(res.body.error).toMatch(/slow down/i);
      }
    }
    expect(ok).toBe(30);
    expect(limited).toBe(10);
    // Accepted calls ran the guard; refused calls did NO settings read and NO
    // JWT verify — that per-request crypto was the residual cost being removed.
    expect(mocks.getSettings).toHaveBeenCalledTimes(ok);
    expect(mocks.verifyDashboardAuthToken).toHaveBeenCalledTimes(ok);
    expect(mocks.validateApiKey).not.toHaveBeenCalled(); // no key header on these requests
  });

  it("other clients and other paths sail through while the flooder is blocked", async () => {
    const { proxy } = await load();
    for (let i = 0; i < 31; i++) await proxy(req("/api/usage/quotas", "10.0.0.9", { cookie: "jwt" }));
    expect((await proxy(req("/api/usage/quotas", "10.0.0.9"))).status).toBe(429);
    expect(await proxy(req("/api/usage/quotas", "10.0.0.10", { cookie: "jwt" }))).toBe(mocks.nextResponse);
    expect(await proxy(req("/api/usage/stats", "10.0.0.9", { cookie: "jwt" }))).toBe(mocks.nextResponse);
    expect(await proxy(req("/api/usage/quotas", "10.0.0.9", { method: "POST", cookie: "jwt" }))).toBe(mocks.nextResponse);
  });

  it("guard and route share ONE budget per client", async () => {
    const { proxy, flood } = await load();
    // 20 through the guard, then the route sees the same bucket already at 20.
    for (let i = 0; i < 20; i++) await proxy(req("/api/usage/quotas", "10.0.0.9", { cookie: "jwt" }));
    const routeReq = { socket: { remoteAddress: "10.0.0.9" }, headers: new Headers() };
    let limitedAt = null;
    for (let i = 0; i < 15; i++) {
      if (flood.rateLimited(flood.clientKey(routeReq))) { limitedAt = i; break; }
    }
    expect(limitedAt).toBe(10); // 20 + 10 = 30 accepted, 31st refused
  });

  it("unproven x-10r-real-ip cannot spray buckets or dodge the budget", async () => {
    const { proxy } = await load();
    // No peer-token proof: the stamped header must be ignored, all these
    // requests land in the same fallback bucket and get refused together.
    let limited = 0;
    for (let i = 0; i < 40; i++) {
      const r = req("/api/usage/quotas", `10.9.${i}.1`, { cookie: "jwt" });
      r.headers.delete("x-10r-peer-token");
      const res = await proxy(r);
      if (res !== mocks.nextResponse && res.status === 429) limited++;
    }
    expect(limited).toBe(10);
  });

  it("normal dashboard cadence never trips the guard", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { proxy } = await load();
    for (let minute = 0; minute < 10; minute++) {
      expect(await proxy(req("/api/usage/quotas", "10.0.0.2", { cookie: "jwt" }))).toBe(mocks.nextResponse);
      expect(await proxy(req("/api/usage/quotas", "10.0.0.2", { cookie: "jwt" }))).toBe(mocks.nextResponse);
      vi.setSystemTime(Date.now() + 60_000);
    }
  });
});