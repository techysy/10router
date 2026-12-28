// 冷却跨重启恢复：进程重启后不立刻重踩已冷却的模型/供应商。
// 只持久化 transport / channel_risk / no_credentials / quota_exhausted 四类。
import { beforeEach, describe, expect, it } from "vitest";
import { PERSISTED_COOLDOWN_CATEGORIES, restoreCooldowns, snapshotCooldowns } from "../../src/sse/services/cooldownPersistence.js";
import { clearProviderRateLimit, inspectModelRateLimits, recordRuleCooldown } from "../../open-sse/services/modelRateLimitCooldown.js";

// 统一检查某个模型是否可用。
function available(model, nowMs) {
  return inspectModelRateLimits([model], { enabled: true, now: nowMs }).available;
}

beforeEach(() => {
  clearProviderRateLimit("all");
});

describe("冷却快照与重启预热", () => {
  it("四类冷却写入快照，清空内存后重建，重启不会重踩", () => {
    const now = 5_000_000;
    recordRuleCooldown("qoder/qd/dmodel", { cooldownMs: 60000, category: "transport", status: 504, scope: "provider", scopeKind: "provider", now });
    recordRuleCooldown("cbcn/deepseek-v4-pro", { cooldownMs: 600000, category: "channel_risk", status: 400, scope: "provider", scopeKind: "provider", now });
    recordRuleCooldown("quwork/deepseek-v4-pro", { cooldownMs: 7_200_000, category: "no_credentials", status: 404, scope: "provider", scopeKind: "provider", now });
    recordRuleCooldown("minimax-code/MiniMax-M3", { cooldownMs: 21_600_000, category: "quota_exhausted", status: 402, scope: "provider", scopeKind: "provider", now });
    // 快照只包含这四类。
    const snap = snapshotCooldowns(now + 1000);
    const providers = snap.map((row) => row.provider);
    expect(providers).toEqual(expect.arrayContaining(["qoder", "codebuddy-cn", "quwork", "minimax-code"]));
    expect(PERSISTED_COOLDOWN_CATEGORIES).toEqual(["transport", "channel_risk", "no_credentials", "quota_exhausted"]);
    // 模拟重启：内存冷却全清。
    clearProviderRateLimit("all");
    expect(available("qoder/qd/dmodel", now + 1000)).toContain("qoder/qd/dmodel");
    expect(available("quwork/deepseek-v4-pro", now + 1000)).toContain("quwork/deepseek-v4-pro");
    // 预热后整组恢复。
    const restored = restoreCooldowns(snap, { nowMs: now + 1000 });
    expect(restored).toBe(snap.length);
    expect(available("qoder/qd/dmodel", now + 1000)).toEqual([]);
    expect(available("cbcn/deepseek-v4-pro", now + 1000)).toEqual([]);
    expect(available("codebuddy-cn/deepseek-v4-pro", now + 1000)).toEqual([]);
    expect(available("quwork/deepseek-v4-pro", now + 1000)).toEqual([]);
    expect(available("minimax-code/MiniMax-M3", now + 1000)).toEqual([]);
    // 同供应商的兄弟模型也按整组剔除（404 no_credentials 是配置态事实）。
    expect(available("quwork/another-model", now + 1000)).toEqual([]);
  });

  it("过期窗口与短时 429 不进入快照", () => {
    const now = 6_000_000;
    // 已过期：不写。
    recordRuleCooldown("old/a", { cooldownMs: 15000, category: "transport", status: 504, scope: "provider", scopeKind: "provider", now: now - 60000 });
    // 未过期但类别不持久化：分钟级 429 不应跨重启放大。
    recordRuleCooldown("busy/b", { cooldownMs: 8000, category: "short_rate_limit", status: 429, scope: "provider", scopeKind: "account", now });
    const snap = snapshotCooldowns(now);
    expect(snap).toEqual([]);
    // 恢复过程也会再校验一次过期。
    expect(restoreCooldowns([{ provider: "old", expiresAt: now - 1, category: "transport", scope: "provider", scopeKind: "provider" }], { nowMs: now })).toBe(0);
  });

  it("模型级窗口恢复后只剔除该模型，不升级为整组", () => {
    const now = 7_000_000;
    recordRuleCooldown("qoder/qd/dmodel", { cooldownMs: 60000, category: "transport", status: 504, scope: "model", scopeKind: "provider", now });
    const snap = snapshotCooldowns(now + 1000);
    expect(snap.some((row) => row.scope === "model" && row.model === "qoder/qd/dmodel")).toBe(true);
    clearProviderRateLimit("all");
    restoreCooldowns(snap, { nowMs: now + 1000 });
    // 被冷却的模型被剔除，同供应商其它模型仍可用。
    expect(available("qoder/qd/dmodel", now + 1000)).toEqual([]);
    expect(available("qoder/qd/other", now + 1000)).toContain("qoder/qd/other");
  });
});
