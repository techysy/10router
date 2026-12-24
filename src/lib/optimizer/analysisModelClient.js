// 分析模型客户端：按“具体模型候选链”逐个直连本机 OpenAI 兼容入口。
// 不经过 SSE 聊天链，不复用用户对话上下文；支持单次超时、整轮总预算、最多尝试次数和每次输出上限。
import { buildInternalHeaders, getOptimizerBaseUrl } from "@/sse/services/optimizerInternal.js";
import { ANALYSIS_BUDGET_DEFAULTS } from "@/lib/optimizer/analysisTarget.js";
import { inspectModelRateLimits } from "open-sse/services/modelRateLimitCooldown.js";

// 默认分析调用超时（毫秒）。
export const DEFAULT_ANALYSIS_TIMEOUT_MS = ANALYSIS_BUDGET_DEFAULTS.timeoutMs;

// 解析分析模型候选顺序：主模型优先，其后为去重后的 fallbackOrder，最多 5 个。
export function resolveAnalysisCandidates(config = {}, fallbackModel = "") {
  // 候选列表。
  const list = [];
  // 主模型依次取 analysisModel.model、analysisModel.routerModel、旧配置 routerModel。
  const primary = config?.model || config?.routerModel || fallbackModel;
  // 主模型存在时先加入。
  if (typeof primary === "string" && primary.trim()) list.push(primary.trim());
  // 追加 fallback 列表并去重。
  for (const item of Array.isArray(config?.fallbackOrder) ? config.fallbackOrder : []) {
    // 非字符串或空串跳过。
    if (typeof item !== "string" || !item.trim()) continue;
    // 已存在则不重复追加。
    if (!list.includes(item.trim())) list.push(item.trim());
  }
  // 返回候选顺序，最多 5 个。
  return list.slice(0, 5);
}

// 把处于限流冷却中的供应商候选移到链尾：优先尝试已知可用的上游。
function orderCandidatesByCooldown(candidates) {
  // 读取进程内供应商冷却状态。
  const inspection = inspectModelRateLimits(candidates);
  // 没有冷却候选时保持原顺序。
  if (!inspection.cooling?.length) return candidates;
  // 冷却中的具体模型集合，由冷却记录直接给出，避免重新解析供应商别名。
  const coolingModels = new Set(inspection.cooling.flatMap((record) => record.models || []));
  // 可请求候选与冷却候选分组，各自保持相对顺序。
  const ready = [];
  const cooling = [];
  // 逐个候选分流。
  for (const model of candidates) {
    if (coolingModels.has(model)) cooling.push(model);
    else ready.push(model);
  }
  // 非冷却在前、冷却在后。
  return [...ready, ...cooling];
}

// 从响应 JSON 中提取助手文本，兼容字符串与分片内容。
function extractContent(data) {
  // 读取第一个 choice 的 message.content。
  const content = data?.choices?.[0]?.message?.content;
  // 字符串直接返回。
  if (typeof content === "string") return content;
  // 分片内容只拼接文本片段。
  if (Array.isArray(content)) return content.map((part) => (typeof part?.text === "string" ? part.text : "")).join("");
  // 兼容 output_text 字段。
  return typeof data?.output_text === "string" ? data.output_text : "";
}

// 判断错误是否为超时/取消。
function isTimeoutError(error) {
  // AbortSignal.timeout 抛出 TimeoutError，外部取消抛出 AbortError。
  return error?.name === "TimeoutError" || error?.name === "AbortError";
}

// 把可选数值收敛为正数，非法值回落到默认值。
function positiveNumber(value, fallback) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? numeric : fallback;
}

// 调用分析模型：按候选顺序尝试；受最多尝试次数与整轮总预算约束。
export async function callAnalysisModel({
  config = {},
  messages = [],
  signal,
  maxTokens,
  timeoutMs,
  totalTimeoutMs,
  maxAttempts,
  fetchImpl,
  deps = {},
  aiTarget,
} = {}) {
  // 解析候选模型顺序；运行时只接受具体模型，不把组合名发进请求体。
  // 限流冷却中的供应商排在链尾，避免把有限尝试次数先耗在已知限流的上游。
  const candidates = orderCandidatesByCooldown(resolveAnalysisCandidates(config));
  // 本次配置目标：组合名或主模型 ID，用于记录归因。
  const target = aiTarget || (config.source?.type === "combo" ? config.source.comboName : "") || config.model || null;
  // 无可用模型直接失败。
  if (!candidates.length) return { ok: false, error: "no_analysis_model", skipped: "no_analysis_model", attempts: [], aiTarget: target };
  // 可注入时钟，便于测试预算耗尽。
  const now = typeof deps.now === "function" ? deps.now : Date.now;
  // 单次超时：显式参数 > 配置 > 环境变量 > 默认值。
  const perAttemptTimeout = positiveNumber(timeoutMs, positiveNumber(config.timeoutMs, positiveNumber(process.env.AUTO_OPTIMIZER_ANALYSIS_TIMEOUT_MS, DEFAULT_ANALYSIS_TIMEOUT_MS)));
  // 整轮总预算：显式参数 > 配置 > 默认 45 秒。
  const totalBudget = positiveNumber(totalTimeoutMs, positiveNumber(config.totalTimeoutMs, ANALYSIS_BUDGET_DEFAULTS.totalTimeoutMs));
  // 最多尝试次数：显式参数 > 配置 > 默认 3 次，且不超过候选数量。
  const attemptLimit = Math.min(Math.max(Math.round(positiveNumber(maxAttempts, positiveNumber(config.maxAttempts, ANALYSIS_BUDGET_DEFAULTS.maxAttempts))), 1), candidates.length);
  // 每次输出上限：显式参数 > 配置 > 默认 1200 tokens。
  const outputLimit = Math.round(positiveNumber(maxTokens, positiveNumber(config.maxOutputTokens, ANALYSIS_BUDGET_DEFAULTS.maxOutputTokens)));
  // 注入的 fetch 优先，生产使用全局 fetch。
  const request = fetchImpl || fetch;
  // 构造内部鉴权头（可注入）。
  const headers = await (deps.buildHeaders || buildInternalHeaders)();
  // 本机服务地址（可注入）。
  const baseUrl = String(deps.baseUrl || getOptimizerBaseUrl()).replace(/\/+$/, "");
  // 记录每次尝试结果，便于记录详情与日志排查。
  const attempts = [];
  // 整轮开始时间。
  const roundStartedAt = now();
  // 总预算是否耗尽。
  let budgetExhausted = false;
  // 按候选顺序逐个尝试。
  for (const model of candidates) {
    // 达到最多尝试次数立即停止。
    if (attempts.length >= attemptLimit) break;
    // 剩余预算：不足则不再发起新的尝试。
    const remaining = totalBudget - (now() - roundStartedAt);
    if (remaining <= 0) {
      budgetExhausted = true;
      break;
    }
    // 单次超时不能超过剩余总预算。
    const attemptTimeout = Math.max(1, Math.min(perAttemptTimeout, remaining));
    // 单次尝试开始时间。
    const attemptStartedAt = now();
    try {
      // 单次调用超时信号。
      const timeoutSignal = AbortSignal.timeout(attemptTimeout);
      // 合并外部取消信号与超时信号。
      const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
      // 发起非流式聊天补全请求。
      const response = await request(`${baseUrl}/api/v1/chat/completions`, {
        method: "POST",
        headers,
        signal: combinedSignal,
        body: JSON.stringify({ model, stream: false, max_tokens: outputLimit, messages }),
      });
      // 读取响应文本。
      const raw = await response.text();
      // 非 2xx 记录状态并尝试下一个候选。
      if (!response.ok) {
        attempts.push({ model, ok: false, status: response.status, durationMs: now() - attemptStartedAt, promptTokens: null, completionTokens: null, error: `http_${response.status}` });
        continue;
      }
      // 解析响应 JSON。
      let data = null;
      try {
        data = raw ? JSON.parse(raw) : null;
      } catch {
        attempts.push({ model, ok: false, status: response.status, durationMs: now() - attemptStartedAt, promptTokens: null, completionTokens: null, error: "invalid_json" });
        continue;
      }
      // 提取助手文本。
      const content = extractContent(data);
      // 空内容视为失败并尝试下一个候选。
      if (!String(content || "").trim()) {
        attempts.push({ model, ok: false, status: response.status, durationMs: now() - attemptStartedAt, promptTokens: null, completionTokens: null, error: "empty_content" });
        continue;
      }
      // 成功记录本次用量与耗时。
      const usage = data?.usage || null;
      attempts.push({
        model,
        ok: true,
        status: response.status,
        durationMs: now() - attemptStartedAt,
        promptTokens: Number.isFinite(Number(usage?.prompt_tokens)) ? Number(usage.prompt_tokens) : null,
        completionTokens: Number.isFinite(Number(usage?.completion_tokens)) ? Number(usage.completion_tokens) : null,
        error: null,
      });
      // 汇总所有尝试中已知的 usage。
      const totals = summarizeAttempts(attempts);
      // 返回内容、用量、实际模型与尝试明细。
      return { ok: true, model, content, usage, attempts, aiTarget: target, durationMs: now() - roundStartedAt, ...totals };
    } catch (error) {
      // 超时/取消归为 timeout，其余保留原始错误信息。
      const reason = isTimeoutError(error) ? "timeout" : (error?.message || "network_error");
      // 记录失败并继续降级。
      attempts.push({ model, ok: false, status: null, durationMs: now() - attemptStartedAt, promptTokens: null, completionTokens: null, error: reason });
    }
  }
  // 全部候选失败或预算耗尽：返回明确原因，供记录与页面展示。
  const totals = summarizeAttempts(attempts);
  return {
    ok: false,
    error: attempts[attempts.length - 1]?.error || "analysis_failed",
    skipped: budgetExhausted ? "budget_exhausted" : "all_candidates_unreachable",
    attempts,
    aiTarget: target,
    durationMs: now() - roundStartedAt,
    ...totals,
  };
}

// 汇总多次尝试中已知的 token 用量。
function summarizeAttempts(attempts) {
  let promptTokens = 0;
  let completionTokens = 0;
  let usageComplete = attempts.length > 0;
  for (const attempt of attempts) {
    const prompt = attempt?.promptTokens;
    const completion = attempt?.completionTokens;
    // null/undefined 表示上游没有返回用量，不能按 0 计入。
    if (prompt === null || prompt === undefined || !Number.isFinite(Number(prompt))) usageComplete = false;
    else promptTokens += Number(prompt);
    if (completion === null || completion === undefined || !Number.isFinite(Number(completion))) usageComplete = false;
    else completionTokens += Number(completion);
  }
  return { totalPromptTokens: promptTokens, totalCompletionTokens: completionTokens, usageComplete };
}

// 从配置或设置中解析分析模型配置：新字段 analysisModel 优先，回退旧 routerModel。
export function resolveAnalysisModelConfig(settings = {}) {
  // 新配置存在且为对象时优先使用。
  const analysis = settings?.analysisModel;
  // 新配置里合并主模型、fallback 顺序与预算。
  if (analysis && typeof analysis === "object") {
    return {
      model: analysis.model || settings.routerModel || "",
      fallbackOrder: Array.isArray(analysis.fallbackOrder) ? analysis.fallbackOrder : [],
      timeoutMs: Number(analysis.timeoutMs) || 0,
      totalTimeoutMs: Number(analysis.totalTimeoutMs) || ANALYSIS_BUDGET_DEFAULTS.totalTimeoutMs,
      maxAttempts: Number(analysis.maxAttempts) || ANALYSIS_BUDGET_DEFAULTS.maxAttempts,
      maxOutputTokens: Number(analysis.maxOutputTokens) || ANALYSIS_BUDGET_DEFAULTS.maxOutputTokens,
      source: analysis.source && typeof analysis.source === "object" ? analysis.source : { type: "model" },
    };
  }
  // 仅有旧 routerModel 时作为单模型使用。
  return {
    model: settings?.routerModel || "",
    fallbackOrder: [],
    timeoutMs: 0,
    totalTimeoutMs: ANALYSIS_BUDGET_DEFAULTS.totalTimeoutMs,
    maxAttempts: ANALYSIS_BUDGET_DEFAULTS.maxAttempts,
    maxOutputTokens: ANALYSIS_BUDGET_DEFAULTS.maxOutputTokens,
    source: { type: "model" },
  };
}
