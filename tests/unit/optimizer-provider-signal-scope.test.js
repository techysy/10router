// R-01：账号级 429 不得升级成供应商级硬剔除。
// 覆盖三点：① 单账号 429 + 同供应商另一账号可用 → 下一请求仍试该供应商；
// ② quota 24h 锁 → 供应商冷却 ≤ 30 分钟；③ 明确 991502 → 仍按供应商冷却。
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
  // 节点内部 ID 前缀：providerModelId.js 在模块加载时用来识别兼容节点/自定义嵌入节点。
  OPENAI_COMPATIBLE_PREFIX: "openai-compatible-",
  ANTHROPIC_COMPATIBLE_PREFIX: "anthropic-compatible-",
  CUSTOM_EMBEDDING_PREFIX: "custom-embedding-",
  resolveProviderId: (provider) => provider,
}));
vi.mock("@sse/utils/logger.js", () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }));

const { markAccountUnavailable, PROVIDER_COOLDOWN_FROM_ACCOUNT_MS } = await import("../../src/sse/services/auth.js");
const cooldown = await import("open-sse/services/modelRateLimitCooldown.js");
const { resetAccountSignalScope } = await import("@/sse/services/accountSignalScope.js");
const { optimizeCandidates, setOptimizerRuntimeSettings } = await import("@/sse/services/optimizerRuntime.js");
const { mergeWithDefaults } = await import("@/lib/db/repos/settingsRepo.js");

// 读取当前供应商冷却表。
const rows = () => cooldown.listProviderRateLimits();

// 用真实合并产物构造运行时设置，避免手写扁平对象掩盖默认值分叉。
function runtimeSettings(overrides = {}) {
  return mergeWithDefaults({
    autoOptimizer: {
      enabled: true,
      comboNames: [],
      applyToCombos: true,
      applyToAdapters: true,
      ...overrides,
    },
  }).autoOptimizer;
}

// 24 小时后到期的时间戳。
const DAY_MS = 24 * 60 * 60 * 1000;

// 两个账号同属供应商 p；conn-b 可用与否由用例决定。
function twoAccounts(siblingOverrides = {}) {
  return [
    { id: "conn-a", provider: "p", name: "p-a", backoffLevel: 0 },
    { id: "conn-b", provider: "p", name: "p-b", backoffLevel: 0, ...siblingOverrides },
  ];
}

beforeEach(() => {
  vi.clearAllMocks();
  cooldown.clearProviderRateLimit();
  resetAccountSignalScope();
  dbMocks.updateProviderConnection.mockResolvedValue(undefined);
  dbMocks.getSettings.mockResolvedValue({});
  dbMocks.getProviderConnections.mockResolvedValue(twoAccounts());
  global._optimizerRuntimeState.snapshot = { actions: [], assessments: [], traffic: {}, loadedAt: 0 };
  global._optimizerRuntimeState.settings = null;
  global._optimizerRuntimeState.ruleHits = {};
});

describe("R-01 账号级 429 的供应商作用域", () => {
  it("单账号 429 + 同供应商另一账号可用 → 下一请求仍试该供应商", async () => {
    // 单账号 model lock 不写供应商冷却。
    await markAccountUnavailable("conn-a", 429, "rate limit exceeded", "p", "m1");
    expect(rows()).toHaveLength(0);
    // 真实链路里组合层仍会为这次 429 记一条供应商级记录，前置过滤必须能把它救回来。
    cooldown.recordModelRateLimit("p/m1", {
      enabled: true,
      status: 429,
      baseSeconds: 60,
      headers: new Headers({ "retry-after": "60" }),
    });
    expect(rows()).toHaveLength(1);
    setOptimizerRuntimeSettings(runtimeSettings());
    const optimized = optimizeCandidates(["p/m1", "q/m2"], { kind: "combo", comboName: "daily" });
    // conn-b 可用：p 的候选必须保留，不能用整供应商冷却把它踢出请求。
    expect(optimized.models).toEqual(["p/m1", "q/m2"]);
    expect(optimized.rateLimitAllCooling).toBe(false);
    // 只有另一个账号真的被锁住，才恢复整组剔除。
    dbMocks.getProviderConnections.mockResolvedValue(twoAccounts({ modelLock_m1: new Date(Date.now() + 120_000).toISOString() }));
    await markAccountUnavailable("conn-a", 429, "rate limit exceeded", "p", "m1");
    const pruned = optimizeCandidates(["p/m1", "q/m2"], { kind: "combo", comboName: "daily" });
    expect(pruned.models).toEqual(["q/m2"]);
  });

  it("quota 24h 锁不透传给供应商冷却，最多 30 分钟", async () => {
    // 上游明确给出 24h 配额窗口：这属于账号，不是供应商。
    const resetsAtMs = Date.now() + DAY_MS;
    const quotaText = JSON.stringify({ error: { message: "quota exceeded", quotaResetDelay: "24h" } });
    await markAccountUnavailable("conn-a", 429, quotaText, "p", "m1", resetsAtMs);
    expect(rows()).toHaveLength(0);
    // 同窗口两个账号在同一模型上撞 quota：只写该模型的 modelUntil，且压到 30 分钟。
    await markAccountUnavailable("conn-b", 429, quotaText, "p", "m1", resetsAtMs);
    expect(rows()).toHaveLength(1);
    expect(rows()[0].source).toBe("account_lock");
    expect(rows()[0].lastScope).toBe("model");
    expect(rows()[0].expiresAt).toBe(0);
    expect(rows()[0].modelUntil["p/m1"]).toBeGreaterThan(Date.now());
    expect(rows()[0].cooldownMs).toBeLessThanOrEqual(PROVIDER_COOLDOWN_FROM_ACCOUNT_MS);
  });

  it("同模型两账号裸 429 → 只冷却该模型，同供应商其他模型保留", async () => {
    // 两个账号都在 m1 上 429：只写 m1 的模型级冷却。
    await markAccountUnavailable("conn-a", 429, "rate limit exceeded", "p", "m1");
    await markAccountUnavailable("conn-b", 429, "rate limit exceeded", "p", "m1");
    expect(rows()).toHaveLength(1);
    expect(rows()[0].lastScope).toBe("model");
    expect(rows()[0].expiresAt).toBe(0);
    expect(rows()[0].modelUntil["p/m1"]).toBeGreaterThan(Date.now());
    setOptimizerRuntimeSettings(runtimeSettings());
    // m1 被剔，同供应商 m2 不受波及。
    const optimized = optimizeCandidates(["p/m1", "p/m2", "q/m3"], { kind: "combo", comboName: "daily" });
    expect(optimized.models).toEqual(["p/m2", "q/m3"]);
  });

  it("跨模型两账号裸 429 → 回退供应商级整组冷却", async () => {
    // 两个账号分别在不同模型上 429：按供应商整体限流处理。
    await markAccountUnavailable("conn-a", 429, "rate limit exceeded", "p", "m1");
    await markAccountUnavailable("conn-b", 429, "rate limit exceeded", "p", "m2");
    expect(rows()).toHaveLength(1);
    expect(rows()[0].lastScope).toBe("provider");
    expect(rows()[0].expiresAt).toBeGreaterThan(Date.now());
  });

  it("明确 991502 仍按供应商冷却，即使只有一个账号", async () => {
    dbMocks.getProviderConnections.mockResolvedValue([
      { id: "conn-a", provider: "p", name: "p-a", backoffLevel: 0 },
    ]);
    await markAccountUnavailable("conn-a", 502, JSON.stringify({ code: 991502, reason: "solo_agent_parallel_limit" }), "p", "m1");
    expect(rows()).toHaveLength(1);
    expect(rows()[0].key).toBe("p");
    expect(rows()[0].lastStatus).toBe(502);
    setOptimizerRuntimeSettings(runtimeSettings());
    // 没有其他账号可用：整组剔除仍然生效。
    const optimized = optimizeCandidates(["p/m1", "q/m2"], { kind: "combo", comboName: "daily" });
    expect(optimized.models).toEqual(["q/m2"]);
  });
});
