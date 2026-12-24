// 验证评估全部的服务端任务：立即返回 runId、进度落库、失败/取消状态和中断对账/继续。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createRun: vi.fn(),
  updateRun: vi.fn(),
  getRun: vi.fn(),
  listRuns: vi.fn(),
  createAssessment: vi.fn(),
  runProbes: vi.fn(),
  requestProbe: vi.fn(),
}));

vi.mock("@/lib/db/index.js", () => ({
  createOptimizerRun: mocks.createRun,
  updateOptimizerRun: mocks.updateRun,
  getOptimizerRunById: mocks.getRun,
  listOptimizerRuns: mocks.listRuns,
  createOptimizerAssessment: mocks.createAssessment,
}));

vi.mock("@/lib/optimizer/probes.js", () => ({
  PROBE_CAPABILITIES: ["text"],
  runModelProbes: mocks.runProbes,
}));

vi.mock("@/sse/services/optimizerInternal.js", () => ({
  requestOptimizerProbe: mocks.requestProbe,
}));

const tasks = await import("@/lib/optimizer/evaluationTasks.js");

// 等待当前后台任务结束，避免用例间共享模块级任务锁。
async function settleTask() {
  await tasks.getActiveEvaluationTaskPromise();
}

describe("optimizer evaluation tasks", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.createRun.mockImplementation(async (data) => ({ id: `task-${mocks.createRun.mock.calls.length}`, status: data.status, ...data }));
    mocks.updateRun.mockImplementation(async (id, patch) => ({ id, status: patch.status || "running", ...patch }));
    mocks.createAssessment.mockImplementation(async (data) => ({ id: "assessment-1", ...data }));
    mocks.getRun.mockResolvedValue(null);
    mocks.listRuns.mockResolvedValue([]);
  });

  afterEach(async () => {
    // 取消并等待遗留任务，保证下一条用例从空锁开始。
    const runId = tasks.getActiveEvaluationRunId();
    if (runId) tasks.cancelEvaluationTask(runId);
    await settleTask();
  });

  it("启动后立即返回 runId，并在后台写入进度和完成状态", async () => {
    mocks.runProbes.mockImplementation(async ({ models, onResult }) => {
      for (const model of models) {
        await onResult({ model, capability: "text", status: model === "p/b" ? "fail" : "pass" });
      }
      return { results: models.map((model) => ({ model, capability: "text", status: "pass" })), skipped: [], stoppedReason: null };
    });

    const started = await tasks.startEvaluationTask({ models: ["p/a", "p/b"], settings: { probeConcurrency: 1 } });
    // 调用方拿到 runId 时任务还没结束。
    expect(started.runId).toBe("task-1");
    expect(started.total).toBe(2);
    expect(tasks.isEvaluationTaskRunning()).toBe(true);

    await settleTask();

    // 运行记录创建时带 running 和总数。
    expect(mocks.createRun).toHaveBeenCalledWith(expect.objectContaining({
      type: "evaluation",
      status: "running",
      stats: expect.objectContaining({ mode: "all", total: 2, done: 0, pending: ["p/a", "p/b"] }),
    }));
    // 中间进度至少写入过 done/pending。
    const progressWrites = mocks.updateRun.mock.calls.filter(([, patch]) => patch.stats && patch.status === undefined);
    expect(progressWrites.length).toBeGreaterThan(0);
    // 最终状态与统计。
    const finalPatch = mocks.updateRun.mock.calls.at(-1)[1];
    expect(finalPatch.status).toBe("completed");
    expect(finalPatch.stats).toMatchObject({ total: 2, done: 2, succeeded: 1, failed: 1, pending: [], mode: "all" });
  });

  it("探针异常时记录 failed，不留下 running", async () => {
    mocks.runProbes.mockRejectedValue(new Error("boom"));
    const started = await tasks.startEvaluationTask({ models: ["p/a"], settings: {} });
    expect(started.runId).toBe("task-1");
    await settleTask();
    const finalPatch = mocks.updateRun.mock.calls.at(-1)[1];
    expect(finalPatch.status).toBe("failed");
    expect(finalPatch.error).toBe("boom");
    expect(tasks.isEvaluationTaskRunning()).toBe(false);
  });

  it("取消后标记 interrupted，并保留未完成模型供继续", async () => {
    let release;
    mocks.runProbes.mockImplementation(async ({ models, onResult }) => {
      await onResult({ model: models[0], capability: "text", status: "pass" });
      // 模拟第二个模型仍在执行，等待用例取消。
      await new Promise((resolve) => { release = resolve; });
      return { results: [], skipped: models.slice(1).map((model) => ({ model, reason: "aborted" })), stoppedReason: "aborted" };
    });

    const started = await tasks.startEvaluationTask({ models: ["p/a", "p/b"], settings: {} });
    // 等待第一个结果写入后再取消。
    await vi.waitFor(() => expect(mocks.createAssessment).toHaveBeenCalled());
    expect(tasks.cancelEvaluationTask(started.runId)).toBe(true);
    release();
    await settleTask();

    const finalPatch = mocks.updateRun.mock.calls.at(-1)[1];
    expect(finalPatch.status).toBe("interrupted");
    expect(finalPatch.stats.pending).toEqual(["p/b"]);
    expect(finalPatch.stats.done).toBe(1);
  });

  it("暂停后不再领取新模型，最终记为 interrupted 且 statusReason=paused", async () => {
    // 手动控制探针何时结束，模拟在途模型完成。
    let release;
    mocks.runProbes.mockImplementation(async ({ models, onResult, shouldPause }) => {
      // 先完成第一个模型。
      await onResult({ model: models[0], capability: "text", status: "pass" });
      // 等待用例触发暂停。
      await new Promise((resolve) => { release = resolve; });
      // 暂停标记已置位时模拟 worker 退出。
      return { results: [], skipped: shouldPause?.() ? models.slice(1).map((model) => ({ model, reason: "paused" })) : [], stoppedReason: shouldPause?.() ? "paused" : null };
    });
    // 启动后台任务。
    const started = await tasks.startEvaluationTask({ models: ["p/a", "p/b"], settings: {} });
    // 等待第一个结果写入。
    await vi.waitFor(() => expect(mocks.createAssessment).toHaveBeenCalled());
    // 错误 runId 不能暂停。
    expect(tasks.pauseEvaluationTask("wrong-id")).toBe(false);
    // 正确 runId 接受暂停。
    expect(tasks.pauseEvaluationTask(started.runId)).toBe(true);
    // 放行在途模型。
    release();
    // 等待任务收尾。
    await settleTask();
    // 读取最终落库状态。
    const finalPatch = mocks.updateRun.mock.calls.at(-1)[1];
    expect(finalPatch.status).toBe("interrupted");
    expect(finalPatch.stats.statusReason).toBe("paused");
    expect(finalPatch.stats.pending).toEqual(["p/b"]);
    expect(finalPatch.stats.done).toBe(1);
  });

  it("探测期间进度写回当前供应商/模型，收尾后清空", async () => {
    // 控制第一个请求何时返回，模拟“正在测 p/a”。
    let release;
    mocks.requestProbe.mockImplementation(() => new Promise((resolve) => { release = resolve; }));
    mocks.runProbes.mockImplementation(async ({ models, request }) => {
      await request({ model: models[0], capability: "text" });
      return { results: [], skipped: [], stoppedReason: null };
    });

    await tasks.startEvaluationTask({ models: ["p/a", "q/b"], settings: {} });

    // 进度里必须出现当前模型与供应商，否则界面只能显示进度条而没有“正在测谁”。
    await vi.waitFor(() => {
      expect(mocks.updateRun.mock.calls.some(([, patch]) => patch.stats?.currentModel === "p/a")).toBe(true);
    });
    const inFlightStats = mocks.updateRun.mock.calls.find(([, patch]) => patch.stats?.currentModel === "p/a")[1].stats;
    expect(inFlightStats.currentProvider).toBe("p");
    expect(inFlightStats.currentModels).toEqual(["p/a"]);

    release({ status: 200, ok: true, data: { choices: [{ message: { content: "OPTIMIZER_OK" } }] } });
    await settleTask();

    // 收尾后不再残留“当前模型”，避免界面一直显示已结束的模型。
    const finalStats = mocks.updateRun.mock.calls.at(-1)[1].stats;
    expect(finalStats.currentModel).toBeNull();
    expect(finalStats.currentProvider).toBeNull();
  });

  it("整体预算耗尽时标记 interrupted 并保留待测模型，任务锁正常释放", async () => {
    mocks.runProbes.mockResolvedValue({
      results: [{ model: "p/a", capability: "text", status: "timeout", errorCategory: "timeout" }],
      skipped: [{ model: "p/b", reason: "run_budget_exceeded" }],
      stoppedReason: "run_budget_exceeded",
    });

    await tasks.startEvaluationTask({ models: ["p/a", "p/b"], settings: {} });
    await settleTask();

    const finalPatch = mocks.updateRun.mock.calls.at(-1)[1];
    expect(finalPatch.status).toBe("interrupted");
    expect(finalPatch.stats.statusReason).toBe("budget_exhausted");
    expect(finalPatch.stats.stoppedReason).toBe("run_budget_exceeded");
    // 两个模型都没有完成结果，必须留给“继续未完成模型”，而不是伪装成完成。
    expect(finalPatch.stats.pending).toEqual(["p/a", "p/b"]);
    // 任务锁已释放，下一次探测可以立即启动。
    expect(tasks.isEvaluationTaskRunning()).toBe(false);
  });

  it("对账把其他进程遗留的 running 标为 interrupted，跳过本进程活动 run", async () => {
    mocks.listRuns.mockResolvedValue([
      { id: "foreign", type: "evaluation", status: "running", startedAt: new Date().toISOString(), stats: { bootId: "other-boot", total: 5, done: 2, pending: ["p/c"] } },
      { id: "fresh", type: "evaluation", status: "running", startedAt: new Date().toISOString(), stats: { bootId: tasks.PROCESS_BOOT_ID, total: 1, done: 0, pending: [] } },
      { id: "done", type: "evaluation", status: "completed", startedAt: new Date().toISOString(), stats: {} },
    ]);

    const interrupted = await tasks.reconcileInterruptedEvaluationRuns({ now: Date.now(), graceMs: 15000 });
    expect(interrupted).toHaveLength(1);
    expect(mocks.updateRun).toHaveBeenCalledWith("foreign", expect.objectContaining({
      status: "interrupted",
      stats: expect.objectContaining({ statusReason: "process_restart" }),
    }));
    expect(mocks.updateRun).not.toHaveBeenCalledWith("fresh", expect.anything());
  });

  it("继续中断任务只重跑 pending 模型，并回写 resumedBy", async () => {
    mocks.getRun.mockResolvedValue({
      id: "old",
      type: "evaluation",
      status: "interrupted",
      stats: { total: 3, done: 1, pending: ["p/b", "p/c"], capabilities: ["text"], concurrency: 1, retries: 0 },
    });
    mocks.runProbes.mockResolvedValue({ results: [], skipped: [], stoppedReason: null });

    const result = await tasks.resumeInterruptedEvaluationRun("old", { settings: {} });
    expect(result.runId).toBe("task-1");
    // 后台任务在下一个微任务才进入探针，先等待它结束再断言调用参数。
    await settleTask();
    expect(mocks.runProbes.mock.calls[0][0].models).toEqual(["p/b", "p/c"]);
    expect(mocks.updateRun).toHaveBeenCalledWith("old", expect.objectContaining({
      stats: expect.objectContaining({ resumedBy: "task-1" }),
    }));
  });

  it("没有 pending 时拒绝继续，避免创建空任务", async () => {
    mocks.getRun.mockResolvedValue({ id: "old", type: "evaluation", status: "interrupted", stats: { pending: [] } });
    const result = await tasks.resumeInterruptedEvaluationRun("old", { settings: {} });
    expect(result).toMatchObject({ found: true, empty: true });
    expect(mocks.createRun).not.toHaveBeenCalled();
  });
});
