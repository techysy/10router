// 优化器「评估全部」的服务端任务：立即返回 runId，后台串行/并发执行并持续写入进度。
import { randomUUID } from "node:crypto";
import {
  createOptimizerRun,
  updateOptimizerRun,
  getOptimizerRunById,
  listOptimizerRuns,
  createOptimizerAssessment,
} from "@/lib/db/index.js";
import { runModelProbes, PROBE_CAPABILITIES } from "./probes.js";
import { requestOptimizerProbe } from "@/sse/services/optimizerInternal.js";
// 繁忙度慢变量：探针限流/超时累计繁忙，通过后衰减。
import { recordModelBusy, recordModelSuccess } from "./modelBusyness.js";
// 探针通过后自动解除手动禁用，支持禁用模型恢复。
import { recoverDisabledModelAfterProbe } from "./probeRecovery.js";

// 当前进程的唯一标识；用于区分“本进程仍在跑”和“上次进程遗留的 running”。
export const PROCESS_BOOT_ID = randomUUID();
// 任务模式标记，前端据此区分单次同步评估和评估全部。
export const EVALUATION_TASK_MODE = "all";
// 进度落库的最小间隔，避免每个模型都写一次数据库。
const PROGRESS_FLUSH_MS = 750;

// 当前活动的评估任务；{ runId, starting, controller, promise }。
let activeTask = null;
// 当前活动的同步评估任务；{ runId, controller }，用于支持停止按钮中止同步评估。
let activeSyncTask = null;
// 本进程内正在执行的评估 run（含路由里的同步单次评估），用于中断对账时跳过。
const activeRunIds = new Set();

// 登记一个本进程内正在执行的评估 run。
export function registerActiveEvaluationRun(runId) {
  if (runId) activeRunIds.add(runId);
}

// 注销一个已结束的评估 run。
export function unregisterActiveEvaluationRun(runId) {
  if (runId) activeRunIds.delete(runId);
}

// 判断某个 run 是否仍由本进程执行。
export function isEvaluationRunActive(runId) {
  return !!runId && activeRunIds.has(runId);
}

// 当前时间 ISO 字符串。
function nowIso() {
  return new Date().toISOString();
}

// 规范化模型列表。
function normalizeModels(models) {
  return [...new Set((Array.isArray(models) ? models : [])
    .filter((model) => typeof model === "string")
    .map((model) => model.trim())
    .filter(Boolean))];
}

// 是否有评估任务在运行（后台或同步）。
export function isEvaluationTaskRunning() {
  return !!activeTask || !!activeSyncTask;
}

// 当前活动任务的 runId；没有时返回 null。
export function getActiveEvaluationRunId() {
  return activeTask?.runId || activeSyncTask?.runId || null;
}

// 登记一个同步评估 run 及其中止控制器。
export function registerActiveSyncEvaluationRun(runId, controller) {
  // 空 runId 不登记。
  if (!runId) return;
  // 保存同步任务信息供取消接口调用。
  activeSyncTask = { runId, controller };
  // 同步登记到本进程活动 run 集合。
  registerActiveEvaluationRun(runId);
}

// 注销已结束的同步评估 run。
export function unregisterActiveSyncEvaluationRun(runId) {
  // 仅当当前记录的正是这个 run 时清理。
  if (activeSyncTask?.runId === runId) activeSyncTask = null;
  // 从活动 run 集合移除。
  unregisterActiveEvaluationRun(runId);
}

// 供测试和进程收尾等待任务结束；没有任务时返回已解决的 Promise。
export function getActiveEvaluationTaskPromise() {
  return activeTask?.promise || Promise.resolve(null);
}

// 组装写入 optimizerRuns.stats 的进度快照。
function buildStats(state, extra = {}) {
  const pending = state.models.filter((model) => !state.completedModels.has(model));
  // 并发时只展示最近启动的在途模型，供应商从模型 ID 前缀读取。
  const currentModel = [...state.inFlight].at(-1) || null;
  return {
    mode: EVALUATION_TASK_MODE,
    total: state.models.length,
    done: state.completedModels.size,
    succeeded: state.succeeded,
    failed: state.failed,
    pending,
    currentModel,
    currentProvider: currentModel ? String(currentModel).split("/")[0] || null : null,
    currentModels: [...state.inFlight],
    capabilities: state.capabilities,
    concurrency: state.concurrency,
    retries: state.retries,
    startedAt: state.startedAt,
    updatedAt: nowIso(),
    bootId: PROCESS_BOOT_ID,
    ...(state.resumedFrom ? { resumedFrom: state.resumedFrom } : {}),
    ...(state.stoppedReason ? { stoppedReason: state.stoppedReason } : {}),
    ...extra,
  };
}

// 执行后台探针并维护进度、状态和逐条落库。
async function executeEvaluationTask({ run, state, controller, shouldPause }) {
  const { models, capabilities, settings, concurrency, retries } = state;
  // 收集单条评估写入 Promise，结束前统一等待。
  const writes = [];
  // 写入失败只记录，不影响任务完成。
  const writeErrors = [];
  // 串行化进度写入，避免 SQLite 上并发写乱序。
  let flushChain = Promise.resolve();
  // 上次进度落库时间。
  let lastFlushAt = 0;

  // 把当前内存进度写入运行记录；force 用于开始/结束边界。
  const flushProgress = (force = false) => {
    const now = Date.now();
    if (!force && now - lastFlushAt < PROGRESS_FLUSH_MS) return flushChain;
    lastFlushAt = now;
    const stats = buildStats(state);
    flushChain = flushChain
      .then(() => updateOptimizerRun(run.id, { stats }))
      .catch(() => {});
    return flushChain;
  };

  // 把当前在途模型变化立即写回；节流会漏掉“刚开始测”的第一条进度，界面因此看不到当前模型。
  const flushCurrentModel = () => {
    const current = [...state.inFlight].at(-1) || null;
    if (current === state.lastFlushedCurrent) return flushChain;
    state.lastFlushedCurrent = current;
    return flushProgress(true);
  };

  try {
    // 开始前先落一次初始进度，页面刷新即可看到总数。
    await flushProgress(true);

    const probeResult = await runModelProbes({
      models,
      capabilities,
      settings,
      concurrency,
      retries,
      // 跳过当前冷却中的供应商模型。
      skipProviders: state.skipProviders,
      modelProviderOf: state.modelProviderOf,
      // 取消由服务端 AbortController 触发，与客户端 HTTP 断连无关。
      signal: controller.signal,
      // 暂停只在领取下一个模型前生效，不打断在途请求。
      shouldPause,
      request: async (args) => {
        // 记录在途模型，进度里展示“当前模型”。
        state.inFlight.add(args.model);
        flushCurrentModel();
        try {
          return await requestOptimizerProbe(args);
        } finally {
          state.inFlight.delete(args.model);
          flushCurrentModel();
        }
      },
      onResult: (assessment) => {
        // 取消后到达的结果不落库，保留为“未完成”以便继续。
        if (controller.signal.aborted) return;
        const model = assessment.model;
        // 探针结果同步更新繁忙度：限流/超时记为繁忙，通过则衰减。
        try {
          // 通过视为恢复。
          if (assessment.status === "pass") recordModelSuccess(model);
          // 限流视为繁忙。
          else if (assessment.status === "rate_limited") recordModelBusy(model, { source: "probe", category: "short_rate_limit", status: 429 });
          // 超时或传输错误视为轻度繁忙。
          else if (assessment.status === "timeout" || assessment.errorCategory === "transport") recordModelBusy(model, { source: "probe", category: assessment.errorCategory || "timeout", status: 0 });
        } catch {
          // 繁忙度记录失败不影响任务。
        }
        // 同一模型的能力计数；默认只有 text 一种。
        const count = (state.resultCounts.get(model) || 0) + 1;
        state.resultCounts.set(model, count);
        if (assessment.status === "pass") {
          // 记录通过。
          state.modelPassed.add(model);
          // 探针通过后自动解除手动禁用（禁用模型恢复）。
          recoverDisabledModelAfterProbe(model, state.modelProviderOf ? state.modelProviderOf(model) : "").catch(() => {});
        } else {
          // 记录失败。
          state.modelFailed.add(model);
        }
        // 该模型的所有能力都跑完才算完成，避免未来扩展能力时提前计数。
        if (count >= capabilities.length && !state.completedModels.has(model)) {
          state.completedModels.add(model);
          if (state.modelFailed.has(model)) state.failed += 1;
          else state.succeeded += 1;
        }
        // 逐条落库，保证刷新/断连后已完成结果不丢。
        const write = createOptimizerAssessment({ runId: run.id, ...assessment })
          .catch((error) => ({ error: error?.message || "评估结果保存失败" }));
        writes.push(write);
        flushProgress(false);
      },
    });

    // 等待所有单条写入完成再收尾。
    const writeResults = await Promise.all(writes);
    for (const item of writeResults) {
      if (item?.error) writeErrors.push(item.error);
    }
    state.stoppedReason = probeResult?.stoppedReason || null;

    const finishedAt = nowIso();
    const pending = models.filter((model) => !state.completedModels.has(model));
    // 暂停请求只在仍有未完成模型时算中断，避免刚好跑完却被标暂停。
    const paused = !controller.signal.aborted && Boolean(shouldPause?.()) && pending.length > 0;
    // 整体预算耗尽时保留未完成模型，标 interrupted 让用户可以继续，而不是假装全部完成。
    const budgetStopped = state.stoppedReason === "run_budget_exceeded" && pending.length > 0;
    // 服务端主动取消/暂停/预算耗尽记为 interrupted，用户可继续未完成模型。
    const status = controller.signal.aborted || paused || budgetStopped ? "interrupted" : "completed";
    const summary = paused
      ? `评估已暂停：完成 ${state.completedModels.size}/${models.length}，剩余 ${pending.length} 个模型`
      : status === "interrupted"
        ? `评估中断：完成 ${state.completedModels.size}/${models.length}，剩余 ${pending.length} 个模型${budgetStopped ? "；整体探测预算已耗尽" : ""}`
        : `完成 ${state.completedModels.size}/${models.length} 个模型；成功 ${state.succeeded}，失败 ${state.failed}${state.stoppedReason ? `；${state.stoppedReason}` : ""}`;

    // 等待节流中的进度写入，再写最终状态。
    await flushChain;
    await updateOptimizerRun(run.id, {
      status,
      finishedAt,
      summary,
      error: null,
      stats: buildStats(state, {
        finishedAt,
        skipped: probeResult?.skipped?.length || 0,
        writeErrors,
        // 区分用户暂停、取消与预算耗尽，前端据此展示不同提示。
        ...(paused
          ? { statusReason: "paused" }
          : status === "interrupted"
            ? { statusReason: budgetStopped ? "budget_exhausted" : "cancelled" }
            : {}),
      }),
    });
    return { status, pending };
  } catch (error) {
    // 未预期异常统一标 failed，保留最后一次进度。
    const message = error?.message || "评估失败";
    await flushChain.catch(() => {});
    await updateOptimizerRun(run.id, {
      status: "failed",
      finishedAt: nowIso(),
      summary: `评估失败：${message}`,
      error: message,
      stats: buildStats(state, { finishedAt: nowIso(), failedReason: message, writeErrors }),
    }).catch(() => {});
    return { status: "failed", pending: buildStats(state).pending };
  }
}

// 启动一个后台评估任务；立即返回 runId，不等待探针跑完。
export async function startEvaluationTask(options = {}) {
  const models = normalizeModels(options.models);
  // 已有任务时返回冲突，由调用方映射 409。
  if (activeTask) return { conflict: true, runId: activeTask.runId || null };
  if (!models.length) return { conflict: false, empty: true, runId: null };

  const capabilities = (Array.isArray(options.capabilities) ? options.capabilities : PROBE_CAPABILITIES)
    .filter((capability) => PROBE_CAPABILITIES.includes(capability));
  // 任务已经过路由校验和数量裁剪，这里强制覆盖单次上限，避免默认 12 个把剩余模型静默跳过。
  const settings = { ...(options.settings || {}), probeMaxModelsPerRun: models.length };
  const concurrency = Math.min(4, Math.max(1, Number(options.concurrency ?? settings.probeConcurrency) || 1));
  const retries = Math.min(3, Math.max(0, Number(options.retries ?? settings.probeRetries) || 0));
  const startedAt = nowIso();

  // 在第一个 await 之前同步占位，避免两个请求同时启动任务。
  const slot = { runId: null, starting: true, controller: new AbortController(), pauseRequested: false, promise: null };
  activeTask = slot;

  // 任务状态：闭包内可变，供进度快照读取。
  const state = {
    models,
    capabilities: capabilities.length ? capabilities : ["text"],
    settings,
    concurrency,
    retries,
    startedAt,
    resumedFrom: options.resumedFrom || null,
    stoppedReason: null,
    // 跳过当前冷却中的供应商模型；由调用方透传，在 runModelProbes 前置过滤。
    skipProviders: Array.isArray(options.skipProviders) ? options.skipProviders : [],
    modelProviderOf: typeof options.modelProviderOf === "function" ? options.modelProviderOf : null,
    completedModels: new Set(),
    resultCounts: new Map(),
    modelPassed: new Set(),
    modelFailed: new Set(),
    inFlight: new Set(),
    // 最近一次已落库的在途模型，用于在切换模型时强制写进度。
    lastFlushedCurrent: null,
    succeeded: 0,
    failed: 0,
  };

  let run;
  try {
    run = await createOptimizerRun({
      type: "evaluation",
      status: "running",
      startedAt,
      summary: `实测 ${models.length} 个模型`,
      stats: buildStats(state),
    });
    slot.runId = run.id;
    slot.starting = false;
    registerActiveEvaluationRun(run.id);
  } catch (error) {
    // 创建失败释放占位，避免锁死后续请求。
    activeTask = null;
    throw error;
  }

  slot.promise = executeEvaluationTask({
    run,
    state,
    controller: slot.controller,
    // 每次领取新模型前检查暂停标记。
    shouldPause: () => slot.pauseRequested,
  })
    .finally(() => {
      // 任务结束后注销活动 run，并只在仍指向自己时释放占位。
      unregisterActiveEvaluationRun(run.id);
      if (activeTask === slot) activeTask = null;
    });

  return { conflict: false, runId: run.id, run, total: models.length, status: "running" };
}

// 暂停当前任务：不再领取新模型，等当前在途模型完成后记为 interrupted（statusReason=paused）。
export function pauseEvaluationTask(runId) {
  // 只允许暂停当前活动 run。
  if (!activeTask || activeTask.runId !== runId) return false;
  // 标记暂停请求。
  activeTask.pauseRequested = true;
  return true;
}

// 取消当前任务；同时支持后台评估与路由里的同步评估。
export function cancelEvaluationTask(runId) {
  // 后台任务匹配时中止其控制器。
  if (activeTask && activeTask.runId === runId) {
    // 触发后台探针中止。
    activeTask.controller.abort();
    // 返回已取消。
    return true;
  }
  // 同步任务匹配时中止其控制器。
  if (activeSyncTask && activeSyncTask.runId === runId) {
    // 触发同步探针中止。
    activeSyncTask.controller.abort();
    // 返回已取消。
    return true;
  }
  // 没有匹配的活动任务。
  return false;
}

// 把上次进程遗留或超时未收尾的 evaluation running 记录标为 interrupted。
export async function reconcileInterruptedEvaluationRuns(options = {}) {
  const now = Number(options.now) || Date.now();
  // 同进程刚启动的任务有占位锁，额外给一个宽限期兜底。
  const graceMs = Number.isFinite(Number(options.graceMs)) ? Number(options.graceMs) : 15000;
  const runs = await listOptimizerRuns({ type: "evaluation", limit: 200 });
  const interrupted = [];

  for (const run of runs) {
    // 只处理持久化仍为 running、且本进程没有在执行的记录。
    if (!run || run.status !== "running" || isEvaluationRunActive(run.id)) continue;
    const stats = run.stats && typeof run.stats === "object" ? run.stats : {};
    // 其他进程 bootId 的 running 一定是遗留；无 bootId 的旧记录按超时判断。
    const foreignBoot = typeof stats.bootId === "string" && stats.bootId !== PROCESS_BOOT_ID;
    const startedAt = Date.parse(run.startedAt || "");
    const stale = Number.isFinite(startedAt) && now - startedAt > graceMs;
    if (!foreignBoot && !stale) continue;

    const reason = foreignBoot ? "process_restart" : "stale_timeout";
    const interruptedAt = new Date(now).toISOString();
    const updated = await updateOptimizerRun(run.id, {
      status: "interrupted",
      finishedAt: interruptedAt,
      summary: `评估中断：完成 ${stats.done ?? 0}/${stats.total ?? 0}${Array.isArray(stats.pending) ? `，剩余 ${stats.pending.length} 个模型` : ""}`,
      stats: { ...stats, statusReason: reason, interruptedAt, updatedAt: interruptedAt },
    }).catch(() => null);
    if (updated) interrupted.push(updated);
  }
  return interrupted;
}

// 继续一条中断/未完成评估：只重跑 stats.pending 中的模型，已完成结果不重跑。
export async function resumeInterruptedEvaluationRun(runId, options = {}) {
  const run = await getOptimizerRunById(runId);
  if (!run) return { found: false };
  if (run.type !== "evaluation") return { found: true, invalid: "not_evaluation" };
  if (run.status === "running") return { found: true, conflict: "still_running" };

  const stats = run.stats && typeof run.stats === "object" ? run.stats : {};
  const pending = normalizeModels(stats.pending);
  if (!pending.length) return { found: true, empty: true };

  const started = await startEvaluationTask({
    models: pending,
    capabilities: Array.isArray(stats.capabilities) ? stats.capabilities : undefined,
    settings: options.settings,
    // 沿用原任务的并发/重试配置，保证批量节奏一致。
    concurrency: stats.concurrency,
    retries: stats.retries,
    resumedFrom: run.id,
  });
  if (!started.conflict && started.runId) {
    // 在原记录上留下继续关系，历史里能追溯。
    await updateOptimizerRun(run.id, {
      stats: { ...stats, resumedBy: started.runId, resumedAt: nowIso() },
    }).catch(() => {});
  }
  return { found: true, ...started };
}
