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
const { resetAccountSignalScope } = await import("@/sse/services/accountSignalScope.js");
// 用真实的设置合并产物喂 getSettings，锁住“冷却参数在 autoOptimizer 下”的层级。
const { mergeWithDefaults } = await import("@/lib/db/repos/settingsRepo.js");

// 生产 getSettings() 返回 { autoOptimizer: {...} }，根层没有 rateLimit* 键。
function productionSettings(autoOptimizer = {}) {
  return mergeWithDefaults({ autoOptimizer });
}

// 读取当前供应商冷却表。
const rows = () => cooldown.listProviderRateLimits();

// 运行时设置：实时冷却开启、白名单为空（默认对所有组合生效）。
function runtimeSettings() {
  return {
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
  };
}

// 构造成功的 OpenAI 非流式响应，供组合循环消费。
function okResponse() {
  return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  cooldown.clearProviderRateLimit();
  // 429 聚合窗口是进程内状态：用例之间必须清空，否则上一个用例的信号会凑够“多账号”。
  resetAccountSignalScope();
  dbMocks.updateProviderConnection.mockResolvedValue(undefined);
  dbMocks.getSettings.mockResolvedValue({});
  dbMocks.getProviderConnections.mockResolvedValue([
    { id: "conn-a", provider: "p", name: "p-a", backoffLevel: 0 },
  ]);
});

describe("账号锁同步写入供应商级冷却", () => {
  it("同一窗口内两个账号同模型 429 → 写模型级冷却，不误伤同供应商其他模型", async () => {
    // 单账号 429 只锁自己的连接，不得升级成供应商级剔除。
    dbMocks.getProviderConnections.mockResolvedValue([
      { id: "conn-a", provider: "p", name: "p-a", backoffLevel: 0 },
      { id: "conn-b", provider: "p", name: "p-b", backoffLevel: 0 },
    ]);
    await markAccountUnavailable("conn-a", 429, "rate limit exceeded", "p", "m1");
    expect(rows()).toHaveLength(0);
    // 第二个不同账号在同一窗口内也撞同一个模型 429：只细化冷却该模型。
    await markAccountUnavailable("conn-b", 429, "rate limit exceeded", "p", "m1");
    expect(rows()).toHaveLength(1);
    // 记录仍挂 provider 名下，但作用域为模型级，不写 provider 级 expiresAt。
    expect(rows()[0].provider).toBe("p");
    expect(rows()[0].key).toBe("p");
    expect(rows()[0].lastStatus).toBe(429);
    expect(rows()[0].lastScope).toBe("model");
    expect(rows()[0].expiresAt).toBe(0);
    expect(rows()[0].modelUntil["p/m1"]).toBeGreaterThan(Date.now());
    expect(rows()[0].cooldownMs).toBeGreaterThan(0);
  });

  it("账号停用文案按账号级整锁并按恢复时间冷却，同时写供应商冷却", async () => {
    // 账号停用文案带明确的恢复时间。
    const result = await markAccountUnavailable("conn-a", 403, "账号暂时无法使用相关服务，预计于 2099-01-01 00:00:00 (UTC+08:00) 恢复。", "p", "kimi-k3");
    // 必须切换成员且冷却至少 1 小时、最长 24 小时。
    expect(result.shouldFallback).toBe(true);
    expect(result.cooldownMs).toBeGreaterThanOrEqual(60 * 60 * 1000);
    expect(result.cooldownMs).toBeLessThanOrEqual(24 * 60 * 60 * 1000);
    // 账号级整锁而不是仅锁 kimi-k3 模型。
    const update = dbMocks.updateProviderConnection.mock.calls[0][1];
    expect(Object.keys(update)).toContain("modelLock___all");
    expect(update.testStatus).toBe("unavailable");
    expect(Object.keys(update)).not.toContain("modelLock_kimi-k3");
    // 供应商级冷却同步写入且存活。
    expect(rows()).toHaveLength(1);
    expect(rows()[0].lastScope).toBe("provider");
    expect(rows()[0].expiresAt - Date.now()).toBeGreaterThanOrEqual(60 * 60 * 1000);
  });

  it("跨模型两账号裸 429 → 回退供应商级整组冷却", async () => {
    dbMocks.getProviderConnections.mockResolvedValue([
      { id: "conn-a", provider: "p", name: "p-a", backoffLevel: 0 },
      { id: "conn-b", provider: "p", name: "p-b", backoffLevel: 0 },
    ]);
    // 两个账号分别在不同模型上 429：说明很可能是供应商整体限流。
    await markAccountUnavailable("conn-a", 429, "rate limit exceeded", "p", "m1");
    await markAccountUnavailable("conn-b", 429, "rate limit exceeded", "p", "m2");
    expect(rows()).toHaveLength(1);
    expect(rows()[0].lastScope).toBe("provider");
    expect(rows()[0].expiresAt).toBeGreaterThan(Date.now());
  });

  it("普通 502 不写供应商冷却", async () => {
    // 5xx 只是一次失败，不代表供应商限流，不能整组跳过。
    await markAccountUnavailable("conn-a", 502, "bad gateway", "p", "m1");
    expect(rows()).toHaveLength(0);
  });

  it("operation_in_progress 的 502 计入供应商冷却", async () => {
    await markAccountUnavailable("conn-a", 502, "operation_in_progress: previous run still active", "p", "m1");
    expect(rows()).toHaveLength(1);
    expect(rows()[0].lastStatus).toBe(502);
  });

  it("solo_agent_parallel_limit / 991502 计入供应商冷却", async () => {
    // Trae 并发上限：站内 991502，reason=solo_agent_parallel_limit。
    await markAccountUnavailable("conn-a", 502, JSON.stringify({ code: 991502, error: { reason: "solo_agent_parallel_limit" } }), "p", "m1");
    expect(rows()).toHaveLength(1);
    // 991210 是 query 超长导致的同款拒绝，同样属于供应商侧并发/限流信号。
    cooldown.clearProviderRateLimit();
    await markAccountUnavailable("conn-a", 409, JSON.stringify({ code: 991210, error: { reason: "operation_in_progress" } }), "p", "m1");
    expect(rows()).toHaveLength(1);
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
    // 之前这里用扁平假 shape，让层级错位“看起来被测过”；现在必须用真实合并产物。
    dbMocks.getSettings.mockResolvedValue(productionSettings({ rateLimitCooldownEnabled: false }));
    // 用明确的供应商级信号断言开关本身，而不是依赖“单账号不写”的默认行为。
    await markAccountUnavailable("conn-a", 502, JSON.stringify({ code: 991502, reason: "solo_agent_parallel_limit" }), "p", "m1");
    expect(rows()).toHaveLength(0);
  });

  it("明确供应商级信号的时长使用 autoOptimizer 下的上限，而不是根层默认值", async () => {
    // 用户把最大冷却设成 1 小时：账号锁绝对时长（2 小时 reset）必须被 maxSeconds 夹住。
    // 注意：账号锁绝对时长走 maxSeconds 封顶（不是 retryAfterMaxSeconds=900s），
    // 因为账号锁是内部判定，不是上游 Retry-After。
    await markAccountUnavailable("conn-a", 429, "solo_agent_parallel_limit: concurrent runs", "p", "m1", Date.now() + 2 * 60 * 60 * 1000);
    expect(rows()).toHaveLength(1);
    expect(rows()[0].cooldownMs).toBeLessThanOrEqual(3600 * 1000);
    expect(rows()[0].source).toBe("account_lock_until");
  });

  it("根层 rateLimit* 不再生效：关闭开关必须写在 autoOptimizer 下", async () => {
    // 反向断言，防止有人把配置读回根层：根层关掉但 autoOptimizer 保持默认开启时仍然记录。
    dbMocks.getSettings.mockResolvedValue({ ...productionSettings({ rateLimitCooldownEnabled: true }), rateLimitCooldownEnabled: false });
    await markAccountUnavailable("conn-a", 502, JSON.stringify({ code: 991502, reason: "solo_agent_parallel_limit" }), "p", "m1");
    expect(rows()).toHaveLength(1);
  });

  it("组合层已记录的同一次 429 不会被账号锁重复计数", async () => {
    // 组合层先记一次真实 429。
    cooldown.recordModelRateLimit("p/m1", { enabled: true, status: 429 });
    expect(rows()[0].total).toBe(1);
    // 单账号账号锁不再写供应商表：总数与连续次数都不变。
    await markAccountUnavailable("conn-a", 429, "rate limit exceeded", "p", "m1");
    expect(rows()).toHaveLength(1);
    expect(rows()[0].total).toBe(1);
    expect(rows()[0].consecutive).toBe(1);
  });

  it("同一次 429 按真实时序（账号层先、组合层后）不会重复计数", async () => {
    const { optimizeCandidates, setOptimizerRuntimeSettings } = await import("@/sse/services/optimizerRuntime.js");
    const { handleComboChat } = await import("open-sse/services/combo.js");
    setOptimizerRuntimeSettings(runtimeSettings());
    // 组合层看到的 429 来自内层 chat.js：账号层先记账，组合层随后再记一次。
    const first = optimizeCandidates(["p/m1", "q/m2"], { kind: "combo", comboName: "autoModel" });
    await handleComboChat({
      body: { stream: false, messages: [{ role: "user", content: "ping" }] },
      models: first.models,
      log: { info() {}, warn() {}, debug() {}, error() {} },
      comboName: "autoModel",
      comboStrategy: "fallback",
      comboStickyLimit: 0,
      modelRateLimitPolicy: first.rateLimitPolicy,
      handleSingleModel: async (_body, model) => {
        if (model !== "p/m1") return okResponse();
        // 真实时序：内层账号锁先处理（单账号不升级为供应商级），组合层随后记供应商级 429。
        await markAccountUnavailable("conn-a", 429, "rate limit exceeded", "p", "m1");
        return new Response(JSON.stringify({ error: { message: "rate limit exceeded" } }), {
          status: 429,
          headers: { "content-type": "application/json", "retry-after": "60" },
        });
      },
    });
    // 组合层的 dedupeMs 让同一次 429 只算一条。
    expect(rows()).toHaveLength(1);
    expect(rows()[0].total).toBe(1);
    expect(rows()[0].consecutive).toBe(1);
  });

  it("operation_in_progress 的 409 之后，下一次请求不再尝试该供应商", async () => {
    const { optimizeCandidates, setOptimizerRuntimeSettings } = await import("@/sse/services/optimizerRuntime.js");
    const { formatTrace, getRecentTraces } = await import("open-sse/services/prefilterTrace.js");
    setOptimizerRuntimeSettings(runtimeSettings());
    // 上游返回“同一操作进行中”的 409，账号层不切号但必须冷却整个供应商。
    await markAccountUnavailable("conn-a", 409, "operation_in_progress: previous run still active", "p", "m1");
    expect(rows()).toHaveLength(1);
    // 第二次请求进入前置过滤：p 的成员被剔除，只留 q。
    const optimized = optimizeCandidates(["p/m1", "q/m2"], { kind: "combo", comboName: "autoModel" });
    expect(optimized.rateLimitPolicy.filter).toBe(true);
    expect(optimized.models).toEqual(["q/m2"]);
    // 单行摘要直接体现候选减少与被跳过的成员。
    const line = formatTrace(getRecentTraces(1)[0] || {});
    expect(line).toContain("模型：2 个候选 → 1 个可用");
    expect(line).toContain("跳过：p/m1");
  });

  it("连续两次请求：第一次 502 后第二次候选 23→22 且跳过该供应商", async () => {
    const { optimizeCandidates, setOptimizerRuntimeSettings } = await import("@/sse/services/optimizerRuntime.js");
    const { handleComboChat } = await import("open-sse/services/combo.js");
    const { formatTrace, getRecentTraces } = await import("open-sse/services/prefilterTrace.js");
    setOptimizerRuntimeSettings(runtimeSettings());
    const failing = "trae-cn/DeepSeek-V4-Pro-Official";
    // 23 个候选里只有 1 个 trae-cn 成员，便于直接看出 N→N-1。
    const models = [failing, ...Array.from({ length: 22 }, (_, i) => `q/m${i}`)];
    const lines = [];
    const log = { info: (tag, msg) => lines.push(`[${tag}] ${msg}`), warn() {}, debug() {}, error() {} };
    // 第一次请求：trae-cn 成员返回并发上限 502（solo_agent_parallel_limit），其余成功。
    const first = optimizeCandidates(models, { kind: "combo", comboName: "autoModel" });
    expect(first.models).toHaveLength(23);
    await handleComboChat({
      body: { stream: false, messages: [{ role: "user", content: "ping" }] },
      models: first.models,
      log,
      comboName: "autoModel",
      comboStrategy: "fallback",
      comboStickyLimit: 0,
      modelRateLimitPolicy: first.rateLimitPolicy,
      handleSingleModel: async (_body, model) => {
        if (model !== failing) return okResponse();
        await markAccountUnavailable("conn-a", 502, JSON.stringify({ code: 991502, error: { reason: "solo_agent_parallel_limit" } }), "trae-cn", model);
        return new Response(JSON.stringify({ error: { message: "bad gateway" } }), {
          status: 502,
          headers: { "content-type": "application/json" },
        });
      },
    });
    // 502 必须落到 provider 级 key 上（而不是 model 级）。
    expect(rows()).toHaveLength(1);
    expect(rows()[0].key).toBe("trae-cn");
    expect(rows()[0].lastStatus).toBe(502);
    // 第二次请求：决策阶段就把 trae-cn 整个供应商剔除。
    const second = optimizeCandidates(models, { kind: "combo", comboName: "autoModel" });
    expect(second.models).toHaveLength(22);
    expect(second.models).not.toContain(failing);
    await handleComboChat({
      body: { stream: false, messages: [{ role: "user", content: "ping" }] },
      models: second.models,
      log,
      comboName: "autoModel",
      comboStrategy: "fallback",
      comboStickyLimit: 0,
      modelRateLimitPolicy: second.rateLimitPolicy,
      handleSingleModel: async () => okResponse(),
    });
    // 第二次的单行摘要能直接看出候选减少、冷却供应商与被跳过成员。
    const line = formatTrace(getRecentTraces(1)[0] || {});
    expect(line).toContain("模型：23 个候选 → 22 个可用");
    expect(line).toContain("冷却：trae-cn/DeepSeek-V4-Pro-Official 到");
    expect(line).toContain("跳过：trae-cn/DeepSeek-V4-Pro-Official");
    expect(line).not.toContain("\n");
  });
});
