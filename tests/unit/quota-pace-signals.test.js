import { describe, it, expect } from "vitest";
import { computeQuotaPace, shadowQuotaPaceTieBreak } from "@/lib/optimizer/quotaPaceSignals.js";

const HOUR = 60 * 60 * 1000;

// 构造一个连接行：provider + 一个周期窗口（remaining/total/resetAt）。
function conn(provider, { remaining, total, resetAt, recurring = true }) {
  return {
    provider,
    isActive: true,
    quotas: {
      weekly: { name: "Weekly", remaining, total, resetAt, recurring },
    },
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
    const connections = [conn("openai", { remaining: 90, total: 100, resetAt: new Date(now + 1 * HOUR).toISOString() })];
    const pace = computeQuotaPace("openai/gpt", connections, { nowMs: now });
    expect(pace.level).toBe("rich");
    expect(pace.pace).toBeGreaterThan(0.6);
    expect(pace.resetsInMs).toBeGreaterThan(0);
  });

  it("computes low pace when remaining is low and reset is far", () => {
    const now = Date.now();
    const connections = [conn("openai", { remaining: 5, total: 100, resetAt: new Date(now + 70 * HOUR).toISOString() })];
    const pace = computeQuotaPace("openai/gpt", connections, { nowMs: now });
    expect(pace.level).toBe("draining");
    expect(pace.pace).toBeLessThan(0.25);
  });

  it("ignores stored-value rows (no reset cadence)", () => {
    const now = Date.now();
    const connections = [{
      provider: "openai",
      isActive: true,
      quotas: {
        balance: { name: "Balance (CNY)", isCreditBalance: true, remaining: 100, total: 100 },
      },
    }];
    const pace = computeQuotaPace("openai/gpt", connections, { nowMs: now });
    expect(pace.level).toBe("unknown");
  });

  it("classifies the winning window as recurring vs one-shot pack", () => {
    const now = Date.now();
    const recurring = computeQuotaPace("openai/gpt", [conn("openai", { remaining: 90, total: 100, resetAt: new Date(now + 1 * HOUR).toISOString() })], { nowMs: now });
    expect(recurring.windowKind).toBe("recurring");
    const pack = computeQuotaPace("openai/gpt", [{
      provider: "openai",
      isActive: true,
      quotas: {
        bonus: { name: "Bonus Pack", remaining: 90, total: 100, resetAt: new Date(now + 1 * HOUR).toISOString(), recurring: false },
      },
    }], { nowMs: now });
    expect(pack.windowKind).toBe("pack");
  });

  it("shadow tie-break prefers richer pace within near-tie, same tier", () => {
    const now = Date.now();
    const connections = [
      conn("openai", { remaining: 95, total: 100, resetAt: new Date(now + 1 * HOUR).toISOString() }),
      conn("anthropic", { remaining: 5, total: 100, resetAt: new Date(now + 70 * HOUR).toISOString() }),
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
      conn("openai", { remaining: 5, total: 100, resetAt: new Date(now + 70 * HOUR).toISOString() }),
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
    const resetAt = new Date(now + 1 * HOUR).toISOString();
    const connections = [
      conn("openai", { remaining: 95, total: 100, resetAt }),
      conn("anthropic", { remaining: 95, total: 100, resetAt }),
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
    const connections = [conn("openai", { remaining: 5, total: 100, resetAt: new Date(now + 70 * HOUR).toISOString() })];
    const models = ["openai/big-gap", "openai/winner"];
    const diagnostics = [
      { model: "openai/big-gap", tier: 2, score: 0.900 },
      { model: "openai/winner", tier: 2, score: 0.600 },
    ];
    const shadow = shadowQuotaPaceTieBreak(models, diagnostics, { connections, nowMs: now });
    expect(shadow.changed).toBe(false);
    expect(shadow.headAfter).toBe("openai/big-gap");
  });
});
