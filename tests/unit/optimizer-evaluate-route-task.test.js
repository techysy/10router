// 验证评估接口的 background 任务化分支、409 锁、取消与继续接口。
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  startTask: vi.fn(),
  running: vi.fn(),
  activeRunId: vi.fn(),
  registerRun: vi.fn(),
  unregisterRun: vi.fn(),
  registerSyncRun: vi.fn(),
  unregisterSyncRun: vi.fn(),
  cancelTask: vi.fn(),
  resumeTask: vi.fn(),
  runProbes: vi.fn(),
  createRun: vi.fn(),
  updateRun: vi.fn(),
  createAssessment: vi.fn(),
  getSettings: vi.fn(),
  getDisabled: vi.fn(),
  buildCatalog: vi.fn(),
}));

vi.mock("@/lib/optimizer/evaluationTasks.js", () => ({
  startEvaluationTask: mocks.startTask,
  isEvaluationTaskRunning: mocks.running,
  getActiveEvaluationRunId: mocks.activeRunId,
  registerActiveEvaluationRun: mocks.registerRun,
  unregisterActiveEvaluationRun: mocks.unregisterRun,
  registerActiveSyncEvaluationRun: mocks.registerSyncRun,
  unregisterActiveSyncEvaluationRun: mocks.unregisterSyncRun,
  cancelEvaluationTask: mocks.cancelTask,
  resumeInterruptedEvaluationRun: mocks.resumeTask,
  PROCESS_BOOT_ID: "boot-id",
  EVALUATION_TASK_MODE: "all",
}));

vi.mock("@/lib/db/index.js", () => ({
  createOptimizerRun: mocks.createRun,
  updateOptimizerRun: mocks.updateRun,
  createOptimizerAssessment: mocks.createAssessment,
  enableModels: vi.fn(async () => {}),
}));

vi.mock("@/lib/db/repos/settingsRepo.js", () => ({
  getSettings: mocks.getSettings,
  DEFAULT_AUTO_OPTIMIZER: { comboNames: [] },
}));

vi.mock("@/lib/disabledModelsDb.js", () => ({ getDisabledModels: mocks.getDisabled }));
vi.mock("@/app/api/v1/models/route.js", () => ({ buildModelsList: mocks.buildCatalog }));
vi.mock("@/sse/services/optimizerInternal.js", () => ({ requestOptimizerProbe: vi.fn() }));
vi.mock("@/lib/optimizer/probes.js", () => ({
  PROBE_CAPABILITIES: ["text"],
  runModelProbes: mocks.runProbes,
}));

const evaluateModule = await import("@/app/api/optimizer/evaluate/route.js");
const cancelModule = await import("@/app/api/optimizer/runs/[id]/cancel/route.js");
const resumeModule = await import("@/app/api/optimizer/runs/[id]/resume/route.js");

// 构造统一的路由请求。
function post(body) {
  return new Request("http://localhost/api/optimizer/evaluate", { method: "POST", body: JSON.stringify(body) });
}

// 动态路由参数。
function context(id) {
  return { params: Promise.resolve({ id }) };
}

describe("optimizer evaluate task routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.running.mockReturnValue(false);
    mocks.activeRunId.mockReturnValue(null);
    mocks.getSettings.mockResolvedValue({ autoOptimizer: { probeMaxModelsPerRun: 12, probeConcurrency: 2, probeRetries: 0 } });
    mocks.getDisabled.mockResolvedValue({});
    mocks.buildCatalog.mockResolvedValue([{ id: "p/a", owned_by: "p" }, { id: "p/b", owned_by: "p" }]);
    mocks.createRun.mockResolvedValue({ id: "eval-1", status: "running" });
    mocks.updateRun.mockResolvedValue({ id: "eval-1", status: "completed" });
    mocks.createAssessment.mockImplementation(async (data) => ({ id: "a1", ...data }));
    mocks.runProbes.mockResolvedValue({ results: [], skipped: [], stoppedReason: null });
    mocks.startTask.mockResolvedValue({ conflict: false, runId: "task-1", run: { id: "task-1", status: "running" }, total: 2 });
    mocks.cancelTask.mockReturnValue(true);
    mocks.resumeTask.mockResolvedValue({ found: true, runId: "task-2", run: { id: "task-2", status: "running" }, total: 1 });
  });

  it("background 模式立即返回 runId，并保留同步评估行为", async () => {
    const started = await evaluateModule.POST(post({ models: ["p/a", "p/b"], background: true }));
    expect(started.status).toBe(202);
    expect((await started.json()).runId).toBe("task-1");
    expect(mocks.startTask).toHaveBeenCalledWith(expect.objectContaining({ models: ["p/a", "p/b"] }));

    // 不带 background 时仍走原有同步探针并等待落库。
    const sync = await evaluateModule.POST(post({ models: ["p/a"] }));
    expect(sync.status).toBe(200);
    expect(mocks.runProbes).toHaveBeenCalled();
    expect(mocks.createRun).toHaveBeenCalledWith(expect.objectContaining({ type: "evaluation", status: "running" }));
  });

  it("跳过冷却供应商时把目录别名归一为 registry id", async () => {
    const REGISTRY = (await import("open-sse/providers/registry/index.js")).default;
    const { recordModelRateLimit, clearProviderRateLimit } = await import("open-sse/services/modelRateLimitCooldown.js");
    // 找一个 uiAlias 与 id 不同的供应商，模拟目录按 uiAlias 暴露模型。
    const entry = REGISTRY.find((item) => item.id === "xiaomi-mimo");
    expect(entry?.uiAlias).toBeTruthy();
    expect(entry.uiAlias).not.toBe(entry.id);
    const modelId = `${entry.uiAlias}/m1`;
    recordModelRateLimit(modelId, { status: 429, now: Date.now() });
    mocks.buildCatalog.mockResolvedValue([{ id: modelId, owned_by: entry.uiAlias }]);
    try {
      const response = await evaluateModule.POST(post({ models: [modelId], background: true, skipCooldownProviders: true }));
      expect(response.status).toBe(202);
      const options = mocks.startTask.mock.calls.at(-1)[0];
      // 冷却表按 registry id 记录，模型目录用 uiAlias；必须归一后才能命中跳过。
      expect(options.skipProviders).toContain(entry.id);
      expect(options.modelProviderOf(modelId)).toBe(entry.id);
    } finally {
      clearProviderRateLimit(entry.id);
    }
  });

  it("includeDisabled=true 时允许探测被手动禁用的模型", async () => {
    // 模拟 p/a 已手动禁用。
    mocks.getDisabled.mockResolvedValue({ p: ["a"] });
    // 同步探测并显式包含禁用模型。
    const response = await evaluateModule.POST(post({ models: ["p/a"], includeDisabled: true }));
    expect(response.status).toBe(200);
    // 目录读取时必须传入 includeDisabled 选项。
    expect(mocks.buildCatalog).toHaveBeenCalledWith(["llm"], expect.objectContaining({ includeDisabled: true }));
    // 探针确实收到了被禁用的模型。
    expect(mocks.runProbes).toHaveBeenCalledWith(expect.objectContaining({ models: ["p/a"] }));
    // 未显式包含时仍然排除禁用模型：请求的模型全被排除，返回无可探测模型。
    mocks.runProbes.mockClear();
    const withoutDisabled = await evaluateModule.POST(post({ models: ["p/a"] }));
    expect(withoutDisabled.status).toBe(400);
    expect(mocks.runProbes).not.toHaveBeenCalled();
  });

  it("已有后台任务时拒绝并发并返回活动 runId", async () => {
    mocks.running.mockReturnValue(true);
    mocks.activeRunId.mockReturnValue("task-1");
    const response = await evaluateModule.POST(post({ models: ["p/a"], background: true }));
    expect(response.status).toBe(409);
    expect((await response.json()).runId).toBe("task-1");
    expect(mocks.startTask).not.toHaveBeenCalled();
  });

  it("GET 返回后台任务状态，供页面恢复", async () => {
    mocks.running.mockReturnValue(true);
    mocks.activeRunId.mockReturnValue("task-1");
    const response = await evaluateModule.GET();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ running: true, runId: "task-1" });
  });

  it("取消接口只在任务运行时成功", async () => {
    const ok = await cancelModule.POST(post({}), context("task-1"));
    expect(ok.status).toBe(200);
    expect(mocks.cancelTask).toHaveBeenCalledWith("task-1");

    mocks.cancelTask.mockReturnValueOnce(false);
    const conflict = await cancelModule.POST(post({}), context("task-1"));
    expect(conflict.status).toBe(409);
  });

  it("继续接口处理不存在、空 pending、冲突和成功", async () => {
    mocks.resumeTask.mockResolvedValueOnce({ found: false });
    expect((await resumeModule.POST(post({}), context("x"))).status).toBe(404);

    mocks.resumeTask.mockResolvedValueOnce({ found: true, empty: true });
    expect((await resumeModule.POST(post({}), context("x"))).status).toBe(409);

    mocks.resumeTask.mockResolvedValueOnce({ found: true, conflict: true, runId: "task-1" });
    const conflict = await resumeModule.POST(post({}), context("x"));
    expect(conflict.status).toBe(409);
    expect((await conflict.json()).runId).toBe("task-1");

    const started = await resumeModule.POST(post({}), context("old"));
    expect(started.status).toBe(202);
    expect((await started.json()).runId).toBe("task-2");
  });
});
