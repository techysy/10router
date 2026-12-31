import { getAdapter } from "../driver.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";
// 限流预测的默认值与范围集中在策略模块，settings 只负责持久化与暴露。
import { DEFAULT_RATE_LIMIT_PREDICTION_POLICY, normalizeRateLimitPredictionPolicy } from "@/lib/optimizer/rateLimitPrediction.js";
// 模型推荐/价格标签的归一化（枚举白名单与键校验）。
import { normalizeModelTags } from "@/lib/optimizer/modelTags.js";

const DEFAULT_MITM_ROUTER_BASE = "http://localhost:20128";
const DEFAULT_HEADROOM_URL = process.env.HEADROOM_URL || "http://localhost:8787";

// 默认单请求提示词 Token 硬上限（仅在未显式设置且模型窗口未知或不大于该值时生效）。
export const DEFAULT_PROMPT_TOKEN_HARD_LIMIT = 200000;

/**
 * Normalize promptTokenHardLimit:
 * - null / undefined / "" -> null (auto: follow model contextWindow, floor 200000)
 * - non-negative safe integer (including 0 = disabled) -> integer as-is
 * - anything else (negative, float, non-number) -> null
 */
export function normalizePromptTokenHardLimit(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
  return null;
}

// 全冷却兜底口径：fail-open（true）——全部候选都在冷却时仍按原顺序请求上游。
// 运行时（optimizerRuntime / auth）必须显式传这个值；open-sse 的
// DEFAULT_MODEL_RATE_LIMIT_POLICY 常量目前仍是 false，依赖引擎兜底会让全冷却
// 变成静默快速失败。彻底消除这个分叉需要一次 open-sse 白名单内改动。
export const ALL_COOLING_FALLBACK_DEFAULT = true;

// 自动优化器的安全默认配置（默认关闭，需用户显式开启）。
export const DEFAULT_AUTO_OPTIMIZER = {
  enabled: false,
  routerModel: "",
  // 规则归纳/冷启动分析模型配置：具体模型候选链 + 预算 + 来源快照（组合/单模型）。
  // timeoutMs=0 表示默认 20s；总预算、最多尝试、每次输出上限都有安全默认值。
  analysisModel: { model: "", fallbackOrder: [], timeoutMs: 0, totalTimeoutMs: 45000, maxAttempts: 3, maxOutputTokens: 1200, source: { type: "model" } },
  comboNames: [],
  applyToCombos: true,
  applyToAdapters: true,
  autoDisable: true,
  autoReorder: true,
  // 用户可编辑的确定性请求前规则；AI 建议只有经用户采纳或自动执行后才进入这里的运行时动作。
  rules: [],
  autoPauseSeconds: 300,
  minPauseSeconds: 60,
  maxPauseSeconds: 21600,
  failureStreakBeforePause: 2,
  // 实时 429 冷却：按供应商记录间隔与恢复时间，冷却期内跳过其所有模型。
  rateLimitCooldownEnabled: true,
  rateLimitRespectRetryAfter: true,
  rateLimitBaseSeconds: 60,
  rateLimitMaxSeconds: 86400,
  rateLimitBackoffMultiplier: 2,
  // 全冷却时的语义：默认恢复原候选照常请求（fail-open），显式设为 false 才返回 429 且零上游调用。
  rateLimitAllowAllCoolingFallback: ALL_COOLING_FALLBACK_DEFAULT,
  // 首字节预算：单次尝试等待上游响应头（首字节）的上限，超时中止该次尝试并继续 fallback。
  // 默认 30s，可在 5s~120s 之间调整；首字节到达即清除计时，不影响后续流式。
  firstByteTimeoutMs: 30000,
  // 降级链路非首选尝试的首字节预算（毫秒）：默认 12s，可在 3s~60s 之间调整。
  // 首选尝试已经用超时证明了上游在排队，后续候选不再各等满 30s。
  firstByteRetryTimeoutMs: 12000,
  // 首字节超时后的模型级短冷却（秒），默认 15s，可在 5s~300s 之间调整。
  firstByteTimeoutCooldownSeconds: 15,
  probeBatchSize: 3,
  probeMaxModelsPerRun: 12,
  probeTimeoutMs: 90000,
  // 单次「全部探测」的整体预算；耗尽后停止领取新模型并保留未完成项以便继续。
  probeRunBudgetMs: 600000,
  probeStopAfterRateLimits: 2,
  // 全部探测的并发与失败重试；单个探测仍按模型串行执行能力项。
  probeConcurrency: 2,
  probeRetries: 1,
  // 全部探测每批之间的间隔，降低连续撞击同一供应商触发 429 的概率。
  probeBatchDelayMs: 300,
  // 可达性探针默认跳过当前处于限流冷却中的供应商模型，避免刚被 429 的上游又被探针连续撞击。
  probeSkipCooldownProviders: true,
  // 用户手动编辑的模型评分：{ "provider/model": { composite, vision, audio } }，缺省时走评估记录或默认评分表。
  modelScores: {},
  // 逐模型排序值映射：{ "provider/model": 排序值 }，缺省按 100 减综合评分。
  modelSortValues: {},
  // 手动标记为免费的模型 ID 列表；SWRR 权重会跳过免费模型的额度维度。
  freeModels: [],
  // 逐模型推荐/价格标签：{ "provider/model": { role, price } }，仅用于模型工具展示与筛选，不参与路由。
  modelTags: {},
  // 供应商排序值：{ providerId: 排序值 }，小=优先；用于可达性探针/适配器/组合生成页的供应商组间排序。
  // 未赋值的供应商按字典序兜底，确保排序稳定。
  providerOrder: {},
  // 被屏蔽的供应商列表：这些供应商不参与适配器默认模型和按分数生成组合。
  shieldedProviders: [],
  // 组合生成标准：只按档位（快速/高级/自动）过滤；供应商上限包含代表，总数是硬上限。
  comboMaxModelsPerProvider: 3,
  comboMaxTotalModels: 20,
  // P1 模型级冷却总开关：默认开启，错误点名模型时只冷却该模型。
  modelScopeCooldownEnabled: true,
  // 限流预测（第一阶段：确定性信号）：只做前置软降权/短冷却，默认开启，可整体关闭。
  // 关闭后不采集决策、不改变候选顺序、不写冷却；默认值与范围见 normalizeRateLimitPredictionPolicy。
  rateLimitPrediction: { ...DEFAULT_RATE_LIMIT_PREDICTION_POLICY },
  // P2 L2 排序总开关与 2b 额度加权开关（默认 2a 三因子，观察后再开启 2b）。
  l2RankingEnabled: true,
  l2QuotaWeightingEnabled: false,
  // SWRR 同档位重排开关（默认开启：按健康权重调整候选先后）。
  swrrEnabled: true,
  // 真正的跨请求平滑加权轮询（累积权重跨请求延续）。默认关闭：
  // 开启后同档位成员会按权重轮流占据首位，可能影响会话粘性；需显式启用。
  swrrPersistentEnabled: false,
  // 会话级软粘性：同一会话在同一能力档且 L2 近分时，沿用本会话上次成功的成员。
  // 只做同档近分 tie-break；冷却/额度耗尽会剔除该候选，粘性自然被打破。
  sessionStickyTieBreakEnabled: true,
  // L2 额度余量在纯储值账号上的折算阈值。
  creditBalanceThreshold: 1000,
  // P2 L3 决策门控：分差 >= margin 时跳过决策模型调用。
  l3MarginGateEnabled: true,
  l3Margin: 0.08,
  l3TopK: 6,
  historyLimit: 2000,
  summaryRetention: 50,
};

// 将数值限制在安全区间，防止旧配置或非法 API 输入造成大批量请求。
function normalizeBoundedNumber(value, fallback, min, max, integer = true) {
  // 非数字和空值统一回退到默认值。
  const numeric = Number(value);
  // 无法转换为有限数字时使用默认值。
  if (!Number.isFinite(numeric)) return fallback;
  // 整数配置按四舍五入收敛。
  const rounded = integer ? Math.round(numeric) : numeric;
  // 最终结果夹取到允许区间。
  return Math.min(max, Math.max(min, rounded));
}

// 规范化手动模型评分：键为完整模型 ID，只保留综合、图片、音频三个 0～100 数值字段。
function normalizeModelScores(raw) {
  // 非对象输入视为没有手动评分。
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  // 保存规范化结果。
  const result = {};
  // 最多保留 500 个模型，避免设置无限膨胀。
  for (const [model, values] of Object.entries(raw).slice(0, 500)) {
    // 模型 ID 去除首尾空白并限制长度。
    const modelId = typeof model === "string" ? model.trim().slice(0, 200) : "";
    // 空键或非法值直接跳过。
    if (!modelId || !values || typeof values !== "object" || Array.isArray(values)) continue;
    // 只保留三类合法评分。
    const entry = {};
    for (const key of ["composite", "vision", "audio"]) {
      const value = Number(values[key]);
      // 缺省或非法数值不写入，回退到评估记录/默认评分表。
      if (!Number.isFinite(value)) continue;
      entry[key] = Math.max(0, Math.min(100, Math.round(value)));
    }
    // 至少有一个字段才保存。
    if (Object.keys(entry).length) result[modelId] = entry;
  }
  return result;
}

// 规范化逐模型排序值映射：只保留非空键、0～1000 的整数排序值。
function normalizeModelSortValues(raw) {
  // 非对象输入视为未配置排序值。
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const result = {};
  for (const [modelId, value] of Object.entries(raw)) {
    // 键必须是非空、长度受限的模型 ID。
    if (typeof modelId !== "string" || !modelId.trim()) continue;
    // 排序值必须是 0～1000 的有限整数，超出或非数跳过。
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) continue;
    const bounded = Math.max(0, Math.min(1000, Math.round(numeric)));
    result[String(modelId).trim().slice(0, 200)] = bounded;
  }
  return result;
}

// 规范化供应商排序值映射：{ providerId: 排序值 }，小=优先；0～10000 整数足够覆盖排序。
function normalizeProviderOrder(raw) {
  // 非对象输入视为未配置。
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const result = {};
  for (const [providerId, value] of Object.entries(raw)) {
    // 键必须是非空、长度受限的供应商 ID。
    if (typeof providerId !== "string" || !providerId.trim()) continue;
    // 排序值必须是有限整数；夹到 0～10000 区间。
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) continue;
    const bounded = Math.max(0, Math.min(10000, Math.round(numeric)));
    result[String(providerId).trim().toLowerCase().slice(0, 100)] = bounded;
  }
  return result;
}

// 规范化单条可配置策略，只允许声明式字段，杜绝 AI 或 API 注入可执行代码。
export function normalizeOptimizerRule(raw, index = 0) {
  // 非对象规则直接丢弃。
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  // 规则 ID 只保留安全字符；缺失时由调用方生成稳定的临时 ID。
  const id = typeof raw.id === "string" && /^[a-zA-Z0-9_-]{1,80}$/.test(raw.id) ? raw.id : `rule_${index + 1}`;
  // 旧版 rateLimit 是二值完全排除且没有时长字段；迁移为独立动作 excludeAll，保留用户原意。
  const isLegacyFullExclusion = raw.action === "rateLimit" && raw.cooldownSeconds === undefined && raw.cooldownStartedAt === undefined;
  // 调整类型：优先、降权、首选排除、仅观察、按时长限流和完全排除。
  const action = isLegacyFullExclusion
    ? "excludeAll"
    : (["prefer", "avoid", "exclude", "observe", "rateLimit", "excludeAll"].includes(raw.action) ? raw.action : "avoid");
  // provider 是规则唯一的目标维度；不再从旧 models[0] 或具体模型 ID 反推。
  const provider = typeof raw.provider === "string" ? raw.provider.trim().toLowerCase() : "";
  const capabilities = Array.isArray(raw.capabilities) ? [...new Set(raw.capabilities.filter((item) => typeof item === "string").map((item) => item.trim().toLowerCase()).filter(Boolean).slice(0, 20))] : [];
  // 权重是 0～100 的调整强度，优先/降权方向由 action 决定。
  const weight = normalizeBoundedNumber(raw.weight, 20, 0, 100);
  // 优先级决定规则匹配顺序，范围 0～1000，越大越先应用。
  const priority = normalizeBoundedNumber(raw.priority, 100, 0, 1000);
  // 规则创建时间同时作为限流窗口的默认起点，保证窗口到期后自动恢复。
  const createdAt = typeof raw.createdAt === "string" ? raw.createdAt : new Date().toISOString();
  // 限流动作的窗口时长（秒）：0 表示跟随供应商实时限流信号自动计算（Retry-After / 退避），正数为手动时长。
  const cooldownSeconds = action === "rateLimit" ? normalizeBoundedNumber(raw.cooldownSeconds, 0, 0, 2592000) : 0;
  // 手动窗口从配置的起点或规则创建时间开始；自动模式的窗口由运行时按最近一次限流信号注入。
  const cooldownStartedAt = action === "rateLimit"
    ? (typeof raw.cooldownStartedAt === "string" && raw.cooldownStartedAt ? raw.cooldownStartedAt : createdAt)
    : null;
  // 规则依据使用固定结构，只保留摘要、方法、聚合计数和时间窗口。
  let evidence = null;
  if (raw.evidence && typeof raw.evidence === "object" && !Array.isArray(raw.evidence)) {
    // 普通文本限制长度，避免规则配置无限膨胀。
    const summary = typeof raw.evidence.summary === "string" ? raw.evidence.summary.trim().slice(0, 800) : "";
    const method = typeof raw.evidence.method === "string" ? raw.evidence.method.trim().slice(0, 800) : "";
    // 聚合计数只接受有限非负整数。
    const readCount = (value) => {
      const number = Number(value);
      return Number.isFinite(number) ? Math.max(0, Math.round(number)) : 0;
    };
    // 指标使用固定白名单，拒绝原始日志和任意嵌套字段。
    const readMetrics = (value) => {
      const source = value && typeof value === "object" && !Array.isArray(value) ? value : {};
      return Object.fromEntries([
        "totalSignals", "recentSignals", "rateLimits", "queues", "quotas", "serverErrors", "transportErrors", "authErrors", "unknownEvents",
      ].map((key) => [key, readCount(source[key])]));
    };
    // 构造可持久化的安全依据。
    evidence = {
      summary,
      method,
      metrics: readMetrics(raw.evidence.metrics),
      recent: readMetrics(raw.evidence.recent),
      lastSeen: typeof raw.evidence.lastSeen === "string" ? raw.evidence.lastSeen.slice(0, 80) : null,
      lastSignalAt: typeof raw.evidence.lastSignalAt === "string" ? raw.evidence.lastSignalAt.slice(0, 80) : null,
      maxRetryAfterSeconds: readCount(raw.evidence.maxRetryAfterSeconds),
      windowDays: readCount(raw.evidence.windowDays),
      from: typeof raw.evidence.from === "string" ? raw.evidence.from.slice(0, 20) : null,
      to: typeof raw.evidence.to === "string" ? raw.evidence.to.slice(0, 20) : null,
      generatedAt: typeof raw.evidence.generatedAt === "string" ? raw.evidence.generatedAt.slice(0, 80) : null,
    };
  }
  // 返回完整声明式规则。
  return {
    id,
    name: typeof raw.name === "string" ? raw.name.trim().slice(0, 80) : "未命名策略",
    enabled: raw.enabled !== false,
    action,
    provider,
    capabilities,
    weight,
    priority,
    // 限流窗口字段只对 rateLimit 生效，其余动作统一保存为 0/null，避免旧界面出现无意义时长。
    cooldownSeconds,
    cooldownStartedAt,
    source: ["manual", "ai", "rule", "history"].includes(raw.source) ? raw.source : "manual",
    reason: typeof raw.reason === "string" ? raw.reason.trim().slice(0, 500) : "",
    evidence,
    createdAt,
    updatedAt: new Date().toISOString(),
  };
}

// 同一供应商只保留一条聚合策略：按 provider + action + capabilities 合并历史多模型规则。
// 老数据里一个模型一条规则（例如 cbcn 有 7 条），保存/刷新/重启后都必须保持供应商级。
export function mergeProviderRules(rules = []) {
  // 没有 provider 的手动规则无法确定目标，保持原样不合并。
  const manualRules = [];
  // 按供应商与动作键聚合。
  const grouped = new Map();
  for (const rule of Array.isArray(rules) ? rules : []) {
    // 非对象项直接跳过，交由后续规范化过滤。
    if (!rule || typeof rule !== "object" || Array.isArray(rule)) {
      manualRules.push(rule);
      continue;
    }
    // 读取显式 provider；空值表示尚未指定目标的手动草稿。
    const provider = typeof rule.provider === "string" ? rule.provider.trim().toLowerCase() : "";
    if (!provider) {
      manualRules.push(rule);
      continue;
    }
    // 能力集合排序后形成稳定键，避免顺序不同导致无法合并。
    const capabilities = [...new Set((Array.isArray(rule.capabilities) ? rule.capabilities : [])
      .filter((item) => typeof item === "string" && item.trim())
      .map((item) => item.trim().toLowerCase()))].sort();
    const key = `${provider}|${rule.action || "avoid"}|${capabilities.join(",")}`;
    // 首次出现的规则作为合并基准。
    const current = grouped.get(key);
    if (!current) {
      grouped.set(key, { ...rule, provider });
      continue;
    }
    // 合并证据指标，保留命中最多的数值，避免历史证据被丢弃。
    const mergeMetrics = (left, right) => {
      const result = { ...(left || {}) };
      for (const [metric, value] of Object.entries(right || {})) {
        const numeric = Number(value);
        result[metric] = Number.isFinite(numeric) ? Math.max(Number(result[metric]) || 0, numeric) : (result[metric] ?? value);
      }
      return result;
    };
    const evidence = current.evidence || rule.evidence
      ? {
        ...(current.evidence || rule.evidence),
        metrics: mergeMetrics(current.evidence?.metrics, rule.evidence?.metrics),
        recent: mergeMetrics(current.evidence?.recent, rule.evidence?.recent),
        summary: current.evidence?.summary || rule.evidence?.summary || "",
        method: current.evidence?.method || rule.evidence?.method || "",
        lastSeen: [current.evidence?.lastSeen, rule.evidence?.lastSeen].filter(Boolean).sort().at(-1) || null,
        lastSignalAt: [current.evidence?.lastSignalAt, rule.evidence?.lastSignalAt].filter(Boolean).sort().at(-1) || null,
        generatedAt: [current.evidence?.generatedAt, rule.evidence?.generatedAt].filter(Boolean).sort().at(-1) || null,
      }
      : null;
    // 合并后保留更保守的强度、更高优先级和任一启用状态。
    grouped.set(key, {
      ...current,
      enabled: current.enabled !== false || rule.enabled !== false,
      weight: Math.max(Number(current.weight) || 0, Number(rule.weight) || 0),
      priority: Math.max(Number(current.priority) || 0, Number(rule.priority) || 0),
      source: current.source === "manual" || rule.source === "manual" ? "manual" : (current.source || rule.source),
      reason: (current.reason || "").length >= (rule.reason || "").length ? current.reason : rule.reason,
      evidence,
    });
  }
  // 供应商级规则按 provider 排序，保证重启后列表顺序稳定。
  const merged = [...grouped.values()].sort((left, right) => String(left.provider).localeCompare(String(right.provider)));
  // 手动草稿排在其后，保持用户添加顺序。
  return [...merged, ...manualRules];
}

// 合并并校验自动优化器配置，保证部分更新不会覆盖其他默认项。
export function normalizeAutoOptimizer(raw) {
  // 非对象输入按空配置处理。
  const input = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  // 以默认配置为底，逐项覆盖可识别字段。
  const normalized = { ...DEFAULT_AUTO_OPTIMIZER };
  // 布尔开关只接受严格 true，避免字符串 "false" 被误判为开启。
  for (const key of ["enabled", "applyToCombos", "applyToAdapters", "autoDisable", "autoReorder", "rateLimitCooldownEnabled", "rateLimitRespectRetryAfter", "rateLimitAllowAllCoolingFallback", "probeSkipCooldownProviders", "swrrEnabled", "swrrPersistentEnabled", "sessionStickyTieBreakEnabled"]) {
    // 仅当输入明确为布尔值时覆盖。
    if (typeof input[key] === "boolean") normalized[key] = input[key];
  }
  // 决策模型保存去除首尾空白的字符串。
  if (typeof input.routerModel === "string") normalized.routerModel = input.routerModel.trim();
  // 分析模型配置先深拷贝一份默认值，避免意外共享引用。
  normalized.analysisModel = {
    ...DEFAULT_AUTO_OPTIMIZER.analysisModel,
    fallbackOrder: [...DEFAULT_AUTO_OPTIMIZER.analysisModel.fallbackOrder],
    source: { ...DEFAULT_AUTO_OPTIMIZER.analysisModel.source },
  };
  // 仅在输入提供对象时覆盖分析模型配置。
  if (input.analysisModel && typeof input.analysisModel === "object" && !Array.isArray(input.analysisModel)) {
    // 主模型去空白。
    const model = typeof input.analysisModel.model === "string" ? input.analysisModel.model.trim() : "";
    // fallback 顺序去重、去主模型、限制最多 5 个。
    const fallbackOrder = Array.isArray(input.analysisModel.fallbackOrder)
      ? [...new Set(input.analysisModel.fallbackOrder.filter((item) => typeof item === "string" && item.trim()).map((item) => item.trim()))].filter((item) => item !== model).slice(0, 5)
      : [];
    // 超时 0 表示默认；非 0 限制在 1 秒到 120 秒之间。
    const timeoutRaw = Number(input.analysisModel.timeoutMs);
    const timeoutMs = Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? normalizeBoundedNumber(timeoutRaw, 20000, 1000, 120000) : 0;
    // 整轮总预算：5 秒到 3 分钟，未提供时回落 45 秒。
    const totalTimeoutMs = normalizeBoundedNumber(input.analysisModel.totalTimeoutMs, DEFAULT_AUTO_OPTIMIZER.analysisModel.totalTimeoutMs, 5000, 180000);
    // 最多尝试次数：1 到 5 次，避免无上限串行。
    const maxAttempts = normalizeBoundedNumber(input.analysisModel.maxAttempts, DEFAULT_AUTO_OPTIMIZER.analysisModel.maxAttempts, 1, 5);
    // 每次输出上限：256 到 2000 tokens。
    const maxOutputTokens = normalizeBoundedNumber(input.analysisModel.maxOutputTokens, DEFAULT_AUTO_OPTIMIZER.analysisModel.maxOutputTokens, 256, 2000);
    // 来源快照：组合记录名称和保存时的组合版本，单模型只记类型。
    const inputSource = input.analysisModel.source && typeof input.analysisModel.source === "object" ? input.analysisModel.source : null;
    const comboName = inputSource?.type === "combo" && typeof inputSource.comboName === "string" ? inputSource.comboName.trim().slice(0, 80) : "";
    const source = comboName
      ? { type: "combo", comboName, comboUpdatedAt: typeof inputSource.comboUpdatedAt === "string" ? inputSource.comboUpdatedAt : null }
      : { type: "model" };
    // 写回规范化配置。
    normalized.analysisModel = { model, fallbackOrder, timeoutMs, totalTimeoutMs, maxAttempts, maxOutputTokens, source };
  }
  // 授权组合只保留非空且去重的字符串。
  if (Array.isArray(input.comboNames)) normalized.comboNames = [...new Set(input.comboNames.filter((name) => typeof name === "string" && name.trim()).map((name) => name.trim()))];
  // 规则数组整体替换，单条非法项被过滤；同一供应商的重复策略合并为一条。
  if (Array.isArray(input.rules)) {
    const normalizedRules = input.rules.map(normalizeOptimizerRule).filter(Boolean);
    normalized.rules = mergeProviderRules(normalizedRules).slice(0, 100);
  }
  // 默认暂停时长限制为 30 秒到 6 小时。
  normalized.autoPauseSeconds = normalizeBoundedNumber(input.autoPauseSeconds, normalized.autoPauseSeconds, 30, 21600);
  // 最小暂停时长限制为 10 秒到 6 小时。
  normalized.minPauseSeconds = normalizeBoundedNumber(input.minPauseSeconds, normalized.minPauseSeconds, 10, 21600);
  // 最大暂停时长限制为 1 分钟到 30 天。
  normalized.maxPauseSeconds = normalizeBoundedNumber(input.maxPauseSeconds, normalized.maxPauseSeconds, 60, 2592000);
  // 确保最大暂停不小于最小暂停。
  normalized.maxPauseSeconds = Math.max(normalized.maxPauseSeconds, normalized.minPauseSeconds);
  // 默认暂停也必须落在最小和最大之间。
  normalized.autoPauseSeconds = Math.min(normalized.maxPauseSeconds, Math.max(normalized.minPauseSeconds, normalized.autoPauseSeconds));
  // 连续失败阈值限制为 1 到 20 次。
  normalized.failureStreakBeforePause = normalizeBoundedNumber(input.failureStreakBeforePause, normalized.failureStreakBeforePause, 1, 20);
  // 限流基础冷却限制为 1 秒到 1 小时。
  normalized.rateLimitBaseSeconds = normalizeBoundedNumber(input.rateLimitBaseSeconds, normalized.rateLimitBaseSeconds, 1, 3600);
  // 最大冷却限制为 1 秒到 30 天，并保证不小于基础冷却。
  normalized.rateLimitMaxSeconds = normalizeBoundedNumber(input.rateLimitMaxSeconds, normalized.rateLimitMaxSeconds, 1, 2592000);
  normalized.rateLimitMaxSeconds = Math.max(normalized.rateLimitMaxSeconds, normalized.rateLimitBaseSeconds);
  // 退避倍数限制为 1 到 4，避免连续限流后时间失控。
  normalized.rateLimitBackoffMultiplier = normalizeBoundedNumber(input.rateLimitBackoffMultiplier, normalized.rateLimitBackoffMultiplier, 1, 4);
  // 首字节超时：5 秒到 120 秒，非法值回退默认 30 秒。
  normalized.firstByteTimeoutMs = normalizeBoundedNumber(input.firstByteTimeoutMs, normalized.firstByteTimeoutMs, 5000, 120000);
  // 非首选尝试的首字节预算：3 到 60 秒，非法值回退默认 12 秒；不得大于首选预算。
  normalized.firstByteRetryTimeoutMs = Math.min(
    normalizeBoundedNumber(input.firstByteRetryTimeoutMs, normalized.firstByteRetryTimeoutMs, 3000, 60000),
    normalized.firstByteTimeoutMs,
  );
  // 首字节超时后的模型级短冷却：5 到 300 秒，非法值回退默认 15 秒。
  normalized.firstByteTimeoutCooldownSeconds = normalizeBoundedNumber(input.firstByteTimeoutCooldownSeconds, normalized.firstByteTimeoutCooldownSeconds, 5, 300);
  // P1/P2 新增布尔开关：仅接受严格布尔值。
  for (const key of ["modelScopeCooldownEnabled", "l2RankingEnabled", "l2QuotaWeightingEnabled", "l3MarginGateEnabled"]) {
    // 输入明确为布尔值时覆盖默认。
    if (typeof input[key] === "boolean") normalized[key] = input[key];
  }
  // 限流预测：嵌套对象逐字段合并与夹取，避免共享默认对象引用。
  normalized.rateLimitPrediction = normalizeRateLimitPredictionPolicy(input.rateLimitPrediction);
  // 储值余额折算阈值限制在 1 到 1 亿之间。
  normalized.creditBalanceThreshold = normalizeBoundedNumber(input.creditBalanceThreshold, normalized.creditBalanceThreshold, 1, 100000000);
  // L3 margin 限制在 0 到 1 之间，保留小数。
  normalized.l3Margin = normalizeBoundedNumber(input.l3Margin, normalized.l3Margin, 0, 1, false);
  // L3 top-K 限制在 5 到 8 之间（设计建议区间）。
  normalized.l3TopK = normalizeBoundedNumber(input.l3TopK, normalized.l3TopK, 5, 8);
  // 每批探针限制为 1 到 5 个模型。
  normalized.probeBatchSize = normalizeBoundedNumber(input.probeBatchSize, normalized.probeBatchSize, 1, 5);
  // 单次评估限制为 1 到 50 个模型。
  normalized.probeMaxModelsPerRun = normalizeBoundedNumber(input.probeMaxModelsPerRun, normalized.probeMaxModelsPerRun, 1, 50);
  // 探针超时限制为 5 秒到 5 分钟。
  normalized.probeTimeoutMs = normalizeBoundedNumber(input.probeTimeoutMs, normalized.probeTimeoutMs, 5000, 300000);
  // 整体预算限制为 10 秒到 2 小时，避免一次探测无限跑。
  normalized.probeRunBudgetMs = normalizeBoundedNumber(input.probeRunBudgetMs, normalized.probeRunBudgetMs, 10000, 7200000);
  // 连续限流停止阈值限制为 1 到 10 次。
  normalized.probeStopAfterRateLimits = normalizeBoundedNumber(input.probeStopAfterRateLimits, normalized.probeStopAfterRateLimits, 1, 10);
  // 并发探测限制为 1 到 4，避免同时撞击过多供应商。
  normalized.probeConcurrency = normalizeBoundedNumber(input.probeConcurrency, normalized.probeConcurrency, 1, 4);
  // 瞬时失败重试次数限制为 0 到 3。
  normalized.probeRetries = normalizeBoundedNumber(input.probeRetries, normalized.probeRetries, 0, 3);
  // 批次间隔限制为 0 到 5 秒。
  normalized.probeBatchDelayMs = normalizeBoundedNumber(input.probeBatchDelayMs, normalized.probeBatchDelayMs, 0, 5000);
  // 手动评分只保留合法模型键和 0～100 的数值，最多 500 个模型。
  normalized.modelScores = normalizeModelScores(input.modelScores);
  // 逐模型排序值只保留合法键和 0～1000 的整数。
  normalized.modelSortValues = normalizeModelSortValues(input.modelSortValues);
  // 免费模型白名单：去重、去空，并限制长度避免设置膨胀。
  if (Array.isArray(input.freeModels)) {
    // 规范化每个模型 ID，去重后最多保留 500 个。
    normalized.freeModels = [...new Set(input.freeModels
      .filter((item) => typeof item === "string" && item.trim())
      .map((item) => item.trim().slice(0, 200)))].slice(0, 500);
  }
  // 供应商排序值只保留合法键和 0～10000 的整数。
  normalized.providerOrder = normalizeProviderOrder(input.providerOrder);
  // 模型推荐/价格标签只保留合法枚举值。
  normalized.modelTags = normalizeModelTags(input.modelTags);
  // 屏蔽供应商只保留非空且去重的字符串。
  if (Array.isArray(input.shieldedProviders)) {
    normalized.shieldedProviders = [...new Set(input.shieldedProviders.filter((provider) => typeof provider === "string" && provider.trim()).map((provider) => provider.trim().toLowerCase()))];
  }
  // 每个供应商最多入选模型数限制为 1 到 8。
  normalized.comboMaxModelsPerProvider = normalizeBoundedNumber(input.comboMaxModelsPerProvider, normalized.comboMaxModelsPerProvider, 1, 8);
  // 组合总模型数硬上限限制为 1 到 100。
  normalized.comboMaxTotalModels = normalizeBoundedNumber(input.comboMaxTotalModels, normalized.comboMaxTotalModels, 1, 100);
  // 历史统计条数限制为 100 到 10000。
  normalized.historyLimit = normalizeBoundedNumber(input.historyLimit, normalized.historyLimit, 100, 10000);
  // 摘要保留数限制为 10 到 500。
  normalized.summaryRetention = normalizeBoundedNumber(input.summaryRetention, normalized.summaryRetention, 10, 500);
  // 返回可安全持久化的完整配置。
  return normalized;
}

const DEFAULT_SETTINGS = {
  cloudEnabled: false,
  autoOptimizer: DEFAULT_AUTO_OPTIMIZER,
  tunnelEnabled: false,
  tunnelUrl: "",
  tunnelProvider: "cloudflare",
  tailscaleEnabled: false,
  tailscaleUrl: "",
  stickyRoundRobinLimit: 3,
  providerStrategies: {},
  quotaVisibility: {},
  topologyVisibility: {},
  comboCardOrder: [],
  comboStrategy: "fallback",
  // Max consecutive requests per combo member in round-robin. 0 = no cap —
  // switching is governed by comboStickyWindowMinutes alone (time-window
  // sticky, 2026-11-24: group assistants interleave requests, so a per-request
  // count switched members mid-conversation).
  comboStickyRoundRobinLimit: 0,
  // Idle window (minutes) for combo round-robin sticky: within it the same
  // member keeps answering; idle time beyond it steps the ring one member.
  comboStickyWindowMinutes: 5,
  comboStrategies: {},
  // Issue #10: global default for the per-combo "retry on empty" gate — when a
  // model answers 2xx with an empty content-filtered stream, fall through to the
  // next combo model. Off by default; per-combo comboStrategies[name].retryOnEmpty wins.
  comboRetryOnEmpty: false,
  // How many models ONE request may burn on empty answers (each replay re-bills
  // the full input context). Per-combo comboStrategies[name].retryOnEmptyLimit wins.
  comboRetryOnEmptyLimit: 2,
  capacityAdapter: {
    vision: { enabled: true, roundRobin: false, models: [] },
    pdf: { enabled: false, roundRobin: false, models: [] },
    audioInput: { enabled: true, roundRobin: false, models: [] },
    videoInput: { enabled: false, roundRobin: false, models: [] },
  },
  requireLogin: true,
  // Operator opted out of the dashboard-wide "log-in check is off" banner.
  // Only meaningful while requireLogin is false; PATCH requireLogin=true clears it.
  hideLoginOffBanner: false,
  // Settings → Security: poll the npm registry for new releases on our own.
  // Off = only explicit checks (see src/lib/updateCheck.js).
  autoUpdateCheck: true,
  requireApiKey: true,
  // Master switch for the per-key daily token caps (apiKeys.dailyTokenLimit).
  // Off = enforcement stops but every key keeps its configured value, so
  // turning it back on restores all caps as-is.
  dailyTokenLimitEnabled: true,
  // Server-side auto-compaction of oversized conversations (clients that do
  // not compact locally would otherwise hard-fail on "prompt is too long").
  // ON by default: the alternative is a request error. Ratio = share of the
  // effective context window at which older turns get summarized away.
  autoCompactEnabled: true,
  autoCompactRatio: 0.95,
  autoCompactKeepMessages: 8,
  // Hard upper bound on a single request's prompt-side tokens (heuristic
  // estimate), evaluated AFTER auto-compaction so oversized contexts get a
  // chance to shrink first.
  // - null (default / auto): follows the model's contextWindow when larger
  //   than DEFAULT_PROMPT_TOKEN_HARD_LIMIT (200000), otherwise 200000.
  // - 0: disabled.
  // - positive integer: explicit cap applied to all models.
  promptTokenHardLimit: null,
  apiKeyRotation: false, // experimental: HMAC secret rotation (invalidates all issued keys)
  tunnelDashboardAccess: true,
  authMode: "password",
  ssoType: "oidc",
  oidcIssuerUrl: "",
  oidcClientId: "",
  oidcClientSecret: "",
  oidcScopes: "openid profile email",
  oidcLoginLabel: "Sign in with OIDC",
  samlEntryPoint: "",
  samlIssuer: "urn:10router:sp",
  samlCert: "",
  samlLoginLabel: "Sign in with SAML SSO",
  samlAttributeEmail: "email",
  samlAttributeName: "name",
  enableObservability: false,
  observabilityMaxRecords: 1000,
  observabilityBatchSize: 20,
  observabilityFlushIntervalMs: 5000,
  observabilityMaxJsonSize: 5,
  outboundProxyEnabled: false,
  outboundProxyUrl: "",
  outboundNoProxy: "",
  mitmRouterBaseUrl: DEFAULT_MITM_ROUTER_BASE,
  dnsToolEnabled: {},
  rtkEnabled: true,
  headroomEnabled: false,
  headroomUrl: DEFAULT_HEADROOM_URL,
  headroomCompressUserMessages: false,
  cavemanEnabled: false,
  cavemanLevel: "full",
  ponytailEnabled: false,
  ponytailLevel: "full",
  pxpipeEnabled: false,
  pxpipeAutoInstall: true,
  pxpipeMinChars: 25000,
  pxpipeTimeoutMs: 15000,
  // Experimental: auto daily check-in for CodeBuddy CN accounts.
  codeBuddyCheckin: false,
  // Experimental: auto compensation & gift claim for CodeBuddy CN accounts.
  codeBuddyCompensation: false,
  // Daily-done memo for both passes: { [connectionId]: "YYYY-MM-DD" } (local).
  // Persisted so a restart doesn't re-verify already-done accounts; entries
  // are pruned to today on every write.
  codeBuddyDailyDone: {},
  // Daily-done memo for compensation pass: { [connectionId]: "YYYY-MM-DD" }
  codeBuddyCompensationDone: {},
  // Experimental: auto daily check-in for CodeBuddy International accounts
  // (codebuddy.ai / workbuddy.ai). Independent from the CN toggle — the two
  // sides run separate campaigns on separate credit pools.
  codeBuddyIntlCheckin: false,
  // Daily-done memo for the intl pass: { [connectionId]: "YYYY-MM-DD" }
  codeBuddyIntlDailyDone: {},
  // Auto daily credit claim for Qoder & Qoder CN accounts.
  qoderCheckin: false,
  // Daily-done memo for Qoder: { [connectionId]: "YYYY-MM-DD" }
  qoderDailyDone: {},
  // Auto daily check-in for MiniMax Code subscriptions (minimax-code /
  // minimax-code-global; free-pack credits, issue #75). minimax-free is
  // intentionally NOT covered — that line's check-in lives inside CreditDaddy.
  minimaxCheckin: false,
  // Daily-done memo for MiniMax: { [connectionId]: "YYYY-MM-DD" }
  minimaxDailyDone: {},
  // Auto daily check-in for LobsterAI (有道龙虾) connections — the desktop
  // sidebar 每日积分礼 client activity (100 credits/day, status-gated).
  lobsteraiCheckin: false,
  // Daily-done memo for LobsterAI: { [connectionId]: "YYYY-MM-DD" } (UTC+8 day)
  lobsteraiDailyDone: {},
  // Auto daily check-in for Loomy 2.0 connections (status-gated via
  // auth/points-summary → daily-check-in).
  loomyCheckin: false,
  // Daily-done memo for Loomy: { [connectionId]: "YYYY-MM-DD" } (UTC+8 day)
  loomyDailyDone: {},
  // PhanthyCode uses checkinLastResults for both daily deduplication and display.
  phanthycodeCheckin: false,
  // Provider-wide channel blocks: { [provider]: { until, lastAt, strikes } }.
  // Set when an upstream answers with a channel-scope error (e.g. CodeBuddy
  // 11128 "unapproved channel"): the failure belongs to the channel, so every
  // account of that provider is paused together instead of being walked one by
  // one (that burst is itself the signal the upstream policy reacts to).
  channelBlocks: {},
  // Experimental: redacted CodeBuddy 11128 request-shape diagnostic log (see
  // open-sse/utils/cbRequestShape.js). Off by default; env DEBUG_CB_REQUEST_SHAPE=1
  // also enables it. Hot-switchable from the Experimental page (no restart).
  debugCbRequestShape: false,
};

async function readRaw() {
  const db = await getAdapter();
  const row = db.get(`SELECT data FROM settings WHERE id = 1`);
  return row ? parseJson(row.data, {}) : {};
}

// Merge raw settings with defaults; backward-compat for missing keys
export function mergeWithDefaults(raw) {
  const merged = { ...DEFAULT_SETTINGS, ...(raw || {}) };
  for (const [key, defVal] of Object.entries(DEFAULT_SETTINGS)) {
    if (merged[key] === undefined) {
      if (
        key === "outboundProxyEnabled" &&
        typeof merged.outboundProxyUrl === "string" &&
        merged.outboundProxyUrl.trim()
      ) {
        merged[key] = true;
      } else {
        merged[key] = defVal;
      }
    }
  }
  // 自动优化器是嵌套对象，需要逐字段补齐并校验。
  merged.autoOptimizer = normalizeAutoOptimizer(merged.autoOptimizer);
  // 提示词硬上限支持 null（自动跟随模型窗口）、0（关闭）和非负安全整数。
  merged.promptTokenHardLimit = normalizePromptTokenHardLimit(merged.promptTokenHardLimit);
  // 返回兼容旧设置的完整对象。
  return merged;
}

export async function getSettings() {
  const raw = await readRaw();
  return mergeWithDefaults(raw);
}

// Atomic read-merge-write inside transaction (prevents losing concurrent updates)
export async function updateSettings(updates) {
  const db = await getAdapter();
  let next;
  db.transaction(function () {
    const row = db.get(`SELECT data FROM settings WHERE id = 1`);
    const current = row ? parseJson(row.data, {}) : {};
    // 优化器设置按子字段合并，避免只保存一个开关时丢失其他配置。
    const optimizerPatch = Object.prototype.hasOwnProperty.call(updates, "autoOptimizer")
      ? {
        autoOptimizer: {
          ...(current.autoOptimizer || {}),
          ...(updates.autoOptimizer || {}),
          // 规则数组是完整编辑器状态，提交空数组必须能删除旧规则。
          ...(Array.isArray(updates.autoOptimizer?.rules) ? { rules: updates.autoOptimizer.rules } : {}),
        },
      }
      : {};
    next = { ...current, ...updates, ...optimizerPatch };
    db.run(
      `INSERT INTO settings(id, data) VALUES(1, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data`,
      [stringifyJson(next)],
    );
  });
  return mergeWithDefaults(next);
}

// Atomic read-modify-write inside a transaction: `mutator` receives the current
// raw settings and returns the patch to apply (or null/undefined for no-op).
// Needed when the patch depends on existing values (e.g. one key of an object
// map) — reading via getSettings() first and then passing the whole map to
// updateSettings() would overwrite concurrent writes made in between.
async function mutateSettings(mutator) {
  const db = await getAdapter();
  let next = null;
  let current = null;
  db.transaction(function () {
    const row = db.get(`SELECT data FROM settings WHERE id = 1`);
    current = row ? parseJson(row.data, {}) : {};
    const patch = mutator(current);
    if (!patch) return;
    next = { ...current, ...patch };
    db.run(
      `INSERT INTO settings(id, data) VALUES(1, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data`,
      [stringifyJson(next)],
    );
  });
  return mergeWithDefaults(next || current || {});
}

/**
 * Atomically read-modify-write one top-level settings map key inside the
 * settings transaction — for keys shaped like { [subKey]: {...} } where
 * two callers may update different subKeys concurrently (e.g. per-connection
 * check-in state). The mutator receives a shallow copy of the current map
 * and must return the next map.
 */
export async function mutateSettingsMap(key, mutator) {
  if (typeof key !== "string" || !key || typeof mutator !== "function") {
    throw new TypeError("mutateSettingsMap requires a key and mutator");
  }
  let nextValue;
  await mutateSettings((current) => {
    const map = current[key] && typeof current[key] === "object" && !Array.isArray(current[key]) ? current[key] : {};
    nextValue = mutator({ ...map });
    if (!nextValue || typeof nextValue !== "object" || Array.isArray(nextValue)) {
      throw new TypeError(`mutator for ${key} must return an object`);
    }
    return { [key]: nextValue };
  });
  return nextValue;
}

/**
 * Atomically replace ONE provider's strategy override inside the settings
 * transaction, leaving every other provider's entry untouched.
 *
 * Why this exists: the dashboard saves a strategy by GET-ing the whole
 * `providerStrategies` map, editing its own provider, and PATCH-ing the map
 * back. `updateSettings` merges top-level keys only, so that write REPLACES
 * the map — any provider added by a concurrent tab, a scheduler, or a request
 * that is not in the client's snapshot is silently dropped. Meoo's
 * 「余额优先」 vanished exactly this way (2026-11-26: PS.meoo absent from the DB
 * while the dropdown still showed 小额优先).
 *
 * `override` null/empty removes the provider's entry (back to global defaults).
 */
export async function setProviderStrategyOverride(providerId, override) {
  if (typeof providerId !== "string" || !providerId.trim()) {
    throw new TypeError("setProviderStrategyOverride requires a providerId");
  }
  return mutateSettingsMap("providerStrategies", (map) => {
    const next = { ...map };
    if (override && typeof override === "object" && !Array.isArray(override) && Object.keys(override).length > 0) {
      next[providerId] = override;
    } else {
      delete next[providerId];
    }
    return next;
  });
}

/**
 * Atomically replace ONE combo's strategy override inside the settings
 * transaction, leaving every other combo's entry untouched (mirrors
 * setProviderStrategyOverride so concurrent dashboard edits never clobber).
 * Pass null / empty object to delete the entry (back to global default).
 */
export async function setComboStrategyOverride(comboName, override) {
  if (typeof comboName !== "string" || !comboName.trim()) {
    throw new TypeError("setComboStrategyOverride requires a comboName");
  }
  return mutateSettingsMap("comboStrategies", (map) => {
    const next = { ...map };
    if (override && typeof override === "object" && !Array.isArray(override) && Object.keys(override).length > 0) {
      next[comboName] = override;
    } else {
      delete next[comboName];
    }
    return next;
  });
}

/**
 * Atomically rename a combo's key in settings.comboStrategies when the combo
 * itself is renamed (prevents losing routerModel / fusion / sticky overrides).
 */
export async function renameComboStrategyKey(oldName, newName) {
  if (!oldName || !newName || oldName === newName) return null;
  return mutateSettingsMap("comboStrategies", (map) => {
    if (!Object.prototype.hasOwnProperty.call(map, oldName)) return map;
    const next = { ...map };
    if (!Object.prototype.hasOwnProperty.call(next, newName)) {
      next[newName] = next[oldName];
    }
    delete next[oldName];
    return next;
  });
}

/**
 * Remove a deleted combo's id from settings.comboCardOrder (prevents stale ids).
 */
export async function removeComboFromCardOrder(comboId) {
  if (!comboId) return null;
  return mutateSettings((current) => {
    const order = Array.isArray(current.comboCardOrder) ? current.comboCardOrder : [];
    const next = order.filter((id) => id !== comboId);
    if (next.length === order.length) return null;
    return { comboCardOrder: next };
  });
}

export async function isCloudEnabled() {
  const settings = await getSettings();
  return settings.cloudEnabled === true;
}

/**
 * Read the channel block for one provider (null when absent/expired).
 * A stale entry (window already over) still contributes its `strikes` for
 * escalation bookkeeping, so callers get the raw record and decide.
 */
export async function getChannelBlock(provider) {
  const settings = await getSettings();
  return settings.channelBlocks?.[provider] || null;
}

/**
 * Persist a channel block for a provider. The merge happens inside the
 * transaction (mutateSettings), so two providers tripping their breakers
 * concurrently cannot drop each other's block.
 */
export async function setChannelBlock(provider, block) {
  await mutateSettings((current) => ({
    channelBlocks: { ...(current.channelBlocks || {}), [provider]: block },
  }));
  return block;
}

/** Remove a provider's channel block (called once it has expired/succeeded). */
export async function clearChannelBlock(provider) {
  await mutateSettings((current) => {
    if (!(provider in (current.channelBlocks || {}))) return null;
    const blocks = { ...current.channelBlocks };
    delete blocks[provider];
    return { channelBlocks: blocks };
  });
  return null;
}

export async function getCloudUrl() {
  const settings = await getSettings();
  return (
    settings.cloudUrl ||
    process.env.CLOUD_URL ||
    process.env.NEXT_PUBLIC_CLOUD_URL ||
    ""
  );
}

export async function exportSettings() {
  return await readRaw();
}
