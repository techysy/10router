import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ get: vi.fn(), update: vi.fn() }));
const auth = vi.hoisted(() => ({ quota: vi.fn(), refresh: vi.fn() }));

vi.mock("@/lib/localDb", () => ({
  getProviderConnectionById: db.get,
  updateProviderConnection: db.update,
}));
vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: vi.fn(async () => ({
    connectionProxyEnabled: false,
    connectionProxyUrl: null,
    vercelRelayUrl: null,
  })),
}));
vi.mock("@/lib/network/proxyTest", () => ({ testProxyUrl: vi.fn() }));
vi.mock("open-sse/services/usage.js", () => ({ getUsageForProvider: vi.fn(async () => ({})) }));
vi.mock("open-sse/shared/lobsterai/auth.js", async (original) => ({
  ...await original(),
  fetchLobsterAIQuota: auth.quota,
  refreshLobsterAIToken: auth.refresh,
}));

const { testSingleConnection } = await import("../../src/app/api/providers/[id]/test/testUtils.js");

const unauthorized = () => Object.assign(new Error("LobsterAI sign-in expired"), { status: 401 });

function connection(overrides = {}) {
  return {
    id: "lobster-connection",
    provider: "lobsterai",
    authType: "oauth",
    accessToken: "valid-access",
    refreshToken: "valid-refresh",
    expiresAt: new Date(Date.now() + 10 * 24 * 3600 * 1000).toISOString(),
    providerSpecificData: { userId: "42" },
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  db.update.mockResolvedValue({});
});

describe("LobsterAI connection test", () => {
  it("verifies the account through the read-only quota endpoint", async () => {
    db.get.mockResolvedValue(connection());
    auth.quota.mockResolvedValue({ freeCreditsTotal: 300, freeCreditsRemaining: 280 });
    const result = await testSingleConnection("lobster-connection");
    expect(result.valid).toBe(true);
    expect(auth.quota).toHaveBeenCalledWith("valid-access", expect.anything());
    expect(auth.refresh).not.toHaveBeenCalled();
  });

  it("refreshes once on a dead access token and persists the rotated pair", async () => {
    db.get.mockResolvedValue(connection());
    auth.quota.mockRejectedValueOnce(unauthorized()).mockResolvedValueOnce({ freeCreditsTotal: 300, freeCreditsRemaining: 300 });
    auth.refresh.mockResolvedValue({ accessToken: "new-access", refreshToken: "new-refresh", expiresIn: 2592000 });
    const result = await testSingleConnection("lobster-connection");
    expect(result.valid).toBe(true);
    expect(auth.quota).toHaveBeenLastCalledWith("new-access", expect.anything());
    expect(db.update).toHaveBeenCalledWith("lobster-connection", expect.objectContaining({
      accessToken: "new-access",
      refreshToken: "new-refresh",
    }));
  });

  it("asks for a new sign-in when the refresh token is dead", async () => {
    db.get.mockResolvedValue(connection());
    auth.quota.mockRejectedValue(unauthorized());
    auth.refresh.mockResolvedValue({ error: "unrecoverable_refresh_error", code: "40100" });
    const result = await testSingleConnection("lobster-connection");
    expect(result.valid).toBe(false);
    expect(result.error).toMatch(/sign in again/);
  });

  it("warns (but stays valid) when the free credits are used up", async () => {
    db.get.mockResolvedValue(connection());
    auth.quota.mockResolvedValue({ freeCreditsTotal: 300, freeCreditsRemaining: 0, hasPaidCredits: false });
    const result = await testSingleConnection("lobster-connection");
    expect(result.valid).toBe(true);
    expect(result.warning || result.error).toMatch(/used up/);
  });
});
