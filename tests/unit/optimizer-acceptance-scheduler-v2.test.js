// OPT-RE11 验收：调度器 24 小时内零 AI、零日志读取、零历史 job 创建。
// 通过 mock 记录所有可能触发历史分析的入口，模拟 24 小时 tick 后断言调用数为 0。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getSettings: vi.fn(),
  expire: vi.fn(),
  decay: vi.fn(),
  flush: vi.fn(),
  refresh: vi.fn(),
  callModel: vi.fn(),
  runAnalysis: vi.fn(),
  executeAnalysis: vi.fn(),
  createJob: vi.fn(),
  runColdStart: vi.fn(),
  triggerRealtime: vi.fn(),
  collectEvents: vi.fn(),
  insertRecords: vi.fn(),
  readLog: vi.fn(),
}));

vi.mock("@/lib/db/repos/settingsRepo.js", () => ({ getSettings: mocks.getSettings }));
vi.mock("@/lib/optimizer/expiryService.js", () => ({ processExpiredOptimizerActions: mocks.expire }));
vi.mock("@/lib/optimizer/lifecycleScheduler.js", () => ({ decayRules: mocks.decay, flushRuleHitCounters: mocks.flush }));
vi.mock("@/sse/services/optimizerRuntime.js", () => ({ refreshOptimizerRuntime: mocks.refresh }));
// 历史分析/AI/日志读取入口全部 mock 成可观测 spy。
vi.mock("@/lib/optimizer/analysisService.js", () => ({ runOptimizerAnalysis: mocks.runAnalysis, executeOptimizerAnalysis: mocks.executeAnalysis }));
vi.mock("@/lib/optimizer/coldStartJob.js", () => ({ runColdStartJob: mocks.runColdStart, collectColdStartEvents: mocks.collectEvents }));
vi.mock("@/lib/optimizer/realtimeRuleParser.js", () => ({ triggerRealtimeParse: mocks.triggerRealtime }));
vi.mock("@/lib/optimizer/analysisModelClient.js", () => ({ callAnalysisModel: mocks.callModel }));
vi.mock("@/lib/optimizer/analysisJobRepository.js", () => ({ createAnalysisJob: mocks.createJob }));
vi.mock("@/lib/optimizer/analysisRecordRepository.js", () => ({ insertAnalysisRecords: mocks.insertRecords }));
vi.mock("@/lib/optimizer/historyLogSource.js", () => ({ readHistoryLogs: mocks.readLog, collectHistoryLogs: mocks.readLog }));

const scheduler = await import("@/sse/services/optimizerScheduler.js");

// 让 tick 内部的微任务全部完成。
async function flushMicrotasks() {
  for (let index = 0; index < 6; index += 1) await Promise.resolve();
}

describe("OPT-RE11 定时分析彻底移除", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    scheduler.stopOptimizerScheduler();
    mocks.getSettings.mockResolvedValue({ autoOptimizer: { enabled: true } });
    mocks.expire.mockResolvedValue({ expired: 0 });
    mocks.decay.mockResolvedValue({ decayed: 0, archived: 0 });
    mocks.flush.mockResolvedValue({ flushed: 0 });
    mocks.refresh.mockResolvedValue({});
  });

  afterEach(() => {
    scheduler.stopOptimizerScheduler();
    vi.useRealTimers();
  });

  it("模拟 24 小时 tick：调度器只做生命周期维护，零 AI/日志/历史 job", async () => {
    scheduler.startOptimizerScheduler();
    // 首次检查在 15 秒后。
    await vi.advanceTimersByTimeAsync(15000);
    await flushMicrotasks();
    // 之后每 60 秒一次，累计覆盖 24 小时。
    for (let minute = 0; minute < 24 * 60; minute += 1) {
      await vi.advanceTimersByTimeAsync(60000);
      await flushMicrotasks();
    }
    // 生命周期维护仍然发生。
    expect(mocks.expire.mock.calls.length).toBeGreaterThan(24 * 60);
    expect(mocks.decay.mock.calls.length).toBeGreaterThan(24 * 60);
    expect(mocks.flush.mock.calls.length).toBeGreaterThan(24 * 60);
    // 但不得有任何历史分析入口被调用。
    expect(mocks.callModel).not.toHaveBeenCalled();
    expect(mocks.runAnalysis).not.toHaveBeenCalled();
    expect(mocks.executeAnalysis).not.toHaveBeenCalled();
    expect(mocks.createJob).not.toHaveBeenCalled();
    expect(mocks.runColdStart).not.toHaveBeenCalled();
    expect(mocks.triggerRealtime).not.toHaveBeenCalled();
    expect(mocks.collectEvents).not.toHaveBeenCalled();
    expect(mocks.insertRecords).not.toHaveBeenCalled();
    expect(mocks.readLog).not.toHaveBeenCalled();
  });

  it("启动与首次 tick 都不自动分析", async () => {
    scheduler.startOptimizerScheduler();
    await flushMicrotasks();
    expect(mocks.runAnalysis).not.toHaveBeenCalled();
    expect(mocks.runColdStart).not.toHaveBeenCalled();
    expect(mocks.callModel).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(15000);
    await flushMicrotasks();
    expect(mocks.runAnalysis).not.toHaveBeenCalled();
    expect(mocks.runColdStart).not.toHaveBeenCalled();
    expect(mocks.callModel).not.toHaveBeenCalled();
  });

  it("历史分析只有手动 job 一个入口，调度器源码不引用分析/AI/日志模块", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const { fileURLToPath } = await import("node:url");
    const repoRoot = path.resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
    const schedulerSource = fs.readFileSync(path.join(repoRoot, "src/sse/services/optimizerScheduler.js"), "utf8");
    for (const forbidden of ["analysisService", "coldStartJob", "realtimeRuleParser", "analysisModelClient", "historyLogSource", "logSnapshot", "executeOptimizerAnalysis"]) {
      expect(schedulerSource, `调度器仍引用 ${forbidden}`).not.toContain(forbidden);
    }
    // 手动入口只允许出现在 jobs 路由（以及它调用的冷启动服务）。
    const srcFiles = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith(".js")) srcFiles.push(full);
      }
    };
    walk(path.join(repoRoot, "src"));
    // 排除 coldStartJob.js 自身的函数定义，只统计真实调用点。
    // 相对路径统一成正斜杠，Windows 下 path.relative 返回反斜杠会让 endsWith/断言失效。
    const relPath = (file) => path.relative(repoRoot, file).split(path.sep).join("/");
    const callers = srcFiles
      .filter((file) => relPath(file) !== "src/lib/optimizer/coldStartJob.js")
      .filter((file) => fs.readFileSync(file, "utf8").includes("runColdStartJob("));
    expect(callers.map(relPath)).toEqual(["src/app/api/optimizer/rules/jobs/route.js"]);
  });
});
