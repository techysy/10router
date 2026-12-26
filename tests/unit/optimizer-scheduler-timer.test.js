// 验证后台调度只做生命周期维护：首次延迟、周期执行、停止和环境变量关闭。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// 保存调度依赖的模拟函数。
const mocks = vi.hoisted(() => ({
  getSettings: vi.fn(),
  expire: vi.fn(),
  decay: vi.fn(),
  flush: vi.fn(),
  refresh: vi.fn(),
}));

// 模拟设置读取。
vi.mock("@/lib/db/repos/settingsRepo.js", () => ({ getSettings: mocks.getSettings }));
// 到期更新不访问数据库。
vi.mock("@/lib/optimizer/expiryService.js", () => ({ processExpiredOptimizerActions: mocks.expire }));
// 生命周期衰减与命中刷盘不访问数据库。
vi.mock("@/lib/optimizer/lifecycleScheduler.js", () => ({ decayRules: mocks.decay, flushRuleHitCounters: mocks.flush }));
// 运行时刷新不访问数据库。
vi.mock("@/sse/services/optimizerRuntime.js", () => ({ refreshOptimizerRuntime: mocks.refresh }));

// 导入调度器。
const scheduler = await import("@/sse/services/optimizerScheduler.js");

describe("optimizer scheduler", () => {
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

  it("启动后 15 秒执行一次生命周期维护，之后每 60 秒一次", async () => {
    const state = scheduler.startOptimizerScheduler();
    expect(state.timer).not.toBeNull();
    expect(state.firstTimer).not.toBeNull();
    await vi.advanceTimersByTimeAsync(15000);
    // 让设置读取、到期更新和运行时刷新等微任务全部完成。
    await vi.runAllTicks();
    await Promise.resolve();
    await Promise.resolve();
    expect(mocks.getSettings).toHaveBeenCalled();
    // 启动窗口先做一次过期处理，15 秒 tick 再做一次。
    expect(mocks.expire).toHaveBeenCalledTimes(2);
    expect(mocks.decay).toHaveBeenCalledTimes(1);
    expect(mocks.flush).toHaveBeenCalledTimes(1);
    expect(mocks.refresh).toHaveBeenCalledWith({ settings: { enabled: true }, force: true });
    expect(global._optimizerSchedulerState.lastError).toBeNull();
    // 再推进一分钟触发下一次周期检查。
    await vi.advanceTimersByTimeAsync(60000);
    await vi.runAllTicks();
    await Promise.resolve();
    await Promise.resolve();
    expect(mocks.expire).toHaveBeenCalledTimes(3);
  });

  it("总开关关闭时只刷新设置，启动仍做一次过期恢复，不执行衰减/刷盘", async () => {
    mocks.getSettings.mockResolvedValue({ autoOptimizer: { enabled: false } });
    scheduler.startOptimizerScheduler();
    await vi.advanceTimersByTimeAsync(15000);
    await vi.runAllTicks();
    await Promise.resolve();
    await Promise.resolve();
    expect(mocks.refresh).toHaveBeenCalledWith({ settings: { enabled: false } });
    // 总开关关闭仍要在启动时恢复停机期间到期的基线，但不做衰减与刷盘。
    expect(mocks.expire).toHaveBeenCalledTimes(1);
    expect(mocks.decay).not.toHaveBeenCalled();
    expect(mocks.flush).not.toHaveBeenCalled();
  });

  it("停止后取消尚未触发的首次任务，且不创建重复周期任务", async () => {
    scheduler.startOptimizerScheduler();
    scheduler.startOptimizerScheduler();
    scheduler.stopOptimizerScheduler();
    await vi.advanceTimersByTimeAsync(120000);
    await vi.runAllTicks();
    await Promise.resolve();
    await Promise.resolve();
    // 只有启动窗口那一次过期处理，重复 start 不会重复执行。
    expect(mocks.expire).toHaveBeenCalledTimes(1);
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
