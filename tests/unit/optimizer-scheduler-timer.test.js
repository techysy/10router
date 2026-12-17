// 验证后台调度首次延迟、周期间隔和停止行为，不使用真实计时器等待。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// 保存调度依赖的模拟函数。
const mocks = vi.hoisted(() => ({
  getSettings: vi.fn(),
  expire: vi.fn(),
  decay: vi.fn(),
  flush: vi.fn(),
  execute: vi.fn(),
  refresh: vi.fn(),
  pollUnknown: vi.fn(),
}));

// 模拟设置读取。
vi.mock("@/lib/db/repos/settingsRepo.js", () => ({ getSettings: mocks.getSettings }));
// 到期更新不访问数据库。
vi.mock("@/lib/optimizer/expiryService.js", () => ({ processExpiredOptimizerActions: mocks.expire }));
// 生命周期衰减与命中刷盘不访问数据库。
vi.mock("@/lib/optimizer/lifecycleScheduler.js", () => ({ decayRules: mocks.decay, flushRuleHitCounters: mocks.flush }));
// 分析执行器不执行真实分析；isRunning 固定为 false。
vi.mock("@/lib/optimizer/analysisRunner.js", () => ({
  executeOptimizerAnalysis: mocks.execute,
  isOptimizerAnalysisRunning: vi.fn(() => false),
}));
// 运行时刷新不访问数据库。
vi.mock("@/sse/services/optimizerRuntime.js", () => ({ refreshOptimizerRuntime: mocks.refresh }));
// 未知签名轮询不访问数据库。
vi.mock("@/lib/optimizer/unknownSignatureWorker.js", () => ({ runUnknownSignaturePoll: mocks.pollUnknown }));

// 导入调度器。
const scheduler = await import("@/sse/services/optimizerScheduler.js");

describe("optimizer scheduler", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    scheduler.stopOptimizerScheduler();
    global._optimizerSchedulerState.lastAnalysisAt = 0;
    mocks.getSettings.mockResolvedValue({ autoOptimizer: { enabled: true, analysisScheduleEnabled: true, analysisIntervalMinutes: 30 } });
    mocks.expire.mockResolvedValue({ expired: 0 });
    mocks.decay.mockResolvedValue({ decayed: 0, archived: 0 });
    mocks.flush.mockResolvedValue({ flushed: 0 });
    mocks.execute.mockResolvedValue({ status: 200 });
    mocks.refresh.mockResolvedValue({});
    mocks.pollUnknown.mockResolvedValue({ ok: true });
  });

  afterEach(() => {
    scheduler.stopOptimizerScheduler();
    vi.useRealTimers();
  });

  it("启动后 15 秒执行首次分析，30 分钟内的 tick 不重复执行", async () => {
    const state = scheduler.startOptimizerScheduler();
    expect(state.timer).not.toBeNull();
    expect(state.firstTimer).not.toBeNull();
    await vi.advanceTimersByTimeAsync(15000);
    // 让设置读取、到期更新和运行时刷新等微任务全部完成。
    await vi.runAllTicks();
    await Promise.resolve();
    await Promise.resolve();
    expect(mocks.getSettings).toHaveBeenCalled();
    expect(global._optimizerSchedulerState.lastError).toBeNull();
    // 未知签名轮询随首次 tick 触发一次。
    expect(mocks.pollUnknown).toHaveBeenCalledTimes(1);
    expect(mocks.execute).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60000);
    expect(mocks.execute).toHaveBeenCalledTimes(1);
    // 首次分析发生在 15 秒，30 分钟周期后的下一次整分钟检查位于 31 分钟。
    await vi.advanceTimersByTimeAsync(30 * 60000);
    expect(mocks.execute).toHaveBeenCalledTimes(2);
  });

  it("关闭定时分析后只执行到期恢复，不再按间隔分析", async () => {
    mocks.getSettings.mockResolvedValue({ autoOptimizer: { enabled: true, analysisScheduleEnabled: false, analysisIntervalMinutes: 30 } });
    scheduler.startOptimizerScheduler();
    await vi.advanceTimersByTimeAsync(15000);
    await vi.runAllTicks();
    await Promise.resolve();
    await Promise.resolve();
    // 到期动作仍需处理，保证临时动作能按时恢复。
    expect(mocks.expire).toHaveBeenCalled();
    // 手动模式下不启动定时分析，也没有下次计划时间。
    expect(mocks.execute).not.toHaveBeenCalled();
    expect(global._optimizerSchedulerState.nextRunAt).toBeNull();
    await vi.advanceTimersByTimeAsync(60 * 60000);
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it("停止后取消尚未触发的首次任务，且不创建重复周期任务", async () => {
    scheduler.startOptimizerScheduler();
    scheduler.startOptimizerScheduler();
    scheduler.stopOptimizerScheduler();
    await vi.advanceTimersByTimeAsync(120000);
    expect(mocks.execute).not.toHaveBeenCalled();
    scheduler.startOptimizerScheduler();
    expect(global._optimizerSchedulerState.timer).not.toBeNull();
  });

  it("环境变量关闭定时器时，启动仍刷新运行时快照", async () => {
    // 已有 active 动作必须在重启后立即进入请求前排序，不能被“关定时器”连带跳过。
    process.env.AUTO_OPTIMIZER_DISABLE_SCHEDULER = "1";
    try {
      const state = scheduler.startOptimizerScheduler();
      expect(state.timer).toBeNull();
      expect(state.firstTimer).toBeNull();
      expect(mocks.refresh).toHaveBeenCalledWith({ force: true });
    } finally {
      delete process.env.AUTO_OPTIMIZER_DISABLE_SCHEDULER;
    }
  });
});
