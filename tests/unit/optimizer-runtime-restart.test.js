// 验证服务重启后的活动动作恢复、过期忽略和关闭状态 fail-open。
import { beforeEach, describe, expect, it, vi } from "vitest";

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

  it("关闭 AI 总开关后忽略旧动作，但手动规则仍可生效", () => {
    // 先关闭 AI 且不配置规则。
    runtime.setOptimizerRuntimeSettings({ enabled: false, rules: [] });
    global._optimizerRuntimeState.snapshot.actions = mocks.actions;
    const candidates = ["p/a", "p/b"];
    const result = runtime.optimizeCandidates(candidates, { kind: "adapter" });
    expect(result.models).toBe(candidates);
    expect(result.reason).toBe("disabled");
    // 同一会话更新为手动优先规则。
    runtime.setOptimizerRuntimeSettings({ enabled: false, autoReorder: false, rules: [{ id: "r1", name: "优先 B", enabled: true, action: "prefer", models: ["p/b"], capabilities: [], scope: "all", comboNames: [], weight: 50, priority: 100 }] });
    const regulated = runtime.optimizeCandidates(candidates, { kind: "adapter" });
    expect(regulated.primary[0]).toBe("p/b");
  });

  it("内部分析和探针请求始终跳过优化策略", () => {
    runtime.setOptimizerRuntimeSettings({ enabled: true, comboNames: [] });
    const candidates = ["p/a", "p/b"];
    const result = runtime.optimizeCandidates(candidates, { kind: "adapter", internal: true });
    expect(result.models).toBe(candidates);
    expect(result.reason).toBe("internal_request");
  });
});
