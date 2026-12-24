// L2 候选排序：2a 保守三因子（能力/缓存/健康），2b 追加额度余量与过期紧迫。
// 只负责把已通过 L0 冷却剔除的候选按加权分排序，不做冷却剔除与规则注入。
import { normalizeRateLimitProvider } from "open-sse/services/modelRateLimitCooldown.js";
import { aggregateModelCapabilityScores, buildCapabilityScores } from "./capabilityScore.js";
// 繁忙度慢变量：只作为同能力档内的微调信号，不允许跨档压制。
import { getModelBusyness, BUSYNESS_TUNING } from "./modelBusyness.js";

// 2a 默认权重：先验证能力+缓存+健康基本盘。
export const DEFAULT_L2_WEIGHTS = Object.freeze({
  capability: 0.55,
  cacheAffinity: 0.30,
  health: 0.15,
});

// 2b 默认权重：加入额度余量与过期紧迫。
export const DEFAULT_L2_WEIGHTS_2B = Object.freeze({
  capability: 0.40,
  quotaRemaining: 0.20,
  expiryUrgency: 0.20,
  cacheAffinity: 0.15,
  health: 0.05,
});

// 5 分钟内成功过视为完全缓存亲和。
const CACHE_FULL_MS = 5 * 60 * 1000;
// 之后按线性衰减到 0，衰减区间 25 分钟（总窗口 30 分钟）。
const CACHE_DECAY_MS = 25 * 60 * 1000;
// 缺少能力评分时的中性兜底分（0-100）。
const DEFAULT_CAPABILITY_SCORE = 50;
// 缺少健康数据时的中性兜底值（0-1）。
const DEFAULT_HEALTH_SCORE = 0.5;
// 配额新鲜度阈值 10 分钟（与 providerQuotaSignals 保持一致）。
const QUOTA_FRESH_MS = 10 * 60 * 1000;
// 同档内繁忙度生效的分数差阈值：分差超过该值时按分数排序，只有接近同分才用繁忙度微调。
const BUSYNESS_TIE_EPSILON = 0.02;

// 把数值夹取到 0 到 1。
function clamp01(value) {
  // 非数字按 0 处理。
  const numeric = Number(value);
  // 非法值返回 0。
  if (!Number.isFinite(numeric)) return 0;
  // 夹取范围。
  return Math.min(1, Math.max(0, numeric));
}

// 提取模型 ID 的模型段。
function modelPart(model) {
  // 非字符串返回空串。
  if (typeof model !== "string") return "";
  // 去除首尾空白。
  const text = model.trim();
  // 空值返回空串。
  if (!text) return "";
  // 取斜杠后的模型段。
  return text.includes("/") ? text.slice(text.lastIndexOf("/") + 1) : text;
}

// 按 2a/2b 阶段或显式 settings 权重解析权重表。
function resolveWeights(options) {
  // 显式 weights 最优先。
  const explicit = options.weights && typeof options.weights === "object" ? options.weights : null;
  // settings 自定义权重其次。
  const settingsWeights = options.settings?.l2Weights && typeof options.settings.l2Weights === "object"
    ? options.settings.l2Weights
    : null;
  // 是否启用 2b 额度加权。
  const quotaWeighting = options.settings?.l2QuotaWeightingEnabled === true || options.settings?.l2Stage === "2b";
  // 选择基础权重表。
  const base = explicit || settingsWeights || (quotaWeighting ? DEFAULT_L2_WEIGHTS_2B : DEFAULT_L2_WEIGHTS);
  // 逐个权重字段读取，非法值回退对应默认表的同字段。
  const fallback = quotaWeighting ? DEFAULT_L2_WEIGHTS_2B : DEFAULT_L2_WEIGHTS;
  // 读取各因子权重。
  const capability = Number.isFinite(Number(base.capability)) ? Number(base.capability) : (fallback.capability || 0);
  // 缓存亲和权重。
  const cacheAffinity = Number.isFinite(Number(base.cacheAffinity)) ? Number(base.cacheAffinity) : (fallback.cacheAffinity || 0);
  // 健康权重。
  const health = Number.isFinite(Number(base.health)) ? Number(base.health) : (fallback.health || 0);
  // 余量权重（仅 2b 或显式提供）。
  const quotaRemaining = Number.isFinite(Number(base.quotaRemaining ?? fallback.quotaRemaining ?? 0))
    ? Number(base.quotaRemaining ?? fallback.quotaRemaining ?? 0)
    : 0;
  // 过期紧迫权重。
  const expiryUrgency = Number.isFinite(Number(base.expiryUrgency ?? fallback.expiryUrgency ?? 0))
    ? Number(base.expiryUrgency ?? fallback.expiryUrgency ?? 0)
    : 0;
  // 权重合计用于整体归一化。
  const total = capability + cacheAffinity + health + quotaRemaining + expiryUrgency;
  // 权重和非正时退回 2a 默认权重。
  if (!(total > 0)) return { ...DEFAULT_L2_WEIGHTS, quotaRemaining: 0, expiryUrgency: 0 };
  // 返回归一化后的权重。
  return {
    capability: capability / total,
    cacheAffinity: cacheAffinity / total,
    health: health / total,
    quotaRemaining: quotaRemaining / total,
    expiryUrgency: expiryUrgency / total,
  };
}

// 能力因子：优先用户手动 modelScores，其次评估记录，最后默认基座评分表；返回 0-1 与百分制。
function capabilityFactor(model, scoreMap, manualScores) {
  // 先查完整模型 ID 或模型段的手动评分。
  const manual = manualScores?.[model] ?? manualScores?.[modelPart(model)];
  // 手动综合分是最高优先级。
  if (manual && Number.isFinite(Number(manual.composite))) {
    // 百分制综合分。
    const raw = Math.min(100, Math.max(0, Number(manual.composite)));
    // 返回归一化值与百分制。
    return { value: raw / 100, raw };
  }
  // 规范化供应商，供默认评分表匹配。
  const provider = normalizeRateLimitProvider(model);
  // 从评估记录与默认表构建能力分。
  const scores = buildCapabilityScores(scoreMap, model, provider);
  // 有综合分时归一化到 0-1。
  if (typeof scores.composite === "number" && Number.isFinite(scores.composite)) {
    // 百分制夹取。
    const raw = Math.min(100, Math.max(0, Number(scores.composite)));
    // 返回归一化值与百分制。
    return { value: raw / 100, raw };
  }
  // 无任何评分时给中性分，避免缺数据被系统性压低或抬高。
  return { value: DEFAULT_CAPABILITY_SCORE / 100, raw: DEFAULT_CAPABILITY_SCORE };
}

// 针对能力百分制划分档位：高档 80-89、中档 70-79、低档 60-69，其余为兜底档。
function tierForCapability(rawScore) {
  // 90+ 视为最高档。
  if (rawScore >= 90) return 4;
  // 高档。
  if (rawScore >= 80) return 3;
  // 中档。
  if (rawScore >= 70) return 2;
  // 低档。
  if (rawScore >= 60) return 1;
  // 兜底档（无评分/50 分）。
  return 0;
}

// 缓存亲和因子：同一模型 5 分钟内成功过为 1，之后按 lastSuccessAt 线性衰减。
function cacheAffinityFactor(model, recordsByProvider, nowMs) {
  // 找到该模型所属供应商的记录。
  const provider = normalizeRateLimitProvider(model);
  // 无记录或从未成功过返回 0。
  const record = recordsByProvider.get(provider);
  // 记录必须有成功时间。
  if (!record || !record.lastSuccessAt) return 0;
  // 成功模型必须与当前候选一致（完整 ID 或模型段一致）。
  const successModel = String(record.lastSuccessModel || "");
  // 判断是否同一模型。
  const sameModel = successModel === model
    || successModel === modelPart(model)
    || modelPart(successModel) === modelPart(model);
  // 不同模型不共享缓存亲和。
  if (!sameModel) return 0;
  // 距上次成功的毫秒数，不小于 0。
  const ageMs = Math.max(0, nowMs - Number(record.lastSuccessAt));
  // 5 分钟内满分。
  if (ageMs <= CACHE_FULL_MS) return 1;
  // 超过 30 分钟归零。
  if (ageMs >= CACHE_FULL_MS + CACHE_DECAY_MS) return 0;
  // 5 到 30 分钟线性衰减到 0。
  return clamp01(1 - (ageMs - CACHE_FULL_MS) / CACHE_DECAY_MS);
}

// 健康因子：读取 7d 成功率/健康分缓存，缺失时给中性 0.5。
function healthFactor(model, healthByKey) {
  // 支持 Map 与普通对象两种缓存形态。
  const provider = normalizeRateLimitProvider(model);
  // 键按 provider|modelPart 存储，与组合决策卡一致。
  const key = `${provider}|${modelPart(model)}`;
  // 读取缓存条目。
  const entry = healthByKey instanceof Map ? healthByKey.get(key) : healthByKey?.[key];
  // 无数据给中性值。
  if (!entry) return DEFAULT_HEALTH_SCORE;
  // 优先健康分，其次成功率。
  const raw = entry.score ?? entry.health ?? entry.successRate;
  // 非法值给中性值。
  if (!Number.isFinite(Number(raw))) return DEFAULT_HEALTH_SCORE;
  // 数值大于 1 视为百分制。
  const normalized = Number(raw) > 1 ? Number(raw) / 100 : Number(raw);
  // 夹取到 0-1。
  return clamp01(normalized);
}

// 读取供应商额度信号，支持 Map 与普通对象。
function quotaSignalFor(model, quotaSignals) {
  // 规范化供应商。
  const provider = normalizeRateLimitProvider(model);
  // 从 Map 或对象中读取。
  if (quotaSignals instanceof Map) return quotaSignals.get(provider) || null;
  // 普通对象按供应商键读取。
  return quotaSignals?.[provider] || null;
}

// 判断额度信号是否仍新鲜（quotaCheckedAt 缺失或超过 10 分钟视为陈旧）。
function isSignalFresh(signal, nowMs) {
  // 无信号视为不新鲜。
  if (!signal) return false;
  // 解析检查时间。
  const checked = signal.quotaCheckedAt ? new Date(signal.quotaCheckedAt).getTime() : NaN;
  // 缺失/非法视为陈旧。
  if (!Number.isFinite(checked)) return false;
  // 10 分钟内视为新鲜。
  return nowMs - checked <= QUOTA_FRESH_MS;
}

// 生成可解释的候选行：L2 前后对比与埋点共用同一字段口径。
function candidateTraceRow(item) {
  // 繁忙分统一夹取到 0-1。
  const busyScore = clamp01(item.busyness?.score);
  // 保留原有诊断字段，同时补充 health/busyness，便于离线比较有/无繁忙度。
  return {
    model: item.model,
    tier: item.tier,
    score: Number(item.score.toFixed(4)),
    health: Number(clamp01(item.health).toFixed(4)),
    busyness: Number(busyScore.toFixed(4)),
    busyLevel: item.busyness?.level || "low",
    // busyScore 是既有字段名，保留给旧调用方。
    busyScore: Number(busyScore.toFixed(4)),
    terms: item.terms,
  };
}

/**
 * 对已通过 L0 的候选执行 L2 加权排序（稳定排序，分数相同保持原顺序）。
 * 缺数据项对该候选逐项剔除并重归一化剩余权重，保证所有候选满分一致。
 * 排序键：能力档位优先；同档内分数差距明显时按分数，只有分差 <= BUSYNESS_TIE_EPSILON
 * 时才用繁忙度做 tie-breaker。繁忙度不再跨能力档压制更高能力的模型。
 * @param {string[]} models 可用候选（provider/model）
 * @param {object} options { settings, nowMs, assessments, healthByKey, weights, records, quotaSignals }
 * @returns {{ models: string[], changed: boolean, diagnostics: Array<object>, before: Array<object>, after: Array<object> }}
 */
export function rankCandidatesByL2(models = [], options = {}) {
  // 仅处理非空字符串候选。
  const list = Array.isArray(models) ? models.filter((model) => typeof model === "string" && model.trim()) : [];
  // 空列表直接返回。
  if (!list.length) return { models: [], changed: false, diagnostics: [] };
  // 解析权重。
  const weights = resolveWeights(options);
  // 当前时间，供缓存亲和与新鲜度使用。
  const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
  // 读取手动评分配置。
  const manualScores = options.settings?.modelScores || {};
  // 聚合评估记录得到 (model|capability) → 分数映射。
  const scoreMap = aggregateModelCapabilityScores(Array.isArray(options.assessments) ? options.assessments : []);
  // 调用方注入的成功记录。
  const recordList = Array.isArray(options.records) ? options.records : [];
  // 构造供应商 → 记录映射。
  const recordsByProvider = new Map();
  // 逐个记录取规范化供应商键。
  for (const record of recordList) {
    // 忽略无效记录。
    if (!record) continue;
    // 供应商键优先用 record.provider。
    const provider = normalizeRateLimitProvider(record.provider || record.key || "");
    // 有效才写入。
    if (provider) recordsByProvider.set(provider, record);
  }
  // 逐个候选计算因子与加权分。
  const scored = list.map((model, index) => {
    // 能力因子（含百分制）。
    const capability = capabilityFactor(model, scoreMap, manualScores);
    // 缓存亲和因子。
    const cacheAffinity = cacheAffinityFactor(model, recordsByProvider, nowMs);
    // 原始健康因子。
    const rawHealth = healthFactor(model, options.healthByKey);
    // 读取繁忙度慢变量（含近期活跃冷却）。
    const busyness = options.busyness instanceof Map
      ? (options.busyness.get(model) || getModelBusyness(model, { nowMs, includeCooldown: false }))
      : getModelBusyness(model, { nowMs, includeCooldown: false });
    // 繁忙度折算后的健康因子：越繁忙健康分越低。
    const health = clamp01(rawHealth * (1 - BUSYNESS_TUNING.healthPenaltyRatio * clamp01(busyness.score)));
    // 读取供应商额度信号。
    const signal = quotaSignalFor(model, options.quotaSignals);
    // 额度信号是否新鲜。
    const fresh = isSignalFresh(signal, nowMs);
    // 余量项：新鲜且数值有效才算存在。
    const quotaValue = fresh && typeof signal?.quotaRemaining === "number" ? clamp01(signal.quotaRemaining) : null;
    // 过期紧迫项：新鲜且数值有效才算存在。
    const expiryValue = fresh && typeof signal?.expiryUrgency === "number" ? clamp01(signal.expiryUrgency) : null;
    // 参与加权和的项（缺数据项不参与）。
    const items = [
      { key: "capability", weight: weights.capability, value: capability.value },
      { key: "cacheAffinity", weight: weights.cacheAffinity, value: cacheAffinity },
      { key: "health", weight: weights.health, value: health },
    ];
    // 有额度余量数据时加入余量项。
    if (quotaValue !== null && weights.quotaRemaining > 0) {
      // 余量项。
      items.push({ key: "quotaRemaining", weight: weights.quotaRemaining, value: quotaValue });
    }
    // 有过期紧迫数据时加入过期项。
    if (expiryValue !== null && weights.expiryUrgency > 0) {
      // 过期项。
      items.push({ key: "expiryUrgency", weight: weights.expiryUrgency, value: expiryValue });
    }
    // 有效权重之和（逐候选重归一化分母）。
    const denominator = items.reduce((sum, item) => sum + item.weight, 0) || 1;
    // 加权得分，缺失项自动不参与分母，保证满分一致。
    const score = items.reduce((sum, item) => sum + (item.weight / denominator) * item.value, 0);
    // 构造可解释明细：记录有效权重与取值。
    const terms = {};
    // 逐项写入明细。
    for (const item of items) terms[item.key] = Number(item.value.toFixed(4));
    // 附加繁忙度明细，便于日志解释。
    terms.busyness = Number(clamp01(busyness.score).toFixed(4));
    // 能力档位。
    const rawTier = tierForCapability(capability.raw);
    // 高繁忙桶只在同档分数接近时参与比较，不再作为全局第一排序键。
    const busyBucket = busyness.level === "high" ? 1 : 0;
    // 返回评分结果。
    return {
      model,
      index,
      capability: capability.value,
      capabilityRaw: capability.raw,
      tier: rawTier,
      busyBucket,
      busyness,
      cacheAffinity,
      health,
      quotaRemaining: quotaValue,
      expiryUrgency: expiryValue,
      score,
      terms,
    };
  });
  // 排序：能力档位优先；同档内分差明显按分数，分差很小时才用繁忙桶微调。
  const sorted = [...scored].sort((left, right) => {
    // 跨档永远先比能力档位，繁忙度无权把高档模型压到低档之后。
    if (left.tier !== right.tier) return right.tier - left.tier;
    // 同档分数差。
    const scoreGap = right.score - left.score;
    // 分差超过阈值时按分数排序，避免繁忙度影响正常的能力分差异。
    if (Math.abs(scoreGap) > BUSYNESS_TIE_EPSILON) return scoreGap;
    // 分差很小时：低繁忙桶优先，其次分数，最后保持原顺序。
    return left.busyBucket - right.busyBucket || scoreGap || left.index - right.index;
  });
  // 输出排序后模型数组。
  const ranked = sorted.map((item) => item.model);
  // 判断顺序是否发生变化。
  const changed = ranked.some((model, index) => model !== list[index]);
  // L2 前候选保持调用方传入顺序，供埋点对比。
  const before = [...scored].sort((left, right) => left.index - right.index).map(candidateTraceRow);
  // L2 后候选按排序结果输出。
  const after = sorted.map(candidateTraceRow);
  // 返回结果与可解释明细（按排序后顺序）。
  return {
    models: ranked,
    changed,
    diagnostics: after,
    before,
    after,
  };
}
