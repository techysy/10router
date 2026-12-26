// 实时规则解析：请求报错未命中规则后异步触发，模板优先，未命中才调 AI。
// 同签名单飞 + 短期缓存 + 每日配额，避免错误风暴放大 token 消耗。
import { getSettings } from "@/lib/db/repos/settingsRepo.js";
import { normalizeErrorSignature } from "./errorSignature.js";
import { matchTemplate } from "./ruleTemplates.js";
import { buildInductionPrompt, parseInductionJson, validateInductionOutput } from "./ruleInduction.js";
import { callAnalysisModel, resolveAnalysisModelConfig } from "./analysisModelClient.js";
import { canAttemptAiInduction, consumeAiDailyQuota, DEFAULT_AI_DAILY_LIMIT, AI_MAX_ATTEMPTS_PER_SIGNATURE } from "./aiInductionQuota.js";
import { persistAutoRule } from "./autoRuleWriter.js";
import { formatRuleEngineLine } from "./ruleEngineLog.js";
import { insertAnalysisRecord } from "./analysisRecordRepository.js";

// 成功缓存 5 分钟，失败缓存 10 分钟；同签名重复错误直接复用结果。
const SUCCESS_CACHE_MS = 5 * 60 * 1000;
const FAILURE_CACHE_MS = 10 * 60 * 1000;

// 同签名单飞表：signature → Promise。
const inflight = new Map();
// 结果缓存：signature → { result, expiresAt }。
const cache = new Map();
// AI 归纳尝试记录：signature → { aiAttemptCount, lastAiAttemptAt }，用于 1 小时退避与单签名 3 次上限。
const aiAttempts = new Map();
// 设置短缓存，避免每条错误都读一次数据库。
let settingsCache = { value: null, loadedAt: 0 };

// 读取优化器设置（30 秒缓存，可注入）。
async function readSettings(deps) {
  // 调用方显式传入时优先。
  if (deps.settings) return deps.settings.autoOptimizer || deps.settings;
  // 缓存新鲜时直接复用。
  if (settingsCache.value && Date.now() - settingsCache.loadedAt < 30 * 1000) return settingsCache.value;
  // 读取数据库设置。
  const settings = await (deps.getSettings || getSettings)();
  // 只缓存 autoOptimizer 段。
  settingsCache = { value: settings.autoOptimizer || {}, loadedAt: Date.now() };
  return settingsCache.value;
}

// 根据结果推断分析阶段，写入分析记录供页面筛选。
function stageOf(result = {}) {
  if (result.result === "skipped_quota") return "quota";
  if (result.result === "skipped_no_model") return "ai";
  if (result.result === "ai_failed" || result.result === "invalid_ai_output") return "ai";
  if (result.result === "error") return "error";
  if (result.source === "template") return "template";
  return "ai";
}

// 把实时解析结果落成一条分析记录；失败不影响主流程。
async function recordOutcome(input, result, deps) {
  // 显式关闭记录时直接返回。
  if (deps.recordAnalysis === false) return;
  // 选择记录函数（可注入测试）。
  const record = deps.recordAnalysis || insertAnalysisRecord;
  // 组装记录。
  const entryFingerprint = input.entryFingerprint || result.signature || null;
  const recordRow = {
    source: "realtime",
    traceId: input.traceId || null,
    requestId: input.requestId || null,
    entryId: input.entryId || null,
    entryFingerprint,
    provider: result.provider || null,
    model: input.model || null,
    statusCode: result.status ?? null,
    signature: result.signature || null,
    rawLine: input.rawText || input.rawLine || null,
    stage: stageOf(result),
    result: result.result || result.skipped || "unknown",
    reason: result.reason || null,
    ruleId: result.ruleId || null,
    category: result.category || null,
    action: result.action || null,
    aiModel: result.aiModel || null,
    aiTarget: result.aiTarget || null,
    attempts: Array.isArray(result.attempts) ? result.attempts : null,
    promptTokens: result.promptTokens ?? null,
    completionTokens: result.completionTokens ?? null,
    durationMs: result.durationMs ?? null,
    createdAt: new Date(input.nowMs || Date.now()).toISOString(),
  };
  // 落库失败只忽略，不影响解析结果。
  try {
    await record(recordRow);
  } catch {
    // 记录失败不向上抛出。
  }
}

// 输出一条实时解析结果日志，便于日志页按前缀观察。
function logParseOutcome(outcome = {}) {
  console.log(formatRuleEngineLine("ANALYZE_CANDIDATE", {
    jobId: "realtime",
    provider: outcome.provider,
    category: outcome.category,
    action: outcome.action,
    source: outcome.source || "auto",
    verdict: outcome.result || outcome.skipped || "unknown",
    reason: outcome.reason,
  }));
}

// 把输入整理为解析上下文：归一化签名 + 最多 5 条截断样本。
function buildContext(input = {}, nowMs = Date.now()) {
  // 已归一化结果优先，否则重新归一化。
  const normalized = input.normalized || normalizeErrorSignature({
    provider: input.provider,
    status: input.status ?? input.statusCode,
    rawText: input.rawText || input.rawLine || "",
    headers: input.headers,
    nowMs,
  });
  // 样本来源：显式 samples 优先，其次原始错误正文。
  const sampleSource = Array.isArray(input.samples) && input.samples.length
    ? input.samples
    : [input.rawText || input.rawLine || ""];
  // 去空、去重、截断，最多 5 条。
  const samples = [...new Set(sampleSource.filter((item) => typeof item === "string" && item.trim()).map((item) => item.slice(0, 300)))].slice(0, 5);
  // 返回上下文。
  return { normalized, samples, nowMs };
}

// 把上游 Retry-After / resetAt 换算成冷却窗口；没有明确信号时返回 0 交给类别默认。
function resolveRateLimitTtlMs(normalized = {}, nowMs = Date.now()) {
  // 上游可能给出相对秒数或绝对时间。
  const retryAfterMs = Number(normalized.extracted?.retryAfterMs) || 0;
  const resetAtMs = Number(normalized.extracted?.resetAtMs) || 0;
  // 绝对时间换算成剩余毫秒。
  const resetDeltaMs = resetAtMs > nowMs ? resetAtMs - nowMs : 0;
  // 取较强的信号。
  return Math.max(retryAfterMs, resetDeltaMs);
}

// 执行一次解析：模板 → AI → 写规则；所有分支都返回可记录的结果。
async function runParse(input, deps) {
  // 当前时间。
  const nowMs = Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
  // 构造上下文。
  const { normalized, samples } = buildContext(input, nowMs);
  // 公共字段。
  const base = {
    provider: normalized.providerCanonical,
    status: normalized.status,
    signature: normalized.signature,
    model: input.model || null,
    traceId: input.traceId || null,
  };
  // 设置读取失败按未配置处理，不阻塞请求。
  const settings = await readSettings(deps).catch(() => ({}));
  // 总开关关闭时不解析。
  if (settings.enabled === false) return { ok: false, skipped: "disabled", reason: "optimizer_disabled", ...base };
  // 模板优先：命中直接写规则，不调 AI。
  const template = matchTemplate({
    provider: normalized.providerCanonical,
    status: normalized.status,
    rawText: samples.join("\n"),
    signature: normalized.signature,
  });
  if (template) {
    // 写入模板规则；限流类同样落 cooldown 规则，写入后立即刷新运行时。
    const saved = await (deps.persistRule || persistAutoRule)({
      ...template,
      provider: normalized.providerCanonical,
      signature: normalized.signature,
      source: "template",
      // 上游明确恢复时间优先；模板自带的有界 TTL（模型不可用类 avoid）优先于类别默认值。
      ttlMs: Number(template.ttlMs) > 0 ? Number(template.ttlMs) : resolveRateLimitTtlMs(normalized, nowMs),
    }, { source: "template", now: new Date(nowMs).toISOString(), upsertRule: deps.upsertRule, refreshRuntime: deps.refreshRuntime });
    // 返回写入结果。
    return {
      ok: Boolean(saved?.ok),
      result: saved?.action === "updated" ? "rule_updated" : "rule_created",
      source: "template",
      category: template.category,
      action: template.action,
      ruleId: saved?.rule?.ruleId || null,
      reason: saved?.reason || template.reason,
      ...base,
    };
  }
  // 解析分析模型配置。
  const config = resolveAnalysisModelConfig(settings);
  // 未配置模型时不调 AI，明确记录原因。
  if (!config.model) return { ok: false, skipped: "no_model", result: "skipped_no_model", reason: "analysis_model_not_configured", ...base };
  // 单签名 AI 归纳退避：1 小时内不重复尝试，单签名最多 3 次，避免失败签名无限消耗 token。
  const attemptStore = deps.aiAttempts instanceof Map ? deps.aiAttempts : aiAttempts;
  // 优先读取持久化尝试记录（跨重启生效），否则回退到进程内记录。
  const persistedAttempt = deps.loadAttemptRecord
    ? await deps.loadAttemptRecord(normalized.signature).catch(() => null)
    : null;
  const attemptRecord = persistedAttempt || attemptStore.get(normalized.signature) || {};
  const gate = (deps.canAttemptAiInduction || canAttemptAiInduction)({ record: attemptRecord, nowMs });
  if (!gate.allowed) {
    // 次数上限：把持久化队列状态标记为 exhausted，之后不再自动识别。
    if (gate.reason === "max_attempts" && deps.saveAttempt) {
      await deps.saveAttempt(normalized.signature, {
        aiAttemptCount: Number(attemptRecord.aiAttemptCount) || AI_MAX_ATTEMPTS_PER_SIGNATURE,
        lastAiAttemptAt: attemptRecord.lastAiAttemptAt || new Date(nowMs).toISOString(),
        queueStatus: "exhausted",
      }).catch(() => null);
    }
    // 退避/次数上限都不写入缓存，时间窗口过后仍可重新触发。
    return { ok: false, skipped: "ai_backoff", result: "skipped_ai_backoff", reason: gate.reason, ...base };
  }
  // 每日配额：超限只记录，不调用 AI。
  const quotaLimit = Number.isFinite(Number(settings.aiDailyLimit)) ? Number(settings.aiDailyLimit) : DEFAULT_AI_DAILY_LIMIT;
  const quota = (deps.consumeQuota || consumeAiDailyQuota)({
    nowMs,
    limit: quotaLimit,
    ...(deps.quotaStore ? { store: deps.quotaStore } : {}),
  });
  if (!quota.allowed) return { ok: false, skipped: "quota", result: "skipped_quota", reason: "daily_ai_quota_exhausted", ...base };
  // 配额通过后再计一次尝试：失败/非法输出同样消耗一次退避额度。
  const nextAttempt = {
    aiAttemptCount: (Number(attemptRecord.aiAttemptCount) || 0) + 1,
    lastAiAttemptAt: new Date(nowMs).toISOString(),
  };
  // 达到上限时同步标记队列状态，页面上不再显示为待识别。
  nextAttempt.queueStatus = nextAttempt.aiAttemptCount >= AI_MAX_ATTEMPTS_PER_SIGNATURE ? "exhausted" : "collecting";
  // 更新进程内记录。
  attemptStore.set(normalized.signature, nextAttempt);
  // 持久化尝试记录，跨重启继续累计，次数到达上限后自动停止识别。
  if (deps.saveAttempt) await deps.saveAttempt(normalized.signature, nextAttempt).catch(() => null);
  // 构造提示词（只带签名与样本）。
  const messages = buildInductionPrompt({ signature: normalized.signature, samples });
  // 调用分析模型。
  const startedAt = Date.now();
  let modelResult;
  try {
    modelResult = await (deps.callModel || callAnalysisModel)({ config, messages });
  } catch (error) {
    return { ok: false, skipped: "model_error", result: "ai_failed", reason: error?.message || "model_error", ...base };
  }
  // 模型失败：优先记录预算/全不可达原因，并带上每次尝试明细。
  if (!modelResult?.ok) return {
    ok: false,
    skipped: "model_error",
    result: "ai_failed",
    reason: modelResult?.skipped || modelResult?.error || "model_error",
    aiModel: modelResult?.model || null,
    aiTarget: modelResult?.aiTarget || null,
    attempts: modelResult?.attempts || null,
    promptTokens: modelResult?.totalPromptTokens ?? null,
    completionTokens: modelResult?.totalCompletionTokens ?? null,
    usageComplete: modelResult?.usageComplete ?? false,
    durationMs: Date.now() - startedAt,
    ...base,
  };
  // 解析并校验输出。
  const validated = validateInductionOutput(parseInductionJson(modelResult.content), samples);
  if (!validated.ok) {
    return { ok: false, skipped: "invalid_output", result: "invalid_ai_output", reason: validated.errors.join(","), aiModel: modelResult.model || null, durationMs: Date.now() - startedAt, ...base };
  }
  // AI 判定为限流类时同样写入带 TTL 的 cooldown 规则，立即进入请求路径。
  // 写入 AI 规则（同 ruleKey 覆盖）。
  const saved = await (deps.persistRule || persistAutoRule)({
    provider: normalized.providerCanonical,
    category: validated.rule.category,
    action: validated.rule.action,
    signature: normalized.signature,
    confidence: validated.rule.confidence,
    match: validated.rule.match,
    extract: validated.rule.extract,
    reason: validated.rule.reason,
    source: "auto",
    // 限流类别按上游恢复时间起算，其余类别忽略该值。
    ttlMs: resolveRateLimitTtlMs(normalized, nowMs),
  }, { source: "auto", now: new Date(nowMs).toISOString(), upsertRule: deps.upsertRule, refreshRuntime: deps.refreshRuntime });
  // 返回最终结果，包含 token 用量供上层记录。
  return {
    ok: Boolean(saved?.ok),
    result: saved?.ok ? (saved.action === "updated" ? "rule_updated" : "rule_created") : "error",
    source: "auto",
    category: validated.rule.category,
    action: validated.rule.action,
    ruleId: saved?.rule?.ruleId || null,
    reason: saved?.reason || validated.rule.reason,
    aiModel: modelResult.model || null,
    aiTarget: modelResult.aiTarget || null,
    attempts: modelResult.attempts || null,
    promptTokens: modelResult.totalPromptTokens ?? modelResult.usage?.prompt_tokens ?? null,
    completionTokens: modelResult.totalCompletionTokens ?? modelResult.usage?.completion_tokens ?? null,
    usageComplete: modelResult.usageComplete ?? true,
    durationMs: Date.now() - startedAt,
    ...base,
  };
}

// 触发一次实时解析：缓存 → 单飞 → 执行；任何异常都不向调用方抛出。
export async function triggerRealtimeParse(input = {}, deps = {}) {
  // 构造上下文取签名。
  const { normalized } = buildContext(input, Number.isFinite(input.nowMs) ? input.nowMs : Date.now());
  const signature = normalized.signature;
  // 没有签名无法归并，直接返回。
  if (!signature) return { ok: false, skipped: "no_signature", reason: "signature_unavailable" };
  // 缓存命中：仍然为本次日志落一条记录，避免“第二次报错查不到”。
  const cached = cache.get(signature);
  if (cached && cached.expiresAt > Date.now()) {
    const repeat = {
      ...cached.result,
      // 终态标记为重复命中缓存，保留原解析结果供排查。
      result: "skipped_duplicate_live",
      reason: "cached_recent_parse",
      durationMs: 0,
      cachedResult: cached.result?.result || cached.result?.skipped || null,
    };
    // 记录本次重复日志并输出日志。
    await recordOutcome(input, repeat, deps);
    logParseOutcome(repeat);
    return cached.result;
  }
  // 同签名已有解析进行中时复用同一个 Promise，但每个等待者都要留下自己的记录。
  if (inflight.has(signature)) {
    const shared = await inflight.get(signature);
    // 等待者复用首个解析结果，必须标记为重复而不是伪装成自己创建了规则。
    const repeat = {
      ...shared,
      result: "skipped_duplicate_live",
      reason: "inflight_duplicate",
      durationMs: 0,
      cachedResult: shared?.result || shared?.skipped || null,
    };
    // 每条并发日志各落一条记录，满足按单条日志追溯。
    await recordOutcome(input, repeat, deps);
    logParseOutcome(repeat);
    return repeat;
  }
  // 启动解析任务。
  const promise = runParse({ ...input, normalized }, deps)
    .catch((error) => ({ ok: false, skipped: "exception", result: "error", reason: error?.message || "realtime_parse_failed", provider: normalized.providerCanonical, signature, status: normalized.status }))
    .then(async (result) => {
      // 日志输出所有终态。
      logParseOutcome(result);
      // 每条终态落一条分析记录（逐条日志可查）。
      await recordOutcome(input, result, deps);
      // 成功/失败都短期缓存，避免同签名风暴；跳过配额/禁用/退避不缓存，便于窗口过后重试。
      if (!["quota", "disabled", "ai_backoff"].includes(result.skipped)) {
        cache.set(signature, { result, expiresAt: Date.now() + (result.ok ? SUCCESS_CACHE_MS : FAILURE_CACHE_MS) });
      }
      return result;
    })
    .finally(() => {
      // 释放单飞锁。
      inflight.delete(signature);
    });
  // 记录进行中的任务。
  inflight.set(signature, promise);
  return promise;
}

// 清空解析缓存与单飞状态（测试用）。
export function resetRealtimeParserState() {
  inflight.clear();
  cache.clear();
  aiAttempts.clear();
  settingsCache = { value: null, loadedAt: 0 };
}
