// 将限流统计转换为经过校验的确定性建议。
// 规范化日志和建议中的模型标识。
import { normalizeModelKey } from "./modelKey.js";
// 对进入证据和原因的自由文本做脱敏。
import { redactOptimizerText } from "./redaction.js";
// 候选范围比较需要识别 qoder-cn/qdc 等供应商别名，并归一化供应商维度。
import { canonicalModelIdentity, modelMatchesReference } from "./providerAliases.js";

// 判断模型是否在授权候选范围内；未提供集合时不限制，空集合表示全部拒绝。
function isModelAllowed(model, allowedModels) {
  // 没有候选集合代表调用方未启用范围过滤。
  if (!allowedModels) return true;
  // 精确命中可减少别名遍历。
  if (allowedModels.has(model)) return true;
  // 集合中任一候选与建议目标是同一 provider/model 或供应商级通配时均允许。
  return [...allowedModels].some((candidate) => modelMatchesReference(model, candidate));
}

// AI evidence 允许保留的安全字段；其他一律丢弃。
const ALLOWED_EVIDENCE_KEYS = new Set([
  "category",
  "rateLimits",
  "queues",
  "quotas",
  "failures",
  "globalEvents",
  "accountsLocked",
  "lastAt",
  "confidence",
  "durationSeconds",
  "reasonCode",
]);

// 建议类型限定为优化器能够执行的动作。
const ACTION_TYPES = new Set(["pause_model", "reorder_model", "add_model", "none"]);

// 计算建议暂停时长，优先采用服务端 Retry-After。
export function resolvePauseSeconds(event, settings = {}) {
  // 读取配置中的默认、最小和最大暂停值。
  const min = Number(settings.minPauseSeconds) || 60;
  const max = Math.max(min, Number(settings.maxPauseSeconds) || 21600);
  const fallback = Math.min(max, Math.max(min, Number(settings.autoPauseSeconds) || 300));
  // 没有明确重试时间时使用默认时长。
  const requested = Number(event?.retryAfterSeconds);
  if (!Number.isFinite(requested) || requested <= 0) return fallback;
  // 服务端时间也必须夹取，避免异常长值永久停用模型。
  return Math.min(max, Math.max(min, Math.ceil(requested)));
}

// 从聚合统计生成安全建议，不直接修改任何组合。
export function buildDeterministicSuggestions(stats = {}, options = {}) {
  // 保存生成的建议列表。
  const suggestions = [];
  // 记录因不在候选范围而被跳过的模型数，供运行记录解释“为何没有建议”。
  let ignoredByScope = 0;
  // 候选集合用于拒绝日志中已经不存在的模型。
  const allowedModels = options.allowedModels instanceof Set ? options.allowedModels : null;
  // 连续失败阈值，默认与配置基线一致。
  const failureThreshold = Math.max(1, Number(options.settings?.failureStreakBeforePause) || 2);
  // 生产级策略只按供应商维度配置，因此分析结果也必须先聚合到供应商，
  // 否则同一故障会同时生成“供应商”和“供应商/模型”两条重复建议。
  const byProvider = new Map();
  // 判断聚合后的供应商是否仍在候选范围内；供应商级引用可通配其下所有模型。
  const isProviderAllowed = (provider, models) => {
    // 没有候选集合代表调用方未启用范围过滤。
    if (!allowedModels) return true;
    // 供应商本身已在集合中。
    if (allowedModels.has(provider)) return true;
    // 集合里任一模型或供应商别名与目标供应商匹配即允许。
    if ([...allowedModels].some((candidate) => modelMatchesReference(provider, candidate))) return true;
    // 日志中出现过的具体模型也可能在集合内。
    return [...models].some((model) => allowedModels.has(model));
  };
  // 遍历按模型聚合的统计。
  for (const modelStats of stats.models || []) {
    // 规范化模型键，兼容 provider/model 字符串。
    const rawKey = normalizeModelKey(modelStats.key
      || (modelStats.providerLevel
        ? (modelStats.provider || modelStats.key)
        : (modelStats.provider ? `${modelStats.provider}/${modelStats.model}` : modelStats.model)));
    // 识别供应商，无法识别时跳过。
    const identity = canonicalModelIdentity(rawKey);
    const provider = identity.provider;
    if (!provider) continue;
    // 读取各类事件计数。
    // 解析器使用 categoryCounts 保存各类别次数，同时兼容简化输入字段。
    const categoryCounts = modelStats.categoryCounts || modelStats.categories || {};
    const rateLimits = Number(modelStats.shortRateLimits ?? categoryCounts.short_rate_limit) || 0;
    const queues = Number(modelStats.queues ?? categoryCounts.queue) || 0;
    const quotas = Number(modelStats.quotaExhausted ?? categoryCounts.quota_exhausted) || 0;
    const failures = Number(modelStats.failures ?? modelStats.count) || 0;
    // 获取或创建供应商聚合桶。
    const bucket = byProvider.get(provider) || {
      provider,
      rateLimits: 0,
      queues: 0,
      quotas: 0,
      failures: 0,
      globalEvents: 0,
      accountsLocked: 0,
      maxRetryAfterSeconds: 0,
      models: new Set(),
      lastSeen: null,
      lastEntryId: null,
      lastLineIndex: null,
    };
    // 累加故障计数；供应商级桶和模型级桶覆盖的行互斥，不会重复计数。
    bucket.rateLimits += rateLimits;
    bucket.queues += queues;
    bucket.quotas += quotas;
    bucket.failures += failures;
    bucket.globalEvents += Number(modelStats.globalEvents ?? modelStats.globalCount) || 0;
    bucket.accountsLocked += Number(modelStats.accountsLocked ? 1 : modelStats.accountsLockedCount) || 0;
    bucket.maxRetryAfterSeconds = Math.max(bucket.maxRetryAfterSeconds, Number(modelStats.maxRetryAfterSeconds) || 0);
    // 记录受影响的模型（供应商级桶只有供应商名）。
    if (identity.name) bucket.models.add(rawKey);
    // 保留最近一次事件的定位信息，作为证据和幂等键。
    const seen = modelStats.lastSeen || modelStats.lastAt || null;
    if (!bucket.lastSeen || (seen && Date.parse(seen) > Date.parse(bucket.lastSeen))) {
      bucket.lastSeen = seen || bucket.lastSeen;
      bucket.lastEntryId = modelStats.lastEntryId ?? bucket.lastEntryId;
      bucket.lastLineIndex = modelStats.lastLineIndex ?? bucket.lastLineIndex;
    }
    byProvider.set(provider, bucket);
  }
  // 为每个供应商生成最多一条建议。
  for (const bucket of byProvider.values()) {
    // 不在候选范围内的供应商计数，便于页面解释过滤原因。
    if (!isProviderAllowed(bucket.provider, bucket.models)) {
      ignoredByScope += 1;
      continue;
    }
    // 明确的全账号、全局队列或 Retry-After 可立即建议暂停。
    const explicitGlobal = bucket.globalEvents > 0 || bucket.accountsLocked > 0;
    // 普通失败需要达到阈值，单次抖动不自动停用。
    const shouldPause = bucket.quotas > 0 || bucket.rateLimits > 0 || bucket.queues > 0 || explicitGlobal || bucket.failures >= failureThreshold;
    // 不满足条件时不生成动作。
    if (!shouldPause) continue;
    // 选择最能解释动作的类别。
    const category = bucket.quotas > 0 ? "quota_exhausted" : bucket.queues > 0 ? "queue" : "short_rate_limit";
    // 事件身份只使用内部 ID、时间和类别，不保存日志原文或账号信息。
    const eventKey = bucket.lastEntryId != null
      ? `entry:${bucket.lastEntryId}`
      : `time:${bucket.lastSeen || "unknown"}|category:${category}|line:${bucket.lastLineIndex ?? "unknown"}`;
    // 构造证据对象，只保存聚合计数而不保存日志原文。
    const evidence = {
      eventKey,
      category,
      provider: bucket.provider,
      models: [...bucket.models].slice(0, 20),
      rateLimits: bucket.rateLimits,
      queues: bucket.queues,
      quotas: bucket.quotas,
      failures: bucket.failures,
      globalEvents: bucket.globalEvents,
      accountsLocked: bucket.accountsLocked ? 1 : 0,
      lastAt: bucket.lastSeen || null,
    };
    // 计算建议时长。
    const durationSeconds = resolvePauseSeconds({ retryAfterSeconds: bucket.maxRetryAfterSeconds }, options.settings);
    // 添加供应商级暂停建议；是否实际执行由授权和动作服务决定。
    suggestions.push({
      type: "pause_model",
      // 供应商级动作直接以 provider 作为目标，作用于该供应商下所有模型。
      model: bucket.provider,
      provider: bucket.provider,
      scope: "optimizer",
      durationSeconds,
      reason: bucket.quotas > 0 ? "检测到免费额度或周期额度耗尽" : bucket.queues > 0 ? "检测到供应商排队或模型锁" : "检测到限流或连续失败",
      confidence: explicitGlobal || bucket.rateLimits > 0 || bucket.quotas > 0 ? 0.8 : 0.55,
      eventKey,
      evidence,
      source: "rule",
      evidenceKeys: [`provider:${bucket.provider}`, `category:${category}`],
    });
  }
  // 返回建议、生成方式和过滤诊断。
  return { suggestions, source: "rule", diagnostics: { ignoredByScope, providers: byProvider.size } };
}

// 校验 AI 返回的建议，拒绝越界模型、非法动作和异常时长。
export function sanitizeAiSuggestions(rawSuggestions, options = {}) {
  // 非数组输入没有可采用建议。
  if (!Array.isArray(rawSuggestions)) return { accepted: [], rejected: [{ reason: "suggestions_not_array" }] };
  // 保存通过校验的建议。
  const accepted = [];
  // 保存拒绝原因，供面板展示。
  const rejected = [];
  // 允许的模型集合由调用方根据当前候选生成。
  const allowedModels = options.allowedModels instanceof Set ? options.allowedModels : null;
  // 允许的组合集合由授权配置生成。
  const allowedCombos = options.allowedCombos instanceof Set ? options.allowedCombos : null;
  // 逐条校验并限制数量。
  rawSuggestions.slice(0, 50).forEach((item, index) => {
    // 空项直接拒绝。
    if (!item || typeof item !== "object") {
      rejected.push({ index, reason: "invalid_item" });
      return;
    }
    // 不支持的动作类型拒绝。
    if (!ACTION_TYPES.has(item.type)) {
      rejected.push({ index, reason: "unsupported_type" });
      return;
    }
    // none 只作为观察结论，不产生实际动作。
    if (item.type === "none") return;
    // 规范化模型名。
    const model = normalizeModelKey(item.model);
    // 模型为空或超出候选范围时拒绝。
    if (!model || !isModelAllowed(model, allowedModels)) {
      rejected.push({ index, reason: "model_out_of_scope", model: model || null });
      return;
    }
    // 如果指定组合，必须在授权组合范围内。
    if (item.comboName && allowedCombos && !allowedCombos.has(item.comboName)) {
      rejected.push({ index, reason: "combo_out_of_scope", comboName: item.comboName });
      return;
    }
    // 时长仅对暂停动作有意义，并使用同一夹取规则。
    const durationSeconds = item.type === "pause_model"
      ? resolvePauseSeconds({ retryAfterSeconds: item.durationSeconds }, options.settings)
      : undefined;
    // 只保留安全的文本理由，递归脱敏掉邮箱、密钥、对话正文等敏感内容。
    const reason = typeof item.reason === "string"
      ? redactOptimizerText(item.reason.slice(0, 300))
      : "AI 建议";
    // evidence 先提取白名单字段，再对字符串递归脱敏。
    let evidence = {};
    if (item.evidence && typeof item.evidence === "object" && !Array.isArray(item.evidence)) {
      evidence = Object.fromEntries(
        Object.entries(item.evidence)
          .filter(([key]) => ALLOWED_EVIDENCE_KEYS.has(key))
          .map(([key, value]) => [key, redactOptimizerText(value)]),
      );
      // 空对象用原始 JSON 截断兜底。
      if (Object.keys(evidence).length === 0) evidence = {};
    }
    // 生成可执行建议。
    accepted.push({
      type: item.type,
      model,
      comboName: typeof item.comboName === "string" ? item.comboName : null,
      durationSeconds,
      // AI 重排优先级只允许 0～100，缺省 20；其他动作忽略但不影响建议。
      priority: Number.isFinite(Number(item.priority)) ? Math.max(0, Math.min(100, Number(item.priority))) : 20,
      reason,
      confidence: Math.max(0, Math.min(1, Number(item.confidence) || 0.5)),
      evidence,
      source: "ai",
      evidenceKeys: Array.isArray(item.evidenceKeys) ? item.evidenceKeys.slice(0, 10).filter((key) => typeof key === "string").map((key) => key.slice(0, 120)) : [],
    });
  });
  // 返回采用和拒绝结果。
  return { accepted, rejected };
}

// 从脱敏统计生成简短中文摘要。
export function buildAnalysisSummary(stats = {}, degradation = []) {
  // 统计涉及模型数。
  const modelCount = stats.models?.length || (stats.byModel ? Object.keys(stats.byModel).length : 0);
  // 汇总限流事件。
  const rateLimits = stats.totals?.shortRateLimits || stats.byCategory?.short_rate_limit || 0;
  // 汇总排队事件。
  const queues = stats.totals?.queues || stats.byCategory?.queue || 0;
  // 汇总额度耗尽事件。
  const quotas = stats.totals?.quotaExhausted || stats.byCategory?.quota_exhausted || 0;
  // 生成基础摘要。
  const parts = [`分析 ${stats.totalLines || 0} 行日志，覆盖 ${modelCount} 个模型`, `限流 ${rateLimits} 次`, `排队/锁 ${queues} 次`, `额度耗尽 ${quotas} 次`];
  // 有降级时追加说明。
  if (degradation.length) parts.push(`AI 降级 ${degradation.length} 项`);
  // 返回可读文本。
  return `${parts.join("，")}。`;
}
