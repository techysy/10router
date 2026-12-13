// 优化器请求侧内存快照：后台刷新数据库，聊天热路径同步读取。
import { applyOptimizerPolicy } from "open-sse/services/optimizerPolicy.js";

// 使用 global 防止 Next.js 开发热重载产生多份状态。
if (!global._optimizerRuntimeState) {
  global._optimizerRuntimeState = {
    snapshot: { actions: [], assessments: [], traffic: {}, loadedAt: 0 },
    refreshPromise: null,
    lastError: null,
    settings: null,
  };
}

// 获取全局运行时状态。
const state = global._optimizerRuntimeState;

// 刷新动作和评估快照；失败时保留上一份可用数据。
export async function refreshOptimizerRuntime(options = {}) {
  // 已有刷新任务时复用同一个 Promise，避免并发查询。
  if (state.refreshPromise && !options.force) return state.refreshPromise;
  // 动态导入数据库，避免纯策略测试初始化 SQLite。
  state.refreshPromise = Promise.all([
    import("@/lib/db/index.js"),
    import("@/lib/db/repos/settingsRepo.js"),
  ]).then(async ([db, settingsRepo]) => {
    // 读取设置。
    const settings = options.settings || (await settingsRepo.getSettings()).autoOptimizer;
    // 总开关关闭时不再读取 AI 动作；用户手动规则仍保留在设置快照中并可独立生效。
    if (!settings?.enabled) {
      state.settings = settings;
      state.snapshot = { ...state.snapshot, actions: [], assessments: [], loadedAt: Date.now() };
      return state.snapshot;
    }
    // 读取活动动作。
    const actions = await db.listActiveOptimizerActions();
    // 读取每个模型最新能力评估。
    const assessments = await db.getLatestOptimizerAssessments();
    // 保存设置和快照。
    state.settings = settings;
    state.snapshot = { actions, assessments, traffic: {}, loadedAt: Date.now() };
    state.lastError = null;
    return state.snapshot;
  }).catch((error) => {
    // 记录刷新错误，但不清除旧快照。
    state.lastError = error?.message || "optimizer runtime refresh failed";
    return state.snapshot;
  }).finally(() => {
    // 释放刷新锁。
    state.refreshPromise = null;
  });
  // 返回进行中的刷新任务。
  return state.refreshPromise;
}

// 同步更新设置，供 API 保存后立即生效。
export function setOptimizerRuntimeSettings(settings) {
  // 保存最新设置。
  state.settings = settings || null;
}

// 同步应用策略；任何异常都回退原候选，绝不阻断聊天。
export function optimizeCandidates(candidates, context = {}) {
  try {
    // 未明确传入设置时使用最近一次后台设置。
    const settings = context.settings || state.settings;
    // 内部 AI 和能力探针不再参与优化调度，避免递归与自我重排。
    if (context.internal) return { models: candidates, primary: candidates, excluded: [], changed: false, reason: "internal_request" };
    // 设置尚未加载时完全透传；总开关只控制 AI 动作，不禁用用户显式规则。
    if (!settings) return { models: candidates, primary: candidates, excluded: [], changed: false, reason: "settings_unavailable" };
    // 没有 AI 动作且没有启用的手动规则时直接透传，减少热路径开销。
    if (!settings.enabled && !(settings.rules || []).some((rule) => rule.enabled !== false)) {
      return { models: candidates, primary: candidates, excluded: [], changed: false, reason: "disabled" };
    }
    // 确定当前组合原成员是否允许优化；空白名单表示不授权任何组合。
    const comboAllowed = !!context.comboName && Array.isArray(settings.comboNames) && settings.comboNames.includes(context.comboName) && settings.applyToCombos !== false;
    // 纯适配器调用必须受适配器开关控制。
    if (context.kind === "adapter" && settings.applyToAdapters === false) {
      return { models: candidates, primary: candidates, excluded: [], changed: false, reason: "adapter_disabled" };
    }
    // 调用纯策略函数。
    return applyOptimizerPolicy(candidates, {
      enabled: true,
      rules: settings.rules || [],
      actions: settings.enabled === false ? [] : state.snapshot.actions,
      assessments: state.snapshot.assessments,
      trafficMap: new Map(Object.entries(state.snapshot.traffic || {})),
      autoReorder: settings.enabled !== false && settings.autoReorder !== false,
      autoDisable: settings.autoDisable !== false,
      applyToAdapters: settings.applyToAdapters !== false,
      comboAuthorized: comboAllowed,
      kind: context.kind,
      comboName: context.comboName,
      adapterModels: context.adapterModels,
      targetCapability: context.targetCapability || "text",
      now: context.now || new Date().toISOString(),
    });
  } catch {
    // 热路径异常时原样返回候选。
    return { models: candidates, primary: candidates, excluded: [], changed: false, reason: "fail_open" };
  }
}

// 供状态 API 和测试读取运行时信息。
export function getOptimizerRuntimeStatus() {
  // 返回不含敏感数据的运行状态。
  return {
    loadedAt: state.snapshot.loadedAt || 0,
    lastError: state.lastError,
    activeActions: state.snapshot.actions.length,
    assessments: state.snapshot.assessments.length,
    refreshing: !!state.refreshPromise,
  };
}
