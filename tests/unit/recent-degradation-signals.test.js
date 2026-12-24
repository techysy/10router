import { describe, it, expect, beforeEach } from "vitest";
import {
  recordRecentOutcome,
  getRecentDegradation,
  shadowDegradationTieBreak,
  clearRecentDegradation,
  DEGRADATION_MIN_SAMPLES,
} from "@/lib/optimizer/recentDegradationSignals.js";

describe("recentDegradationSignals (shadow mode)", () => {
  beforeEach(() => {
    clearRecentDegradation();
  });

  it("returns neutral view for unknown model", () => {
    const view = getRecentDegradation("foo/unknown-model", { nowMs: Date.now() });
    expect(view.level).toBe("unknown");
    expect(view.samples).toBe(0);
    expect(view.penalty).toBe(0);
    expect(view.degraded).toBe(false);
  });

  it("ignores client errors (4xx non-408/429) as neither success nor failure", () => {
    const now = Date.now();
    // 5 个客户端错误样本不应计入失败率。
    for (let i = 0; i < 5; i++) {
      recordRecentOutcome("openai/gpt-test", { status: 400, ok: false, nowMs: now });
    }
    const view = getRecentDegradation("openai/gpt-test", { nowMs: now });
    expect(view.samples).toBe(0);
    expect(view.penalty).toBe(0);
    expect(view.degraded).toBe(false);
  });

  it("counts 402/403 as upstream failures (quota/balance), not client errors", () => {
    const now = Date.now();
    for (let i = 0; i < 3; i++) recordRecentOutcome("openai/gpt-quota", { status: 402, ok: false, nowMs: now });
    for (let i = 0; i < 3; i++) recordRecentOutcome("openai/gpt-quota", { status: 403, ok: false, nowMs: now });
    const view = getRecentDegradation("openai/gpt-quota", { nowMs: now });
    expect(view.samples).toBe(6);
    expect(view.failures).toBe(6);
    expect(view.degraded).toBe(true);
    expect(view.penalty).toBe(2);
  });

  it("flags failure-rate degradation after min samples at/over threshold", () => {
    const now = Date.now();
    // 8 个样本，5 失败（62.5% > 20%）→ penalty 2。
    for (let i = 0; i < 3; i++) recordRecentOutcome("anthropic/claude-test", { status: 200, ok: true, nowMs: now });
    for (let i = 0; i < 5; i++) recordRecentOutcome("anthropic/claude-test", { status: 500, ok: false, nowMs: now });
    const view = getRecentDegradation("anthropic/claude-test", { nowMs: now });
    expect(view.samples).toBe(8);
    expect(view.failures).toBe(5);
    expect(view.degraded).toBe(true);
    expect(view.penalty).toBe(2);
  });

  it("does not flag degradation below failure ratio", () => {
    const now = Date.now();
    for (let i = 0; i < 10; i++) recordRecentOutcome("anthropic/claude-test2", { status: 200, ok: true, nowMs: now });
    recordRecentOutcome("anthropic/claude-test2", { status: 500, ok: false, nowMs: now });
    const view = getRecentDegradation("anthropic/claude-test2", { nowMs: now });
    // 1/11 ≈ 9% < 20%。
    expect(view.degraded).toBe(false);
  });

  it("requires min samples before degradation", () => {
    const now = Date.now();
    for (let i = 0; i < DEGRADATION_MIN_SAMPLES - 1; i++) {
      recordRecentOutcome("openai/gpt-low", { status: 500, ok: false, nowMs: now });
    }
    const view = getRecentDegradation("openai/gpt-low", { nowMs: now });
    expect(view.level).toBe("unknown");
    expect(view.penalty).toBe(0);
  });

  it("shadow tie-break reorders degraded model within near-tie, but never cross-tier", () => {
    const now = Date.now();
    // 让 model B 明显劣化，model A 干净。
    for (let i = 0; i < 5; i++) recordRecentOutcome("openai/b", { status: 500, ok: false, nowMs: now });
    for (let i = 0; i < 5; i++) recordRecentOutcome("openai/a", { status: 200, ok: true, nowMs: now });
    // 同档（tier 2）、近分（分差 0.01 < 0.02）。
    const models = ["openai/b", "openai/a"];
    const diagnostics = [
      { model: "openai/b", tier: 2, score: 0.700 },
      { model: "openai/a", tier: 2, score: 0.690 },
    ];
    const shadow = shadowDegradationTieBreak(models, diagnostics, { nowMs: now });
    expect(shadow.changed).toBe(true);
    expect(shadow.headBefore).toBe("openai/b");
    expect(shadow.headAfter).toBe("openai/a");
  });

  it("shadow tie-break does not cross capability tiers", () => {
    const now = Date.now();
    for (let i = 0; i < 5; i++) recordRecentOutcome("openai/high", { status: 500, ok: false, nowMs: now });
    for (let i = 0; i < 5; i++) recordRecentOutcome("openai/low", { status: 200, ok: true, nowMs: now });
    // high 在高档（tier 4），low 在低档（tier 1）：即便 high 劣化也不能被压到低档后。
    const models = ["openai/high", "openai/low"];
    const diagnostics = [
      { model: "openai/high", tier: 4, score: 0.900 },
      { model: "openai/low", tier: 1, score: 0.600 },
    ];
    const shadow = shadowDegradationTieBreak(models, diagnostics, { nowMs: now });
    expect(shadow.changed).toBe(false);
    expect(shadow.headAfter).toBe("openai/high");
  });

  it("does not report change merely because the list is not in L2 score order (e.g. SWRR)", () => {
    const now = Date.now();
    // 两个都健康；当前顺序是 SWRR 后的 a→b，但 b 的 L2 分数更高。
    for (let i = 0; i < 5; i++) recordRecentOutcome("openai/a", { status: 200, ok: true, nowMs: now });
    for (let i = 0; i < 5; i++) recordRecentOutcome("openai/b", { status: 200, ok: true, nowMs: now });
    const shadow = shadowDegradationTieBreak(
      ["openai/a", "openai/b"],
      [{ model: "openai/a", tier: 2, score: 0.69 }, { model: "openai/b", tier: 2, score: 0.70 }],
      { nowMs: now },
    );
    expect(shadow.changed).toBe(false);
    expect(shadow.shadowOrder).toEqual(["openai/a", "openai/b"]);
  });

  it("does not reorder when score gap exceeds epsilon", () => {
    const now = Date.now();
    for (let i = 0; i < 5; i++) recordRecentOutcome("openai/big-gap", { status: 500, ok: false, nowMs: now });
    const models = ["openai/big-gap", "openai/winner"];
    const diagnostics = [
      { model: "openai/big-gap", tier: 2, score: 0.900 },
      { model: "openai/winner", tier: 2, score: 0.600 },
    ];
    const shadow = shadowDegradationTieBreak(models, diagnostics, { nowMs: now });
    expect(shadow.changed).toBe(false);
    expect(shadow.headAfter).toBe("openai/big-gap");
  });
});
