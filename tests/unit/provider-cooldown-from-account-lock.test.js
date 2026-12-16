// 账号锁 → 供应商级冷却的接线测试：账号锁只挡一条连接，前置过滤需要整供应商信号。
// 这里只 mock 数据库层，冷却表使用真实内存实现，验证“同一次 429 不重复计数”。
import { beforeEach, describe, expect, it, vi } from "vitest";

const dbMocks = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  updateProviderConnection: vi.fn(),
  validateApiKey: vi.fn(),
  getSettings: vi.fn(async () => ({})),
  getProxyPools: vi.fn(async () => []),
}));

vi.mock("@/lib/localDb", () => dbMocks);
vi.mock("@/lib/network/connectionProxy", () => ({
  pickProxyPoolId: vi.fn(),
  resolveConnectionProxyConfig: vi.fn(async () => ({})),
}));
vi.mock("@/shared/constants/providers.js", () => ({
  FREE_PROVIDERS: {},
  resolveProviderId: (provider) => provider,
}));
vi.mock("@sse/utils/logger.js", () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }));

const { markAccountUnavailable } = await import("../../src/sse/services/auth.js");
const cooldown = await import("open-sse/services/modelRateLimitCooldown.js");

// 读取当前供应商冷却表。
const rows = () => cooldown.listProviderRateLimits();

beforeEach(() => {
  vi.clearAllMocks();
  cooldown.clearProviderRateLimit();
  dbMocks.updateProviderConnection.mockResolvedValue(undefined);
  dbMocks.getSettings.mockResolvedValue({});
  dbMocks.getProviderConnections.mockResolvedValue([
    { id: "conn-a", provider: "p", name: "p-a", backoffLevel: 0 },
  ]);
});

describe("账号锁同步写入供应商级冷却", () => {
  it("429 落库为 provider 级记录，key 不细化到 model", async () => {
    await markAccountUnavailable("conn-a", 429, "rate limit exceeded", "p", "m1");
    expect(rows()).toHaveLength(1);
    // 供应商级：无论哪个模型失败，key 都只有 provider。
    expect(rows()[0].provider).toBe("p");
    expect(rows()[0].key).toBe("p");
    expect(rows()[0].lastStatus).toBe(429);
    expect(rows()[0].cooldownMs).toBeGreaterThan(0);
  });

  it("502 同样计入供应商冷却", async () => {
    await markAccountUnavailable("conn-a", 502, "bad gateway", "p", "m1");
    expect(rows()).toHaveLength(1);
    expect(rows()[0].lastStatus).toBe(502);
  });

  it("409 只有 operation_in_progress 才算，普通参数错误不算", async () => {
    // 上游“同一操作进行中”的 409。
    await markAccountUnavailable("conn-a", 409, "operation_in_progress: previous run still active", "p", "m1");
    expect(rows()).toHaveLength(1);
    // 冷却时长用短档，不套用指数退避的基础时长。
    expect(rows()[0].cooldownMs).toBeLessThanOrEqual(30000);

    // 普通 409（参数错误）不得冷却整个供应商。
    cooldown.clearProviderRateLimit();
    await markAccountUnavailable("conn-a", 409, "invalid argument: temperature", "p", "m1");
    expect(rows()).toHaveLength(0);
  });

  it("401/403 这类账号状态错误不写供应商冷却", async () => {
    await markAccountUnavailable("conn-a", 401, "invalid api key", "p", "m1");
    expect(rows()).toHaveLength(0);
  });

  it("关闭实时冷却总开关后不写任何供应商记录", async () => {
    dbMocks.getSettings.mockResolvedValue({ rateLimitCooldownEnabled: false });
    await markAccountUnavailable("conn-a", 429, "rate limit exceeded", "p", "m1");
    expect(rows()).toHaveLength(0);
  });

  it("组合层已记录的同一次 429 不会被账号锁重复计数", async () => {
    // 组合层先记一次真实 429。
    cooldown.recordModelRateLimit("p/m1", { enabled: true, status: 429 });
    expect(rows()[0].total).toBe(1);
    // 账号锁紧随其后：总数与连续次数都不变。
    await markAccountUnavailable("conn-a", 429, "rate limit exceeded", "p", "m1");
    expect(rows()).toHaveLength(1);
    expect(rows()[0].total).toBe(1);
    expect(rows()[0].consecutive).toBe(1);
  });

  it("operation_in_progress 的 409 之后，下一次请求不再尝试该供应商", async () => {
    const { optimizeCandidates, setOptimizerRuntimeSettings } = await import("@/sse/services/optimizerRuntime.js");
    const { formatTrace, getRecentTraces } = await import("open-sse/services/prefilterTrace.js");
    setOptimizerRuntimeSettings({
      enabled: true,
      rules: [],
      comboNames: [],
      applyToCombos: true,
      applyToAdapters: true,
      rateLimitCooldownEnabled: true,
      rateLimitRespectRetryAfter: true,
      rateLimitBaseSeconds: 60,
      rateLimitMaxSeconds: 3600,
      rateLimitBackoffMultiplier: 2,
      rateLimitAllowAllCoolingFallback: false,
    });
    // 上游返回“同一操作进行中”的 409，账号层不切号但必须冷却整个供应商。
    await markAccountUnavailable("conn-a", 409, "operation_in_progress: previous run still active", "p", "m1");
    expect(rows()).toHaveLength(1);
    // 第二次请求进入前置过滤：p 的成员被剔除，只留 q。
    const optimized = optimizeCandidates(["p/m1", "q/m2"], { kind: "combo", comboName: "autoModel" });
    expect(optimized.rateLimitPolicy.filter).toBe(true);
    expect(optimized.models).toEqual(["q/m2"]);
    // 单行摘要直接体现候选减少与被跳过的成员。
    const line = formatTrace(getRecentTraces(1)[0] || {});
    expect(line).toContain("模型=2→1");
    expect(line).toContain("跳过=[p/m1");
  });
});
