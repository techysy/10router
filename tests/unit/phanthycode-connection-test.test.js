/**
 * PhanthyCode connection test (issue #269).
 *
 * Adding a PhanthyCode account succeeded (OAuth paste flow, connection row,
 * live catalog) but the dashboard's Test button — and the one-by-one loop —
 * answered "Provider test not supported" for every healthy account, painting
 * the connection red and reading as "all models unusable". Root cause: no
 * phanthycode branch in the OAuth test surface. The probe is the account's
 * own catalog (GET /api/phanthy_code/models — plain Bearer, no credits), same
 * shape as the Qoder/QwenWork connection tests.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const connections = new Map();
const dbWrites = vi.hoisted(() => []);
vi.mock("@/lib/localDb", () => ({
  getProviderConnectionById: async (id) => connections.get(id) || null,
  updateProviderConnection: async (id, patch) => {
    dbWrites.push({ id, patch });
    Object.assign(connections.get(id) || {}, patch);
  },
}));

// The real catalog rides phanthyDataRequest (network) — control it here.
// result === undefined → default live catalog; explicit null/[]/throw are
// honored verbatim; failFirst makes the first N calls degrade (fetched:false).
const catalogMock = vi.hoisted(() => ({ result: undefined, failFirst: 0, calls: 0 }));
vi.mock("open-sse/services/phanthycodeModels.js", () => ({
  resolvePhanthyCodeModels: async (credentials, opts) => {
    catalogMock.calls += 1;
    if (catalogMock.calls <= catalogMock.failFirst) return { fetched: false, models: [] };
    if (catalogMock.result === "throw") throw new Error("network down");
    if (catalogMock.result !== undefined) return catalogMock.result;
    return {
      fetched: true,
      models: [{ id: "kimi-k3" }, { id: "Phai-A1" }, { id: "Phanthy-fast" }],
    };
  },
}));

// Raw probe that re-derives the HTTP status after a fetched:false result.
// (open-sse/config/phanthycode.js stays REAL: it is pure data — no network —
// and the registry consumes PHANTHYCODE_CONFIG.models at import time.)
const rawProbeMock = vi.hoisted(() => ({ status: 200, calls: 0 }));
vi.mock("open-sse/shared/phanthycode/auth.js", () => ({
  phanthyDataRequest: async () => {
    rawProbeMock.calls += 1;
    if (rawProbeMock.status === "throw") throw new Error("network down");
    return { status: rawProbeMock.status, body: {} };
  },
}));

// Refresh goes through the credential manager — hand back a rotated pair.
// expired flag drives shouldRefreshCredentials (the proactive-refresh check).
const refreshMock = vi.hoisted(() => ({ merged: null, calls: 0, expired: false }));
vi.mock("open-sse/services/oauthCredentialManager.js", () => ({
  refreshProviderCredentials: async () => {
    refreshMock.calls += 1;
    return refreshMock.merged;
  },
  shouldRefreshCredentials: () => refreshMock.expired,
}));

// Keep the post-test background expiry refresh off the network.
vi.mock("open-sse/services/usage.js", () => ({
  getUsageForProvider: async () => ({}),
}));

const { testSingleConnection } = await import("../../src/app/api/providers/[id]/test/testUtils.js");

function makeConn(id) {
  const c = {
    id,
    provider: "phanthycode",
    authType: "oauth",
    accessToken: "device-token",
    refreshToken: "rotating-rt",
    providerSpecificData: { phanthyInstallationId: "di_x" },
    displayName: "acct",
  };
  connections.set(id, c);
  return c;
}

beforeEach(() => {
  connections.clear();
  dbWrites.length = 0;
  catalogMock.result = undefined;
  catalogMock.failFirst = 0;
  catalogMock.calls = 0;
  rawProbeMock.status = 200;
  rawProbeMock.calls = 0;
  refreshMock.merged = null;
  refreshMock.calls = 0;
  refreshMock.expired = false;
  vi.unstubAllGlobals();
});

describe("phanthycode connection test (issue #269)", () => {
  it("no longer answers 'Provider test not supported' for a healthy account", async () => {
    makeConn("p1");
    const r = await testSingleConnection("p1");
    expect(r.valid).toBe(true);
    expect(r.error).not.toBe("Provider test not supported");
    // A Test button reflects the account NOW — force-refresh, not the 1h cache.
    expect(catalogMock.calls).toBe(1);
  });

  it("passes when the picked model is in the account catalog", async () => {
    makeConn("p1");
    const r = await testSingleConnection("p1", { model: "kimi-k3" });
    expect(r.valid).toBe(true);
  });

  it("fails, naming the model, when it is absent from the catalog", async () => {
    makeConn("p1");
    const r = await testSingleConnection("p1", { model: "glm-5.4" });
    expect(r.valid).toBe(false);
    expect(r.error).toContain("glm-5.4");
  });

  it("fails when the catalog is fetched but empty", async () => {
    makeConn("p1");
    catalogMock.result = { fetched: true, models: [] };
    const r = await testSingleConnection("p1");
    expect(r.valid).toBe(false);
    expect(r.error).toMatch(/no models/i);
  });

  it("refreshes once on 401 and succeeds with the rotated pair", async () => {
    makeConn("p1");
    catalogMock.failFirst = 1; // pre-refresh probe degrades, retry succeeds
    rawProbeMock.status = 401;
    refreshMock.merged = { accessToken: "new-at", refreshToken: "new-rt", expiresIn: 1800 };
    const r = await testSingleConnection("p1");
    expect(r.valid).toBe(true);
    expect(refreshMock.calls).toBe(1);
    expect(r.refreshed).toBe(true);
    // The rotated pair rides back through newTokens and is PERSISTED — with a
    // rotating refresh token the old one is dead once spent, so dropping it
    // here would brick the connection on the next refresh.
    const write = dbWrites.find((w) => w.id === "p1" && w.patch.accessToken);
    expect(write.patch).toMatchObject({ accessToken: "new-at", refreshToken: "new-rt" });
    expect(write.patch.expiresAt).toBeTruthy();
    // The retry probe ran after the refresh (2 catalog calls total).
    expect(catalogMock.calls).toBe(2);
  });

  it("fails hard when 401 persists after the refresh", async () => {
    makeConn("p1");
    catalogMock.failFirst = 99; // every probe degrades
    rawProbeMock.status = 401;
    refreshMock.merged = { accessToken: "new-at", refreshToken: "new-rt", expiresIn: 1800 };
    const r = await testSingleConnection("p1");
    expect(r.valid).toBe(false);
    expect(r.error).toMatch(/invalid or expired/i);
    expect(refreshMock.calls).toBe(1); // exactly one refresh, no loops
  });

  it("passes on a network failure — a blip must not mark the account broken", async () => {
    makeConn("p1");
    catalogMock.failFirst = 99;
    rawProbeMock.status = "throw"; // raw probe also unreachable
    const r = await testSingleConnection("p1");
    expect(r.valid).toBe(true);
    expect(refreshMock.calls).toBe(0); // refresh token not burned on a blip
  });

  it("passes when upstream answers but the catalog is unusable (5xx/schema bump)", async () => {
    makeConn("p1");
    catalogMock.failFirst = 99;
    rawProbeMock.status = 503;
    const r = await testSingleConnection("p1");
    expect(r.valid).toBe(true);
    expect(refreshMock.calls).toBe(0);
  });

  it("fails with no access token and no refresh token", async () => {
    const c = makeConn("p1");
    c.accessToken = "";
    c.refreshToken = "";
    const r = await testSingleConnection("p1");
    expect(r.valid).toBe(false);
    expect(r.error).toMatch(/no access token/i);
  });

  it("proactively refreshes an expired token BEFORE probing (no wasted 401)", async () => {
    makeConn("p1");
    refreshMock.expired = true; // shouldRefreshCredentials → true
    refreshMock.merged = { accessToken: "new-at", refreshToken: "new-rt", expiresIn: 1800 };
    const r = await testSingleConnection("p1");
    expect(r.valid).toBe(true);
    // Refresh happened up-front: the live catalog was fetched exactly once,
    // with the NEW token, and the raw 401-recovery probe never ran.
    expect(refreshMock.calls).toBe(1);
    expect(catalogMock.calls).toBe(1);
    expect(rawProbeMock.calls).toBe(0);
    expect(r.refreshed).toBe(true);
    const write = dbWrites.find((w) => w.id === "p1" && w.patch.accessToken);
    expect(write.patch).toMatchObject({ accessToken: "new-at", refreshToken: "new-rt" });
  });
});
