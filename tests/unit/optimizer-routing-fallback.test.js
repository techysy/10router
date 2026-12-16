// TC-OPT-001-08：全冷却、异常与 fallback 兜底。
// 覆盖 fail-open 默认、显式 fail-closed、runtime 异常、首个失败后继续、无重复越权、fusion 不被串行化。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { handleComboChat, handleFusionChat } from "../../open-sse/services/combo.js";
import {
  buildRateLimitCoolingResponse,
  clearProviderRateLimit,
  recordModelRateLimit,
} from "../../open-sse/services/modelRateLimitCooldown.js";
import { optimizeCandidates, setOptimizerRuntimeSettings } from "@/sse/services/optimizerRuntime.js";
import { DEFAULT_AUTO_OPTIMIZER } from "@/lib/db/repos/settingsRepo.js";

// 静默组合日志。
const log = { info() {}, warn() {}, debug() {}, error() {} };
// 非流式请求体。
const body = { stream: false, messages: [{ role: "user", content: "ping" }] };
// 固定时间，便于生成可预测的冷却窗口。
const T0 = Date.parse("2026-12-14T00:00:00.000Z");

// 成功响应。
function okResponse(content = "ok") {
  const json = { choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }] };
  return new Response(JSON.stringify(json), { status: 200, headers: { "content-type": "application/json" } });
}

// 记录调用顺序并按模型返回预设响应。
function handlerWith(script) {
  const attempted = [];
  const handleSingleModel = vi.fn(async (_body, model) => {
    attempted.push(model);
    return script[model] ? script[model]() : okResponse();
  });
  return { attempted, handleSingleModel };
}

// 授权组合 + 覆盖参数，得到贴近生产的运行时设置。
// 总开关必须为 true：实时冷却只在模块启用时才裁剪候选（关闭时只记录不改路由）。
function settings(overrides = {}) {
  return { ...DEFAULT_AUTO_OPTIMIZER, enabled: true, comboNames: ["daily"], applyToCombos: true, applyToAdapters: true, ...overrides };
}

describe("TC-OPT-001-08 all-cooling and fallback", () => {
  beforeEach(() => {
    clearProviderRateLimit();
    global._optimizerRuntimeState.snapshot = { actions: [], assessments: [], traffic: {}, loadedAt: 0 };
    global._optimizerRuntimeState.settings = null;
    global._optimizerRuntimeState.ruleHits = {};
  });

  it("默认设置下全冷却恢复原候选并记录降级（fail-open）", async () => {
    // 默认值必须是 fail-open，这是 D1 定案的唯一开关。
    expect(DEFAULT_AUTO_OPTIMIZER.rateLimitAllowAllCoolingFallback).toBe(true);
    setOptimizerRuntimeSettings(settings());
    // 两个候选属于同一供应商，全部处于冷却。
    recordModelRateLimit("p/a", { baseSeconds: 60, headers: new Headers({ "retry-after": "60" }), now: T0 });
    const optimized = optimizeCandidates(["p/a", "p/b"], { kind: "combo", comboName: "daily", nowMs: T0 + 1000 });
    // 全冷却被标记，但默认兜底恢复原候选。
    expect(optimized.rateLimit.allCooling).toBe(true);
    expect(optimized.rateLimitAllCooling).toBe(false);
    expect(optimized.models).toEqual(["p/a", "p/b"]);
    // 首个成员仍会被真实请求。
    const { attempted, handleSingleModel } = handlerWith({ "p/a": () => okResponse("served") });
    const response = await handleComboChat({
      body,
      models: optimized.models,
      handleSingleModel,
      log,
      comboName: "daily",
      comboStrategy: "fallback",
      comboStickyLimit: 0,
      modelRateLimitPolicy: optimized.rateLimitPolicy,
    });
    expect(response.status).toBe(200);
    expect(attempted[0]).toBe("p/a");
  });

  it("显式 fail-closed 返回 429 且零上游调用", async () => {
    setOptimizerRuntimeSettings(settings({ rateLimitAllowAllCoolingFallback: false }));
    recordModelRateLimit("p/a", { baseSeconds: 60, headers: new Headers({ "retry-after": "60" }), now: T0 });
    const optimized = optimizeCandidates(["p/a", "p/b"], { kind: "combo", comboName: "daily", nowMs: T0 + 1000 });
    // 快速失败分支被激活：与 chat.js 的接线一致。
    expect(optimized.rateLimitAllCooling).toBe(true);
    const response = buildRateLimitCoolingResponse(optimized.rateLimit);
    expect(response.status).toBe(429);
    expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(0);
    const payload = await response.json();
    expect(payload.error.code).toBe("model_rate_limit_cooling");
    // 零上游调用：这里不执行组合循环，断言策略本身已无可请求候选。
    expect(optimized.models).toEqual([]);
  });

  it("runtime 抛错时返回原数组且顺序不变（fail-open）", () => {
    // 读取 rules 时抛错，模拟运行时内部异常。
    setOptimizerRuntimeSettings({ ...settings(), get rules() { throw new Error("boom"); } });
    const candidates = ["p/a", "q/b", "r/c"];
    const result = optimizeCandidates(candidates, { kind: "combo", comboName: "daily" });
    expect(result.models).toBe(candidates);
    expect(result.reason).toBe("fail_open");
  });

  it("首个模型失败后仍按原顺序尝试后续成员", async () => {
    setOptimizerRuntimeSettings(settings());
    const models = ["p/a", "q/b", "r/c"];
    const { attempted, handleSingleModel } = handlerWith({
      "p/a": () => new Response(JSON.stringify({ error: { message: "boom" } }), { status: 500, headers: { "content-type": "application/json" } }),
      "q/b": () => okResponse("second"),
    });
    const response = await handleComboChat({
      body,
      models,
      handleSingleModel,
      log,
      comboName: "daily",
      comboStrategy: "fallback",
      comboStickyLimit: 0,
      modelRateLimitPolicy: { enabled: true, filter: true, baseSeconds: 60, maxSeconds: 3600 },
    });
    expect(response.status).toBe(200);
    expect(attempted).toEqual(["p/a", "q/b"]);
  });

  it("fallback 不产生重复调用，也不会调用组合外的模型", async () => {
    setOptimizerRuntimeSettings(settings());
    const models = ["p/a", "q/b", "r/c"];
    const { attempted, handleSingleModel } = handlerWith({
      "p/a": () => new Response(JSON.stringify({ error: { message: "boom" } }), { status: 500, headers: { "content-type": "application/json" } }),
    });
    await handleComboChat({
      body,
      models,
      handleSingleModel,
      log,
      comboName: "daily",
      comboStrategy: "fallback",
      comboStickyLimit: 0,
      modelRateLimitPolicy: { enabled: true, filter: true, baseSeconds: 60, maxSeconds: 3600 },
    });
    // 无重复。
    expect(new Set(attempted).size).toBe(attempted.length);
    // 未越出原候选集合（白名单绕过检查）。
    expect(attempted.every((model) => models.includes(model))).toBe(true);
  });

  it("fusion 面板仍并行调用全部成员，不被冷却策略改成串行 fallback", async () => {
    const seen = [];
    const handleSingleModel = vi.fn(async (_body, model) => {
      seen.push(model);
      return okResponse(`ans-${model}`);
    });
    const response = await handleFusionChat({
      body: { messages: [{ role: "user", content: "Q" }] },
      models: ["p/a", "p/b", "p/c"],
      handleSingleModel,
      log,
      comboName: "daily",
      judgeModel: "p/judge",
      // fusion 只记录，不做候选过滤。
      modelRateLimitPolicy: { enabled: true, filter: false, baseSeconds: 60, maxSeconds: 3600 },
    });
    expect(response.status).toBe(200);
    // 3 个面板成员 + 1 次裁判调用，说明未被降级成串行 fallback。
    expect(handleSingleModel).toHaveBeenCalledTimes(4);
    expect(seen.slice(0, 3).sort()).toEqual(["p/a", "p/b", "p/c"]);
    expect(seen[3]).toBe("p/judge");
  });
});
