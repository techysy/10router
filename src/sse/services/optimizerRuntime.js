// 优化器请求侧内存快照：后台刷新数据库，聊天热路径同步读取。
import { applyOptimizerPolicy } from "open-sse/services/optimizerPolicy.js";
import { inspectModelRateLimits, listProviderRateLimits, normalizeRateLimitProvider } from "open-sse/services/modelRateLimitCooldown.js";
import { beginTrace, finishTrace, record as recordTrace } from "open-sse/services/prefilterTrace.js";
import { hasUsableSiblingAccount } from "./accountSignalScope.js";

// 使用 global 防止 Next.js 开发热重载产生多份状态。
if (!global._optimizerRuntimeState) {
  global._optimizerRuntimeState = {
    snapshot: { actions: [], assessments: [], traffic: {}, loadedAt: 0 },
    refreshPromise: null,
    lastError: null,
    settings: null,
    // 规则命中统计：只记录 ID、次数、最近时间和命中模型，供面板展示“观察”是否有用。
    ruleHits: {},
  };
}

// 获取全局运行时状态。
const state = global._optimizerRuntimeState;
// 兼容热重载后缺少新字段的旧全局状态。
if (!state.ruleHits) state.ruleHits = {};

// 记录本次请求命中的规则，最多保留 200 条规则，避免长期运行无限增长。
function recordRuleHits(ruleMatches = []) {
  // 空结果不改变统计。
  if (!Array.isArray(ruleMatches) || ruleMatches.length === 0) return;
  const now = new Date().toISOString();
  for (const match of ruleMatches) {
    // 没有稳定 ID 的规则无法统计。
    if (!match?.id) continue;
    const current = state.ruleHits[match.id] || { id: match.id, name: "", action: "", count: 0, lastHitAt: null, models: [] };
    // 名称和动作可能被用户编辑，始终使用最新值。
    current.name = match.name || current.name;
    current.action = match.action || current.action;
    current.count += 1;
    current.lastHitAt = now;
    current.models = [...new Set([...(match.models || []), ...current.models])].slice(0, 20);
    state.ruleHits[match.id] = current;
  }
  // 超过上限时只保留最近命中的记录。
  const entries = Object.values(state.ruleHits);
  if (entries.length > 200) {
    const keep = new Set(entries.sort((a, b) => String(b.lastHitAt).localeCompare(String(a.lastHitAt))).slice(0, 200).map((item) => item.id));
    state.ruleHits = Object.fromEntries(Object.entries(state.ruleHits).filter(([id]) => keep.has(id)));
  }
}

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
  // 组合需要明确授权，适配器使用独立开关；其他调用不启用候选过滤。
  const authorized = context.kind === "combo"
    ? comboAllowed
    : context.kind === "adapter" && settings.applyToAdapters !== false;
  // 记录与过滤解耦：enabled 只受实时冷却开关控制（决定 429 是否落库），filter 才决定是否剔除候选。
  const enabled = settings.rateLimitCooldownEnabled !== false;
  // 总开关关闭时本模块不得改变路由：冷却只记录不裁剪，
  // 否则“默认关闭”的模块仍会减少候选，却对外声称 disabled。
  const moduleEnabled = settings.enabled !== false;
  // 关闭实时冷却时两者都为假，调用方既不记录也不过滤。
  if (!enabled) {
    return { ...result, rateLimitPolicy: { enabled: false, filter: false }, rateLimitAllCooling: false, earliestRateLimitRetryAt: null };
  }
  // 构造本次请求生效的冷却策略。
  const rateLimitPolicy = {
    enabled,
    // 未授权组合/关闭适配器/总开关关闭时仍记录真实 429，但不改动任何候选。
    filter: enabled && moduleEnabled && Boolean(authorized),
    respectRetryAfter: settings.rateLimitRespectRetryAfter,
    baseSeconds: settings.rateLimitBaseSeconds,
    maxSeconds: settings.rateLimitMaxSeconds,
    backoffMultiplier: settings.rateLimitBackoffMultiplier,
    // 全冷却口径统一为 fail-open：只有用户显式关闭才快速失败。
    // 必须在这里显式给值，不能依赖引擎内仍是 false 的默认常量。
    allowAllCoolingFallback: settings.rateLimitAllowAllCoolingFallback !== false,
  };
  // 前置过滤解释：开启一条 trace，由组合层补全真实尝试与最终结果。
  // 只有冷却策略生效时才记录，避免关闭实时冷却时产生无意义的摘要。
  const traceId = beginTrace({ comboName: context.comboName, kind: context.kind });
  rateLimitPolicy.prefilterTraceId = traceId;
  // 组合以外不会进入组合循环，这里直接收尾；组合交给 combo.js 在结束时输出。
  const finishDecision = () => {
    if (context.kind !== "combo") finishTrace(traceId, { outcome: "decided" }, null);
  };
  // 未授权过滤时跳过候选检查，保持原有顺序和零额外开销；记录仍由 enabled 驱动。
  if (!rateLimitPolicy.filter) {
    recordTrace(traceId, {
      candidateCount: candidates.length,
      availableCount: (result.models || candidates).length,
      primary: (result.primary || []).slice(0, 3),
      next: (result.models || candidates).slice(1, 3),
      deferred: (result.excluded || []).map((item) => item.model),
      filterEnabled: false,
    });
    finishDecision();
    return { ...result, rateLimitPolicy, rateLimit: null, rateLimitAllCooling: false, earliestRateLimitRetryAt: null };
  }
  // 检查长期策略处理后的完整候选，保证 fallback 列表也移除冷却模型。
  const inspection = inspectModelRateLimits(result.models || candidates, {
    ...rateLimitPolicy,
    now: context.nowMs,
  });
  // 只移除正在冷却的模型；仅被长期降权或后置的模型仍按原策略留在 primary/fallback。
  // 保存正在冷却的供应商正式 ID，primary 也按供应商过滤。
  const coolingProviders = new Set(inspection.cooling.map((record) => record.provider));
  // 账号级 429 不该升级成整供应商剔除：该供应商还有别的可用账号时，
  // 保留它的候选，让账号层去换号，而不是让整个供应商从请求里消失。
  const siblingProviders = new Set([...coolingProviders].filter((provider) => hasUsableSiblingAccount(provider, { now: context.nowMs })));
  // 真正需要整组剔除的供应商。
  const prunedProviders = new Set([...coolingProviders].filter((provider) => !siblingProviders.has(provider)));
  const baseModels = result.models || candidates;
  // 全冷却且允许兜底时保留原主候选，否则剔除真正要剔除的供应商。
  const primary = inspection.fallbackAllowed
    ? result.primary
    : (result.primary || []).filter((model) => !prunedProviders.has(normalizeRateLimitProvider(model)));
  // 实际保留的候选：全冷却兜底时原样返回；否则只保留未被整组剔除的供应商成员。
  const effectiveModels = inspection.fallbackAllowed
    ? baseModels
    : baseModels.filter((model) => !prunedProviders.has(normalizeRateLimitProvider(model)));
  // 被冷却剔除的候选：日志里直接列出“跳过了谁、多久后恢复”，
  // 这样 模型=N→M 的差值不需要读者自己对着冷却名单去减。
  const droppedModels = baseModels.filter((model) => !effectiveModels.includes(model));
  const skippedForTrace = droppedModels.map((model) => {
    // 找到覆盖该模型的冷却记录，用最近到期时间换算剩余秒数。
    const record = inspection.cooling.find((entry) => (entry.models || []).includes(model));
    const remainingMs = record ? Math.max(0, record.expiresAt - (context.nowMs || Date.now())) : 0;
    return {
      model,
      reason: record ? `冷却中，${Math.ceil(remainingMs / 1000)}s 后恢复` : "冷却中",
    };
  });
  // 写入决策阶段可解释的数据：候选数、可用数、首选/备选、冷却与降权名单。
  const tracePatch = {
    candidateCount: candidates.length,
    availableCount: effectiveModels.length,
    primary: primary.slice(0, 3),
    next: effectiveModels.filter((model) => model !== primary[0]).slice(0, 2),
    cooling: inspection.cooling.map((record) => ({
      provider: record.provider,
      models: record.models || [],
      expiresAt: record.expiresAt,
      lastStatus: record.lastStatus,
    })),
    deferred: (result.excluded || []).map((item) => item.model),
    skipped: skippedForTrace,
    allCooling: inspection.allCooling,
    fallbackAllowed: inspection.fallbackAllowed,
    filterEnabled: true,
  };
  // 没有任何冷却命中时保留长期策略的数组引用，维持原有 fail-open 和测试契约。
  if (!inspection.cooling.length) {
    recordTrace(traceId, tracePatch);
    finishDecision();
    return { ...result, rateLimitPolicy, rateLimit: inspection, rateLimitAllCooling: false, earliestRateLimitRetryAt: null };
  }
  // 返回带冷却详情的新结果，供聊天层快速失败和状态展示。
  recordTrace(traceId, tracePatch);
  finishDecision();
  // 冷却确实减少了候选时，changed/reason 必须与事实一致，不能再继承 “disabled”。
  const cooldownPruned = effectiveModels.length !== baseModels.length;
  const downgradedReason = cooldownPruned && ["disabled", "unchanged", "no_actions"].includes(result.reason);
  return {
    ...result,
    models: effectiveModels,
    primary,
    changed: result.changed === true || cooldownPruned,
    reason: downgradedReason ? "cooldown_filtered" : result.reason,
    rateLimitPolicy,
    rateLimit: inspection,
    // 只有真的没有剩余候选时才快速失败；同供应商还有可用账号时不算全冷却。
    rateLimitAllCooling: inspection.allCooling && !inspection.fallbackAllowed && effectiveModels.length === 0,
    earliestRateLimitRetryAt: inspection.earliestExpiresAt,
  };
}

// 给自动限流规则注入实时窗口：cooldownSeconds 为 0 时，按供应商最近一次限流信号算出截止时间。
// 手动填写时长（>0）的规则完全由配置决定，不在这里改写。
function withRateLimitWindows(rules = [], settings = {}) {
  // 关闭实时冷却时不注入自动窗口，手动时长仍然生效。
  if (settings.rateLimitCooldownEnabled === false) return rules;
  // 读取当前进程内的供应商冷却记录，并把别名归一化为正式供应商 ID。
  const records = new Map(listProviderRateLimits().map((record) => [normalizeRateLimitProvider(record.provider), record]));
  // 只改写自动模式的限流规则。
  return rules.map((rule) => {
    // 非限流规则和手动时长规则保持原样。
    if (!rule || rule.action !== "rateLimit" || Number(rule.cooldownSeconds) > 0) return rule;
    // 读取该供应商的实时信号；没有活跃冷却时规则暂不排除任何候选。
    const record = records.get(normalizeRateLimitProvider(rule.provider));
    if (!record?.active) return rule;
    // record.expiresAt 已由 Retry-After 或 baseSeconds × multiplier^(n-1) 算出，并夹在 maxSeconds 内。
    return {
      ...rule,
      activeRateLimitUntil: new Date(record.expiresAt).toISOString(),
      rateLimitSeconds: Math.ceil(record.cooldownMs / 1000),
      rateLimitSource: record.source,
    };
  });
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
    const comboNames = Array.isArray(settings.comboNames) ? settings.comboNames : [];
    const comboAllowed = !!context.comboName && comboNames.includes(context.comboName) && settings.applyToCombos !== false;
    // 限流冷却的默认授权与规则白名单分开：白名单为空时表示“不限制组合”，
    // 冷却对默认组合（如 autoModel）直接生效；填写白名单后按名单收窄。
    // 这样只记录不过滤的“空配置”不会再让第二次请求先撞已限流的供应商。
    const cooldownAuthorized = !!context.comboName
      && (comboNames.length === 0 || comboNames.includes(context.comboName))
      && settings.applyToCombos !== false;
    // 纯适配器调用必须受适配器开关控制。
    if (context.kind === "adapter" && settings.applyToAdapters === false) {
      return { models: candidates, primary: candidates, excluded: [], changed: false, reason: "adapter_disabled", rateLimitPolicy: { enabled: false, filter: false } };
    }
    // 自动限流规则使用实时信号窗口；手动时长规则直接用配置窗口。
    const rules = withRateLimitWindows(settings.rules || [], settings);
    // 没有活动动作且没有启用的手动规则时，长期排序透传，但仍可执行独立的限流冷却。
    const hasEnabledRules = rules.some((rule) => rule.enabled !== false);
    if (!state.snapshot.actions.length && !hasEnabledRules) {
      // 没有动作也没有规则：区分“总开关关闭”和“开着但没有可执行动作”，避免解释字段撒谎。
      const passthrough = {
        models: candidates,
        primary: candidates,
        excluded: [],
        changed: false,
        reason: settings.enabled === false ? "disabled" : "no_actions",
      };
      return applyCooldown(passthrough, candidates, context, settings, cooldownAuthorized);
    }
    // 调用纯策略函数得到长期排序结果。
    const result = applyOptimizerPolicy(candidates, {
      enabled: true,
      rules,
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
    // 叠加实时冷却后返回；命中的规则（含 observe）计入面板可见的命中证据。
    const finalResult = applyCooldown(result, candidates, context, settings, cooldownAuthorized);
    recordRuleHits(result.ruleMatches);
    return finalResult;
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
    // 规则命中证据：面板用于展示 observe 是否命中，以及每条规则最近一次命中时间。
    ruleHits: Object.values(state.ruleHits || {}),
  };
}
