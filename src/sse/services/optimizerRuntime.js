// 优化器请求侧内存快照：后台刷新数据库，聊天热路径同步读取。
import { applyOptimizerPolicy } from "open-sse/services/optimizerPolicy.js";
import { inspectModelRateLimits, listProviderRateLimits, normalizeRateLimitProvider, restoreProviderCooldown } from "open-sse/services/modelRateLimitCooldown.js";
import { OPTIMIZER_RULE_TTL } from "open-sse/config/optimizerRules.js";
import { beginTrace, finishTrace, record as recordTrace } from "open-sse/services/prefilterTrace.js";
import { getModelLockKey, MODEL_LOCK_ALL } from "open-sse/services/accountFallback.js";
import * as log from "../utils/logger.js";
import { hasUsableSiblingAccount } from "./accountSignalScope.js";

// 使用 global 防止 Next.js 开发热重载产生多份状态。
if (!global._optimizerRuntimeState) {
  global._optimizerRuntimeState = {
    snapshot: { actions: [], assessments: [], errorRules: [], traffic: {}, loadedAt: 0 },
    cooldownConfigs: {},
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
if (!Array.isArray(state.snapshot.errorRules)) state.snapshot.errorRules = [];
if (!state.cooldownConfigs || typeof state.cooldownConfigs !== "object") state.cooldownConfigs = {};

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

// 判断规则是否已到期：请求侧快照必须排除过期规则，避免重启后到期降权继续生效。
function isExpiredRule(rule, nowMs) {
  // 激活时间与创建时间（绝对时间，停机不会延长 TTL）。
  const activatedMs = Date.parse(rule?.activatedAt || rule?.createdAt || "");
  const createdMs = Date.parse(rule?.createdAt || "");
  // TTL 与 maxTtl（毫秒）。
  const ttlMs = Number(rule?.ttlMs) || 0;
  const maxTtlMs = Number(rule?.maxTtlMs) || 0;
  // 任一绝对窗口到期即视为过期。
  if (ttlMs > 0 && Number.isFinite(activatedMs) && nowMs >= activatedMs + ttlMs) return true;
  if (maxTtlMs > 0 && Number.isFinite(createdMs) && nowMs >= createdMs + maxTtlMs) return true;
  return false;
}

// 需要按规则驱动供应商冷却的动作集合，与 open-sse/services/errorRouter.js 保持一致。
const BLOCKING_RULE_ACTIONS = new Set(["cooldown", "avoid", "exclude", "excludeall", "pause"]);

// 计算规则剩余阻断时长：按 TTL 与 maxTtl 取更早到期者，最多 24 小时。
function ruleBlockRemainingMs(rule, nowMs) {
  // 规则激活时间与创建时间。
  const activatedMs = Date.parse(rule?.activatedAt || rule?.createdAt || "");
  const createdMs = Date.parse(rule?.createdAt || "");
  // TTL 缺省 24 小时。
  const ttlMs = Number(rule?.ttlMs) > 0 ? Number(rule.ttlMs) : OPTIMIZER_RULE_TTL.avoidDefaultMs;
  // 激活后的剩余时间。
  const remaining = Number.isFinite(activatedMs) ? activatedMs + ttlMs - nowMs : ttlMs;
  // maxTtl 是绝对上限。
  const maxTtlMs = Number(rule?.maxTtlMs) > 0 ? Number(rule.maxTtlMs) : ttlMs;
  const remainingByMax = Number.isFinite(createdMs) ? createdMs + maxTtlMs - nowMs : remaining;
  // 与错误路由保持一致：至少 0，最多 24 小时。
  return Math.min(OPTIMIZER_RULE_TTL.avoidDefaultMs, Math.max(0, Math.min(remaining, remainingByMax)));
}

// 进程重启后把仍在生效的 cooldown/avoid/exclude 规则重建进内存冷却表。
// 内存表在重启后为空，不重建会导致首个请求跳过规则、直接打向已被阻断的供应商。
function restoreBlockingRuleCooldowns(rules, nowMs) {
  for (const rule of rules || []) {
    // 只恢复会阻断请求的动作。
    if (!BLOCKING_RULE_ACTIONS.has(String(rule?.action || "").toLowerCase())) continue;
    // 剩余时长必须为正。
    const remaining = ruleBlockRemainingMs(rule, nowMs);
    if (remaining <= 0) continue;
    // 写入供应商级冷却；已有更晚窗口时只延长。
    restoreProviderCooldown(rule.provider, {
      expiresAt: nowMs + remaining,
      category: rule.category,
      source: "rule_restore",
      ruleId: rule.ruleId || rule.id || null,
      now: nowMs,
    });
  }
}

// 刷新动作和评估快照；失败时保留上一份可用数据。
export async function refreshOptimizerRuntime(options = {}) {
  // 已有刷新任务时复用同一个 Promise，避免并发查询。
  if (state.refreshPromise && !options.force) return state.refreshPromise;
  // 动态导入数据库与规则模块，避免纯策略测试初始化 SQLite。
  state.refreshPromise = Promise.all([
    import("@/lib/db/index.js"),
    import("@/lib/db/repos/settingsRepo.js"),
    import("@/lib/optimizer/ruleRepository.js"),
    import("@/lib/optimizer/cooldownPolicy.js"),
  ]).then(async ([db, settingsRepo, ruleRepo, cooldownPolicy]) => {
    // 读取设置。
    const settings = options.settings || (await settingsRepo.getSettings()).autoOptimizer;
    // 活动动作由手动“立即分析”显式产生，和 AI 总开关无关：
    // 总开关只控制后台定时分析和新的自动动作，不能隐藏或禁用用户已经应用的临时策略。
    const actions = await db.listActiveOptimizerActions();
    // 读取每个模型最新能力评估。
    const assessments = await db.getLatestOptimizerAssessments();
    // 读取活跃错误规则与冷却参数覆盖（失败时回退空集合，不阻塞运行时刷新）。
    // 过期规则即使尚未被调度归档，也不得进入请求路径。
    const nowMs = Date.now();
    const errorRules = (await ruleRepo.listActiveErrorRules().catch(() => [])).filter((rule) => !isExpiredRule(rule, nowMs));
    const cooldownConfigs = await cooldownPolicy.listCooldownConfigs().catch(() => ({}));
    // 保存设置和快照。
    state.settings = settings;
    state.cooldownConfigs = cooldownConfigs || {};
    state.snapshot = { actions, assessments, errorRules: Array.isArray(errorRules) ? errorRules : [], traffic: {}, loadedAt: Date.now() };
    // 启动/刷新时按剩余 TTL 重建规则驱动的供应商冷却，保证重启后首个请求也遵守规则。
    restoreBlockingRuleCooldowns(state.snapshot.errorRules, nowMs);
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

// 账号锁原因文案：只用于摘要标注，不参与任何判定。
const ACCOUNT_LOCK_REASONS = {
  429: "繁忙",
  403: "余额不足",
  401: "待授权",
};

// 把候选模型拆成「供应商 + 裸模型名」：账号锁以 modelLock_<裸模型名> 落库。
function splitCandidateModel(model) {
  if (typeof model !== "string" || !model.trim()) return null;
  const provider = normalizeRateLimitProvider(model);
  if (!provider) return null;
  const compact = model.trim().replace(/\s+/g, "");
  const bare = compact.startsWith(`${provider}/`) ? compact.slice(provider.length + 1) : compact;
  return bare ? { provider, model: bare } : null;
}

// 读取账号对某个模型的锁到期时间。
// 口径与 accountFallback.getModelLockUntil 一致（模型锁与账号级 __all 锁取最晚），
// 但用调用方注入的 now 判断，避免只读聚合在回放/测试时被真实时钟干扰。
function readModelLockUntil(connection, model, nowMs) {
  // 记录仍然有效的锁里最晚的到期时间。
  let until = 0;
  // 模型锁与账号级锁都可能生效，取较晚者。
  for (const key of [getModelLockKey(model), MODEL_LOCK_ALL]) {
    const expiry = connection?.[key];
    if (!expiry) continue;
    const time = new Date(expiry).getTime();
    if (Number.isFinite(time) && time > nowMs) until = Math.max(until, time);
  }
  // 无有效锁时返回 null，与引擎侧语义保持一致。
  return until ? new Date(until).toISOString() : null;
}

/**
 * 只读：按供应商聚合账号锁状态，供前置过滤摘要标注「哪些供应商的账号全被锁」。
 * 只读取 auth.js 已写入的 modelLock_<model> / lastError / errorCode，不写库、
 * 不改排序、不参与候选过滤；读取失败一律返回空数组。
 * @param {string[]} models 本次候选（provider/model 形式）
 * @param {{ connections?: object[], now?: number }} [options] 测试可注入账号列表
 * @returns {Promise<Array<{ provider: string, locked: number, total: number, earliestRecoveryAt: number|null, lastStatus: number|null }>>}
 */
export async function readAccountLocks(models = [], options = {}) {
  const byProvider = new Map();
  for (const model of Array.isArray(models) ? models : []) {
    const parsed = splitCandidateModel(model);
    if (!parsed) continue;
    if (!byProvider.has(parsed.provider)) byProvider.set(parsed.provider, new Set());
    byProvider.get(parsed.provider).add(parsed.model);
  }
  if (!byProvider.size) return [];
  let connections = options.connections;
  if (!Array.isArray(connections)) {
    try {
      const { getProviderConnections } = await import("@/lib/localDb");
      connections = await getProviderConnections();
    } catch {
      // 读不到账号表时保持静默：标注是只读增强，不能影响请求。
      return [];
    }
  }
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const entries = [];
  for (const [provider, providerModels] of byProvider) {
    // 只统计仍然启用的账号；停用账号不参与「是否全锁」的判断。
    const accounts = connections.filter(
      (conn) => conn && conn.isActive !== false && normalizeRateLimitProvider(conn.provider) === provider,
    );
    if (!accounts.length) continue;
    // 账号要对本次请求涉及的所有候选模型都处于锁定期，才算不可用。
    const locked = accounts.filter((conn) => [...providerModels].every((model) => readModelLockUntil(conn, model, now)));
    if (locked.length !== accounts.length) continue;
    // 最早恢复时间：每个账号最快能解开哪个候选模型的锁。
    let earliest = Infinity;
    for (const conn of locked) {
      for (const model of providerModels) {
        const until = readModelLockUntil(conn, model, now);
        const ms = until ? new Date(until).getTime() : NaN;
        if (Number.isFinite(ms)) earliest = Math.min(earliest, ms);
      }
    }
    // 最近一次错误：取 lastErrorAt 最新的账号，用它的 HTTP 状态区分 403/429。
    const latest = locked
      .filter((conn) => conn.lastErrorAt)
      .sort((a, b) => new Date(b.lastErrorAt).getTime() - new Date(a.lastErrorAt).getTime())[0] || locked[0];
    const status = Number(latest?.errorCode);
    entries.push({
      provider,
      locked: locked.length,
      total: accounts.length,
      earliestRecoveryAt: Number.isFinite(earliest) && earliest > now ? earliest : null,
      lastStatus: Number.isFinite(status) ? status : null,
    });
  }
  return entries;
}

/**
 * 把账号锁条目格式化成摘要里的一段只读文案；没有全锁供应商时返回空串，
 * 调用方据此保持原有日志行不变。
 */
export function formatAccountLockSegment(entries = [], nowMs) {
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const parts = (Array.isArray(entries) ? entries : [])
    .filter((entry) => entry && entry.provider && Number(entry.total) > 0)
    .map((entry) => {
      const status = Number(entry.lastStatus);
      const reason = ACCOUNT_LOCK_REASONS[status] || (Number.isFinite(status) ? `错误 ${status}` : "锁定中");
      const remaining = entry.earliestRecoveryAt ? Math.max(1, Math.ceil((entry.earliestRecoveryAt - now) / 1000)) : null;
      const tail = remaining ? `${remaining}s 后恢复` : "恢复时间未知";
      return `${entry.provider}（${entry.locked}/${entry.total}，${reason}，${tail}）`;
    });
  return parts.length ? `账号锁：${parts.join("、")}` : "";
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
  // 账号锁只读标注：与“冷却已剔除”区分开——这里只说明哪些供应商的账号全被锁，
  // 候选数量与跳过逻辑都不变；没有全锁供应商时不输出任何内容。
  if (context.kind === "combo") {
    const lockSegment = formatAccountLockSegment(context.accountLocks, context.nowMs);
    if (lockSegment) log.info("PREFILTER", `req=${traceId} ${lockSegment}`);
  }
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

// 构造请求路径规则引擎运行时：规则快照 + 冷却覆盖 + 异步结果回调（失败 fail-open）。
function buildRuleEngineRuntime(settings, context) {
  // 总开关关闭或内部请求不启用规则路由。
  if (!settings || settings.enabled === false || context.internal) return null;
  // 适配器关闭优化时同样不启用。
  if (context.kind === "adapter" && settings.applyToAdapters === false) return null;
  // 组合关闭优化时不启用。
  if (context.kind === "combo" && context.comboName && settings.applyToCombos === false) return null;
  // 返回运行时对象（回调异步处理持久化/日志，不阻塞请求）。
  return {
    enabled: true,
    rules: Array.isArray(state.snapshot.errorRules) ? state.snapshot.errorRules : [],
    cooldownConfigs: state.cooldownConfigs || {},
    onResult: (payload) => {
      // 动态导入宿主规则引擎处理器，避免热路径静态依赖。
      import("@/lib/optimizer/ruleEngine.js")
        .then((mod) => mod.handleRuleEngineOutcome(payload))
        .catch(() => null);
    },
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
    // 构建规则引擎运行时（供 combo.js 错误路由使用）。
    const ruleEngine = buildRuleEngineRuntime(settings, context);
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
      return { ...applyCooldown(passthrough, candidates, context, settings, cooldownAuthorized), ruleEngine };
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
    return { ...finalResult, ruleEngine };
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
