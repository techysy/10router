// 自动优化器后台调度：单实例定时器、最小间隔和重启恢复。
import { getSettings } from "@/lib/db/repos/settingsRepo.js";
import { executeOptimizerAnalysis, isOptimizerAnalysisRunning } from "@/lib/optimizer/analysisRunner.js";
import { processExpiredOptimizerActions } from "@/lib/optimizer/expiryService.js";
import { decayRules, flushRuleHitCounters } from "@/lib/optimizer/lifecycleScheduler.js";
import { runUnknownSignaturePoll } from "@/lib/optimizer/unknownSignatureWorker.js";
import { refreshOptimizerRuntime } from "./optimizerRuntime.js";

// 使用 global 防止开发热重载创建多个定时器。
if (!global._optimizerSchedulerState) {
  global._optimizerSchedulerState = { timer: null, firstTimer: null, running: false, lastTick: null, nextRunAt: null, lastAnalysisAt: 0, lastUnknownPollAt: 0, started: false, generation: 0 };
}

// 获取全局调度状态。
const state = global._optimizerSchedulerState;

// 执行一次定时检查；未启用或未到间隔时不分析。
async function tick(generation = state.generation) {
  // 防止 tick 自身重入；停止或重启后的旧代际直接退出。
  if (state.running || generation !== state.generation) return;
  state.running = true;
  state.lastTick = new Date().toISOString();
  state.lastError = null;
  try {
    // 读取最新设置。
    const settings = (await getSettings()).autoOptimizer;
    // 异步读取期间若已停止或重启，旧检查不得继续刷新或启动分析。
    if (generation !== state.generation) return;
    // 关闭时不执行分析，但仍刷新设置让请求策略立即透传。
    if (!settings.enabled) {
      await refreshOptimizerRuntime({ settings });
      state.nextRunAt = null;
      return;
    }
    // 到期前先恢复临时组合修改，再标记普通动作为 archived(expired)。
    await processExpiredOptimizerActions().catch(() => {});
    // 执行一次规则分段衰减与命中计数批量刷盘（失败不影响主流程）。
    await decayRules().catch(() => {});
    await flushRuleHitCounters().catch(() => {});
    // 刷新请求侧快照。
    await refreshOptimizerRuntime({ settings, force: true });
    // 仅在“定时分析”开启时才按间隔分析；手动模式只保留到期恢复和运行时刷新。
    const scheduleEnabled = settings.analysisScheduleEnabled !== false;
    // 定时分析开启时每 5 分钟轮询一次未知签名出队，生成待确认候选。
    const unknownPollIntervalMs = 5 * 60 * 1000;
    if (scheduleEnabled && (!state.lastUnknownPollAt || Date.now() - state.lastUnknownPollAt >= unknownPollIntervalMs)) {
      // 先记录尝试时间，避免失败时每分钟重试。
      state.lastUnknownPollAt = Date.now();
      await runUnknownSignaturePoll({ settings }).catch(() => {});
    }
    // 只有到达配置的分析间隔才启动，避免每分钟重复分析和清理。
    const intervalMs = Math.max(15, Number(settings.analysisIntervalMinutes) || 360) * 60000;
    // 首次启动允许分析；之后以上次定时启动时间为准。
    const due = scheduleEnabled && (!state.lastAnalysisAt || Date.now() - state.lastAnalysisAt >= intervalMs);
    // 到点且没有分析任务时启动；最小间隔仍由执行器兜底。
    if (due && !isOptimizerAnalysisRunning()) {
      // 记录本次定时尝试，失败后也等待下一个完整周期，避免错误时每分钟重试。
      state.lastAnalysisAt = Date.now();
      await executeOptimizerAnalysis({ settings, force: false });
    }
    // 下次运行时间按剩余间隔计算；手动模式下不展示计划时间。
    state.nextRunAt = scheduleEnabled ? new Date((state.lastAnalysisAt || Date.now()) + intervalMs).toISOString() : null;
  } catch (error) {
    // 后台错误不能影响服务进程。
    state.lastError = error?.message || "optimizer scheduler failed";
  } finally {
    // 只有当前代际能释放自己的 tick 锁，避免旧任务清理新任务状态。
    if (generation === state.generation) state.running = false;
  }
}

// 启动调度器；重复调用复用同一定时器。
export function startOptimizerScheduler() {
  // 启动时立即恢复活动动作到内存，不等待第一次分析。
  // 必须在“环境变量关闭定时器”的早退之前执行：否则重启后已有 active 动作
  // 不参与请求前排序，直到有人打开面板或手动跑一次分析。
  refreshOptimizerRuntime({ force: true }).catch(() => {});
  // 测试或特殊部署可显式禁用定时器。
  if (process.env.AUTO_OPTIMIZER_DISABLE_SCHEDULER === "1" || process.env.AUTO_OPTIMIZER_DISABLE_SCHEDULER === "true") return state;
  // 已有定时器时不重复创建。
  if (state.timer) return state;
  // 服务启动后延迟首次检查，避免与数据库初始化和其他后台任务抢资源。
  const first = setTimeout(() => {
    // 触发后清空引用，停止调度器时不会重复清理已执行句柄。
    state.firstTimer = null;
    tick().catch(() => {});
  }, 15000);
  // 保存首次定时器，确保 stop 能取消尚未触发的一次运行。
  state.firstTimer = first;
  // 定时器不阻止进程退出。
  first.unref?.();
  // 每 60 秒检查一次是否到达用户配置的分析间隔。
  state.timer = setInterval(() => {
    tick().catch(() => {});
  }, 60000);
  state.timer.unref?.();
  state.started = true;
  // 每次启动使用新代际，使停止前尚未完成的旧 tick 失效。
  state.generation += 1;
  // 返回调度状态。
  return state;
}

// 停止定时器，主要供测试和关停流程使用。
export function stopOptimizerScheduler() {
  // 清理周期定时器。
  if (state.timer) clearInterval(state.timer);
  state.timer = null;
  // 清理尚未触发的首次延迟任务。
  if (state.firstTimer) clearTimeout(state.firstTimer);
  state.firstTimer = null;
  state.started = false;
  state.nextRunAt = null;
  // 使正在等待数据库的旧 tick 失效，并允许下次启动获得干净的运行锁。
  state.generation += 1;
  state.running = false;
  // 返回停止状态。
  return state;
}

// 返回面板可展示的调度信息。
export function getOptimizerSchedulerStatus() {
  // 返回不含敏感信息的状态。
  return { started: !!state.started, lastTick: state.lastTick || null, nextRunAt: state.nextRunAt || null, running: state.running, lastError: state.lastError || null };
}
