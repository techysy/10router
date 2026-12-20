// P1-1：规则引擎路径的指数退避真正生效（attempt 来自连续失败次数）。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearProviderRateLimit, recordModelRateLimitSuccess } from "../../open-sse/services/modelRateLimitCooldown.js";
import { evaluateRoutingError } from "../../open-sse/services/errorRouter.js";

const NOW = 1_000_000;

beforeEach(() => {
  clearProviderRateLimit("all");
  vi.spyOn(console, "log").mockImplementation(() => {});
});

// 构造命中指定类别的规则运行时。
function runtimeFor(category, status) {
  return {
    enabled: true,
    rules: [{ ruleId: `r-${category}`, provider: "p", category, action: "cooldown", matchJson: { status: [status] } }],
    cooldownConfigs: {},
  };
}

// 连续触发同一条规则，返回每次决策的冷却毫秒。
// 真实重试发生在冷却窗口过期之后；同窗口重复命中不累加次数（第三轮确认 3）。
function cooldownSeries(category, status, text, times = 3) {
  const runtime = runtimeFor(category, status);
  let now = NOW;
  return Array.from({ length: times }, () => {
    const result = evaluateRoutingError({
      provider: "p", model: "p/a", status, rawText: text, nowMs: now,
    }, runtime);
    // 下一次失败推进到本次冷却结束后 1 秒。
    now += result.decision.cooldownMs + 1000;
    return result.decision.cooldownMs;
  });
}

describe("规则路径指数退避 attempt", () => {
  it("quota_exhausted 无 Retry-After 时 6h→12h→24h（额度不会在分钟级恢复）", () => {
    expect(cooldownSeries("quota_exhausted", 402, "quota exceeded")).toEqual([21_600_000, 43_200_000, 86_400_000]);
  });

  it("transport 无 Retry-After 时 15s→30s→60s", () => {
    expect(cooldownSeries("transport", 502, "socket hang up")).toEqual([15_000, 30_000, 60_000]);
  });

  it("显式 attempt 优先于连续失败次数", () => {
    const runtime = runtimeFor("transport", 502);
    const result = evaluateRoutingError({
      provider: "p", model: "p/a", status: 502, rawText: "socket hang up", nowMs: NOW, attempt: 4,
    }, runtime);
    expect(result.decision.cooldownMs).toBe(240_000);
  });

  it("成功恢复后连续失败次数清零，退避回到 base", () => {
    expect(cooldownSeries("quota_exhausted", 402, "quota exceeded")).toEqual([21_600_000, 43_200_000, 86_400_000]);
    // 推进到最后一次冷却（6h+12h+24h 累计约 42h）结束后记录一次成功，清零连续失败次数。
    const afterCooldown = NOW + 50 * 60 * 60 * 1000;
    recordModelRateLimitSuccess("p/a", { now: afterCooldown });
    const next = evaluateRoutingError({
      provider: "p", model: "p/a", status: 402, rawText: "quota exceeded", nowMs: afterCooldown + 1,
    }, runtimeFor("quota_exhausted", 402));
    expect(next.decision.cooldownMs).toBe(21_600_000);
  });
});
