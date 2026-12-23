import { describe, it, expect } from "vitest";
import { computeQuotaPace, shadowQuotaPaceTieBreak } from "@/lib/optimizer/quotaPaceSignals.js";

const HOUR = 60 * 60 * 1000;

// 构造连接行：provider + 持久化账号级额度聚合字段（与 DB 连接行口径一致）。
function conn(provider, { ratio, expiryMs, recurring = true, creditBalance = null }) {
  return {
    provider,
    isActive: true,
    aggregateRemainingRatio: ratio,
    hasRecurringWindow: recurring,
    creditBalance,
    earliestPackageExpiry: new Date(expiryMs).toISOString(),
    quotaCheckedAt: new Date().toISOString(),
  };
}

describe("quotaPaceSignals (shadow mode)", () => {
  it("returns neutral for unknown provider", () => {
    const pace = computeQuotaPace("foo/bar", [], { nowMs: Date.now() });
    expect(pace.level).toBe("unknown");
    expect(pace.pace).toBeNull();
  });

  it("computes high pace when remaining is high and reset is soon", () => {
    const now = Date.now();
    const connections = [conn("openai", { ratio: 0.9, expiryMs: now + 1 * HOUR })];
    const pace = computeQuotaPace("openai/gpt", connections, { nowMs: now });
    expect(pace.level).toBe("rich");
    expect(pace.pace).toBeGreaterThan(0.6);
    expect(pace.resetsInMs).toBeGreaterThan(0);
  });

  it("computes low pace when remaining is low and reset is far", () => {
    const now = Date.now();
    const connections = [conn("openai", { ratio: 0.05, expiryMs: now + 70 * HOUR })];
    const pace = computeQuotaPace("openai/gpt", connections, { nowMs: now });
    expect(pace.level).toBe("draining");
    expect(pace.pace).toBeLessThan(0.25);
  });

  it("treats credit balance without aggregate ratio as near-full pack window", () => {
    const now = Date.now();
    const connections = [{
      provider: "openai",
      isActive: true,
      aggregateRemainingRatio: null,
      hasRecurringWindow: false,
      creditBalance: 50,
      earliestPackageExpiry: new Date(now + 1 * HOUR).toISOString(),
    }];
    const pace = computeQuotaPace("openai/gpt", connections, { nowMs: now });
    expect(pace.windowKind).toBe("pack");
    expect(pace.remaining).toBe(1);
    expect(pace.level).toBe("rich");
  });

  it("classifies the winning window as recurring vs one-shot pack", () => {
    const now = Date.now();
    const recurring = computeQuotaPace("openai/gpt", [conn("openai", { ratio: 0.9, expiryMs: now + 1 * HOUR, recurring: true })], { nowMs: now });
    expect(recurring.windowKind).toBe("recurring");
    const pack = computeQuotaPace("openai/gpt", [conn("openai", { ratio: 0.9, expiryMs: now + 1 * HOUR, recurring: false })], { nowMs: now });
    expect(pack.windowKind).toBe("pack");
  });

  it("shadow tie-break prefers richer pace within near-tie, same tier", () => {
    const now = Date.now();
    const connections = [
      conn("openai", { ratio: 0.95, expiryMs: now + 1 * HOUR }),
      conn("anthropic", { ratio: 0.05, expiryMs: now + 70 * HOUR }),
    ];
    const models = ["anthropic/claude", "openai/gpt"];
    const diagnostics = [
      { model: "anthropic/claude", tier: 2, score: 0.700 },
      { model: "openai/gpt", tier: 2, score: 0.690 },
    ];
    const shadow = shadowQuotaPaceTieBreak(models, diagnostics, { connections, nowMs: now });
    expect(shadow.changed).toBe(true);
    expect(shadow.headBefore).toBe("anthropic/claude");
    expect(shadow.headAfter).toBe("openai/gpt");
  });

  it("shadow tie-break does not cross capability tiers", () => {
    const now = Date.now();
    const connections = [
      conn("openai", { ratio: 0.05, expiryMs: now + 70 * HOUR }),
    ];
    const models = ["openai/high", "openai/low"];
    const diagnostics = [
      { model: "openai/high", tier: 4, score: 0.900 },
      { model: "openai/low", tier: 1, score: 0.600 },
    ];
    const shadow = shadowQuotaPaceTieBreak(models, diagnostics, { connections, nowMs: now });
    expect(shadow.changed).toBe(false);
    expect(shadow.headAfter).toBe("openai/high");
  });

  it("does not report change merely because SWRR reordered across scores when pace is equal", () => {
    const now = Date.now();
    const expiryMs = now + 1 * HOUR;
    const connections = [
      conn("openai", { ratio: 0.95, expiryMs }),
      conn("anthropic", { ratio: 0.95, expiryMs }),
    ];
    // 同档、分数差距大但当前顺序是 SWRR 的结果；两者节奏相同 → 节奏信号不应归因改序。
    const shadow = shadowQuotaPaceTieBreak(
      ["openai/low", "anthropic/high"],
      [{ model: "openai/low", tier: 3, score: 0.60 }, { model: "anthropic/high", tier: 3, score: 0.90 }],
      { connections, nowMs: now },
    );
    expect(shadow.changed).toBe(false);
    expect(shadow.shadowOrder).toEqual(["openai/low", "anthropic/high"]);
  });

  it("does not reorder when score gap exceeds epsilon", () => {
    const now = Date.now();
    const connections = [
      conn("openai", { ratio: 0.05, expiryMs: now + 70 * HOUR }),   // draining
      conn("anthropic", { ratio: 0.95, expiryMs: now + 1 * HOUR }), // rich
    ];
    const models = ["openai/big-gap", "anthropic/winner"];
    const diagnostics = [
      { model: "openai/big-gap", tier: 2, score: 0.900 },
      { model: "anthropic/winner", tier: 2, score: 0.600 },
    ];
    const shadow = shadowQuotaPaceTieBreak(models, diagnostics, { connections, nowMs: now });
    expect(shadow.changed).toBe(false);
    expect(shadow.headAfter).toBe("openai/big-gap");
  });
});
