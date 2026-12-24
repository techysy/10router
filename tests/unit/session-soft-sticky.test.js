import { describe, it, expect, beforeEach } from "vitest";
import {
  sessionStickyKey,
  recordSessionStickySuccess,
  getSessionStickyModel,
  applySessionSoftSticky,
  clearSessionSoftSticky,
} from "@/lib/optimizer/sessionSoftSticky.js";

const identity = { caller: "caller-hash", session: "session-hash", refs: ["ref-hash"] };

describe("sessionSoftSticky (same-tier near-tie tie-break)", () => {
  beforeEach(() => {
    clearSessionSoftSticky();
  });

  it("builds key from scope + caller + session", () => {
    const key = sessionStickyKey(identity, "combo-a");
    expect(key).toContain("combo-a");
    expect(key).toContain("caller-hash");
    expect(key).toContain("session-hash");
    expect(sessionStickyKey(null, "combo-a")).toBe("");
  });

  it("records a successful member and reads it back within idle TTL", () => {
    const now = 1_000_000;
    expect(recordSessionStickySuccess(identity, "combo-a", "openai/a", now)).toBe(true);
    expect(getSessionStickyModel(identity, "combo-a", now + 1000)).toBe("openai/a");
    // 超过 30 分钟空闲 TTL 后失效。
    expect(getSessionStickyModel(identity, "combo-a", now + 31 * 60 * 1000)).toBeNull();
  });

  it("does not leak across different sessions or scopes", () => {
    recordSessionStickySuccess(identity, "combo-a", "openai/a", 1000);
    expect(getSessionStickyModel({ ...identity, session: "other-session" }, "combo-a", 2000)).toBeNull();
    expect(getSessionStickyModel(identity, "combo-b", 2000)).toBeNull();
  });

  it("prefers the sticky member only within same tier and near score", () => {
    recordSessionStickySuccess(identity, "combo-a", "openai/sticky", 1000);
    const models = ["openai/head", "openai/sticky"];
    const diagnostics = [
      { model: "openai/head", tier: 3, score: 0.70 },
      { model: "openai/sticky", tier: 3, score: 0.69 },
    ];
    const result = applySessionSoftSticky(models, diagnostics, { identity, scope: "combo-a", nowMs: 2000 });
    expect(result.changed).toBe(true);
    expect(result.models[0]).toBe("openai/sticky");
  });

  it("never overrides a higher capability tier or a large score gap", () => {
    recordSessionStickySuccess(identity, "combo-a", "openai/sticky", 1000);
    // 跨档：sticky 在低档，不得压到高档前。
    const crossTier = applySessionSoftSticky(
      ["openai/head", "openai/sticky"],
      [{ model: "openai/head", tier: 4, score: 0.9 }, { model: "openai/sticky", tier: 1, score: 0.6 }],
      { identity, scope: "combo-a", nowMs: 2000 },
    );
    expect(crossTier.changed).toBe(false);
    // 同档但分差 > epsilon。
    const bigGap = applySessionSoftSticky(
      ["openai/head", "openai/sticky"],
      [{ model: "openai/head", tier: 3, score: 0.80 }, { model: "openai/sticky", tier: 3, score: 0.70 }],
      { identity, scope: "combo-a", nowMs: 2000 },
    );
    expect(bigGap.changed).toBe(false);
  });

  it("is broken when the sticky member is no longer a candidate (cooled/quota-exhausted)", () => {
    recordSessionStickySuccess(identity, "combo-a", "openai/sticky", 1000);
    // sticky 已被冷却/额度过滤剔除。
    const result = applySessionSoftSticky(
      ["openai/head", "openai/other"],
      [{ model: "openai/head", tier: 3, score: 0.70 }, { model: "openai/other", tier: 3, score: 0.69 }],
      { identity, scope: "combo-a", nowMs: 2000 },
    );
    expect(result.changed).toBe(false);
    expect(result.models).toEqual(["openai/head", "openai/other"]);
  });

  it("no identity → no reorder", () => {
    recordSessionStickySuccess(identity, "combo-a", "openai/sticky", 1000);
    const result = applySessionSoftSticky(
      ["openai/head", "openai/sticky"],
      [{ model: "openai/head", tier: 3, score: 0.70 }, { model: "openai/sticky", tier: 3, score: 0.69 }],
      { identity: null, scope: "combo-a", nowMs: 2000 },
    );
    expect(result.changed).toBe(false);
  });
});
