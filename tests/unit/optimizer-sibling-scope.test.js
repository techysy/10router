// P0-3：兄弟账号只对账号级冷却保留候选；传输/服务器错误整组剔除。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearProviderRateLimit, recordModelRateLimit, recordRuleCooldown } from "../../open-sse/services/modelRateLimitCooldown.js";
import { recordProviderAccountAvailability, resetAccountSignalScope } from "../../src/sse/services/accountSignalScope.js";
import { optimizeCandidates, setOptimizerRuntimeSettings } from "../../src/sse/services/optimizerRuntime.js";

const NOW = Date.parse("2026-12-19T00:00:00.000Z");

beforeEach(() => {
  clearProviderRateLimit("all");
  resetAccountSignalScope();
  // 关闭 L2 排序，保证断言只反映冷却剔除结果。
  setOptimizerRuntimeSettings({
    enabled: true,
    rules: [],
    comboNames: [],
    applyToCombos: true,
    applyToAdapters: true,
    l2RankingEnabled: false,
  });
  // 供应商 p 还有第二个可用账号。
  recordProviderAccountAvailability("p", [{ connectionId: "c2", lockedUntilMs: 0 }], { now: NOW });
  vi.spyOn(console, "log").mockImplementation(() => {});
});

describe("siblingProviders 冷却作用域", () => {
  function run() {
    return optimizeCandidates(["p/a", "p/b", "q/x"], { kind: "combo", comboName: "daily", nowMs: NOW + 1000 });
  }

  it("transport 冷却即使有兄弟账号也整组剔除", () => {
    recordRuleCooldown("p/a", { cooldownMs: 60_000, category: "transport", status: 502, scope: "provider", source: "rule_engine", now: NOW });
    expect(run().models).toEqual(["q/x"]);
  });

  it("server_error 冷却即使有兄弟账号也整组剔除", () => {
    recordRuleCooldown("p/a", { cooldownMs: 60_000, category: "server_error", status: 500, scope: "provider", source: "rule_engine", now: NOW });
    expect(run().models).toEqual(["q/x"]);
  });

  it("账号级短限流冷却保留兄弟账号候选", () => {
    recordRuleCooldown("p/a", { cooldownMs: 60_000, category: "short_rate_limit", status: 429, scope: "provider", source: "rule_engine", now: NOW });
    expect(run().models).toEqual(["p/a", "p/b", "q/x"]);
  });

  it("裸 429（无 category）按账号级处理，保留兄弟账号候选", () => {
    recordModelRateLimit("p/a", { now: NOW, baseSeconds: 60, headers: new Headers(), scope: "provider" });
    expect(run().models).toEqual(["p/a", "p/b", "q/x"]);
  });
});
