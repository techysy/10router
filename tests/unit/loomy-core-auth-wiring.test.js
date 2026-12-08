// Wiring test: getProviderCredentials must actually use the 2.0 Core-session
// mapper for Loomy — a pure-function unit test alone cannot catch a forgotten
// call site (same class of bug as the 11-24 reexport guard).
import { describe, it, expect, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  updateProviderConnection: vi.fn(),
  getSettings: vi.fn(),
  getProxyPools: vi.fn(),
  validateApiKey: vi.fn(),
  resolveConnectionProxyConfig: vi.fn(),
  pickProxyPoolId: vi.fn(),
  getUsageForProvider: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: mocks.getProviderConnections,
  updateProviderConnection: mocks.updateProviderConnection,
  getSettings: mocks.getSettings,
  getProxyPools: mocks.getProxyPools,
  validateApiKey: mocks.validateApiKey,
}));
vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: mocks.resolveConnectionProxyConfig,
  pickProxyPoolId: mocks.pickProxyPoolId,
}));
vi.mock("@/shared/constants/providers.js", () => ({ FREE_PROVIDERS: {}, resolveProviderId: (p) => p }));
vi.mock("open-sse/services/usage.js", () => ({ getUsageForProvider: mocks.getUsageForProvider }));
vi.mock("../../src/sse/services/antigravityQuota.js", () => ({
  getAntigravityQuotaCache: vi.fn(), getAntigravityModelQuota: vi.fn(), getAntigravityModelFamily: vi.fn(),
}));
vi.mock("../../src/sse/services/tokenRefresh.js", () => ({ NEEDS_REAUTH_MESSAGE: "reauth" }));
vi.mock("../../src/sse/services/backgroundTokenRefresh.js", () => ({ SENSITIVE_PROVIDERS: new Set() }));

import { getProviderCredentials } from "../../src/sse/services/auth.js";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.resolveConnectionProxyConfig.mockResolvedValue({});
  mocks.getProxyPools.mockResolvedValue([]);
  mocks.updateProviderConnection.mockResolvedValue(undefined);
  mocks.getUsageForProvider.mockResolvedValue({ quotas: {} });
  mocks.getSettings.mockResolvedValue({});
});

describe("Loomy 2.0 Core credential wiring", () => {
  it("1.x session connection keeps apiKey untouched and has no runtimeTransport", async () => {
    mocks.getProviderConnections.mockResolvedValue([{
      id: "loomy-1x", provider: "loomy", apiKey: "old-14day-session", priority: 1, isActive: true,
      providerSpecificData: {},
    }]);
    const res = await getProviderCredentials("loomy");
    expect(res.apiKey).toBe("old-14day-session");
    expect(res.runtimeTransport).toBeUndefined();
  });

  it("2.0 Core session switches chat credentials and transport to Bearer", async () => {
    mocks.getProviderConnections.mockResolvedValue([{
      id: "loomy-2", provider: "loomy", apiKey: "stale-1x-session", priority: 1, isActive: true,
      providerSpecificData: {
        loomyCoreSession: {
          session: "core-short-lived",
          baseUrl: "https://loomyad.xunfei.cn/api/v1",
          expiresAt: Date.now() + 3600_000,
        },
      },
    }]);
    const res = await getProviderCredentials("loomy");
    expect(res.apiKey).toBe("core-short-lived");
    expect(res.runtimeTransport).toMatchObject({
      baseUrl: "https://loomyad.xunfei.cn/api/v1/chat/completions",
      format: "openai",
      auth: { header: "Authorization", scheme: "bearer" },
    });
    // Native points/models still read the 1.x token from the connection row —
    // never hand a Core credential to the `token:` header.
    expect(res._connection.apiKey).toBe("stale-1x-session");
  });
});
