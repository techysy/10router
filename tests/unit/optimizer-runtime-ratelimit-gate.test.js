// 验证实时限流冷却的“记录”与“过滤”解耦：429 始终落库，只有授权组合才剔除候选。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { handleComboChat } from "../../open-sse/services/combo.js";
import { clearProviderRateLimit, listProviderRateLimits, recordModelRateLimit } from "../../open-sse/services/modelRateLimitCooldown.js";
import { formatTrace, getRecentTraces } from "../../open-sse/services/prefilterTrace.js";
import { optimizeCandidates, setOptimizerRuntimeSettings } from "@/sse/services/optimizerRuntime.js";

// 静默测试日志，避免组合循环输出干扰断言。
const log = { info() {}, warn() {}, debug() {}, error() {} };
// 非流式请求体，组合循环只关心响应状态。
const body = { stream: false, messages: [{ role: "user", content: "ping" }] };

// 默认设置：实时冷却开启、白名单为空、组合与适配器授权都打开。
function settings(overrides = {}) {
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
    ...overrides,
  };
}

// 构造 429 响应，携带 Retry-After 让冷却时长可预测。
function rateLimitedResponse() {
  return new Response(JSON.stringify({ error: { message: "rate limited" } }), {
    status: 429,
    headers: { "content-type": "application/json", "retry-after": "60" },
  });
}

// 构造成功的 OpenAI 非流式响应。
function okResponse() {
  return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

// 按模型返回预设响应，并记录真实调用顺序。
function handlerWith(script) {
  const attempted = [];
  const handleSingleModel = vi.fn(async (_body, model) => {
    attempted.push(model);
    return script[model] ? script[model]() : okResponse();
  });
  return { attempted, handleSingleModel };
}

// 用运行时产出的策略跑一次组合，返回调用顺序与响应。
async function runCombo(models, policy, script, comboName = "daily") {
  const { attempted, handleSingleModel } = handlerWith(script);
  const response = await handleComboChat({
    body,
    models,
    handleSingleModel,
    log,
    comboName,
    comboStrategy: "fallback",
    comboStickyLimit: 0,
    modelRateLimitPolicy: policy,
  });
  return { attempted, response };
}

describe("optimizer rate-limit record/filter gate", () => {
  beforeEach(() => {
    // 清空实时冷却与运行时快照，保证用例之间互不影响。
    clearProviderRateLimit();
    global._optimizerRuntimeState.snapshot = { actions: [], assessments: [], traffic: {}, loadedAt: 0 };
    global._optimizerRuntimeState.settings = null;
    global._optimizerRuntimeState.ruleHits = {};
  });

  it("空白名单表示不限制组合：默认就过滤，同时仍记录 429", async () => {
    // 白名单为空不再等于“未授权”：冷却默认对当前组合生效，否则只会记录不过滤。
    setOptimizerRuntimeSettings(settings());
    const optimized = optimizeCandidates(["p/a", "q/b"], { kind: "combo", comboName: "daily" });
    // 记录与过滤同时开启，且没有任何冷却记录时顺序不变。
    expect(optimized.rateLimitPolicy.enabled).toBe(true);
    expect(optimized.rateLimitPolicy.filter).toBe(true);
    expect(optimized.models).toEqual(["p/a", "q/b"]);
    expect(optimized.rateLimitAllCooling).toBe(false);
    // 真实 429 仍要通过组合循环落库。
    const { response } = await runCombo(optimized.models, optimized.rateLimitPolicy, { "p/a": rateLimitedResponse });
    expect(response.status).toBe(200);
    const rows = listProviderRateLimits();
    expect(rows).toHaveLength(1);
    expect(rows[0].provider).toBe("p");
  });

  it("默认配置下第二次请求不再先打已冷却供应商", async () => {
    setOptimizerRuntimeSettings(settings());
    const first = optimizeCandidates(["p/a", "q/b"], { kind: "combo", comboName: "daily" });
    await runCombo(first.models, first.rateLimitPolicy, { "p/a": rateLimitedResponse });
    // 第二次进入：p 已冷却，候选应只剩 q/b。
    const second = optimizeCandidates(["p/a", "q/b"], { kind: "combo", comboName: "daily" });
    expect(second.models).toEqual(["q/b"]);
    expect(second.rateLimit).toBeTruthy();
    const { attempted } = await runCombo(second.models, second.rateLimitPolicy, { "p/a": rateLimitedResponse });
    expect(attempted[0]).toBe("q/b");
    // 只记录了一次真实 429，连续次数保持 1。
    expect(listProviderRateLimits()[0].consecutive).toBe(1);
  });

  it("白名单明确排除当前组合时只记录不过滤", () => {
    // 非空白名单是收窄条件：未列出的组合保持原顺序，但 429 仍要落库。
    setOptimizerRuntimeSettings(settings({ comboNames: ["other"] }));
    recordModelRateLimit("p/a", { baseSeconds: 60, maxSeconds: 3600, headers: new Headers({ "retry-after": "60" }) });
    const optimized = optimizeCandidates(["p/a", "q/b"], { kind: "combo", comboName: "daily" });
    expect(optimized.rateLimitPolicy.enabled).toBe(true);
    expect(optimized.rateLimitPolicy.filter).toBe(false);
    expect(optimized.models).toEqual(["p/a", "q/b"]);
  });

  it("组合加入白名单后 filter 生效，第二次请求跳过冷却供应商", () => {
    setOptimizerRuntimeSettings(settings({ comboNames: ["daily"] }));
    recordModelRateLimit("p/a", { baseSeconds: 60, maxSeconds: 3600, headers: new Headers({ "retry-after": "60" }) });
    const optimized = optimizeCandidates(["p/a", "p/b", "q/b"], { kind: "combo", comboName: "daily" });
    expect(optimized.rateLimitPolicy.filter).toBe(true);
    // 同供应商所有模型一起被剔除，其他供应商保留。
    expect(optimized.models).toEqual(["q/b"]);
  });

  it("关闭实时冷却后既不记录也不过滤", async () => {
    setOptimizerRuntimeSettings(settings({ rateLimitCooldownEnabled: false }));
    const optimized = optimizeCandidates(["p/a", "q/b"], { kind: "combo", comboName: "daily" });
    expect(optimized.rateLimitPolicy.enabled).toBe(false);
    expect(optimized.rateLimitPolicy.filter).toBe(false);
    expect(optimized.models).toEqual(["p/a", "q/b"]);
    // 策略关闭时组合循环不应写入任何冷却记录。
    await runCombo(optimized.models, optimized.rateLimitPolicy, { "p/a": rateLimitedResponse });
    expect(listProviderRateLimits()).toHaveLength(0);
  });

  it("关闭组合授权后仍记录，但 filter 为假", () => {
    setOptimizerRuntimeSettings(settings({ applyToCombos: false, comboNames: ["daily"] }));
    recordModelRateLimit("p/a", { baseSeconds: 60, maxSeconds: 3600, headers: new Headers({ "retry-after": "60" }) });
    const optimized = optimizeCandidates(["p/a", "q/b"], { kind: "combo", comboName: "daily" });
    expect(optimized.rateLimitPolicy.enabled).toBe(true);
    expect(optimized.rateLimitPolicy.filter).toBe(false);
    expect(optimized.models).toEqual(["p/a", "q/b"]);
  });

  it("非组合/非适配器上下文不参与过滤，直连行为不变", () => {
    setOptimizerRuntimeSettings(settings({ comboNames: ["daily"] }));
    recordModelRateLimit("p/a", { baseSeconds: 60, maxSeconds: 3600, headers: new Headers({ "retry-after": "60" }) });
    // 没有 kind 的调用不是组合也不是适配器，必须原样返回。
    const direct = optimizeCandidates(["p/a"], {});
    expect(direct.models).toEqual(["p/a"]);
    expect(direct.rateLimitPolicy.enabled).toBe(true);
    expect(direct.rateLimitPolicy.filter).toBe(false);
    // 适配器默认受独立开关授权，因此照旧过滤。
    const adapter = optimizeCandidates(["p/a"], { kind: "adapter" });
    expect(adapter.rateLimitPolicy.filter).toBe(true);
    expect(adapter.models).toEqual([]);
  });

  it("429 冷却后候选减少，单行摘要直接显示 N→N-1", async () => {
    setOptimizerRuntimeSettings(settings());
    // 模拟上游 429：账号锁与组合层都会写同一条 provider 级记录。
    recordModelRateLimit("p/a", { baseSeconds: 60, maxSeconds: 3600, status: 429 });
    const optimized = optimizeCandidates(["p/a", "q/b"], { kind: "combo", comboName: "daily" });
    // 前置过滤生效：p 的成员被剔除，只剩 q。
    expect(optimized.models).toEqual(["q/b"]);
    expect(optimized.rateLimitPolicy.filter).toBe(true);
    await runCombo(optimized.models, optimized.rateLimitPolicy, {});
    // 最近一条 trace 的单行摘要能直接看出候选减少与原因码。
    const line = formatTrace(getRecentTraces(1)[0]);
    expect(line).toContain("模型：2 个候选 → 1 个可用");
    // 被剔除的成员单独列为跳过段，便于直接看出少了谁。
    expect(line).toContain("跳过：p/a（冷却中");
    expect(line).toContain("（429）");
    expect(line).not.toContain("\n");
  });

  it("总开关关闭时不裁剪候选，也不谎报 disabled", () => {
    // autoOptimizer.enabled=false（默认值）时本模块不得改变路由。
    setOptimizerRuntimeSettings(settings({ enabled: false }));
    recordModelRateLimit("p/a", { baseSeconds: 60, maxSeconds: 3600, headers: new Headers({ "retry-after": "60" }) });
    const optimized = optimizeCandidates(["p/a", "q/b"], { kind: "combo", comboName: "daily" });
    // 候选保持原样，changed/reason 与事实一致。
    expect(optimized.models).toEqual(["p/a", "q/b"]);
    expect(optimized.changed).toBe(false);
    expect(optimized.reason).toBe("disabled");
    expect(optimized.rateLimitPolicy.filter).toBe(false);
    // 记录与过滤解耦：冷却是独立基础设施，总开关关闭时仍按实时冷却开关落库。
    expect(optimized.rateLimitPolicy.enabled).toBe(true);
    expect(optimized.rateLimitAllCooling).toBe(false);
  });

  it("总开关打开但没有动作/规则时，冷却裁剪必须反映为 changed=true", () => {
    // 默认配置（无动作、无规则）下冷却仍生效，但解释字段不能再写 disabled。
    setOptimizerRuntimeSettings(settings());
    recordModelRateLimit("p/a", { baseSeconds: 60, maxSeconds: 3600, headers: new Headers({ "retry-after": "60" }) });
    const optimized = optimizeCandidates(["p/a", "q/b"], { kind: "combo", comboName: "daily" });
    expect(optimized.models).toEqual(["q/b"]);
    expect(optimized.changed).toBe(true);
    expect(optimized.reason).toBe("cooldown_filtered");
  });
});
