// P0-3：兄弟账号只对账号级冷却保留候选；传输/服务器错误整组剔除。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearProviderRateLimit, recordModelRateLimit, recordRuleCooldown } from "../../open-sse/services/modelRateLimitCooldown.js";
import { recordProviderAccountAvailability, resetAccountSignalScope } from "../../src/sse/services/accountSignalScope.js";
import { optimizeCandidates, setOptimizerRuntimeSettings } from "../../src/sse/services/optimizerRuntime.js";

const NOW = Date.parse("2026-12-19T00:00:00.000Z");
let warnSpy;

beforeEach(() => {
  vi.restoreAllMocks();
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
  warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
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

  it("显式 provider 作用域优先于账号级类别，并输出作用域不一致告警", () => {
    // 假阳性方向：类别看起来像账号级，但写入方明确标记为 provider。
    const record = recordRuleCooldown("p/a", {
      cooldownMs: 60_000, category: "short_rate_limit", scope: "provider", scopeKind: "provider", source: "rule_engine", now: NOW,
    });
    // 判据读 lastScopeKind，而不是 lastScope（provider/model）。
    expect(record?.lastScopeKind).toBe("provider");
    expect(run().models).toEqual(["q/x"]);
    expect(warnSpy.mock.calls.some((args) => String(args[0]).includes("COOLDOWN_SCOPE_MISMATCH"))).toBe(true);
  });

  it("404 no_credentials 即使有兄弟账号也整组剔除（候选阶段不再空跑 404）", () => {
    // 网关的 “No active credentials for provider: quwork” 是配置态事实：该供应商没有任何
    // 可用连接，兄弟账号快照救不了它。此前按账号级处理会保留候选，每次请求都要先撞一次 404。
    recordRuleCooldown("p/a", {
      cooldownMs: 3_600_000, category: "no_credentials", status: 404, scope: "provider", scopeKind: "account", source: "auto_classifier", now: NOW,
    });
    expect(run().models).toEqual(["q/x"]);
  });

  it("401 no_credentials 仍按账号级保留兄弟账号候选", () => {
    // 单账号凭据失效时，同供应商其它账号可能仍然可用，不能整组剔除。
    recordRuleCooldown("p/a", {
      cooldownMs: 3_600_000, category: "no_credentials", status: 401, scope: "provider", scopeKind: "account", source: "auto_classifier", now: NOW,
    });
    expect(run().models).toEqual(["p/a", "p/b", "q/x"]);
  });

  it("显式 account 作用域优先于 transport 类别，保留兄弟账号候选", () => {
    // 假阴性方向：类别是 transport，但写入方明确标记为 account。
    recordRuleCooldown("p/a", {
      cooldownMs: 60_000, category: "transport", scope: "provider", scopeKind: "account", source: "rule_engine", now: NOW,
    });
    expect(run().models).toEqual(["p/a", "p/b", "q/x"]);
    expect(warnSpy.mock.calls.some((args) => String(args[0]).includes("COOLDOWN_SCOPE_MISMATCH"))).toBe(false);
  });
});
