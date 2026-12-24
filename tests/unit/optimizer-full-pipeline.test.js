// 全管线交互集成测试：在同一候选集上一次跑完
// resolveRateLimitPolicy → inspectModelRateLimits → classifyCooldownSets →
// applyQuotaExhaustionFilter → applyHeadroomExclusion → rankWithL2AndSwrr →
// applyRateLimitPrediction，验证层间顺序与最终组合结果。
// 不访问网络，不依赖真实数据库。
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { optimizeCandidates, setOptimizerRuntimeSettings } from "@/sse/services/optimizerRuntime.js";
import { clearProviderRateLimit, recordRuleCooldown } from "open-sse/services/modelRateLimitCooldown.js";
import { noteRateLimitOutcome, resetRateLimitPredictionState } from "@/lib/optimizer/rateLimitPrediction.js";
import * as rateHeadroom from "@/sse/services/rateHeadroom.js";
import { clearTraces, getTrace } from "open-sse/services/prefilterTrace.js";

// 与运行时一致的设置；只覆盖本用例关心的字段。
function runtimeSettings(overrides = {}) {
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
    l2RankingEnabled: true,
    rateLimitPrediction: { enabled: true, deferEnabled: true },
    ...overrides,
  };
}

// 每个用例前清空全局冷却、预测、余量与 trace，避免跨用例污染。
beforeEach(() => {
  clearProviderRateLimit("all");
  resetRateLimitPredictionState();
  rateHeadroom.reset();
  clearTraces();
});

afterEach(() => {
  clearProviderRateLimit("all");
  resetRateLimitPredictionState();
  rateHeadroom.reset();
  setOptimizerRuntimeSettings(null);
});

// 构造各层信号：p 冷却、q 额度耗尽、r 余量耗尽、t 近期 429，s 健康。
function pipelineSignals(nowMs) {
  // 冷却：供应商 p 整体进入 60s 冷却（p/a 剔除）。
  recordRuleCooldown("p/a", { now: nowMs, cooldownMs: 60_000, category: "rate_limit" });
  // 额度：供应商 q 额度耗尽（q/b 剔除）。
  const quotaSignals = new Map([
    ["p", { quotaExhausted: false, quotaRemaining: 0.8, expiryUrgency: 0, quotaCheckedAt: new Date().toISOString() }],
    ["q", { quotaExhausted: true, quotaRemaining: 0, expiryUrgency: null, quotaCheckedAt: new Date().toISOString() }],
    ["r", { quotaExhausted: false, quotaRemaining: 0.8, expiryUrgency: 0, quotaCheckedAt: new Date().toISOString() }],
    ["s", { quotaExhausted: false, quotaRemaining: 0.8, expiryUrgency: 0, quotaCheckedAt: new Date().toISOString() }],
    ["t", { quotaExhausted: false, quotaRemaining: 0.8, expiryUrgency: 0, quotaCheckedAt: new Date().toISOString() }],
  ]);
  // 余量：模型 r/c 的 rpm 上限 1，已占用 1 次（r/c 剔除）。
  rateHeadroom.configure({
    resolveLimits: (model) => model === "r/c"
      ? [{ type: "rate", metric: "rpm", value: 1, windowMs: 60_000, layer: "model" }]
      : [],
  });
  rateHeadroom.tryAcquire("r/c", nowMs);
  // 预测：t/f 在采样窗口内出现一次 429（预测后置到末尾）。
  noteRateLimitOutcome({ provider: "t", model: "f", status: 429 });
  return quotaSignals;
}

describe("全管线交互", () => {
  it("冷却→额度→余量→L2→预测 依序作用于同一候选集", () => {
    const nowMs = Date.now();
    setOptimizerRuntimeSettings(runtimeSettings());
    const quotaSignals = pipelineSignals(nowMs);
    const result = optimizeCandidates(["t/f", "p/a", "q/b", "r/c", "s/d"], {
      kind: "combo",
      comboName: "daily",
      nowMs: Date.now(),
      quotaSignals,
    });
    // 冷却/额度/余量三层剔除：p/a、q/b、r/c 均不在最终候选。
    expect(result.models).not.toContain("p/a");
    expect(result.models).not.toContain("q/b");
    expect(result.models).not.toContain("r/c");
    // 预测是最后一层：把本已排前的 t/f 整体后置到 s/d 之后。
    expect(result.models).toEqual(["s/d", "t/f"]);
    // 各层原因都写进 trace，逐层可归因。
    const trace = getTrace(result.rateLimitPolicy?.prefilterTraceId);
    expect(trace).toBeTruthy();
    expect(trace.quotaExhausted).toEqual(["q/b"]);
    expect(trace.quotaFallback).toBe(false);
    expect(trace.headroomFallback).toBe(false);
    const skippedByModel = Object.fromEntries((trace.skipped || []).map((item) => [item.model, item.reasonCode]));
    expect(skippedByModel["p/a"]).toBe("rate_limited");
    expect(skippedByModel["q/b"]).toBe("quota_exhausted");
    expect(skippedByModel["r/c"]).toBe("rate_headroom_low");
    // 预测后置在 trace 中可见（deferred 含 t/f，reason 为 AIMD 近期 429）。
    expect(trace.prediction?.deferred?.some((item) => item.model === "t/f" && item.reason === "aimd_recent_429")).toBe(true);
  });

  it("无任何信号时管线保持原顺序（fail-open 基线）", () => {
    const nowMs = Date.now();
    setOptimizerRuntimeSettings(runtimeSettings());
    const quotaSignals = new Map([
      ["p", { quotaExhausted: false }],
      ["s", { quotaExhausted: false }],
      ["t", { quotaExhausted: false }],
    ]);
    // 全部健康：冷却/额度/余量/预测都不触发。
    const result = optimizeCandidates(["p/a", "s/d", "t/f"], {
      kind: "combo",
      comboName: "daily",
      nowMs,
      quotaSignals,
    });
    expect(result.models).toEqual(["p/a", "s/d", "t/f"]);
    // 未触发冷却过滤时 reason 不应被改写为冷却类。
    expect(result.reason).not.toBe("cooldown_filtered");
  });

  it("预测单独后置：其余层健康时仍只重排、不剔除", () => {
    const nowMs = Date.now();
    setOptimizerRuntimeSettings(runtimeSettings());
    // 只有 t/f 近期 429，无冷却/额度/余量信号。
    noteRateLimitOutcome({ provider: "t", model: "f", status: 429 });
    const result = optimizeCandidates(["t/f", "s/d"], {
      kind: "combo",
      comboName: "daily",
      nowMs: Date.now(),
      quotaSignals: new Map([["t", { quotaExhausted: false }], ["s", { quotaExhausted: false }]]),
    });
    // 候选集合不变，只把 t/f 后置。
    expect(result.models).toEqual(["s/d", "t/f"]);
    const trace = getTrace(result.rateLimitPolicy?.prefilterTraceId);
    expect(trace.prediction?.deferred?.map((item) => item.model)).toEqual(["t/f"]);
  });
});
