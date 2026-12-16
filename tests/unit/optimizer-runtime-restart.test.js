// 验证服务重启后的活动动作恢复、过期忽略和关闭状态 fail-open。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearProviderRateLimit, recordModelRateLimit } from "../../open-sse/services/modelRateLimitCooldown.js";

// 模拟数据库和设置模块。
const mocks = vi.hoisted(() => ({ actions: [], assessments: [], getSettings: vi.fn(), listActions: vi.fn(), listAssessments: vi.fn() }));

// 替换动态导入的数据库模块。
vi.mock("@/lib/db/index.js", () => ({
  listActiveOptimizerActions: mocks.listActions,
  getLatestOptimizerAssessments: mocks.listAssessments,
}));
// 设置读取返回开启状态。
vi.mock("@/lib/db/repos/settingsRepo.js", () => ({ getSettings: mocks.getSettings }));

// 导入运行时。
const runtime = await import("@/sse/services/optimizerRuntime.js");

describe("optimizer runtime recovery", () => {
  beforeEach(() => {
    // 清空全局快照，模拟新进程启动。
    global._optimizerRuntimeState.snapshot = { actions: [], assessments: [], traffic: {}, loadedAt: 0 };
    global._optimizerRuntimeState.settings = null;
    global._optimizerRuntimeState.lastError = null;
    // 每个用例清空实时冷却，避免跨用例共享模型状态。
    clearProviderRateLimit();
    mocks.actions = [
      { id: "a1", type: "pause_model", model: "p/a", scope: "adapter", status: "active", expiresAt: "2026-12-13T02:00:00.000Z" },
      { id: "a2", type: "pause_model", model: "p/b", scope: "adapter", status: "expired", expiresAt: "2026-12-13T01:00:00.000Z" },
    ];
    mocks.getSettings.mockResolvedValue({ autoOptimizer: { enabled: true, comboNames: [], applyToAdapters: true, autoDisable: true, rules: [] } });
    mocks.listActions.mockResolvedValue(mocks.actions);
    mocks.listAssessments.mockResolvedValue([]);
  });

  it("刷新后恢复未到期动作，过期动作在策略中不生效", async () => {
    await runtime.refreshOptimizerRuntime({ force: true });
    expect(runtime.getOptimizerRuntimeStatus().activeActions).toBe(2);
    const result = runtime.optimizeCandidates(["p/a", "p/b"], { kind: "adapter", now: "2026-12-13T01:00:00.000Z" });
    expect(result.primary).toEqual(["p/b"]);
  });

  it("关闭 AI 总开关后已应用的临时动作仍生效，手动规则也生效", () => {
    // 总开关只控制后台定时分析和新的自动动作，不应让用户已应用的临时策略失效。
    runtime.setOptimizerRuntimeSettings({ enabled: false, rules: [] });
    global._optimizerRuntimeState.snapshot.actions = mocks.actions;
    const candidates = ["anthropic/claude", "openai/gpt-4o"];
    const result = runtime.optimizeCandidates(candidates, { kind: "adapter" });
    // 两个动作都不涉及当前候选，因此顺序不变，但不再以“总开关关闭”为由跳过策略。
    expect(result.models).toEqual(candidates);
    expect(result.reason).toBe("unchanged");
    // 同一会话更新为手动优先规则（纯 provider 级）。
    runtime.setOptimizerRuntimeSettings({ enabled: false, autoReorder: false, rules: [{ id: "r1", name: "优先 OpenAI", enabled: true, action: "prefer", provider: "openai", capabilities: [], scope: "all", comboNames: [], weight: 50, priority: 100 }] });
    const regulated = runtime.optimizeCandidates(candidates, { kind: "adapter" });
    expect(regulated.primary[0]).toBe("openai/gpt-4o");
  });

  it("实时 429 按供应商移除整个组，未授权组合不生效", () => {
    // 固定实时时钟并记录 p/a 冷却 60 秒。
    const now = Date.parse("2026-12-14T00:00:00.000Z");
    recordModelRateLimit("p/a", { now, baseSeconds: 60, headers: new Headers() });
    // 关闭 AI 总开关，确保冷却不依赖历史动作或手动规则。
    runtime.setOptimizerRuntimeSettings({ enabled: false, rules: [], comboNames: ["daily"], applyToCombos: true, applyToAdapters: true });
    // p/b 与 p/a 同供应商必须一起移除，只有 q/a 留在完整 models 和 primary。
    const allowed = runtime.optimizeCandidates(["p/a", "p/b", "q/a"], { kind: "combo", comboName: "daily", nowMs: now + 1000 });
    expect(allowed.models).toEqual(["q/a"]);
    expect(allowed.primary).toEqual(["q/a"]);
    expect(allowed.rateLimitAllCooling).toBe(false);
    expect(allowed.rateLimitPolicy.enabled).toBe(true);
    // 未授权组合保持原顺序，但仍记录真实 429：记录只受 rateLimitCooldownEnabled 控制。
    const denied = runtime.optimizeCandidates(["p/a", "p/b", "q/a"], { kind: "combo", comboName: "other", nowMs: now + 1000 });
    expect(denied.models).toEqual(["p/a", "p/b", "q/a"]);
    expect(denied.rateLimitPolicy.enabled).toBe(true);
    expect(denied.rateLimitPolicy.filter).toBe(false);
    // 适配器仍受独立开关控制。
    const adapterOff = runtime.optimizeCandidates(["p/a", "p/b", "q/a"], { kind: "adapter", nowMs: now + 1000, settings: { enabled: false, rules: [], applyToAdapters: false } });
    expect(adapterOff.models).toEqual(["p/a", "p/b", "q/a"]);
  });

  it("全部候选冷却时默认返回空执行名单，显式允许后才保留兜底", () => {
    const now = Date.parse("2026-12-14T00:00:00.000Z");
    recordModelRateLimit("p/a", { now, baseSeconds: 60, headers: new Headers() });
    runtime.setOptimizerRuntimeSettings({ enabled: false, rules: [], applyToAdapters: true, rateLimitAllowAllCoolingFallback: false });
    const blocked = runtime.optimizeCandidates(["p/a"], { kind: "adapter", nowMs: now + 1000 });
    expect(blocked.models).toEqual([]);
    expect(blocked.rateLimitAllCooling).toBe(true);
    expect(blocked.earliestRateLimitRetryAt).toBe(now + 60000);
    // 允许最后兜底时恢复候选，但仍保留 allCooling 标记供界面解释。
    const fallback = runtime.optimizeCandidates(["p/a"], { kind: "adapter", nowMs: now + 1000, settings: { enabled: false, rules: [], applyToAdapters: true, rateLimitAllowAllCoolingFallback: true } });
    expect(fallback.models).toEqual(["p/a"]);
    expect(fallback.rateLimitAllCooling).toBe(false);
    expect(fallback.rateLimit.allCooling).toBe(true);
  });

  it("内部分析和探针请求始终跳过优化策略", () => {
    runtime.setOptimizerRuntimeSettings({ enabled: true, comboNames: [] });
    const candidates = ["p/a", "p/b"];
    const result = runtime.optimizeCandidates(candidates, { kind: "adapter", internal: true });
    expect(result.models).toBe(candidates);
    expect(result.reason).toBe("internal_request");
  });
});
