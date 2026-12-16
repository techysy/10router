// /api/optimizer/issues 的供应商合并：同一 canonical provider 的多条建议必须相加而不是翻倍/丢弃。
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getCombos: vi.fn(async () => [{ id: "c1", name: "daily", models: ["p/a", "p/b"] }]),
  getSettings: vi.fn(async () => ({ autoOptimizer: { rateLimitBaseSeconds: 60, rateLimitMaxSeconds: 3600, rateLimitBackoffMultiplier: 2, rateLimitRespectRetryAfter: true } })),
  getDataDir: vi.fn(() => "/tmp/10router-test-data"),
  getDisabledModels: vi.fn(async () => ({})),
  scanHistoryStrategy: vi.fn(),
  listProviderRateLimits: vi.fn(() => []),
}));

vi.mock("next/server", () => ({
  NextResponse: { json: (body, init) => Response.json(body, init) },
}));
vi.mock("@/lib/db/repos/combosRepo.js", () => ({ getCombos: mocks.getCombos }));
vi.mock("@/lib/db/repos/settingsRepo.js", () => ({ getSettings: mocks.getSettings }));
vi.mock("@/lib/dataDir.js", () => ({ getDataDir: mocks.getDataDir }));
vi.mock("@/lib/optimizer/historyAdvisor", () => ({ scanHistoryStrategy: mocks.scanHistoryStrategy }));
vi.mock("@/lib/disabledModelsDb.js", () => ({ getDisabledModels: mocks.getDisabledModels }));
vi.mock("open-sse/services/modelRateLimitCooldown.js", () => ({ listProviderRateLimits: mocks.listProviderRateLimits }));

const { POST } = await import("../../src/app/api/optimizer/issues/route.js");

// 构造一条历史建议；作用域固定为同一供应商 p。
function recommendation(overrides = {}) {
  return {
    title: "供应商近期限流",
    summary: "p 出现限流",
    confidence: "medium",
    metrics: { rateLimits: 0, queues: 0, quotas: 0, serverErrors: 0, transportErrors: 0, authErrors: 0, recentSignals: 0 },
    recent: {},
    lastSeen: "2026-12-13T12:00:00.000Z",
    modelCount: 1,
    models: ["p/a"],
    category: "short_rate_limit",
    rule: { provider: "p", action: "avoid", weight: 30, priority: 100, evidence: { maxRetryAfterSeconds: 60 } },
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.listProviderRateLimits.mockReturnValue([]);
});

describe("optimizer issues provider merge", () => {
  it("同一供应商的两条建议合并计数，且只输出一个 issue", async () => {
    mocks.scanHistoryStrategy.mockResolvedValue({
      summary: "",
      recommendations: [
        recommendation({ models: ["p/a"], metrics: { ...recommendation().metrics, rateLimits: 2, queues: 1 } }),
        recommendation({ models: ["p/b"], metrics: { ...recommendation().metrics, rateLimits: 3, quotas: 1 } }),
      ],
    });
    const response = await POST(new Request("http://localhost/api/optimizer/issues", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ days: 3 }),
    }));
    const payload = await response.json();
    expect(payload.providers).toHaveLength(1);
    const [entry] = payload.providers;
    expect(entry.provider).toBe("p");
    expect(entry.issues).toHaveLength(1);
    // 首条不再自我翻倍：2+3=5，而不是 4 或 3。
    expect(entry.issues[0].metrics.rateLimits).toBe(5);
    expect(entry.issues[0].metrics.queues).toBe(1);
    expect(entry.issues[0].metrics.quotas).toBe(1);
    // 模型证据并集，不再丢弃第二条建议的模型。
    expect(entry.issues[0].models).toEqual(["p/a", "p/b"]);
    expect(entry.issues[0].modelCount).toBe(2);
  });

  it("单条建议的计数保持真实值，不会被合并逻辑放大", async () => {
    mocks.scanHistoryStrategy.mockResolvedValue({
      summary: "",
      recommendations: [recommendation({ metrics: { ...recommendation().metrics, rateLimits: 4 } })],
    });
    const response = await POST(new Request("http://localhost/api/optimizer/issues", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ days: 3 }),
    }));
    const payload = await response.json();
    expect(payload.providers).toHaveLength(1);
    expect(payload.providers[0].issues[0].metrics.rateLimits).toBe(4);
  });

  it("实时冷却覆盖同供应商条目时保留合并后的历史证据", async () => {
    mocks.scanHistoryStrategy.mockResolvedValue({
      summary: "",
      recommendations: [recommendation(), recommendation({ models: ["p/b"] })],
    });
    mocks.listProviderRateLimits.mockReturnValue([{
      provider: "p",
      active: true,
      consecutive: 2,
      total: 3,
      lastStatus: 429,
      cooldownMs: 60000,
      remainingSeconds: 42,
      lastRateLimitAt: "2026-12-13T12:05:00.000Z",
      lastRetryAfterMs: 60000,
      source: "retry_after",
    }]);
    const response = await POST(new Request("http://localhost/api/optimizer/issues", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ days: 3 }),
    }));
    const payload = await response.json();
    expect(payload.providers).toHaveLength(1);
    const issue = payload.providers[0].issues[0];
    // 实时冷却优先给出 rateLimit 动作，但历史模型证据仍在。
    expect(issue.source).toBe("rate_limit");
    expect(issue.defaultAction).toBe("rateLimit");
    expect(issue.models).toEqual(["p/a", "p/b"]);
    expect(issue.rateLimit.remainingSeconds).toBe(42);
  });
});
