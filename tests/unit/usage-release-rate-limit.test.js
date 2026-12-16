// releaseRateLimitFromUsage: unlock a 429-limited connection only when a fresh
// usage read actually proves capacity. Other error codes, soft failures, and a
// new 429 landing during the read all keep the lock.
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  getProviderConnectionById: vi.fn(),
  updateProviderConnection: vi.fn(),
  getSettings: vi.fn(async () => ({})),
  validateApiKey: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: mocks.getProviderConnections,
  getProviderConnectionById: mocks.getProviderConnectionById,
  updateProviderConnection: mocks.updateProviderConnection,
  getSettings: mocks.getSettings,
  validateApiKey: mocks.validateApiKey,
  getProxyPools: vi.fn(async () => []),
}));
vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: async () => ({}),
  pickProxyPoolId: vi.fn(),
}));
vi.mock("@/shared/constants/providers.js", () => ({
  FREE_PROVIDERS: {},
  resolveProviderId: (p) => p,
}));
vi.mock("@/sse/services/antigravityQuota.js", () => ({
  getAntigravityQuotaCache: () => new Map(),
  getAntigravityModelQuota: () => null,
}));
vi.mock("@/sse/services/backgroundTokenRefresh.js", () => ({ SENSITIVE_PROVIDERS: new Set() }));
vi.mock("@/sse/services/tokenRefresh.js", () => ({ NEEDS_REAUTH_MESSAGE: "needs reauth" }));
vi.mock("@/i18n/serverTranslate.js", () => ({
  resolveRequestLocale: () => "en",
  serverTranslate: (_l, s) => s,
}));
vi.mock("@/lib/db/crypto/apiKeyIdentity.js", () => ({ hashApiKey: (k) => `hash:${k}` }));
vi.mock("@/lib/modelCapsDb.js", () => ({ getAllModelCaps: async () => ({}) }));
vi.mock("@/lib/db/index.js", () => ({ getCustomModels: async () => [], getCombos: async () => [] }));
vi.mock("@/sse/services/loomyCoreCredential.js", () => ({ loomyCoreTransportFromPsd: () => null }));
vi.mock("@/lib/auth/loginLimiter.js", () => ({ getClientIp: () => "127.0.0.1" }));
vi.mock("../utils/logger.js", () => ({
  debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), maskKey: (s) => s, line: vi.fn(),
}));
vi.mock("open-sse/services/usage.js", () => ({ getUsageForProvider: vi.fn() }));

const { releaseRateLimitFromUsage } = await import("../../src/sse/services/auth.js");

const MIN = 60_000;
const at = (ms) => new Date(Date.now() + ms).toISOString();
const READ_STARTED = Date.now();
const CLEARED = { testStatus: "active", lastError: null, errorCode: null, lastErrorAt: null, backoffLevel: 0 };

const limited = (extra = {}) => ({
  id: "acc-1",
  provider: "glm",
  testStatus: "unavailable",
  errorCode: 429,
  lastError: "rate limited",
  lastErrorAt: at(-10 * MIN),
  backoffLevel: 3,
  "modelLock_glm-5": at(2 * 24 * 60 * MIN),
  ...extra,
});
const quota = (remainingPercentage) => ({
  quotas: { weekly: { remainingPercentage, resetAt: at(MIN), unlimited: false } },
});
const claudeUsage = (fable) => ({
  plan: "Claude Code",
  quotas: {
    "session (5h)": { used: 10, total: 100, remainingPercentage: 90 },
    "weekly (7d)": { used: 20, total: 100, remainingPercentage: 80 },
    "weekly fable (7d)": { used: fable, total: 100, remainingPercentage: 100 - fable },
  },
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getProviderConnections.mockResolvedValue([]);
});

describe("releaseRateLimitFromUsage", () => {
  it("unlocks a 429 account when usage shows quota left", async () => {
    mocks.getProviderConnectionById.mockResolvedValue(limited());
    expect(await releaseRateLimitFromUsage("acc-1", quota(40), READ_STARTED)).toBe(true);
    expect(mocks.updateProviderConnection).toHaveBeenCalledWith("acc-1", { "modelLock_glm-5": null, ...CLEARED });
  });

  it("reads used/total windows too", async () => {
    mocks.getProviderConnectionById.mockResolvedValue(limited());
    const usage = { quotas: { monthly: { used: 50, total: 100 }, extra: { used: 0, total: 0, unlimited: true } } };
    expect(await releaseRateLimitFromUsage("acc-1", usage, READ_STARTED)).toBe(true);
  });

  it.each([
    ["a window is exhausted", limited(), quota(0)],
    ["usage is a soft failure", limited(), { message: "Usage API unavailable" }],
    ["usage has no measured window", limited(), { quotas: { x: { unlimited: true } } }],
    ["the error is not a 429", limited({ errorCode: 401 }), quota(40)],
    ["a new 429 landed during the read", limited({ lastErrorAt: at(MIN) }), quota(40)],
  ])("keeps the lock when %s", async (_, conn, usage) => {
    mocks.getProviderConnectionById.mockResolvedValue(conn);
    expect(await releaseRateLimitFromUsage("acc-1", usage, READ_STARTED)).toBe(false);
    expect(mocks.updateProviderConnection).not.toHaveBeenCalled();
  });

  it("clears a stale 429 status whose lock already expired", async () => {
    mocks.getProviderConnectionById.mockResolvedValue(limited({ "modelLock_glm-5": at(-MIN) }));
    expect(await releaseRateLimitFromUsage("acc-1", quota(40), READ_STARTED)).toBe(true);
    expect(mocks.updateProviderConnection).toHaveBeenCalledWith("acc-1", { "modelLock_glm-5": null, ...CLEARED });
  });

  it("uses limitReached for Codex", async () => {
    const codex = limited({ provider: "codex", "modelLock_gpt-5.5": at(MIN), "modelLock_glm-5": undefined });
    mocks.getProviderConnectionById.mockResolvedValue(codex);
    const usage = { limitReached: false, quotas: { review_weekly: { used: 100, total: 100 } } };
    expect(await releaseRateLimitFromUsage("acc-1", usage, READ_STARTED)).toBe(true);
    mocks.updateProviderConnection.mockClear();
    expect(await releaseRateLimitFromUsage("acc-1", { ...usage, limitReached: true }, READ_STARTED)).toBe(false);
  });

  it("releases only the Claude model locks whose windows have capacity", async () => {
    const claude = limited({
      provider: "claude",
      "modelLock_glm-5": undefined,
      "modelLock_claude-sonnet-5-5": at(MIN),
      "modelLock_claude-fable-5-2": at(MIN),
    });
    mocks.getProviderConnectionById.mockResolvedValue(claude);
    expect(await releaseRateLimitFromUsage("acc-1", claudeUsage(100), READ_STARTED)).toBe(true);
    // Fable weekly still exhausted: its lock and the error status stay.
    expect(mocks.updateProviderConnection).toHaveBeenCalledWith("acc-1", { "modelLock_claude-sonnet-5-5": null });
  });

  it("account-wide Claude lock releases only when capacity is proven", async () => {
    mocks.getProviderConnectionById.mockResolvedValue(limited({ provider: "claude", "modelLock_glm-5": undefined }));
    expect(await releaseRateLimitFromUsage("acc-1", claudeUsage(50), READ_STARTED)).toBe(true);
  });
});
