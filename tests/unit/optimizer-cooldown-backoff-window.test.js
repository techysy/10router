// 第三轮确认 3：consecutiveFails 只在冷却窗口过期后的新失败累加，同窗口重复命中不累加。
import { beforeEach, describe, expect, it } from "vitest";
import {
  clearProviderRateLimit,
  getProviderConsecutiveFails,
  recordModelRateLimitSuccess,
  recordRuleCooldown,
} from "../../open-sse/services/modelRateLimitCooldown.js";

const NOW = 1_800_000_000_000;

beforeEach(() => {
  clearProviderRateLimit("all");
});

// 写入一次规则冷却并返回连续失败次数。
function failAt(now, overrides = {}) {
  const record = recordRuleCooldown("p/a", {
    cooldownMs: 60_000, category: "quota_exhausted", status: 429, scope: "provider", source: "rule_engine", now, ...overrides,
  });
  return record?.consecutiveFails;
}

describe("规则冷却连续失败计数语义", () => {
  it("同窗口重复命中不累加，窗口过期后的新失败继续累加", () => {
    expect(failAt(NOW)).toBe(1);
    // 同一冷却窗口内重复命中（含同一毫秒的并发重复）保持 1。
    expect(failAt(NOW)).toBe(1);
    expect(failAt(NOW + 1000)).toBe(1);
    expect(getProviderConsecutiveFails("p/a")).toBe(1);
    // 第一次窗口（NOW + 60s）过期后，新失败累加到 2。
    expect(failAt(NOW + 70_000)).toBe(2);
    // 仍然处在第二次冷却窗口内，不继续累加。
    expect(failAt(NOW + 80_000)).toBe(2);
    // 第二次窗口过期后，新失败累加到 3；指数退避可继续增长。
    expect(failAt(NOW + 140_000)).toBe(3);
  });

  it("成功恢复后清零，之后的失败从 1 重新开始", () => {
    expect(failAt(NOW)).toBe(1);
    expect(failAt(NOW + 70_000)).toBe(2);
    // 窗口结束后成功：清零。
    recordModelRateLimitSuccess("p/a", { now: NOW + 140_000 });
    expect(getProviderConsecutiveFails("p/a")).toBe(0);
    // 清零后的新失败重新从 1 开始。
    expect(failAt(NOW + 150_000)).toBe(1);
  });

  it("模型级冷却单独计数，同模型窗口内重复命中不累加", () => {
    const first = recordRuleCooldown("p/a", {
      cooldownMs: 60_000, category: "short_rate_limit", scope: "model", model: "p/a", status: 429, now: NOW,
    });
    expect(first?.lastScope).toBe("model");
    expect(first?.consecutiveFails).toBe(1);
    // 同模型窗口内重复命中。
    const duplicate = recordRuleCooldown("p/a", {
      cooldownMs: 60_000, category: "short_rate_limit", scope: "model", model: "p/a", status: 429, now: NOW + 1000,
    });
    expect(duplicate?.consecutiveFails).toBe(1);
    // 模型窗口过期后的新失败累加。
    const nextWindow = recordRuleCooldown("p/a", {
      cooldownMs: 60_000, category: "short_rate_limit", scope: "model", model: "p/a", status: 429, now: NOW + 70_000,
    });
    expect(nextWindow?.consecutiveFails).toBe(2);
  });
});
