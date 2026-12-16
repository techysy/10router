// 验证实时限流冷却的“记录”与“过滤”解耦：429 始终落库，只有授权组合才剔除候选。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { handleComboChat } from "../../open-sse/services/combo.js";
import { clearProviderRateLimit, listProviderRateLimits, recordModelRateLimit } from "../../open-sse/services/modelRateLimitCooldown.js";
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

  it("默认空白名单时仍记录 429，但不过滤任何候选", async () => {
    // 白名单为空：组合未授权优化，历史实现会连记录一起关掉。
    setOptimizerRuntimeSettings(settings());
    const optimized = optimizeCandidates(["p/a", "q/b"], { kind: "combo", comboName: "daily" });
    // 策略必须表达“记录开、过滤关”，不能是裸的 enabled:false。
    expect(optimized.rateLimitPolicy.enabled).toBe(true);
    expect(optimized.rateLimitPolicy.filter).toBe(false);
    expect(optimized.models).toEqual(["p/a", "q/b"]);
    expect(optimized.rateLimitAllCooling).toBe(false);
    // 真实 429 仍要通过组合循环落库。
    const { response } = await runCombo(optimized.models, optimized.rateLimitPolicy, { "p/a": rateLimitedResponse });
    expect(response.status).toBe(200);
    const rows = listProviderRateLimits();
    expect(rows).toHaveLength(1);
    expect(rows[0].provider).toBe("p");
  });

  it("未授权时第二次请求仍调用同一成员，连续次数不因窗口内重复 429 递增", async () => {
    setOptimizerRuntimeSettings(settings());
    const first = optimizeCandidates(["p/a", "q/b"], { kind: "combo", comboName: "daily" });
    await runCombo(first.models, first.rateLimitPolicy, { "p/a": rateLimitedResponse });
    // 同一配置再次进入：未被授权过滤，首个成员仍应是 p/a。
    const second = optimizeCandidates(["p/a", "q/b"], { kind: "combo", comboName: "daily" });
    expect(second.models).toEqual(["p/a", "q/b"]);
    const { attempted } = await runCombo(second.models, second.rateLimitPolicy, { "p/a": rateLimitedResponse });
    expect(attempted[0]).toBe("p/a");
    // 窗口内重复的 429 属于同一轮事件，不应把指数退避抬高。
    expect(listProviderRateLimits()[0].consecutive).toBe(1);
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
});
