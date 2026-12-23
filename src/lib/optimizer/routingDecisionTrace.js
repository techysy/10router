// 路由决策埋点：记录 L2 前后候选、router 候选、实际尝试序列与关键设置快照。
// 目的：以后离线对比「有/无繁忙度」的排序与命中差异。只保留模型与分数字段，
// 不写请求正文、API Key、令牌或任何密钥类字段。
import * as log from "@/sse/utils/logger.js";
import { BUSYNESS_TUNING } from "./modelBusyness.js";

// 使用全局 Symbol 防止开发模式热重载产生多份缓冲。
const STATE_KEY = Symbol.for("10router.optimizerRoutingDecisionTrace.v1");

// 默认容量与保留期：500 条 / 24 小时，避免长跑进程无限增长。
const DEFAULT_MAX_ENTRIES = 500;
const DEFAULT_RETENTION_MS = 24 * 60 * 60 * 1000;
// 默认全量采样；可通过环境变量或调用参数调整。
const DEFAULT_SAMPLE_RATE = 1;
// 记录 ID 自增序号。
let nextId = 1;

// 读取全局环形缓冲。
function getState() {
  // 首次访问时初始化。
  if (!globalThis[STATE_KEY]) globalThis[STATE_KEY] = { entries: [] };
  // 兼容热重载后结构缺失。
  if (!Array.isArray(globalThis[STATE_KEY].entries)) globalThis[STATE_KEY].entries = [];
  // 返回状态对象。
  return globalThis[STATE_KEY];
}

// 读取环境变量中的数字并夹取范围。
function envNumber(name, fallback, min, max) {
  // 未设置时使用默认值。
  const raw = process.env[name];
  // 空值直接回退。
  if (raw == null || raw === "") return fallback;
  // 转数字。
  const numeric = Number(raw);
  // 非法值回退。
  if (!Number.isFinite(numeric)) return fallback;
  // 夹取范围。
  return Math.min(max, Math.max(min, numeric));
}

// 判断环境开关是否关闭（显式写 0 才关闭）。
function envEnabled(name, fallback = true) {
  // 未设置时使用默认值。
  if (process.env[name] == null || process.env[name] === "") return fallback;
  // 0/false/off 视为关闭。
  return !["0", "false", "off"].includes(String(process.env[name]).toLowerCase());
}

// 持久化默认开关：显式环境变量优先；测试环境（vitest）默认不落库，避免副作用。
function defaultPersistEnabled() {
  if (process.env.ROUTING_DECISION_PERSIST != null && process.env.ROUTING_DECISION_PERSIST !== "") {
    return envEnabled("ROUTING_DECISION_PERSIST", true);
  }
  return !process.env.VITEST;
}

// 合并默认值、环境变量与调用参数。
function resolveConfig(overrides = {}) {
  // 采样率夹取到 0-1。
  const sampleRate = Number(overrides.sampleRate ?? envNumber("ROUTING_DECISION_TRACE_SAMPLE_RATE", DEFAULT_SAMPLE_RATE, 0, 1));
  // 返回最终配置。
  return {
    enabled: overrides.enabled ?? envEnabled("ROUTING_DECISION_TRACE_ENABLED", true),
    logEnabled: overrides.logEnabled ?? envEnabled("ROUTING_DECISION_TRACE_LOG", true),
    // 是否把同一份记录写入 SQLite 账本（路由决策与结果）。
    persistEnabled: overrides.persistEnabled ?? defaultPersistEnabled(),
    sampleRate: Number.isFinite(sampleRate) ? Math.min(1, Math.max(0, sampleRate)) : DEFAULT_SAMPLE_RATE,
    maxEntries: Math.floor(overrides.maxEntries ?? envNumber("ROUTING_DECISION_TRACE_MAX_ENTRIES", DEFAULT_MAX_ENTRIES, 1, 10000)),
    retentionMs: overrides.retentionMs ?? envNumber("ROUTING_DECISION_TRACE_RETENTION_HOURS", DEFAULT_RETENTION_MS / 3600000, 1, 168) * 3600000,
  };
}

// 把数值夹取到 0-1。
function clamp01(value) {
  // 转数字。
  const numeric = Number(value);
  // 非法值按 0。
  if (!Number.isFinite(numeric)) return 0;
  // 夹取。
  return Math.min(1, Math.max(0, numeric));
}

// 只保留候选行里允许落库的字段。
function sanitizeCandidate(row) {
  // 非对象直接跳过。
  if (!row || typeof row !== "object") return null;
  // 返回固定字段。
  return {
    model: typeof row.model === "string" ? row.model : String(row.model || ""),
    tier: Number.isFinite(Number(row.tier)) ? Number(row.tier) : null,
    score: Number.isFinite(Number(row.score)) ? Number(row.score) : null,
    health: Number.isFinite(Number(row.health)) ? Number(row.health) : null,
    busyness: Number.isFinite(Number(row.busyness)) ? clamp01(row.busyness) : null,
    busyLevel: typeof row.busyLevel === "string" ? row.busyLevel : null,
  };
}

// 只保留尝试行里允许落库的字段。
function sanitizeAttempt(row) {
  // 非对象直接跳过。
  if (!row || typeof row !== "object") return null;
  // 状态码只接受数字。
  const status = Number.isFinite(Number(row.status)) && row.status !== null ? Number(row.status) : null;
  // 返回固定字段。
  return {
    model: typeof row.model === "string" ? row.model : String(row.model || ""),
    status,
    is429: status === 429,
    ok: status != null && status >= 200 && status < 400,
    // 错误只记录名称，不记录消息正文，避免带出上游返回的敏感片段。
    error: typeof row.error === "string" ? row.error.slice(0, 64) : null,
  };
}

// 清洗影子对比结果（短窗劣化 / 额度节奏）：只保留可解释的标量字段，限长防膨胀。
function sanitizeShadowTieBreak(shadow) {
  // 无影子结果时返回 null。
  if (!shadow || typeof shadow !== "object") return null;
  // 逐行清洗候选；最多保留 20 行。
  const rows = (Array.isArray(shadow.rows) ? shadow.rows : []).slice(0, 20).map((row) => {
    if (!row || typeof row !== "object") return null;
    const out = { model: typeof row.model === "string" ? row.model : String(row.model || "") };
    // 数值字段白名单：只保留有限数值。
    for (const field of ["tier", "score", "penalty", "samples", "failureRatio", "ttftSlowdown", "remaining", "pace", "resetsInMs"]) {
      const value = Number(row[field]);
      if (row[field] !== undefined && row[field] !== null && Number.isFinite(value)) out[field] = value;
    }
    if (typeof row.level === "string") out.level = row.level.slice(0, 16);
    if (typeof row.windowKind === "string") out.windowKind = row.windowKind.slice(0, 16);
    return out;
  }).filter(Boolean);
  return {
    changed: shadow.changed === true,
    headBefore: typeof shadow.headBefore === "string" ? shadow.headBefore : null,
    headAfter: typeof shadow.headAfter === "string" ? shadow.headAfter : null,
    rows,
  };
}

// 关键设置快照：只记录影响 L2/繁忙度/冷却的字段，不复制整个设置对象。
export function buildRoutingSettingsSnapshot(settings = {}) {
  // 只读取安全的标量字段。
  return {
    // 主开关与排序相关开关：没有这些，事后无法判断 L2 当时到底有没有被授权执行。
    enabled: settings?.enabled !== false,
    autoReorder: settings?.autoReorder !== false,
    autoDisable: settings?.autoDisable !== false,
    swrrEnabled: settings?.swrrEnabled !== false,
    swrrPersistentEnabled: settings?.swrrPersistentEnabled === true,
    sessionStickyTieBreakEnabled: settings?.sessionStickyTieBreakEnabled !== false,
    l3MarginGateEnabled: settings?.l3MarginGateEnabled !== false,
    l3Margin: Number.isFinite(Number(settings?.l3Margin)) ? Number(settings.l3Margin) : null,
    l2RankingEnabled: settings?.l2RankingEnabled !== false,
    l2Stage: typeof settings?.l2Stage === "string" ? settings.l2Stage : null,
    l2QuotaWeightingEnabled: settings?.l2QuotaWeightingEnabled === true,
    // 自定义权重只保留数字。
    l2Weights: settings?.l2Weights && typeof settings.l2Weights === "object"
      ? Object.fromEntries(Object.entries(settings.l2Weights)
        .filter(([key, value]) => typeof key === "string" && Number.isFinite(Number(value)))
        .map(([key, value]) => [key, Number(value)]))
      : null,
    rateLimitCooldownEnabled: settings?.rateLimitCooldownEnabled !== false,
    modelScopeCooldownEnabled: settings?.modelScopeCooldownEnabled !== false,
    applyToCombos: settings?.applyToCombos !== false,
    applyToAdapters: settings?.applyToAdapters !== false,
    routerModel: typeof settings?.routerModel === "string" ? settings.routerModel.slice(0, 120) : null,
    // 繁忙度阈值快照：离线分析时能还原当时的判定口径。
    busyness: {
      highThreshold: BUSYNESS_TUNING.highThreshold,
      mediumThreshold: BUSYNESS_TUNING.mediumThreshold,
      healthPenaltyRatio: BUSYNESS_TUNING.healthPenaltyRatio,
    },
  };
}

// 按保留期与容量上限裁剪缓冲。
function prune(entries, nowMs, config) {
  // 先按保留期过滤。
  const cutoff = nowMs - config.retentionMs;
  // 保留时间窗口内的记录。
  let kept = entries.filter((entry) => Number(entry?.atMs) >= cutoff);
  // 再按容量上限截断，保留最近记录。
  if (kept.length > config.maxEntries) kept = kept.slice(kept.length - config.maxEntries);
  // 返回裁剪结果。
  return kept;
}

/**
 * 写入一条路由决策埋点。返回落库记录；未启用或采样丢弃时返回 null。
 * @param {object} decision { requestId, comboName, kind, status, outcome, settings, l2Before, l2After, routerCandidates, routerPicked, attempts }
 * @param {object} options { enabled, sampleRate, maxEntries, retentionMs, logEnabled, nowMs, random }
 */
export function recordRoutingDecision(decision = {}, options = {}) {
  // 解析配置。
  const config = resolveConfig(options);
  // 关闭时直接返回。
  if (!config.enabled) return null;
  // 采样：0 表示全部丢弃。
  const random = typeof options.random === "function" ? options.random : Math.random;
  if (config.sampleRate <= 0 || random() >= config.sampleRate) return null;
  // 当前时间。
  const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
  // L2 前后候选先清洗，供记录与 l2Applied 判断共用。
  const l2BeforeRows = (Array.isArray(decision.l2Before) ? decision.l2Before : []).map(sanitizeCandidate).filter(Boolean);
  const l2AfterRows = (Array.isArray(decision.l2After) ? decision.l2After : []).map(sanitizeCandidate).filter(Boolean);
  // 构造固定 schema 的记录。
  const record = {
    id: `route-${nowMs}-${nextId++}`,
    at: new Date(nowMs).toISOString(),
    atMs: nowMs,
    requestId: typeof decision.requestId === "string" ? decision.requestId : null,
    comboName: typeof decision.comboName === "string" ? decision.comboName : null,
    // 客户端请求的模型 ID，便于按入口模型聚合对比。
    requestedModel: typeof decision.requestedModel === "string" ? decision.requestedModel : null,
    kind: typeof decision.kind === "string" ? decision.kind : "combo",
    status: Number.isFinite(Number(decision.status)) ? Number(decision.status) : null,
    outcome: typeof decision.outcome === "string" ? decision.outcome : null,
    // 从 trace 开始到结束的耗时（毫秒）；未提供时为 null。
    durationMs: Number.isFinite(Number(decision.durationMs)) ? Math.max(0, Number(decision.durationMs)) : null,
    // router 阶段真实来源（cache_miss / cache_hit / sync_gated / margin_gate / degraded 等）。
    routerSource: typeof decision.routerSource === "string" ? decision.routerSource.slice(0, 40) : null,
    routerReason: typeof decision.routerReason === "string" ? decision.routerReason.slice(0, 80) : null,
    // L2 是否真正执行过（诊断“全冷却兜底时跳过 L2”这类情况）。
    l2Applied: l2AfterRows.length > 0,
    // 是否处于“全部冷却 → fail-open 恢复全部候选”的兜底分支。
    allCoolingFallback: decision.allCoolingFallback === true,
    // 明确记录当前策略：繁忙度只做同档 tie-breaker，不跨能力档。
    policy: { busynessRole: "same_tier_tie_breaker", tierPrimary: true },
    settings: buildRoutingSettingsSnapshot(decision.settings),
    l2: {
      before: l2BeforeRows,
      after: l2AfterRows,
    },
    router: {
      candidates: (Array.isArray(decision.routerCandidates) ? decision.routerCandidates : [])
        .filter((model) => typeof model === "string")
        .slice(0, 50),
      picked: typeof decision.routerPicked === "string" ? decision.routerPicked : null,
    },
    // 账本列（routingDecisionsRepo.insertRoutingDecision 读扁平字段）：与上面的 router
    // 保持同一份数据；此前只有嵌套对象，导致落库的 routerCandidates 恒为 []、
    // routerPicked 恒为 null（cache_hit 记录看不出究竟选了谁）。
    routerCandidates: (Array.isArray(decision.routerCandidates) ? decision.routerCandidates : [])
      .filter((model) => typeof model === "string")
      .slice(0, 100),
    routerPicked: typeof decision.routerPicked === "string" ? decision.routerPicked : null,
    attempts: (Array.isArray(decision.attempts) ? decision.attempts : []).map(sanitizeAttempt).filter(Boolean),
    // 影子对比（短窗劣化 / 额度节奏）：只记录「若启用会改谁先发」，绝不落库任何实际排序改动。
    // 字段白名单，不含请求正文或密钥；changed=false 或为 null 时保持 null。
    shadow: {
      degradation: sanitizeShadowTieBreak(decision.degradationShadow),
      quotaPace: sanitizeShadowTieBreak(decision.quotaPaceShadow),
    },
  };
  // 写入环形缓冲并裁剪。
  const state = getState();
  state.entries = prune([...state.entries, record], nowMs, config);
  // 需要结构化日志时输出单行 JSON；采样已在前置完成。
  if (config.logEnabled) log.info("ROUTE_DECISION", JSON.stringify(record));
  // 写入持久化账本（fire-and-forget；任何异常都不能影响请求）。
  if (config.persistEnabled) {
    import("@/lib/db/repos/routingDecisionsRepo.js")
      .then((repo) => repo.insertRoutingDecision(record))
      .catch(() => null);
  }
  // 返回记录。
  return record;
}

// 创建一次请求的埋点收集器：L2/router 快照在构造时固定，尝试序列在请求过程中追加。
export function createRoutingDecisionTrace(seed = {}, options = {}) {
  // 尝试序列只保留模型、状态与是否 429。
  const attempts = [];
  // 记录开始时间，收尾时换算成请求总耗时。
  const startedAtMs = Date.now();
  // 当前策略快照。
  const extra = {};
  // 返回收集器。
  return {
    // 记录一个路由候选快照（router picked 等）。
    set(key, value) {
      if (typeof key === "string") extra[key] = value;
    },
    // 开始一次上游尝试。
    startAttempt(model) {
      // 尝试行。
      const row = { model: typeof model === "string" ? model : String(model || ""), status: null, error: null };
      // 追加到序列。
      attempts.push(row);
      // 返回收尾器；成功与异常都必须调用，保证序列完整。
      return {
        finish(status) {
          row.status = Number.isFinite(Number(status)) ? Number(status) : null;
        },
        fail(error) {
          row.status = null;
          row.error = error?.name || "error";
        },
      };
    },
    // 结束本次请求并写入埋点。
    finish({ status = null, outcome = null, error = null } = {}) {
      // 若调用方注入了固定时间（测试），用它当收尾时间；否则取真实时钟。
      const finishedAtMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
      return recordRoutingDecision({
        ...seed,
        ...extra,
        status,
        outcome: outcome || (error ? "error" : "completed"),
        durationMs: Math.max(0, finishedAtMs - startedAtMs),
        attempts: attempts.map((row) => ({ ...row })),
      }, options);
    },
    // 测试与调试用：读取当前尝试序列副本。
    snapshot() {
      return { ...seed, ...extra, attempts: attempts.map((row) => ({ ...row })) };
    },
  };
}

// 读取缓冲中的埋点，按时间倒序返回。
export function listRoutingDecisionTraces(options = {}) {
  // 当前时间。
  const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
  // 配置只用于保留期裁剪。
  const config = resolveConfig(options);
  // 裁剪后倒序。
  const entries = prune(getState().entries, nowMs, config).slice().sort((left, right) => right.atMs - left.atMs);
  // 数量上限。
  const limit = Number.isFinite(Number(options.limit)) ? Math.max(0, Number(options.limit)) : entries.length;
  // 返回副本。
  return entries.slice(0, limit).map((entry) => JSON.parse(JSON.stringify(entry)));
}

// 清空埋点缓冲（测试与手动清理用）。
export function clearRoutingDecisionTraces() {
  // 重置缓冲。
  getState().entries = [];
  // 重置序号只影响可读性。
  nextId = 1;
}
