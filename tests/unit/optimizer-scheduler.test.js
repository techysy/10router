// 验证手动/定时分析的进程内互斥、最小间隔和失败后释放锁。
import { beforeEach, describe, expect, it, vi } from "vitest";

// 使用 hoisted 函数替换真实分析依赖。
const mocks = vi.hoisted(() => ({
  getSettings: vi.fn(),
  getCombos: vi.fn(),
  runAnalysis: vi.fn(),
  applySuggestions: vi.fn(),
}));

// 设置仓库不初始化数据库。
vi.mock("@/lib/db/repos/settingsRepo.js", () => ({ getSettings: mocks.getSettings }));
// 组合读取仅在自动应用建议时发生。
vi.mock("@/lib/db/repos/combosRepo.js", () => ({ getCombos: mocks.getCombos }));
// 分析服务由测试控制完成时机。
vi.mock("@/lib/optimizer/analysisService.js", () => ({ runOptimizerAnalysis: mocks.runAnalysis }));
// 动作执行不写真实数据库。
vi.mock("@/lib/optimizer/actionsService.js", () => ({ applyOptimizerSuggestions: mocks.applySuggestions }));
// AI 调用不会在这些测试中发生。
vi.mock("@/sse/services/optimizerInternal.js", () => ({ callOptimizerAi: vi.fn() }));
// 组合轮换重置不加载真实路由。
vi.mock("open-sse/services/combo.js", () => ({ resetComboRotation: vi.fn() }));

// 每个用例动态导入，确保最近启动时间和运行锁互不影响。
let runner = null;

// 构造延迟可控的分析 Promise。
function deferred() {
  // 保存 resolve/reject 供测试推进。
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// 基础设置关闭自动写动作。
const settings = { enabled: false, autoDisable: false, autoReorder: false, minAnalysisIntervalSeconds: 60, comboNames: [] };

describe("optimizer analysis runner", () => {
  beforeEach(async () => {
    vi.resetModules();
    runner = await import("@/lib/optimizer/analysisRunner.js");
    vi.clearAllMocks();
    mocks.getSettings.mockResolvedValue({ autoOptimizer: settings });
    mocks.getCombos.mockResolvedValue([]);
    mocks.applySuggestions.mockResolvedValue({ applied: 0, results: [] });
  });

  it("运行中第二个请求返回 409，共享同一个任务", async () => {
    const pending = deferred();
    mocks.runAnalysis.mockReturnValueOnce(pending.promise);
    const first = runner.executeOptimizerAnalysis({ settings });
    await Promise.resolve();
    const second = await runner.executeOptimizerAnalysis({ settings, force: true });
    expect(second.status).toBe(409);
    pending.resolve({ run: { id: "r1" }, suggestions: [], stats: {}, summary: "ok" });
    const completed = await first;
    expect(completed.status).toBe(200);
    expect(runner.isOptimizerAnalysisRunning()).toBe(false);
  });

  it("非 force 请求在最小间隔内返回 429，force 可绕过间隔", async () => {
    mocks.runAnalysis.mockResolvedValue({ run: { id: "r2" }, suggestions: [], stats: {}, summary: "ok" });
    const first = await runner.executeOptimizerAnalysis({ settings });
    expect(first.status).toBe(200);
    const tooSoon = await runner.executeOptimizerAnalysis({ settings });
    expect(tooSoon.status).toBe(429);
    const forced = await runner.executeOptimizerAnalysis({ settings, force: true });
    expect(forced.status).toBe(200);
  });

  it("分析失败后释放锁并返回 500，后续 force 可重试", async () => {
    mocks.runAnalysis.mockRejectedValueOnce(new Error("analysis failed"));
    const failed = await runner.executeOptimizerAnalysis({ settings, force: true });
    expect(failed.status).toBe(500);
    expect(runner.isOptimizerAnalysisRunning()).toBe(false);
    mocks.runAnalysis.mockResolvedValueOnce({ run: { id: "r3" }, suggestions: [], stats: {}, summary: "ok" });
    const retry = await runner.executeOptimizerAnalysis({ settings, force: true });
    expect(retry.status).toBe(200);
  });
});
