// 验证 COOLDOWN_SET 日志到期时间：模型级冷却不能打印 1970-01-01T00:00:00.000Z。
import { describe, expect, it } from "vitest";
import { resolveCooldownExpiresAt, buildCooldownLogFields } from "@/lib/optimizer/ruleEngine.js";

describe("COOLDOWN_SET 到期时间", () => {
  it("模型级冷却（顶层 expiresAt=0）用 observedAt + cooldownMs 计算", () => {
    // recordRuleCooldown 在 scope=model 时保留 provider 级 expiresAt（通常为 0）。
    const observedAt = 1766000000000;
    const cooldownMs = 15 * 60 * 1000;
    const expiresAt = resolveCooldownExpiresAt({ expiresAt: 0, lastRateLimitAt: observedAt, cooldownMs }, 0);
    // 等于实际到期时间。
    expect(expiresAt).toBe(observedAt + cooldownMs);
    // 日志字段输出真实 ISO 时间，不是 1970。
    const fields = buildCooldownLogFields({ cooldown: { expiresAt: 0, lastRateLimitAt: observedAt, cooldownMs }, decision: { cooldownMs } });
    expect(fields.expiresAt).toBe(new Date(observedAt + cooldownMs).toISOString());
    expect(fields.expiresAt).not.toBe("1970-01-01T00:00:00.000Z");
    expect(fields.cooldownMs).toBe(cooldownMs);
  });

  it("模型级冷却保留旧 provider expiresAt 时仍按本次模型窗口计算", () => {
    // 模拟模型级冷却复用了 provider 级旧的 expiresAt（甚至已过期）。
    const observedAt = 1766000000000;
    const cooldownMs = 120 * 1000;
    const staleProviderExpiresAt = observedAt - 8 * 60 * 1000;
    const expiresAt = resolveCooldownExpiresAt({ lastScope: "model", expiresAt: staleProviderExpiresAt, lastRateLimitAt: observedAt, cooldownMs }, 0);
    // 优先按模型级观察时间 + 本次时长计算。
    expect(expiresAt).toBe(observedAt + cooldownMs);
    const fields = buildCooldownLogFields({ cooldown: { lastScope: "model", expiresAt: staleProviderExpiresAt, lastRateLimitAt: observedAt, cooldownMs } });
    expect(fields.expiresAt).toBe(new Date(observedAt + cooldownMs).toISOString());
  });

  it("供应商级冷却直接使用顶层 expiresAt", () => {
    // provider scope 会写入真实 expiresAt。
    const expiresAt = 1766000900000;
    expect(resolveCooldownExpiresAt({ expiresAt, lastRateLimitAt: 1766000000000, cooldownMs: 900000 })).toBe(expiresAt);
    expect(buildCooldownLogFields({ cooldown: { expiresAt } }).expiresAt).toBe(new Date(expiresAt).toISOString());
  });

  it("既没有 expiresAt 也没有观察时间时省略字段而不是打印 1970", () => {
    // 无法计算的记录。
    const fields = buildCooldownLogFields({ cooldown: { expiresAt: 0, lastRateLimitAt: 0, cooldownMs: 0 }, decision: { cooldownMs: 0 } });
    expect(fields.expiresAt).toBeUndefined();
    // 只有决策时长时用当前观察时间兜底不可得，仍应省略。
    expect(resolveCooldownExpiresAt({ expiresAt: 0, lastRateLimitAt: 0 }, 0)).toBe(0);
  });
});
