// 配额墙（/api/providers/client）的 SAFE_FIELDS 不透传 modelLock_*：连接行
// 详情页能 classifyConnectionCooldown 出 "partial / unavailable"，配额墙却
// 拿不到锁字段、只能把它们全部显示成 active。透传 modelLock_* 是只读的 ISO
// 时间戳，不含凭据，安全。
import { describe, expect, it, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  backfillCodexEmails: vi.fn(async () => {}),
  buildExternalConnectionRows: vi.fn(async () => []),
  filterClaimedExternalRows: vi.fn((_, ext) => ext || []),
  attachClaimRefreshUrls: vi.fn(),
  isUsageEligible: vi.fn(() => true),
}));

vi.mock("next/server", () => ({
  NextResponse: {
    json: (body) => ({ json: async () => body }),
  },
}));
vi.mock("@/lib/localDb", () => ({ getProviderConnections: mocks.getProviderConnections }));
vi.mock("@/lib/oauth/providers", () => ({ backfillCodexEmails: mocks.backfillCodexEmails }));
vi.mock("@/lib/externalQuota", () => ({
  buildExternalConnectionRows: mocks.buildExternalConnectionRows,
  filterClaimedExternalRows: mocks.filterClaimedExternalRows,
  attachClaimRefreshUrls: mocks.attachClaimRefreshUrls,
}));
vi.mock("@/shared/constants/providers", () => ({ USAGE_SUPPORTED_PROVIDERS: [] }));
vi.mock("@/shared/utils/usageEligibility", () => ({ isUsageEligible: mocks.isUsageEligible }));

const { GET } = await import("../../src/app/api/providers/client/route.js");

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getProviderConnections.mockResolvedValue([
    {
      id: "cb-1",
      provider: "codebuddy-intl",
      name: "Google#ai",
      testStatus: "unavailable",
      lastError: "[429]: usage exceeds frequency limit, your usage will reset at 2099-01-01 00:00:00 UTC+8",
      errorCode: 429,
      lastErrorAt: "2026-12-22T15:30:00.000Z",
      modelLock_deepseek_v41_flash: "2099-01-01T00:00:00.000Z",
      modelLock___all: "2099-01-01T00:00:00.000Z",
      accessToken: "secret-token",
      refreshToken: "secret-refresh",
    },
  ]);
});

describe("GET /api/providers/client — modelLock_* 透传", () => {
  it("带上 modelLock_<model> / modelLock___all 时间戳", async () => {
    const res = await GET(new Request("http://localhost/api/providers/client"));
    const body = await res.json();
    const row = body.connections[0];
    expect(row.modelLock_deepseek_v41_flash).toBe("2099-01-01T00:00:00.000Z");
    expect(row.modelLock___all).toBe("2099-01-01T00:00:00.000Z");
    // 凭据仍然被剥掉
    expect(row.accessToken).toBeUndefined();
    expect(row.refreshToken).toBeUndefined();
  });

  it("没有锁字段的连接行不受影响（不多出 modelLock 键）", async () => {
    mocks.getProviderConnections.mockResolvedValue([
      { id: "cb-2", provider: "codebuddy-intl", name: "Google#dev", testStatus: "active" },
    ]);
    const res = await GET(new Request("http://localhost/api/providers/client"));
    const body = await res.json();
    const row = body.connections[0];
    expect(Object.keys(row).some((k) => k.startsWith("modelLock_"))).toBe(false);
  });
});
