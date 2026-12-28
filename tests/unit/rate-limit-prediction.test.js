// 限流预测：确定性窗口判定、无头 AIMD 退化、开关与统计。
import { beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_RATE_LIMIT_PREDICTION_POLICY,
  evaluateRateLimitPrediction,
  getRateLimitPredictionStats,
  normalizeRateLimitPredictionPolicy,
  noteRateLimitOutcome,
  predictWindowDecision,
  resetRateLimitPredictionState,
} from "../../src/lib/optimizer/rateLimitPrediction.js";

const NOW = Date.parse("2026-12-20T08:00:00.000Z");

// 构造一条归一化窗口。
function windowOf(overrides = {}) {
  return {
    provider: "p",
    accountId: "c1",
    model: "a",
    dimension: "requests",
    limit: 100,
    remaining: 80,
    resetAtMs: NOW + 30000,
    retryAfterMs: null,
    observedAt: NOW,
    source: "header:x-ratelimit-remaining",
    ...overrides,
  };
}

beforeEach(() => {
  resetRateLimitPredictionState();
});

describe("rate-limit-prediction — 配置", () => {
  it("默认保守：软降权开启、短冷却关闭", () => {
    const policy = normalizeRateLimitPredictionPolicy({});
    expect(policy.enabled).toBe(true);
    expect(policy.deferEnabled).toBe(true);
    expect(policy.shortCooldownEnabled).toBe(false);
    expect(policy.minRemaining).toBe(1);
    expect(policy.minRemainingRatio).toBe(0.1);
    expect(policy.horizonSeconds).toBe(60);
    expect(policy.shortCooldownSeconds).toBe(15);
    expect(policy.sampleSeconds).toBe(300);
    expect(policy.maxWindows).toBe(500);
    expect(policy.retentionHours).toBe(168);
  });

  it("非法值回退默认并夹取范围", () => {
    const policy = normalizeRateLimitPredictionPolicy({
      minRemaining: -5,
      minRemainingRatio: 9,
      horizonSeconds: 1,
      shortCooldownSeconds: 9999,
      sampleSeconds: 1,
      maxWindows: 1,
      retentionHours: 99999,
      shortCooldownEnabled: "yes",
    });
    expect(policy.minRemaining).toBe(0);
    expect(policy.minRemainingRatio).toBe(1);
    expect(policy.horizonSeconds).toBe(5);
    expect(policy.shortCooldownSeconds).toBe(300);
    expect(policy.sampleSeconds).toBe(30);
    expect(policy.maxWindows).toBe(10);
    expect(policy.retentionHours).toBe(720);
    // 非严格布尔值不开启。
    expect(policy.shortCooldownEnabled).toBe(false);
  });
});

describe("rate-limit-prediction — 确定性窗口", () => {
  it("remaining 明确为 0 时给出短冷却决策", () => {
    const decision = predictWindowDecision(windowOf({ remaining: 0 }), { nowMs: NOW });
    expect(decision.action).toBe("cooldown");
    expect(decision.reason).toBe("exhausted");
    expect(decision.msToReset).toBe(30000);
  });

  it("接近绝对阈值且重置临近时软降权", () => {
    const decision = predictWindowDecision(windowOf({ remaining: 1 }), { nowMs: NOW });
    expect(decision.action).toBe("defer");
    expect(decision.reason).toBe("near_threshold");
  });

  it("接近相对阈值（剩余 5%）时软降权", () => {
    const decision = predictWindowDecision(windowOf({ remaining: 5, limit: 100 }), { nowMs: NOW });
    expect(decision.action).toBe("defer");
  });

  it("剩余充足或重置还很远时放行", () => {
    expect(predictWindowDecision(windowOf(), { nowMs: NOW }).action).toBe("allow");
    const far = predictWindowDecision(windowOf({ remaining: 2, resetAtMs: NOW + 10 * 60000 }), { nowMs: NOW });
    expect(far.action).toBe("allow");
  });

  it("只有 reset（Retry-After）时重置临近也保守后置", () => {
    const decision = predictWindowDecision(windowOf({ remaining: null, limit: null, resetAtMs: NOW + 20000 }), { nowMs: NOW });
    expect(decision.action).toBe("defer");
    expect(decision.reason).toBe("reset_soon");
  });

  it("关闭开关后一律放行", () => {
    const decision = predictWindowDecision(windowOf({ remaining: 0 }), {
      nowMs: NOW,
      policy: { ...DEFAULT_RATE_LIMIT_PREDICTION_POLICY, enabled: false },
    });
    expect(decision.action).toBe("allow");
    expect(decision.reason).toBe("disabled");
  });
});

describe("rate-limit-prediction — 无头 429 的 AIMD 退化", () => {
  it("没有采样时放行首个请求", () => {
    const result = evaluateRateLimitPrediction(["p/a", "q/b"], { windows: [], nowMs: NOW });
    expect(result.changed).toBe(false);
    expect(result.models).toEqual(["p/a", "q/b"]);
  });

  it("采样窗口内出现 429 时软降权", () => {
    noteRateLimitOutcome({ provider: "p", model: "a", status: 429, now: NOW - 10000, sampleSeconds: 300 });
    const result = evaluateRateLimitPrediction(["p/a", "q/b"], { windows: [], nowMs: NOW });
    expect(result.models).toEqual(["q/b", "p/a"]);
    expect(result.deferred[0].reason).toBe("aimd_recent_429");
  });

  it("成功数超过 AIMD 容量估计只记录饱和、不后置候选", () => {
    // 先 429 把窗口降到 2，并让加性增长等待一个采样窗口。
    noteRateLimitOutcome({ provider: "p", model: "a", status: 429, now: NOW - 600000, sampleSeconds: 300 });
    // 同一采样窗口内连续成功：容量不增长，成功数超过 cwnd*2。
    for (let index = 0; index < 6; index += 1) {
      noteRateLimitOutcome({ provider: "p", model: "a", status: 200, now: NOW - 1000 + index, sampleSeconds: 300 });
    }
    const result = evaluateRateLimitPrediction(["p/a", "q/b"], { windows: [], nowMs: NOW });
    // 饱和信号只记录不参与排序，健康高流量模型保持原位。
    expect(result.models).toEqual(["p/a", "q/b"]);
    expect(result.decisions.get("p/a").reason).toBe("aimd_window_saturated");
    expect(getRateLimitPredictionStats().saturated).toBe(1);
  });

  it("短时拥堵按 Retry-After 计算恢复点，不在整个采样窗口后置", () => {
    noteRateLimitOutcome({ provider: "p", model: "a", status: 429, now: NOW - 1000, retryAfterMs: 2000, sampleSeconds: 300 });
    const during = evaluateRateLimitPrediction(["p/a", "q/b"], { windows: [], nowMs: NOW });
    expect(during.models).toEqual(["q/b", "p/a"]);
    expect(during.deferred[0].msToReset).toBe(1000);
    // 超过 2s 明确等待时长后立即恢复，不被 300s 采样窗口压住。
    const after = evaluateRateLimitPrediction(["p/a", "q/b"], { windows: [], nowMs: NOW + 2000 });
    expect(after.models).toEqual(["p/a", "q/b"]);
  });

  it("长 Retry-After 交给硬冷却，AIMD 不再叠加软后置", () => {
    noteRateLimitOutcome({ provider: "p", model: "a", status: 429, now: NOW - 1000, retryAfterMs: 10 * 60 * 1000, sampleSeconds: 300 });
    const result = evaluateRateLimitPrediction(["p/a", "q/b"], { windows: [], nowMs: NOW });
    expect(result.models).toEqual(["p/a", "q/b"]);
    expect(result.decisions.get("p/a").reason).toBe("aimd_long_ban_hard_cooldown");
  });

  it("短时拥堵后出现成功立即恢复", () => {
    noteRateLimitOutcome({ provider: "p", model: "a", status: 429, now: NOW - 5000, retryAfterMs: 8000, sampleSeconds: 300 });
    noteRateLimitOutcome({ provider: "p", model: "a", status: 200, now: NOW - 4000, sampleSeconds: 300 });
    const result = evaluateRateLimitPrediction(["p/a", "q/b"], { windows: [], nowMs: NOW });
    expect(result.models).toEqual(["p/a", "q/b"]);
  });

  it("明确窗口 allow 优先于 AIMD 近期 429", () => {
    noteRateLimitOutcome({ provider: "p", model: "a", status: 429, now: NOW - 1000, sampleSeconds: 300 });
    const result = evaluateRateLimitPrediction(["p/a", "q/b"], {
      windows: [windowOf({ provider: "p", model: "a", remaining: 80 })],
      nowMs: NOW,
    });
    expect(result.models).toEqual(["p/a", "q/b"]);
    expect(result.decisions.get("p/a")).toMatchObject({ action: "allow", reason: "ample" });
  });

  it("非 429 失败不计为成功，不触发饱和", () => {
    for (let index = 0; index < 10; index += 1) {
      noteRateLimitOutcome({ provider: "p", model: "a", status: 504, now: NOW - 1000 + index, sampleSeconds: 300 });
    }
    const result = evaluateRateLimitPrediction(["p/a", "q/b"], { windows: [], nowMs: NOW });
    expect(result.models).toEqual(["p/a", "q/b"]);
    expect(result.decisions.get("p/a").reason).toBe("aimd_ok");
  });

  it("429 采样过期后恢复放行", () => {
    noteRateLimitOutcome({ provider: "p", model: "a", status: 429, now: NOW - 600000, sampleSeconds: 300 });
    const result = evaluateRateLimitPrediction(["p/a", "q/b"], { windows: [], nowMs: NOW });
    expect(result.models).toEqual(["p/a", "q/b"]);
  });
});

describe("rate-limit-prediction — 排序与统计", () => {
  it("软降权只后置候选，不剔除任何成员", () => {
    const result = evaluateRateLimitPrediction(["p/a", "q/b", "r/c"], {
      windows: [windowOf({ provider: "q", model: "b", remaining: 0 })],
      nowMs: NOW,
    });
    expect(result.models).toEqual(["p/a", "r/c", "q/b"]);
    // 成员集合不变。
    expect([...result.models].sort()).toEqual(["p/a", "q/b", "r/c"]);
    expect(result.deferred).toHaveLength(1);
    expect(getRateLimitPredictionStats().deferred).toBe(1);
    // 确定性耗尽的后置计入 avoided429。
    expect(getRateLimitPredictionStats().avoided429).toBe(1);
  });

  it("打开短冷却后给出受上限约束的冷却时长", () => {
    const result = evaluateRateLimitPrediction(["p/a"], {
      policy: { ...DEFAULT_RATE_LIMIT_PREDICTION_POLICY, shortCooldownEnabled: true, shortCooldownSeconds: 15 },
      windows: [windowOf({ remaining: 0, resetAtMs: NOW + 120000 })],
      nowMs: NOW,
    });
    expect(result.cooldowns).toHaveLength(1);
    // 距重置 120s，但配置上限 15s。
    expect(result.cooldowns[0].cooldownMs).toBe(15000);
  });

  it("降权后成功记为误判、降权后 429 记为命中", () => {
    evaluateRateLimitPrediction(["p/a"], { windows: [windowOf({ remaining: 0 })], nowMs: NOW });
    noteRateLimitOutcome({ provider: "p", model: "a", status: 200, now: NOW + 1000, sampleSeconds: 300 });
    expect(getRateLimitPredictionStats().falsePositives).toBe(1);

    resetRateLimitPredictionState();
    evaluateRateLimitPrediction(["p/a"], { windows: [windowOf({ remaining: 0 })], nowMs: NOW });
    noteRateLimitOutcome({ provider: "p", model: "a", status: 429, now: NOW + 1000, sampleSeconds: 300 });
    expect(getRateLimitPredictionStats().confirmed429).toBe(1);
  });

  it("关闭后不记录统计", () => {
    const result = evaluateRateLimitPrediction(["p/a"], {
      policy: { ...DEFAULT_RATE_LIMIT_PREDICTION_POLICY, enabled: false },
      windows: [windowOf({ remaining: 0 })],
      nowMs: NOW,
    });
    expect(result.changed).toBe(false);
    expect(getRateLimitPredictionStats().deferred).toBe(0);
  });
});
