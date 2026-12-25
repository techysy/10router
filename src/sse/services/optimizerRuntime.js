// 优化器请求侧内存快照：后台刷新数据库，聊天热路径同步读取。
import { applyOptimizerPolicy } from "open-sse/services/optimizerPolicy.js";
import { getProviderCooldownExpiresAt, inspectModelRateLimits, listProviderRateLimits, normalizeRateLimitProvider, recordRuleCooldown, restoreModelCooldown, restoreProviderCooldown } from "open-sse/services/modelRateLimitCooldown.js";
import { ACCOUNT_SCOPED_ERROR_CATEGORIES } from "open-sse/config/optimizerRules.js";
import { beginTrace, finishTrace, record as recordTrace } from "open-sse/services/prefilterTrace.js";
import { getModelLockKey, MODEL_LOCK_ALL } from "open-sse/services/accountFallback.js";
import { persistCooldownSnapshot, warmCooldownsFromStore } from "@/sse/services/cooldownPersistence.js";
import * as log from "../utils/logger.js";
import { hasUsableSiblingAccount } from "./accountSignalScope.js";
import { rankCandidatesByL2 } from "@/lib/optimizer/l2Ranking.js";
// 限流预测：复用已归一化的窗口与现有冷却账本，只做前置保护。
import { evaluateRateLimitPrediction, getRateLimitPredictionStats, markPredictionCooldown } from "@/lib/optimizer/rateLimitPrediction.js";
import { getRateLimitWindowSnapshot, getRateLimitWindowStoreStatus } from "@/lib/optimizer/rateLimitWindowStore.js";
// 繁忙度慢变量：记录限流/冷却信号并在成员成功时衰减。
import { recordModelBusy, recordModelSuccess } from "@/lib/optimizer/modelBusyness.js";
// 短窗近期劣化信号（影子模式）：只计算「如果启用会改谁先发」，不改变实际排序。
import { shadowDegradationTieBreak } from "@/lib/optimizer/recentDegradationSignals.js";
// 额度节奏信号（影子模式）：模型级额度窗口解析，同档近分 tie-break 参考。
import { shadowQuotaPaceTieBreak } from "@/lib/optimizer/quotaPaceSignals.js";
// 会话级软粘性：同档近分时沿用本会话上次成功的成员（冷却/额度耗尽自然打破）。
import { applySessionSoftSticky, recordSessionStickySuccess } from "@/lib/optimizer/sessionSoftSticky.js";
// 已移除供应商（teleagent/teleai）的残留成员不能成为路由候选。
import { isRemovedProviderModel } from "@/lib/removedProviders.js";
// 判定供应商是否 noAuth 免凭据，供能力兜底池的凭据过滤使用。
import { AI_PROVIDERS } from "@/shared/constants/providers.js";
// 速率余量窗口：只读 peek 用于前置排除，组合层再用 tryAcquire/release 做真实准入。
import * as rateHeadroom from "@/sse/services/rateHeadroom.js";
// 限制画像解析：读取设置里的 limitProfiles，未配置即不设上限。
import { resolveLimitsForModel } from "@/lib/optimizer/limitProfileStore.js";
// SWRR 同档位内平滑分配：按速率余量 + 额度余量在 L2 档位内加权挑选，不越过档位边界。
import { applySwrr as applySwrrWeights } from "@/lib/optimizer/swrrWeights.js";

// 规则引擎模块预加载：高频错误下复用同一个 Promise，避免每次 onResult 都创建新 Promise。
let ruleEngineModulePromise = null;

function loadRuleEngineModule() {
  // 首次调用才发起动态 import，后续复用。
  if (!ruleEngineModulePromise) {
    ruleEngineModulePromise = import("@/lib/optimizer/ruleEngine.js").catch((error) => {
      // 加载失败时清空，允许后续请求重试。
      ruleEngineModulePromise = null;
      throw error;
    });
  }
  return ruleEngineModulePromise;
}

// 仅供测试验证预加载 Promise 复用，业务代码不要调用。
export function _getRuleEngineModulePromise() {
  return loadRuleEngineModule();
}

// 使用 global 防止 Next.js 开发热重载产生多份状态。
if (!global._optimizerRuntimeState) {
  global._optimizerRuntimeState = {
    snapshot: { actions: [], assessments: [], errorRules: [], traffic: {}, loadedAt: 0 },
    cooldownConfigs: {},
    // 规则查询成功并完成一次恢复后置 true；查询失败必须保持 false。
    startupRestoreDone: false,
    refreshPromise: null,
    lastError: null,
    settings: null,
    // 规则命中统计：只记录 ID、次数、最近时间和命中模型，供面板展示“观察”是否有用。
    ruleHits: {},
    // L2 健康因子缓存：键为 provider|modelPart，60 秒 TTL 异步刷新。
    l2HealthCache: new Map(),
    l2HealthCacheAt: 0,
    l2HealthRefreshing: false,
  };
}

// 获取全局运行时状态。
const state = global._optimizerRuntimeState;
// 兼容热重载后缺少新字段的旧全局状态。
if (!state.ruleHits) state.ruleHits = {};
if (!Array.isArray(state.snapshot.errorRules)) state.snapshot.errorRules = [];
if (!state.cooldownConfigs || typeof state.cooldownConfigs !== "object") state.cooldownConfigs = {};
if (typeof state.startupRestoreDone !== "boolean") state.startupRestoreDone = false;
// 请求期冷却（transport/channel_risk/no_credentials/quota）的跨重启预热只做一次。
let cooldownWarmStarted = false;
if (!(state.l2HealthCache instanceof Map)) state.l2HealthCache = new Map();
if (!Number.isFinite(state.l2HealthCacheAt)) state.l2HealthCacheAt = 0;

// 异步刷新 L2 健康因子缓存；不阻塞请求，失败时保留旧缓存并退避 60 秒。
function maybeRefreshL2Health() {
  // 60 秒内已刷新或正在刷新时跳过。
  if (state.l2HealthRefreshing || Date.now() - (state.l2HealthCacheAt || 0) < 60_000) return;
  // 标记刷新中，避免并发重复查询。
  state.l2HealthRefreshing = true;
  // 动态导入用量看板，避免纯策略测试初始化数据库。
  import("@/lib/usageDb.js")
    .then((mod) => mod.getUsageDashboard({ minRequests: 10 }))
    .then((dash) => {
      // 构造新的健康因子映射。
      const next = new Map();
      // 逐个模型记录写入 provider|modelPart 键。
      for (const row of dash?.models || []) {
        // 规范化供应商并取模型段。
        const provider = normalizeRateLimitProvider(row?.provider || "");
        // 提取模型段。
        const part = typeof row?.model === "string" ? row.model.split("/").pop() : "";
        // 键完整才写入。
        if (!provider || !part) continue;
        // 保存健康分与成功率。
        next.set(`${provider}|${part}`, { health: row.score, successRate: row.successRate });
      }
      // 替换缓存。
      state.l2HealthCache = next;
      // 记录刷新时间。
      state.l2HealthCacheAt = Date.now();
    })
    .catch(() => {
      // 读取失败同样记录刷新时间，60 秒后再试。
      state.l2HealthCacheAt = Date.now();
    })
    .finally(() => {
      // 释放刷新标记。
      state.l2HealthRefreshing = false;
    });
}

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

// 作用域缺失类告警按规则去重：同一规则只报一次，补上作用域后清除告警状态。
function warnCooldownScopeOnce(rule, code, message) {
  // 惰性初始化，兼容已有全局状态（热重载后可能没有该集合）。
  if (!(state.cooldownScopeWarned instanceof Set)) state.cooldownScopeWarned = new Set();
  const ruleKey = rule?.ruleId || rule?.id || `${rule?.provider || "unknown"}|${rule?.category || "unknown"}`;
  const token = `${code}:${ruleKey}`;
  // 同一规则同一告警只输出一次。
  if (state.cooldownScopeWarned.has(token)) return;
  state.cooldownScopeWarned.add(token);
  log.warn(code, message);
}

// 作用域恢复成功后清除该规则的告警状态，后续再次缺失时可重新告警。
function clearCooldownScopeWarnings(rule) {
  if (!(state.cooldownScopeWarned instanceof Set)) return;
  const ruleKey = rule?.ruleId || rule?.id || `${rule?.provider || "unknown"}|${rule?.category || "unknown"}`;
  state.cooldownScopeWarned.delete(`COOLDOWN_SCOPE_UNKNOWN:${ruleKey}`);
  state.cooldownScopeWarned.delete(`COOLDOWN_MODEL_MISSING:${ruleKey}`);
}

// 进程重启后把仍在生效的 cooldown/avoid/exclude 规则重建进内存冷却表。
// 只使用规则最近一次实际冷却的 cooldownUntil；规则 TTL 是生命周期窗口，不是冷却时长。
// 历史规则没有 cooldownUntil 时跳过，不用 TTL 兜底，避免把 30s 限流放大成 15 分钟。
function restoreBlockingRuleCooldowns(rules, nowMs) {
  for (const rule of rules || []) {
    // 缺少供应商的规则无法定位冷却键。
    if (!rule?.provider) continue;
    // 只恢复会阻断请求的动作。
    if (!BLOCKING_RULE_ACTIONS.has(String(rule?.action || "").toLowerCase())) continue;
    // 读取规则记录的冷却截止时间；缺失或非法时跳过。
    const until = Date.parse(rule?.cooldownUntil || "");
    if (!Number.isFinite(until) || until <= nowMs) continue;
    // 读取规则最近一次实际冷却的作用域；缺失时无法判断是否模型级，跳过并记录日志。
    const scope = String(rule?.cooldownScope || "").toLowerCase();
    if (scope !== "provider" && scope !== "model") {
      warnCooldownScopeOnce(rule, "COOLDOWN_SCOPE_UNKNOWN", `provider=${rule.provider} ruleId=${rule.ruleId || rule.id || "unknown"}`);
      continue;
    }
    // 作用域已补齐：清除该规则之前的缺失告警，后续再缺失可重新告警。
    clearCooldownScopeWarnings(rule);
    // 模型级规则只写模型级冷却表，绝不升级为供应商级整组剔除。
    if (scope === "model") {
      // 缺少目标模型时无法重建 modelUntil 键，跳过而不是退回供应商级。
      if (!rule.cooldownModel) {
        warnCooldownScopeOnce(rule, "COOLDOWN_MODEL_MISSING", `provider=${rule.provider} ruleId=${rule.ruleId || rule.id || "unknown"}`);
        continue;
      }
      restoreModelCooldown(rule.cooldownModel, {
        provider: rule.provider,
        expiresAt: until,
        category: rule.category,
        ruleId: rule.ruleId || rule.id || null,
        now: nowMs,
      });
      continue;
    }
    // 幂等增量恢复：只有规则截止时间晚于当前冷却表时才写，避免重复刷新延后窗口。
    if (until <= getProviderCooldownExpiresAt(rule.provider)) continue;
    // 写入供应商级冷却；已有更晚窗口时只延长。
    restoreProviderCooldown(rule.provider, {
      expiresAt: until,
      category: rule.category,
      // 规则阻断默认按供应商整体处理；账号级类别才允许保留兄弟账号。
      scopeKind: ACCOUNT_SCOPED_COOLDOWN_CATEGORIES.has(String(rule.category || "").toLowerCase()) ? "account" : "provider",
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
    // 规则查询失败时保留旧快照，不能用空数组覆盖（fail-open）；
    // 只有查询成功且确实没有规则时才真正清空。
    let errorRules = Array.isArray(state.snapshot.errorRules) ? state.snapshot.errorRules : [];
    // 只有查询成功才允许恢复冷却；失败时 startupRestoreDone 保持 false，下一次刷新重试。
    let rulesLoaded = false;
    try {
      errorRules = await ruleRepo.listActiveErrorRules();
      rulesLoaded = true;
    } catch {
      // 保留旧规则，等待下一次刷新重试。
    }
    const activeErrorRules = errorRules.filter((rule) => !isExpiredRule(rule, nowMs));
    const cooldownConfigs = await cooldownPolicy.listCooldownConfigs().catch(() => ({}));
    // 保存设置和快照。
    state.settings = settings;
    // 设置更新后同步限制画像到速率窗口解析器。
    syncRateHeadroomProfiles(settings);
    state.cooldownConfigs = cooldownConfigs || {};
    state.snapshot = { actions, assessments, errorRules: Array.isArray(activeErrorRules) ? activeErrorRules : [], traffic: {}, loadedAt: Date.now() };
    // 每次成功读取规则后做幂等增量恢复：只补写比当前冷却表更晚的规则截止时间，
    // 连续刷新不会延长窗口；运行中新增的 cooldownUntil 也能在下次刷新恢复。
    if (rulesLoaded) {
      state.startupRestoreDone = true;
      restoreBlockingRuleCooldowns(state.snapshot.errorRules, nowMs);
      // 进程重启后的请求期冷却预热：规则表只覆盖规则写入的窗口，transport/channel_risk/
      // no_credentials/quota 是请求期写入的，必须从 KV 快照补恢复一次（每个进程只做一次）。
      if (!cooldownWarmStarted) {
        cooldownWarmStarted = true;
        await warmCooldownsFromStore();
      }
      // 把当前冷却表写回快照：引擎侧（组合/规则/首字节）的写入都能在下一次刷新时落盘。
      void persistCooldownSnapshot();
    }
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

// 同步限制画像到速率窗口解析器：画像来自设置里的 limitProfiles，未配置即无限制。
function syncRateHeadroomProfiles(settings) {
  // 重建解析闭包，确保设置更新后立即生效。
  rateHeadroom.configure({
    resolveLimits: (model) => resolveLimitsForModel(model, settings?.limitProfiles),
  });
}

// 同步更新设置，供 API 保存后立即生效。
export function setOptimizerRuntimeSettings(settings) {
  // 保存最新设置。
  state.settings = settings || null;
  // 同步限制画像，避免使用旧设置。
  syncRateHeadroomProfiles(state.settings);
}

// 合并请求前策略规则：settings.rules 是面板维护的手动规则，
// optimizerActions 里的用户 exclude/excludeAll 规则同样必须在请求前生效，
// 否则用户排除的供应商每个请求仍会被先尝试一次。
// excludeAll 永久移出 models/primary；exclude 只移出首选、保留 fallback。
export function mergeUserPolicyRules(settingsRules = [], errorRules = []) {
  // 基础规则保持原顺序。
  const base = Array.isArray(settingsRules) ? settingsRules : [];
  // 只接纳用户命名空间、启用中的排除类规则；avoid/cooldown 仍由错误路径匹配。
  const userRules = (Array.isArray(errorRules) ? errorRules : [])
    .filter((rule) => rule
      && rule.namespace === "user"
      && (rule.action === "exclude" || rule.action === "excludeAll")
      && rule.enabled !== false
      && rule.provider)
    .map((rule) => ({
      id: rule.id,
      name: rule.ruleKey || rule.id,
      provider: rule.provider,
      action: rule.action,
      category: rule.category || "manual_exclude",
      enabled: true,
      source: "user_rule",
    }));
  // 与 settings.rules 去重，避免同一 provider/action 在排序里命中两次。
  const existingRuleKeys = new Set(base.map((rule) => `${rule?.provider}|${rule?.action}`));
  return [...base, ...userRules.filter((rule) => !existingRuleKeys.has(`${rule.provider}|${rule.action}`))];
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

// 供应商级冷却里，只有账号级信号允许保留兄弟账号候选：这些错误换账号可能恢复。
// transport/server_error/model_missing 等代表供应商整体故障，换账号无效，必须整组剔除。
const ACCOUNT_SCOPED_COOLDOWN_CATEGORIES = new Set(ACCOUNT_SCOPED_ERROR_CATEGORIES);

// 判断一条供应商级冷却是否属于账号级信号；显式 scopeKind 优先，类别仅作旧记录兜底。
function isAccountScopedCooldown(record) {
  // 显式作用域来源优先：写入方决定换账号是否有用。
  const scopeKind = String(record?.lastScopeKind || "").toLowerCase();
  // “该供应商没有任何可用凭据”（404 no credentials）是配置态事实，兄弟账号也救不了，
  // 必须整组剔除；否则候选阶段仍会把它选成首选，每个请求空跑一次 404。
  const category = String(record?.lastCategory || "").toLowerCase();
  if (category === "no_credentials" && Number(record?.lastStatus) === 404) return false;
  if (scopeKind === "account") return true;
  if (scopeKind === "provider") return false;
  // 旧记录没有 scopeKind 时回退类别；裸 429 无类别按账号级处理。
  return !category || ACCOUNT_SCOPED_COOLDOWN_CATEGORIES.has(category);
}

// 限流预测前置保护：把预测命中的候选整体后置（软降权，不剔除），
// 可选复用现有供应商冷却账本写一条模型级短冷却。
// 不改 busyness 在 L2 中的边界，也不新建冷却账本。
function applyRateLimitPrediction(models, primary, settings, context) {
  // 未配置或关闭时不改变任何顺序。
  const policy = settings?.rateLimitPrediction;
  if (!policy || policy.enabled === false) return null;
  // 当前时间由调用方注入，测试可复现。
  const nowMs = Number.isFinite(context.nowMs) ? context.nowMs : Date.now();
  // 只读快照，预测本身不写窗口。
  const evaluation = evaluateRateLimitPrediction(models, {
    policy,
    windows: getRateLimitWindowSnapshot(),
    nowMs,
  });
  // 可选短冷却：只写模型级窗口，避免把整个供应商剔除。
  for (const item of evaluation.cooldowns) {
    try {
      recordRuleCooldown(item.model, {
        cooldownMs: item.cooldownMs,
        scope: "model",
        model: item.model,
        status: 0,
        category: "predicted_rate_limit",
        source: "rate_limit_prediction",
        scopeKind: "account",
        now: nowMs,
      });
      markPredictionCooldown({ model: item.model, exhausted: item.reason === "exhausted", now: nowMs });
    } catch {
      // 预测写冷却失败不能影响请求。
    }
  }
  // 记录待验证的软降权由 evaluateRateLimitPrediction 内部完成，这里不再重复登记。
  // primary 按整体顺序重排，保持成员集合不变。
  const order = new Map(evaluation.models.map((model, index) => [model, index]));
  const nextPrimary = [...primary].sort((left, right) => (order.get(left) ?? Number.MAX_SAFE_INTEGER) - (order.get(right) ?? Number.MAX_SAFE_INTEGER));
  return {
    models: evaluation.models,
    primary: nextPrimary,
    deferred: evaluation.deferred,
    cooldowns: evaluation.cooldowns,
    changed: evaluation.changed,
  };
}

// 构造本次请求生效的冷却策略。
// 记录与过滤解耦：enabled 只受实时冷却开关控制（决定 429 是否落库），filter 才决定是否剔除候选。
function resolveRateLimitPolicy(settings, context, comboAllowed) {
  // 组合需要明确授权，适配器使用独立开关；其他调用不启用候选过滤。
  const authorized = context.kind === "combo"
    ? comboAllowed
    : context.kind === "adapter" && settings.applyToAdapters !== false;
  // 实时冷却总开关：关闭时既不记录也不过滤。
  const enabled = settings.rateLimitCooldownEnabled !== false;
  // 优化器总开关：关闭时只记录不裁剪，
  // 否则“默认关闭”的模块仍会减少候选，却对外声称 disabled。
  const moduleEnabled = settings.enabled !== false;
  return {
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
    // 模型级冷却总开关：默认开启，可由 settings 显式关闭。
    modelScopeEnabled: settings.modelScopeCooldownEnabled !== false,
  };
}

// 冷却检查结果分类：整组剔除的供应商与模型级冷却命中的模型。
function classifyCooldownSets(inspection, context) {
  // provider 级冷却整组剔除；model 级冷却只剔除被点名的模型。
  const providerCooling = inspection.cooling.filter((record) => record.scope !== "model");
  // 收集模型级冷却命中的具体模型 ID。
  const modelCoolingModels = new Set(inspection.cooling
    .filter((record) => record.scope === "model")
    .flatMap((record) => record.models || []));
  // 保存正在 provider 级冷却的供应商正式 ID，primary 也按供应商过滤。
  const coolingProviders = new Set(providerCooling.map((record) => record.provider));
  // 每个供应商只保留一条冷却记录，用于判断本次冷却的来源类别。
  const coolingByProvider = new Map(providerCooling.map((record) => [record.provider, record]));
  // 作用域不一致告警：provider 级冷却却带账号级类别，说明写入方漏传 scopeKind。
  // 判据必须是 lastScopeKind（account/provider）；lastScope 表示 provider/model，语义不同。
  for (const [provider, record] of coolingByProvider) {
    const category = String(record?.lastCategory || "").toLowerCase();
    if (record?.lastScopeKind === "provider" && ACCOUNT_SCOPED_COOLDOWN_CATEGORIES.has(category)) {
      log.warn("COOLDOWN_SCOPE_MISMATCH", `provider=${provider} category=${category} scopeKind=${record.lastScopeKind || "missing"}`);
    }
  }
  // 账号级 429/额度/停用不该升级成整供应商剔除：该供应商还有别的可用账号时，
  // 保留它的候选，让账号层去换号，而不是让整个供应商从请求里消失。
  // 传输/服务器错误换账号无效，即使有兄弟账号也整组剔除，避免 502 供应商被持续打。
  const siblingProviders = new Set([...coolingProviders].filter((provider) => isAccountScopedCooldown(coolingByProvider.get(provider))
    && hasUsableSiblingAccount(provider, { now: context.nowMs })));
  // 真正需要整组剔除的供应商。
  const prunedProviders = new Set([...coolingProviders].filter((provider) => !siblingProviders.has(provider)));
  return { modelCoolingModels, prunedProviders };
}

// 收集额度耗尽的供应商集合（规范化 ID）。
function collectQuotaExhaustedProviders(quotaSignals) {
  // 额度耗尽的供应商集合。
  const quotaExhaustedProviders = new Set();
  // 无额度信号时直接返回空集合。
  if (!quotaSignals) return quotaExhaustedProviders;
  // 统一转成可遍历条目。
  const entries = quotaSignals instanceof Map ? quotaSignals.entries() : Object.entries(quotaSignals);
  // 遍历每个供应商信号。
  for (const [provider, signal] of entries) {
    // 标记额度耗尽的供应商（规范化 ID）。
    if (signal?.quotaExhausted) quotaExhaustedProviders.add(normalizeRateLimitProvider(provider));
  }
  return quotaExhaustedProviders;
}

// L0 额度耗尽过滤：剔除额度耗尽供应商的模型；候选被清空时回落到冷却过滤后的顺序。
function applyQuotaExhaustionFilter(coolingFilteredModels, primaryBeforeQuota, quotaExhaustedProviders) {
  // 额度耗尽的模型列表（供日志解释）。
  const quotaExhaustedModels = coolingFilteredModels.filter((model) => quotaExhaustedProviders.has(normalizeRateLimitProvider(model)));
  // 初步应用额度耗尽 L0 过滤。
  let effectiveModels = quotaExhaustedModels.length
    ? coolingFilteredModels.filter((model) => !quotaExhaustedProviders.has(normalizeRateLimitProvider(model)))
    : coolingFilteredModels;
  // 目标首选集合同步剔除额度耗尽模型。
  let primary = quotaExhaustedModels.length
    ? primaryBeforeQuota.filter((model) => !quotaExhaustedProviders.has(normalizeRateLimitProvider(model)))
    : primaryBeforeQuota;
  // 兜底不空转：仅因额度耗尽被清空时回落到冷却过滤后的顺序，避免返回空列表。
  const quotaFallback = quotaExhaustedModels.length > 0 && effectiveModels.length === 0 && coolingFilteredModels.length > 0;
  // 触发兜底时恢复冷却过滤后的候选与首选。
  if (quotaFallback) {
    // 候选回落到原顺序。
    effectiveModels = coolingFilteredModels;
    // 首选同样回落。
    primary = primaryBeforeQuota;
  }
  return { effectiveModels, primary, quotaExhaustedModels, quotaFallback };
}

// 速率余量前置排除：只读 peek 不消耗名额；排除非全部候选时真正剔除，全部排除时 fail-open 保留原候选。
function applyHeadroomExclusion(effectiveModels, primary, nowMs) {
  // 记录每个被排除模型的原因，供 trace 使用。
  const headroomReasons = new Map();
  // 找出被速率余量排除的模型。
  const headroomExcluded = effectiveModels.filter((model) => {
    // 只读检查当前余量。
    const peeked = rateHeadroom.peek(model, nowMs);
    // 可用时不记录。
    if (peeked.ok) return false;
    // 记录瓶颈明细。
    headroomReasons.set(model, peeked);
    // 标记为排除。
    return true;
  });
  // 全部被排除时保留原候选并通知组合层跳过准入拦截。
  const headroomFallback = headroomExcluded.length > 0 && headroomExcluded.length === effectiveModels.length;
  // 过滤后的候选与首选，默认保持不变。
  let nextModels = effectiveModels;
  let nextPrimary = primary;
  // 仅部分被排除时才真正剔除。
  if (headroomExcluded.length > 0 && !headroomFallback) {
    // 收集被排除模型集合。
    const headroomExcludedSet = new Set(headroomExcluded);
    // 同步过滤候选。
    nextModels = effectiveModels.filter((model) => !headroomExcludedSet.has(model));
    // 同步过滤首选集合。
    nextPrimary = primary.filter((model) => !headroomExcludedSet.has(model));
  }
  return { effectiveModels: nextModels, primary: nextPrimary, headroomReasons, headroomFallback };
}

// L2 排序 + SWRR 同档位内重排；候选为空时保持原顺序。
// 全冷却兜底（所有候选都冷却、按 allowAllCoolingFallback 恢复全量）时同样执行 L2：
// 兜底决定的是「能不能试」，不决定「先试谁」——全冷却时首个候选仍是真实发出的请求，
// 跳过 L2 会把恢复顺序直接退化成原始/轮转顺序（日志里 l2.before/after 为空）。
function rankWithL2AndSwrr(effectiveModels, primary, settings, context, quotaSignals) {
  // L2 排序（2a 保守三因子 / 2b 追加额度两项）：在冷却剔除与 L0 额度过滤之后、返回之前排序可用候选。
  let rankedModels = effectiveModels;
  // 首选顺序同步按 L2 排名重排。
  let rankedPrimary = primary;
  // 记录 L2 评分明细，供 trace 与日志解释。
  let l2Diagnostics = [];
  // 记录 L2 前的候选快照，供离线对比有/无繁忙度。
  let l2Before = [];
  // L2 是否真的改变了顺序（用于决定是否输出解释日志）。
  let l2OrderChanged = false;
  // 候选为空时无需排序；全冷却兜底时仍排序（fallbackAllowed 只影响候选集合，不影响排序）。
  if (settings.l2RankingEnabled !== false && effectiveModels.length > 0) {
    // 触发健康缓存异步刷新（不阻塞本次排序）。
    maybeRefreshL2Health();
    // 执行加权排序。
    const l2 = rankCandidatesByL2(effectiveModels, {
      settings,
      nowMs: context.nowMs,
      assessments: state.snapshot.assessments,
      healthByKey: state.l2HealthCache,
      records: listProviderRateLimits({ now: context.nowMs, includeSuccessOnly: true }),
      quotaSignals,
    });
    // 记录 L2 是否改变顺序。
    l2OrderChanged = l2.changed === true;
    // 有顺序变化时使用排序后的候选。
    if (l2OrderChanged) rankedModels = l2.models;
    // 按排序结果映射首选顺序，保持首选集合成员不变。
    const orderIndex = new Map(l2.models.map((model, index) => [model, index]));
    // 对首选数组按名次排序。
    rankedPrimary = [...primary].sort((left, right) => (orderIndex.get(left) ?? Number.MAX_SAFE_INTEGER) - (orderIndex.get(right) ?? Number.MAX_SAFE_INTEGER));
    // 保存评分明细。
    l2Diagnostics = l2.diagnostics;
    // 保存 L2 前候选顺序，供请求层埋点。
    l2Before = Array.isArray(l2.before) ? l2.before : [];
    // SWRR 同档位内平滑分配：按速率余量 + 额度余量在 L2 tier 内加权挑选。
    // 仅在 L2 已执行（有 diagnostics）、开关未关闭、候选数量 >= 2 时启用。
    if (settings.swrrEnabled !== false && l2Diagnostics.length >= 2 && rankedModels.length >= 2) {
      // 构造快照查询函数：rateHeadroom.snapshot 读取实时余量比例。
      const headroomFn = (model, nowMs) => rateHeadroom.snapshot(model, nowMs);
      // 调用 SWRR：同档位内加权重排，档位边界不越界，tier 0 保持原序。
      const swrrResult = applySwrrWeights(rankedModels, l2Diagnostics, {
        // 组合名作为 SWRR 累积状态的键控维度。
        comboName: context.comboName,
        // 显式开启后使用跨请求累积权重（真正的平滑加权轮询）；默认保持每请求重排。
        persistent: settings.swrrPersistentEnabled === true,
        // 当前时间戳。
        nowMs: context.nowMs,
        // 复用 L2 已读取的额度信号，不重复查询。
        quotaSignals,
        // 注入速率余量快照函数。
        headroomFn,
        // 免费模型 ID 列表：跳过 quota 维度（额度永远充足）。
        freeModels: Array.isArray(settings.freeModels) ? settings.freeModels : [],
        // peek 预览只读：只计算排序，不推进跨请求累积权重。
        peek: context.peek === true,
      });
      // SWRR 改变顺序时同步更新。
      if (swrrResult && swrrResult.length === rankedModels.length) {
        // 比较是否改变了顺序。
        const swrrChanged = swrrResult.some((m, i) => m !== rankedModels[i]);
        if (swrrChanged) {
          // 更新候选顺序。
          rankedModels = swrrResult;
          // 首选集合同步重排，成员不变只调整顺序。
          const swrrOrderIndex = new Map(swrrResult.map((model, index) => [model, index]));
          rankedPrimary = [...primary].sort((left, right) => (swrrOrderIndex.get(left) ?? Number.MAX_SAFE_INTEGER) - (swrrOrderIndex.get(right) ?? Number.MAX_SAFE_INTEGER));
        }
      }
    }
    // 会话级软粘性：同一会话在同一能力档且 L2 近分时，沿用本会话上次成功的成员。
    // 冷却/额度耗尽的候选已在 effectiveModels 阶段剔除，粘性目标不在列表时自然打破。
    if (context.routingIdentity && settings.sessionStickyTieBreakEnabled !== false && rankedModels.length >= 2) {
      const sticky = applySessionSoftSticky(rankedModels, l2Diagnostics, {
        identity: context.routingIdentity,
        scope: context.comboName || context.kind || "combo",
        nowMs: context.nowMs,
      });
      if (sticky.changed) {
        rankedModels = sticky.models;
        const stickyOrderIndex = new Map(rankedModels.map((model, index) => [model, index]));
        rankedPrimary = [...primary].sort((left, right) => (stickyOrderIndex.get(left) ?? Number.MAX_SAFE_INTEGER) - (stickyOrderIndex.get(right) ?? Number.MAX_SAFE_INTEGER));
      }
    }
  }
  return { rankedModels, rankedPrimary, l2Diagnostics, l2Before, l2OrderChanged };
}

// 给长期排序结果叠加实时限流冷却；冷却模型会从实际候选中移除，而不是仅扣分。
function applyCooldown(result, candidates, context, settings, comboAllowed) {
  // 构造本次请求生效的冷却策略。
  const rateLimitPolicy = resolveRateLimitPolicy(settings, context, comboAllowed);
  // 关闭实时冷却时调用方既不记录也不过滤。
  if (!rateLimitPolicy.enabled) {
    return { ...result, rateLimitPolicy: { enabled: false, filter: false }, rateLimitAllCooling: false, earliestRateLimitRetryAt: null };
  }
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
  // 拆分冷却范围：整组剔除的供应商与模型级冷却命中的模型。
  const { modelCoolingModels, prunedProviders } = classifyCooldownSets(inspection, context);
  // 读取供应商级额度信号（可选）：用于 L0 额度耗尽剔除与 L2 额度加权。
  const quotaSignals = context.quotaSignals || null;
  // 收集额度耗尽的供应商集合。
  const quotaExhaustedProviders = collectQuotaExhaustedProviders(quotaSignals);
  const baseModels = result.models || candidates;
  // 账号锁：readAccountLocks 已确认“该供应商全部启用账号都被锁”。
  // 这里把它并入整组剔除；若剔除后没有任何候选则 fail-open，避免误报无可用模型。
  const accountLockedProviders = new Set();
  for (const entry of Array.isArray(context.accountLocks) ? context.accountLocks : []) {
    if (entry?.provider && Number(entry.total) > 0) accountLockedProviders.add(normalizeRateLimitProvider(entry.provider));
  }
  let accountLockFallback = false;
  if (accountLockedProviders.size) {
    const unlocked = baseModels.filter((model) => !accountLockedProviders.has(normalizeRateLimitProvider(model)));
    if (unlocked.length === 0) {
      accountLockFallback = true;
      accountLockedProviders.clear();
    } else {
      for (const provider of accountLockedProviders) prunedProviders.add(provider);
    }
  }
  // 账号锁是独立于限流冷却的硬不可用：即使处于“全冷却 fail-open”，也仍然剔除。
  const keepUnlocked = (model) => !accountLockedProviders.has(normalizeRateLimitProvider(model));
  // 全冷却且允许兜底时保留原主候选，否则同时剔除整组冷却、模型级冷却与额度耗尽供应商。
  const primaryBeforeQuota = (inspection.fallbackAllowed
    ? (result.primary || [])
    : (result.primary || []).filter((model) => !prunedProviders.has(normalizeRateLimitProvider(model)) && !modelCoolingModels.has(model)))
    .filter(keepUnlocked);
  // 冷却过滤后的候选（额度剔除前的基线，用于兜底不空转）。
  const coolingFilteredModels = (inspection.fallbackAllowed
    ? baseModels
    : baseModels.filter((model) => !prunedProviders.has(normalizeRateLimitProvider(model)) && !modelCoolingModels.has(model)))
    .filter(keepUnlocked);
  // L0 额度耗尽过滤 + 兜底回落。
  const {
    effectiveModels: quotaFilteredModels,
    primary: quotaFilteredPrimary,
    quotaExhaustedModels,
    quotaFallback,
  } = applyQuotaExhaustionFilter(coolingFilteredModels, primaryBeforeQuota, quotaExhaustedProviders);
  // 速率余量前置排除 + fail-open 兜底。
  const {
    effectiveModels,
    primary,
    headroomReasons,
    headroomFallback,
  } = applyHeadroomExclusion(quotaFilteredModels, quotaFilteredPrimary, context.nowMs || Date.now());
  // 兜底时把标记挂到 rateLimitPolicy 上，随 optimizeCandidates 返回值传给 combo.js。
  if (headroomFallback) rateLimitPolicy.rateHeadroomFallback = true;
  // L2 排序 + SWRR 同档位内重排。
  let {
    rankedModels,
    rankedPrimary,
    l2Diagnostics,
    l2Before,
    l2OrderChanged,
  } = rankWithL2AndSwrr(effectiveModels, primary, settings, context, quotaSignals);
  // 限流预测前置保护：在 L2 之后、返回之前把预测命中的候选整体后置。
  // 只在授权过滤的上下文执行，保持直连与未授权组合的既有边界。
  const prePredictionModels = [...rankedModels];
  const prediction = rateLimitPolicy.filter
    ? applyRateLimitPrediction(rankedModels, rankedPrimary, settings, context)
    : null;
  if (prediction) {
    // 使用预测后的顺序；primary 同步重排，成员集合不变。
    rankedModels = prediction.models;
    rankedPrimary = prediction.primary;
    // 只输出一行可解释日志，不打印请求内容；附带 cwnd 与预计恢复秒数便于校准。
    if (prediction.deferred.length) {
      const deferredDetail = prediction.deferred.map((item) => {
        // 可用的收敛窗口与恢复时间。
        const recoverSeconds = Number.isFinite(Number(item.msToReset)) && Number(item.msToReset) > 0
          ? `,recoverIn=${Math.ceil(Number(item.msToReset) / 1000)}s`
          : "";
        const cwndDetail = item.cwnd ? `,cwnd=${item.cwnd}` : "";
        return `${item.model}:${item.reason}${cwndDetail}${recoverSeconds}`;
      }).join(",");
      log.info("PREFILTER", `req=${traceId} prediction deferred=${deferredDetail}`);
    }
  }
  // L2 排序日志必须在预测后置之后输出：此前它打印的是预测前的头名（日志里 pick=qwc，
  // 实际第一尝试却是被预测/冷却重排后的 cbcn），读者无法对齐“pick”和真实尝试顺序。
  // 短窗劣化影子对比：只记录「若劣化信号参与同档近分 tie-break，谁先发」，不改实际顺序。
  // 在预测后置之后计算，保证影子比较的是最终生效顺序；结果随 trace 落账供离线评估。
  let shadowDegradation = null;
  if (traceId && rankedModels.length >= 2 && l2Diagnostics.length >= 2) {
    try {
      shadowDegradation = shadowDegradationTieBreak(rankedModels, l2Diagnostics, { nowMs: context.nowMs });
      if (shadowDegradation.changed) {
        log.info("PREFILTER", `req=${traceId} degradation(shadow) head=${shadowDegradation.headAfter} (was=${shadowDegradation.headBefore})`);
      }
    } catch {
      // 影子计算异常静默，不影响排序。
      shadowDegradation = null;
    }
  }
  // 额度节奏影子对比：需要原始连接行；调用方未注入时跳过（fail-open，不改顺序）。
  let shadowQuotaPace = null;
  if (traceId && Array.isArray(context.connections) && context.connections.length && rankedModels.length >= 2 && l2Diagnostics.length >= 2) {
    try {
      shadowQuotaPace = shadowQuotaPaceTieBreak(rankedModels, l2Diagnostics, { connections: context.connections, nowMs: context.nowMs });
      if (shadowQuotaPace.changed) {
        log.info("PREFILTER", `req=${traceId} quota-pace(shadow) head=${shadowQuotaPace.headAfter} (was=${shadowQuotaPace.headBefore})`);
      }
    } catch {
      // 影子计算异常静默，不影响排序。
      shadowQuotaPace = null;
    }
  }
  // 这里同时输出 L2 原始头名和最终生效头名，两者不同就是后置规则造成的。
  if (l2Diagnostics.length) {
    const top = l2Diagnostics[0];
    const effectivePick = rankedModels[0] || null;
    // 只有排序变化、预测后置或 L2 头名与生效头名不一致时才输出，避免无变化请求刷屏。
    // l2Before 是埋点用的评分行（对象），取 model 字段比较，不能直接和模型 ID 比。
    const beforeHead = l2Before[0]?.model || top?.model;
    if (top && (l2OrderChanged || prediction?.changed || effectivePick !== beforeHead)) {
      const moved = effectivePick && effectivePick !== top.model ? ` effective=${effectivePick}` : "";
      log.info("PREFILTER", `req=${traceId} L2 rank pick=${top.model} score=${top.score} terms=${JSON.stringify(top.terms)} changed=${l2OrderChanged || effectivePick !== top.model}${moved}`);
    }
  }
  // 每次发生 L0 额度淘汰时输出一行可解释日志。
  if (quotaExhaustedModels.length > 0 && !quotaFallback) {
    // 日志列出被额度耗尽的候选。
    log.info("PREFILTER", `req=${traceId} L0 quota exhausted skipped=${quotaExhaustedModels.join(",")}`);
  }
  // 被 L0 遗漏/淘汰的候选：日志里直接列出“跳过了谁、多久后恢复”或额度耗尽原因。
  const droppedModels = baseModels.filter((model) => !effectiveModels.includes(model));
  const skippedForTrace = droppedModels.map((model) => {
    // 规范化供应商，用于匹配冷却与额度耗尽集合。
    const provider = normalizeRateLimitProvider(model);
    // 账号锁优先归因：全部账号被锁不是“限流冷却”，不能混在冷却文案里。
    if (accountLockedProviders.has(provider)) {
      return { model, reason: "账号锁：该供应商全部账号不可用", reasonCode: "account_locked" };
    }
    // 优先按实际冷却剔除归因：供应商级整组剔除或模型级冷却命中都属于限流。
    if (prunedProviders.has(provider) || modelCoolingModels.has(model)) {
      // 找到覆盖该模型的冷却记录，用最近到期时间换算剩余秒数。
      const record = inspection.cooling.find((entry) => (entry.models || []).includes(model));
      // 剩余毫秒数，找不到记录时按 0 处理。
      const remainingMs = record ? Math.max(0, record.expiresAt - (context.nowMs || Date.now())) : 0;
      // 保留原中文文案并补充结构化原因码，便于统计分布。
      return {
        model,
        reason: record ? `冷却中，${Math.ceil(remainingMs / 1000)}s 后恢复` : "冷却中",
        reasonCode: "rate_limited",
      };
    }
    // 其次判断速率余量前置排除：兜底生效时不会真正剔除，不进入此分支。
    const headroomPeek = headroomReasons.get(model);
    // 命中速率余量瓶颈时给出具体维度与等待时间。
    if (headroomPeek && !headroomFallback) {
      // 有明确等待时间时补上恢复秒数。
      const waitText = headroomPeek.retryAfterMs ? `，约 ${Math.ceil(headroomPeek.retryAfterMs / 1000)}s 后恢复` : "";
      // 保留中文文案并补充结构化原因码。
      return { model, reason: `速率余量不足（${headroomPeek.metric} ${headroomPeek.used}/${headroomPeek.cap}${waitText}）`, reasonCode: "rate_headroom_low" };
    }
    // 再按额度耗尽归因：只有额度兜底（quotaFallback）未生效时才真正因额度被剔除。
    if (quotaExhaustedProviders.has(provider) && !quotaFallback) {
      // 保留原中文文案并补充结构化原因码。
      return { model, reason: "额度耗尽（L0）", reasonCode: "quota_exhausted" };
    }
    // 兜底分支：理论上 droppedModels 至少命中一个剔除集合，保留通用原因避免断链。
    return { model, reason: "已过滤", reasonCode: "unknown" };
  });
  // 写入决策阶段可解释的数据：候选数、可用数、首选/备选、冷却与降权名单。
  const tracePatch = {
    candidateCount: candidates.length,
    availableCount: effectiveModels.length,
    primary: rankedPrimary.slice(0, 3),
    next: rankedModels.filter((model) => model !== rankedPrimary[0]).slice(0, 2),
    cooling: inspection.cooling.map((record) => ({
      provider: record.provider,
      models: record.models || [],
      scope: record.scope || "provider",
      expiresAt: record.expiresAt,
      lastStatus: record.lastStatus,
    })),
    deferred: (result.excluded || []).map((item) => item.model),
    // 后置候选的结构化原因：deferred 保持字符串数组不变，明细单独记录供排查。
    deferredDetail: (result.excluded || []).map((item) => ({
      model: item.model,
      paused: Boolean(item.paused),
      excludedByRule: Boolean(item.excludedByRule),
      fullyExcludedByRule: Boolean(item.fullyExcludedByRule),
      excludeAllByRule: Boolean(item.excludeAllByRule),
      rateLimitExcludedByRule: Boolean(item.rateLimitExcludedByRule),
      rateLimitUntil: item.rateLimitUntil || null,
      reasons: Array.isArray(item.reasons) ? [...item.reasons] : [],
    })),
    // L0 额度耗尽被淘汰的模型与是否触发兜底，便于事后核对。
    quotaExhausted: quotaExhaustedModels,
    quotaFallback,
    // 速率余量全部不足时的 fail-open 兜底标记。
    headroomFallback,
    // 账号锁剔除与兜底：accountLocked 列出本次真正被锁剔除的供应商。
    accountLockFallback,
    accountLocked: [...accountLockedProviders],
    skipped: skippedForTrace,
    allCooling: inspection.allCooling,
    fallbackAllowed: inspection.fallbackAllowed,
    filterEnabled: true,
    l2: l2Diagnostics.length ? { pick: rankedModels[0] || null, terms: l2Diagnostics.slice(0, 5) } : undefined,
    // 限流预测：只记录模型、原因、剩余次数和距重置时间，字段白名单，不含密钥或正文。
    prediction: prediction && (prediction.deferred.length || prediction.cooldowns.length || prediction.changed)
      ? {
        deferred: prediction.deferred.slice(0, 10).map((item) => ({
          model: item.model,
          reason: item.reason,
          remaining: item.remaining,
          msToReset: item.msToReset,
        })),
        cooldown: prediction.cooldowns.slice(0, 10).map((item) => ({
          model: item.model,
          cooldownMs: item.cooldownMs,
          reason: item.reason,
        })),
      }
      : undefined,
    // 短窗劣化影子对比：只记录，不改变实际顺序。
    degradationShadow: shadowDegradation
      ? {
        changed: shadowDegradation.changed,
        headBefore: shadowDegradation.headBefore,
        headAfter: shadowDegradation.headAfter,
        rows: shadowDegradation.rows,
      }
      : undefined,
    // 额度节奏影子对比：只记录，不改变实际顺序。
    quotaPaceShadow: shadowQuotaPace
      ? {
        changed: shadowQuotaPace.changed,
        headBefore: shadowQuotaPace.headBefore,
        headAfter: shadowQuotaPace.headAfter,
        rows: shadowQuotaPace.rows,
      }
      : undefined,
  };
  // 没有任何冷却命中时仍应用 L2 排序，并保持原有 fail-open 语义。
  if (!inspection.cooling.length) {
    recordTrace(traceId, tracePatch);
    finishDecision();
    // 无冷却场景下 L2 也可能改变顺序，changed/reason 需同步；预测重排单独计数。
    const l2ChangedNoCooling = prePredictionModels.some((model, index) => model !== effectiveModels[index]);
    const predictionChanged = Boolean(prediction?.changed);
    return {
      ...result,
      models: rankedModels,
      primary: rankedPrimary,
      // L2 评分明细透出给 L3 门控判断分差。
      l2Ranking: l2Diagnostics,
      // L2 前候选快照供请求层埋点，未执行 L2 时为空数组。
      l2Before,
      // L2 重排或预测后置时标记 changed。
      changed: result.changed === true || l2ChangedNoCooling || predictionChanged,
      // 原因按实际触发者给出，未生效类原因才改写。
      reason: (l2ChangedNoCooling || predictionChanged) && ["disabled", "unchanged", "no_actions"].includes(result.reason)
        ? (l2ChangedNoCooling ? "l2_ranked" : "predicted_rate_limit")
        : result.reason,
      rateLimitPolicy,
      rateLimit: inspection,
      rateLimitAllCooling: false,
      earliestRateLimitRetryAt: null,
      // 影子对比（不改变顺序，供决策账本落库离线评估）。
      degradationShadow: shadowDegradation,
      quotaPaceShadow: shadowQuotaPace,
    };
  }
  // 返回带冷却详情的新结果，供聊天层快速失败和状态展示。
  recordTrace(traceId, tracePatch);
  finishDecision();
  // 冷却确实减少了候选时，changed/reason 必须与事实一致，不能再继承 “disabled”。
  const cooldownPruned = effectiveModels.length !== baseModels.length;
  // 合并冷却、L2 与预测的变化标记；预测只在 L2 之后后置候选。
  const l2Changed = prePredictionModels.some((model, index) => model !== effectiveModels[index]);
  const predictionChanged = Boolean(prediction?.changed);
  // 冷却、L2 或预测触发重排时标记 changed。
  const downgradedReason = (cooldownPruned || l2Changed || predictionChanged) && ["disabled", "unchanged", "no_actions"].includes(result.reason);
  return {
    ...result,
    models: rankedModels,
    primary: rankedPrimary,
    // L2 评分明细透出给 L3 门控判断分差。
    l2Ranking: l2Diagnostics,
    // L2 前候选快照供请求层埋点，未执行 L2 时为空数组。
    l2Before,
    changed: result.changed === true || cooldownPruned || l2Changed || predictionChanged,
    reason: downgradedReason
      ? (cooldownPruned ? "cooldown_filtered" : l2Changed ? "l2_ranked" : "predicted_rate_limit")
      : result.reason,
    rateLimitPolicy,
    rateLimit: inspection,
    // 只有真的没有剩余候选时才快速失败；同供应商还有可用账号时不算全冷却。
    rateLimitAllCooling: inspection.allCooling && !inspection.fallbackAllowed && effectiveModels.length === 0,
    earliestRateLimitRetryAt: inspection.earliestExpiresAt,
    // 影子对比（不改变顺序，供决策账本落库离线评估）。
    degradationShadow: shadowDegradation,
    quotaPaceShadow: shadowQuotaPace,
  };
}

// 给自动限流规则注入实时窗口：cooldownSeconds 为 0 时，按供应商最近一次限流信号算出截止时间。
// 手动填写时长（>0）的规则完全由配置决定，不在这里改写。
function withRateLimitWindows(rules = [], settings = {}, nowMs = Date.now()) {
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
    // 防御性重算：模型级记录可能保留旧的 provider 级 expiresAt（或为 0），
    // 此时按 lastRateLimitAt + cooldownMs 取真实窗口，避免排序读到过期值。
    const directExpiresAt = Number(record.expiresAt) || 0;
    const computedExpiresAt = String(record.lastScope || "") === "model"
      ? Math.max(0, (Number(record.lastRateLimitAt) || 0) + (Number(record.cooldownMs) || 0))
      : 0;
    const effectiveExpiresAt = directExpiresAt > nowMs
      ? directExpiresAt
      : (computedExpiresAt > 0 ? computedExpiresAt : directExpiresAt);
    // 窗口已经过期时不注入，避免 new Date(0) / 过去时间继续排除候选。
    if (!(effectiveExpiresAt > nowMs)) return rule;
    // 返回带真实截止时间的自动限流规则。
    return {
      ...rule,
      activeRateLimitUntil: new Date(effectiveExpiresAt).toISOString(),
      rateLimitSeconds: Math.ceil((effectiveExpiresAt - nowMs) / 1000),
      rateLimitSource: record.source,
    };
  });
}

// 把单条规则编辑的冷却时长合并进请求路径配置。
// 同一 provider+category 存在不同覆盖值时不做猜测，保留原配置。
function withRuleCooldownOverrides(baseConfigs, rules = []) {
  // 复制基础配置，避免修改共享状态。
  const configs = { ...(baseConfigs || {}) };
  // 按 provider|category 汇总规则覆盖值。
  const grouped = new Map();
  for (const rule of rules || []) {
    // 只处理显式覆盖的 cooldown 规则。
    if (String(rule?.action || "").toLowerCase() !== "cooldown") continue;
    const ms = Number(rule?.cooldownMs) || 0;
    if (ms <= 0 || !rule?.provider) continue;
    // 分组键与引擎配置键一致。
    const key = `${rule.provider}|${rule.category || "unknown"}`;
    if (!grouped.has(key)) grouped.set(key, { provider: rule.provider, category: rule.category || "unknown", values: [] });
    grouped.get(key).values.push(Math.round(ms));
  }
  // 只有同槽位覆盖值一致时才生效，避免多条规则互相覆盖。
  for (const [key, item] of grouped) {
    if (new Set(item.values).size !== 1) continue;
    const ms = item.values[0];
    configs[key] = {
      provider: item.provider,
      category: item.category,
      baseSeconds: ms / 1000,
      retryAfterMaxSeconds: ms / 1000,
      maxSeconds: ms / 1000,
      backoffMultiplier: 1,
      source: "rule_override",
    };
  }
  // 返回合并后的配置。
  return configs;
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
    cooldownConfigs: withRuleCooldownOverrides(state.cooldownConfigs, state.snapshot.errorRules),
    onResult: (payload) => {
      // 同步记录成功写入冷却的繁忙信号，刷新繁忙度慢变量。
      const result = payload?.result;
      // 仅冷却决策算繁忙信号。
      if (result && (result.cooldown || result.decision?.action === "cooldown")) {
        // 写入繁忙度，失败不影响请求。
        try {
          // 记录模型、冷却时长、类别与状态。
          recordModelBusy(payload.input?.model, {
            nowMs: Number.isFinite(Number(payload.input?.nowMs)) ? Number(payload.input.nowMs) : Date.now(),
            cooldownMs: result.cooldown?.cooldownMs || result.decision?.cooldownMs || 0,
            category: result.decision?.category || null,
            status: result.normalized?.status ?? payload.input?.status ?? 0,
            source: "cooling",
          });
        } catch {
          // 繁忙度记录失败忽略。
        }
      }
      // 复用预加载的宿主规则引擎处理器，避免高频错误反复创建 Promise。
      loadRuleEngineModule()
        .then((mod) => mod.handleRuleEngineOutcome(payload))
        .catch(() => null);
    },
    // 成员请求成功后回调：按成功衰减繁忙分。
    onSuccess: (model) => {
      // 异常不影响主路由。
      try {
        // 衰减繁忙度。
        recordModelSuccess(model);
      } catch {
        // 忽略统计异常。
      }
      // 会话级软粘性：记住本会话上次成功的成员，供下一次同档近分 tie-break。
      try {
        if (settings.sessionStickyTieBreakEnabled !== false && context.routingIdentity) {
          recordSessionStickySuccess(context.routingIdentity, context.comboName || context.kind || "combo", model);
        }
      } catch {
        // 忽略会话粘性记录异常。
      }
    },
  };
}

// 能力兜底池与主候选共用同一套过滤与排序：冷却剔除、L0 额度、凭据存在性、L2 与限流预测。
// 返回 Promise<string[]>；任何读取失败都 fail-open，不因凭据查询拖垮主请求。
export function prepareCapabilityFallbacks(models = [], context = {}) {
  // 去重并过滤非法值。
  const list = [...new Set((Array.isArray(models) ? models : []).filter((model) => typeof model === "string" && model.trim()))];
  // 空列表直接返回。
  if (!list.length) return Promise.resolve([]);
  // 读取优化器设置；未加载或关闭时不改动顺序。
  const settings = context.settings || state.settings;
  if (!settings || settings.enabled === false) return Promise.resolve(list);
  // 当前时间由调用方注入，测试可复现。
  const nowMs = Number.isFinite(context.nowMs) ? context.nowMs : Date.now();
  // 先移除已下线供应商的残留模型。
  let filtered = list.filter((model) => !isRemovedProviderModel(model));
  // 冷却过滤沿用主路径策略。
  if (settings.rateLimitCooldownEnabled !== false && filtered.length) {
    // 构造冷却查询策略；与 applyCooldown 保持一致。
    const rateLimitPolicy = {
      enabled: true,
      respectRetryAfter: settings.rateLimitRespectRetryAfter,
      baseSeconds: settings.rateLimitBaseSeconds,
      maxSeconds: settings.rateLimitMaxSeconds,
      backoffMultiplier: settings.rateLimitBackoffMultiplier,
      allowAllCoolingFallback: settings.rateLimitAllowAllCoolingFallback !== false,
      modelScopeEnabled: settings.modelScopeCooldownEnabled !== false,
    };
    // 检查冷却状态；全部冷却时保留原候选作为最后兜底。
    const inspection = inspectModelRateLimits(filtered, { ...rateLimitPolicy, now: nowMs });
    if (!inspection.fallbackAllowed) {
      // 供应商级冷却整组剔除。
      const coolingProviders = new Set(inspection.cooling.filter((record) => record.scope !== "model").map((record) => record.provider));
      // 模型级冷却只剔除被点名的模型。
      const coolingModels = new Set(inspection.cooling.filter((record) => record.scope === "model").flatMap((record) => record.models || []));
      // 应用冷却过滤。
      filtered = filtered.filter((model) => !coolingProviders.has(normalizeRateLimitProvider(model)) && !coolingModels.has(model));
    }
  }
  // L0 额度过滤：额度耗尽供应商剔除；全部耗尽时才兜底保留原列表。
  const quotaSignals = context.quotaSignals || null;
  if (quotaSignals && filtered.length) {
    // 收集额度耗尽的供应商集合。
    const exhaustedProviders = new Set();
    // 兼容 Map 与普通对象形式的额度信号。
    const entries = quotaSignals instanceof Map ? quotaSignals.entries() : Object.entries(quotaSignals);
    // 遍历全部额度信号。
    for (const [provider, signal] of entries) {
      // 标记额度耗尽的供应商（规范化 ID）。
      if (signal?.quotaExhausted) exhaustedProviders.add(normalizeRateLimitProvider(provider));
    }
    // 过滤额度耗尽模型。
    const quotaFiltered = filtered.filter((model) => !exhaustedProviders.has(normalizeRateLimitProvider(model)));
    // 仅当过滤后仍有候选时才应用，避免全部耗尽时返回空列表。
    if (quotaFiltered.length) filtered = quotaFiltered;
  }
  // 过滤后为空直接返回。
  if (!filtered.length) return Promise.resolve([]);
  // 读取活跃连接做凭据过滤；调用方注入 connections 时跳过数据库。
  const connectionsPromise = Array.isArray(context.connections)
    ? Promise.resolve(context.connections)
    : import("@/lib/db/repos/connectionsRepo.js")
      .then((repo) => repo.getProviderConnections({ isActive: true }))
      .catch(() => null);
  // 在连接查询完成后执行凭据过滤、L2 排序与限流预测。
  return connectionsPromise.then((connections) => {
    // 默认保留冷却/额度过滤后的候选。
    let available = filtered;
    // 仅在成功读取连接列表时做凭据过滤，读取失败时 fail-open。
    if (Array.isArray(connections)) {
      // 统计有活跃连接的供应商集合。
      const connectedProviders = new Set();
      // 遍历连接行。
      for (const connection of connections) {
        // 跳过显式停用连接。
        if (connection?.isActive === false) continue;
        // 规范化供应商 ID。
        const provider = normalizeRateLimitProvider(connection?.provider || "");
        // 收集有连接供应商。
        if (provider) connectedProviders.add(provider);
      }
      // 保留有连接或 noAuth 免凭据的供应商模型。
      available = filtered.filter((model) => {
        // 规范化模型所属供应商。
        const provider = normalizeRateLimitProvider(model);
        // 无法识别供应商时保守保留。
        if (!provider) return true;
        // 有活跃连接直接保留。
        if (connectedProviders.has(provider)) return true;
        // noAuth 免费/本地供应商无需连接行。
        return AI_PROVIDERS[provider]?.noAuth === true;
      });
    }
    // 凭据过滤后为空直接返回。
    if (!available.length) return [];
    // L2 排序：与主候选使用同一组健康度/额度/繁忙度因子。
    if (settings.l2RankingEnabled !== false && available.length > 1) {
      // 触发健康缓存异步刷新（不阻塞本次排序）。
      maybeRefreshL2Health();
      // 执行加权排序。
      const l2 = rankCandidatesByL2(available, {
        settings,
        nowMs,
        assessments: state.snapshot.assessments,
        healthByKey: state.l2HealthCache,
        records: listProviderRateLimits({ now: nowMs, includeSuccessOnly: true }),
        quotaSignals,
      });
      // 有顺序变化时采用排序后的候选。
      if (l2.changed === true && Array.isArray(l2.models)) available = l2.models;
    }
    // 限流预测：与主候选共享窗口与 AIMD，按结果后置而非剔除。
    const predictionPolicy = settings.rateLimitPrediction;
    if (predictionPolicy && predictionPolicy.enabled !== false && available.length > 1) {
      // 应用预测排序。
      const evaluation = evaluateRateLimitPrediction(available, {
        policy: predictionPolicy,
        windows: getRateLimitWindowSnapshot(),
        nowMs,
      });
      // 使用预测后的顺序。
      available = evaluation.models;
      // 有后置时输出一行可解释日志，不打印请求内容。
      if (evaluation.deferred.length) {
        log.info("OPTIMIZER", `capability fallback prediction deferred=${evaluation.deferred.map((item) => `${item.model}:${item.reason}`).join(",")}`);
      }
    }
    // 返回过滤并排序后的能力兜底池。
    return available;
  });
}

// 同步应用策略；任何异常都回退原候选，绝不阻断聊天。
export function optimizeCandidates(candidates, context = {}) {
  try {
    // 已移除供应商（teleagent/teleai）即使还残留在组合里也不能成为候选：
    // 注册表里已没有对应 executor，选中只会得到一次必然失败的调用。
    if (Array.isArray(candidates) && candidates.some((model) => isRemovedProviderModel(model))) {
      const dropped = candidates.filter((model) => isRemovedProviderModel(model));
      candidates = candidates.filter((model) => !isRemovedProviderModel(model));
      log.info("PREFILTER", `removed-provider members dropped: ${dropped.join(",")}`);
    }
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
    const policyNowMs = Number.isFinite(context.nowMs) ? context.nowMs : Date.now();
    const settingsRules = withRateLimitWindows(settings.rules || [], settings, policyNowMs);
    // 用户手动 exclude/excludeAll 规则同样参与请求前策略，不能只在错误发生后匹配。
    const rules = mergeUserPolicyRules(settingsRules, state.snapshot.errorRules);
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
    // 限流预测只读计数：命中/避免的 429、误判提前降权，以及窗口存储状态（不含窗口内容）。
    rateLimitPrediction: { ...getRateLimitPredictionStats(), ...getRateLimitWindowStoreStatus() },
  };
}
