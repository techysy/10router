// 优化器请求侧内存快照：后台刷新数据库，聊天热路径同步读取。
import { applyOptimizerPolicy } from "open-sse/services/optimizerPolicy.js";
import { inspectModelRateLimits, normalizeRateLimitProvider } from "open-sse/services/modelRateLimitCooldown.js";

// 使用 global 防止 Next.js 开发热重载产生多份状态。
if (!global._optimizerRuntimeState) {
  global._optimizerRuntimeState = {
    snapshot: { actions: [], assessments: [], traffic: {}, loadedAt: 0 },
    refreshPromise: null,
    lastError: null,
    settings: null,
    // observe 规则命中统计：观察规则不改变排序，但命中次数能证明它是否观察到真实问题。
    observations: {},
    observationUpdatedAt: 0,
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
    // 活动动作由手动“立即分析”显式产生，和 AI 总开关无关：
    // 总开关只控制后台定时分析和新的自动动作，不能隐藏或禁用用户已经应用的临时策略。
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

// 给长期排序结果叠加实时限流冷却；冷却模型会从实际候选中移除，而不是仅扣分。
function applyCooldown(result, candidates, context, settings, comboAllowed) {
  // 组合需要明确授权，适配器使用独立开关；其他调用不启用模型级冷却。
  const authorized = context.kind === "combo"
    ? comboAllowed
    : context.kind === "adapter" && settings.applyToAdapters !== false;
  // 未授权或关闭时明确返回禁用策略；展开结果不会改变 models 和 primary 的数组引用。
  if (!authorized || settings.rateLimitCooldownEnabled === false) {
    return { ...result, rateLimitPolicy: { enabled: false }, rateLimitAllCooling: false };
  }
  // 构造本次请求生效的冷却策略。
  const rateLimitPolicy = {
    enabled: true,
    respectRetryAfter: settings.rateLimitRespectRetryAfter,
    baseSeconds: settings.rateLimitBaseSeconds,
    maxSeconds: settings.rateLimitMaxSeconds,
    backoffMultiplier: settings.rateLimitBackoffMultiplier,
    allowAllCoolingFallback: settings.rateLimitAllowAllCoolingFallback,
  };
  // 检查长期策略处理后的完整候选，保证 fallback 列表也移除冷却模型。
  const inspection = inspectModelRateLimits(result.models || candidates, {
    ...rateLimitPolicy,
    now: context.nowMs,
  });
  // 只移除正在冷却的模型；仅被长期降权或后置的模型仍按原策略留在 primary/fallback。
  // 保存正在冷却的供应商正式 ID，primary 也按供应商过滤。
  const coolingProviders = new Set(inspection.cooling.map((record) => record.provider));
  // 全冷却且允许兜底时保留原主候选，否则剔除冷却供应商的所有模型。
  const primary = inspection.fallbackAllowed
    ? result.primary
    : (result.primary || []).filter((model) => !coolingProviders.has(normalizeRateLimitProvider(model)));
  // 没有任何冷却命中时保留长期策略的数组引用，维持原有 fail-open 和测试契约。
  if (!inspection.cooling.length) {
    return { ...result, rateLimitPolicy, rateLimit: inspection, rateLimitAllCooling: false, earliestRateLimitRetryAt: null };
  }
  // 返回带冷却详情的新结果，供聊天层快速失败和状态展示。
  return {
    ...result,
    models: inspection.effectiveModels,
    primary,
    rateLimitPolicy,
    rateLimit: inspection,
    rateLimitAllCooling: inspection.allCooling && !inspection.fallbackAllowed,
    earliestRateLimitRetryAt: inspection.earliestExpiresAt,
  };
}

// 同步应用策略；任何异常都回退原候选，绝不阻断聊天。
export function optimizeCandidates(candidates, context = {}) {
  try {
    // 未明确传入设置时使用最近一次后台设置。
    const settings = context.settings || state.settings;
    // 内部 AI 和能力探针不再参与优化调度，避免递归、自我重排或跳过真实评估目标。
    if (context.internal) return { models: candidates, primary: candidates, excluded: [], changed: false, reason: "internal_request" };
    // 设置尚未加载时完全透传。
    if (!settings) return { models: candidates, primary: candidates, excluded: [], changed: false, reason: "settings_unavailable" };
    // 确定当前组合原成员是否允许优化；空白名单表示不授权任何组合。
    const comboAllowed = !!context.comboName && Array.isArray(settings.comboNames) && settings.comboNames.includes(context.comboName) && settings.applyToCombos !== false;
    // 纯适配器调用必须受适配器开关控制。
    if (context.kind === "adapter" && settings.applyToAdapters === false) {
      return { models: candidates, primary: candidates, excluded: [], changed: false, reason: "adapter_disabled", rateLimitPolicy: { enabled: false } };
    }
    // 没有活动动作且没有启用的手动规则时，长期排序透传，但仍可执行独立的限流冷却。
    const hasEnabledRules = (settings.rules || []).some((rule) => rule.enabled !== false);
    if (!state.snapshot.actions.length && !hasEnabledRules) {
      const passthrough = { models: candidates, primary: candidates, excluded: [], changed: false, reason: "disabled" };
      return applyCooldown(passthrough, candidates, context, settings, comboAllowed);
    }
    // 调用纯策略函数得到长期排序结果。
    const result = applyOptimizerPolicy(candidates, {
      enabled: true,
      rules: settings.rules || [],
      // 已应用的临时动作必须参与请求前排序，否则“活动策略与恢复”只是展示而没有作用。
      actions: state.snapshot.actions,
      assessments: state.snapshot.assessments,
      trafficMap: new Map(Object.entries(state.snapshot.traffic || {})),
      autoReorder: settings.autoReorder !== false,
      autoDisable: settings.autoDisable !== false,
      applyToAdapters: settings.applyToAdapters !== false,
      comboAuthorized: comboAllowed,
      kind: context.kind,
      comboName: context.comboName,
      adapterModels: context.adapterModels,
      targetCapability: context.targetCapability || "text",
      now: context.now || new Date().toISOString(),
    });
    // 叠加实时冷却后返回。
    recordObservations(result.observations);
    return applyCooldown(result, candidates, context, settings, comboAllowed);
  } catch {
    // 热路径异常时原样返回候选。
    return { models: candidates, primary: candidates, excluded: [], changed: false, reason: "fail_open" };
  }
}

// 累计 observe 规则命中；只记录计数和候选示例，不保存请求内容。
function recordObservations(observations) {
  // 空结果不更新时间，避免“最近命中”被无命中请求刷新。
  if (!Array.isArray(observations) || observations.length === 0) return;
  // 更新全局统计。
  for (const item of observations) {
    // 规则必须有稳定键，否则无法在页面上对应回设置里的规则。
    const key = item.id || `${item.provider}|${item.name}`;
    if (!key) continue;
    const current = state.observations[key] || { id: item.id || key, name: item.name || "", provider: item.provider || "", hits: 0, candidates: [], lastAt: null };
    current.hits += Number(item.hits) || 0;
    current.name = item.name || current.name;
    current.provider = item.provider || current.provider;
    // 合并最近候选示例，最多保留 8 个。
    for (const candidate of item.candidates || []) {
      if (current.candidates.length >= 8) break;
      if (!current.candidates.includes(candidate)) current.candidates.push(candidate);
    }
    current.lastAt = new Date().toISOString();
    state.observations[key] = current;
  }
  state.observationUpdatedAt = Date.now();
}

// 供状态 API 和测试读取运行时信息。
export function getOptimizerRuntimeStatus() {
  // 只返回当前设置里仍然存在的 observe 规则；设置尚未加载时才展示全部。
  const rules = (state.settings?.rules || []).filter((rule) => rule?.action === "observe");
  const ruleKeys = state.settings ? new Set(rules.map((rule) => rule.id).filter(Boolean)) : null;
  const observeHits = Object.entries(state.observations)
    .filter(([key]) => !ruleKeys || ruleKeys.has(key))
    .map(([, value]) => value)
    .sort((left, right) => right.hits - left.hits);
  // 返回不含敏感数据的运行状态。
  return {
    loadedAt: state.snapshot.loadedAt || 0,
    lastError: state.lastError,
    activeActions: state.snapshot.actions.length,
    assessments: state.snapshot.assessments.length,
    refreshing: !!state.refreshPromise,
    observeHits,
    observationUpdatedAt: state.observationUpdatedAt || 0,
  };
}
