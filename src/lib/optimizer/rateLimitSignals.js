// 限流信号采集（第一阶段：确定性信号）。
// 只把供应商响应头、错误体字段和账号额度归一成「provider / account / model」维度的窗口状态，
// 不保存原始响应体，也不做任何推断；推断全部交给 rateLimitPrediction.js。
import { normalizeRateLimitProvider } from "open-sse/services/modelRateLimitCooldown.js";
// 复用引擎已有的“N 秒后重试”解析，避免宿主与引擎两套正则漂移。
import { extractRetrySeconds } from "open-sse/services/accountFallback.js";

// 窗口维度：请求数、token 数、输入/输出 token、账号额度比例、账号储值余额、账号每日赠送。
export const RATE_LIMIT_DIMENSIONS = Object.freeze({
  REQUESTS: "requests",
  TOKENS: "tokens",
  INPUT_TOKENS: "input_tokens",
  OUTPUT_TOKENS: "output_tokens",
  ACCOUNT_QUOTA: "account_quota",
  ACCOUNT_CREDIT: "account_credit",
  ACCOUNT_DAILY: "account_daily",
});

// 头字段到维度的映射；同一维度可以有多个别名（OpenAI 标准与 Anthropic 命名）。
const HEADER_SIGNALS = Object.freeze([
  {
    dimension: RATE_LIMIT_DIMENSIONS.REQUESTS,
    limit: ["x-ratelimit-limit", "x-ratelimit-limit-requests", "anthropic-ratelimit-requests-limit"],
    remaining: ["x-ratelimit-remaining", "x-ratelimit-remaining-requests", "anthropic-ratelimit-requests-remaining"],
    reset: ["x-ratelimit-reset", "x-ratelimit-reset-requests", "anthropic-ratelimit-requests-reset"],
  },
  {
    dimension: RATE_LIMIT_DIMENSIONS.TOKENS,
    limit: ["x-ratelimit-limit-tokens", "anthropic-ratelimit-tokens-limit"],
    remaining: ["x-ratelimit-remaining-tokens", "anthropic-ratelimit-tokens-remaining"],
    reset: ["x-ratelimit-reset-tokens", "anthropic-ratelimit-tokens-reset"],
  },
  {
    dimension: RATE_LIMIT_DIMENSIONS.INPUT_TOKENS,
    limit: ["anthropic-ratelimit-input-tokens-limit"],
    remaining: ["anthropic-ratelimit-input-tokens-remaining"],
    reset: ["anthropic-ratelimit-input-tokens-reset"],
  },
  {
    dimension: RATE_LIMIT_DIMENSIONS.OUTPUT_TOKENS,
    limit: ["anthropic-ratelimit-output-tokens-limit"],
    remaining: ["anthropic-ratelimit-output-tokens-remaining"],
    reset: ["anthropic-ratelimit-output-tokens-reset"],
  },
]);

// 错误体中的重试等待字段（秒或可解析时间）。
const BODY_RETRY_FIELDS = ["retryAfterSeconds", "retry_after_seconds"];
// 错误体中的绝对/相对重置字段。
const BODY_RESET_FIELDS = [
  "quotaResetAt", "quota_reset_at", "quotaResetTimeStamp", "quota_reset_time",
  "quotaResetSeconds", "quota_reset_seconds", "quotaResetDelay",
  "resetsAt", "resets_at", "resetAt", "reset_at", "resetTime", "reset_time",
];
// 错误体中的剩余额度字段（少见于错误体，但部分供应商会带）。
const BODY_REMAINING_FIELDS = ["remaining", "remainingRequests", "remaining_requests"];

// 头对象统一成可读取的小写键查找函数：兼容 Headers、普通对象与 Map。
function createHeaderReader(headers) {
  // 无头时返回空读取器。
  if (!headers) return () => null;
  // 标准 Headers 直接读取。
  if (typeof headers.get === "function") {
    return (name) => {
      const value = headers.get(name);
      return value === undefined || value === null ? null : String(value);
    };
  }
  // Map 形式。
  if (typeof headers.entries === "function") {
    const map = new Map();
    for (const [key, value] of headers.entries()) map.set(String(key).toLowerCase(), value);
    return (name) => {
      const value = map.get(name);
      return value === undefined || value === null ? null : String(value);
    };
  }
  // 普通对象：统一键为小写。
  const map = new Map();
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined || value === null) continue;
    map.set(String(key).toLowerCase(), Array.isArray(value) ? value[0] : value);
  }
  return (name) => {
    const value = map.get(name);
    return value === undefined || value === null ? null : String(value);
  };
}

// 解析正整数；非数字或负数返回 null。
function positiveInt(value) {
  // 空值视为缺失。
  if (value === undefined || value === null || value === "") return null;
  // 去掉数字中的逗号分隔（部分供应商给 1,000）。
  const numeric = Number(String(value).replace(/,/g, "").trim());
  // 只接受有限非负数。
  if (!Number.isFinite(numeric) || numeric < 0) return null;
  // 统一成整数。
  return Math.floor(numeric);
}

// 解析时长字符串（"1s" / "6m0s" / "1h2m3s" / "250ms"）为毫秒。
export function parseDurationMs(value) {
  // 空值无法解析。
  if (value === undefined || value === null) return null;
  // 纯数字按秒处理，避免把 "60" 当成 60 毫秒。
  const text = String(value).trim();
  if (!text) return null;
  // 纯数字：相对秒。
  if (/^\d+(?:\.\d+)?$/.test(text)) return Math.round(Number(text) * 1000);
  // 依次匹配所有 数字+单位 片段。
  const pattern = /(\d+(?:\.\d+)?)(ms|h|m|s)/g;
  let total = 0;
  let matched = "";
  let match;
  while ((match = pattern.exec(text)) !== null) {
    // 累积各片段。
    const amount = Number(match[1]);
    const unit = match[2];
    const factor = unit === "h" ? 3600000 : unit === "m" ? 60000 : unit === "s" ? 1000 : 1;
    total += amount * factor;
    matched += match[0];
  }
  // 必须完整覆盖输入，避免把无法识别的文本当成 0。
  if (!matched || matched.length !== text.length) return null;
  // 返回毫秒。
  return Number.isFinite(total) ? Math.round(total) : null;
}

// 把 reset 头归一成绝对毫秒时间戳：支持相对秒、Unix 秒、Unix 毫秒、时长串和 HTTP 日期。
export function parseResetAtMs(value, nowMs = Date.now()) {
  // 空值无法解析。
  if (value === undefined || value === null || value === "") return null;
  // 字符串先尝试时长串。
  const text = String(value).trim();
  if (!text) return null;
  // 纯数字按量级判断。
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const numeric = Number(text);
    // 毫秒级 Unix 时间戳。
    if (numeric > 1e12) return Math.round(numeric);
    // 秒级 Unix 时间戳（当前时间远大于 1e9）。
    if (numeric > 1e9) return Math.round(numeric * 1000);
    // 其余视为相对秒。
    return nowMs + Math.round(numeric * 1000);
  }
  // 时长串（例如 "1m30s"）。
  const duration = parseDurationMs(text);
  if (duration !== null) return nowMs + duration;
  // ISO / HTTP 日期。
  const date = Date.parse(text);
  return Number.isFinite(date) ? date : null;
}

// 解析 retry-after：数字按秒，其余交给日期解析。
function parseRetryAfterMs(value, nowMs) {
  // 空值返回 null。
  if (value === undefined || value === null || value === "") return null;
  // 数字按秒。
  if (/^\d+(?:\.\d+)?$/.test(String(value).trim())) return Math.max(0, Math.round(Number(value) * 1000));
  // 日期形式。
  const date = Date.parse(String(value));
  return Number.isFinite(date) ? Math.max(0, date - nowMs) : null;
}

// 读取一组头字段里第一个有值的字段，返回 { value, name }。
function firstHeader(reader, names) {
  for (const name of names) {
    const value = reader(name);
    if (value !== null && value !== undefined && String(value).trim() !== "") return { value, name };
  }
  return null;
}

// 从响应头提取窗口观测。
function extractHeaderObservations(reader, nowMs) {
  const observations = [];
  for (const spec of HEADER_SIGNALS) {
    const limit = firstHeader(reader, spec.limit);
    const remaining = firstHeader(reader, spec.remaining);
    const reset = firstHeader(reader, spec.reset);
    // 三个字段都没有时该维度没有可用信号。
    if (!limit && !remaining && !reset) continue;
    // 记录来源字段，便于面板解释信号从哪来。
    const sources = [limit, remaining, reset].filter(Boolean).map((item) => `header:${item.name}`);
    observations.push({
      dimension: spec.dimension,
      limit: limit ? positiveInt(limit.value) : null,
      remaining: remaining ? positiveInt(remaining.value) : null,
      resetAtMs: reset ? parseResetAtMs(reset.value, nowMs) : null,
      retryAfterMs: null,
      sources,
    });
  }
  // 标准 Retry-After 单独成一条 requests 观测（没有其他请求维度信号时）。
  const retryAfter = firstHeader(reader, ["retry-after"]);
  const retryAfterMsHeader = firstHeader(reader, ["retry-after-ms"]);
  const retryAfterMs = retryAfterMsHeader
    ? positiveInt(retryAfterMsHeader.value)
    : (retryAfter ? parseRetryAfterMs(retryAfter.value, nowMs) : null);
  if (retryAfterMs !== null && retryAfterMs > 0) {
    const requestObservation = observations.find((item) => item.dimension === RATE_LIMIT_DIMENSIONS.REQUESTS);
    if (requestObservation) {
      // 已有请求维度信号时只补 retry-after，不另建重复窗口。
      requestObservation.retryAfterMs = retryAfterMs;
      requestObservation.sources.push(`header:${retryAfterMsHeader ? "retry-after-ms" : "retry-after"}`);
    } else {
      observations.push({
        dimension: RATE_LIMIT_DIMENSIONS.REQUESTS,
        limit: null,
        remaining: null,
        resetAtMs: nowMs + retryAfterMs,
        retryAfterMs,
        sources: [`header:${retryAfterMsHeader ? "retry-after-ms" : "retry-after"}`],
      });
    }
  }
  return observations;
}

// 在错误体中按字段白名单读取值；只支持一层嵌套（error / details 顶层）。
function readBodyField(body, names) {
  if (!body || typeof body !== "object") return null;
  const containers = [body];
  if (body.error && typeof body.error === "object" && !Array.isArray(body.error)) containers.push(body.error);
  if (body.data && typeof body.data === "object" && !Array.isArray(body.data)) containers.push(body.data);
  for (const container of containers) {
    for (const name of names) {
      const value = container[name];
      if (value === undefined || value === null || value === "") continue;
      return { value, name };
    }
  }
  return null;
}

// 从错误体与错误文本提取窗口观测。
function extractBodyObservations(body, errorText, nowMs) {
  // 没有结构化错误体也没有文本时无信号。
  if (!body && !errorText) return [];
  const sources = [];
  let retryAfterMs = null;
  // 秒数字段。
  const retrySeconds = readBodyField(body, BODY_RETRY_FIELDS);
  if (retrySeconds) {
    const seconds = Number(retrySeconds.value);
    if (Number.isFinite(seconds) && seconds > 0) {
      retryAfterMs = Math.round(seconds * 1000);
      sources.push(`body:${retrySeconds.name}`);
    }
  }
  // 重置字段：数字、时长串或 ISO 时间。
  let resetAtMs = null;
  const resetField = readBodyField(body, BODY_RESET_FIELDS);
  if (resetField) {
    const parsed = parseResetAtMs(resetField.value, nowMs);
    if (parsed !== null && parsed > nowMs) {
      resetAtMs = parsed;
      sources.push(`body:${resetField.name}`);
    }
  }
  // 剩余额度字段。
  const remainingField = readBodyField(body, BODY_REMAINING_FIELDS);
  const remaining = remainingField ? positiveInt(remainingField.value) : null;
  if (remaining !== null) sources.push(`body:${remainingField.name}`);
  // 错误文本中的“N 秒后重试”类提示：复用引擎已有解析，避免再造一套正则。
  if (errorText) {
    const seconds = extractRetrySeconds(String(errorText));
    if (Number.isFinite(seconds) && seconds > 0) {
      retryAfterMs = Math.max(retryAfterMs || 0, seconds * 1000);
      sources.push("text:retry_hint");
    }
  }
  // 三个字段全缺失时没有可归一化的信号。
  if (!sources.length) return [];
  return [{
    dimension: RATE_LIMIT_DIMENSIONS.REQUESTS,
    limit: null,
    remaining,
    resetAtMs: resetAtMs || (retryAfterMs ? nowMs + retryAfterMs : null),
    retryAfterMs,
    sources,
  }];
}

// 从连接行的账号额度字段提取观测：聚合余量比例、储值余额、每日赠送。
function extractAccountObservations(accountQuota, nowMs) {
  // 非对象视为没有账号信号。
  if (!accountQuota || typeof accountQuota !== "object") return [];
  const observations = [];
  // 聚合余量比例：转成 0-100 的整数，与 limit=100 配对。
  const ratio = Number(accountQuota.aggregateRemainingRatio);
  if (Number.isFinite(ratio)) {
    observations.push({
      dimension: RATE_LIMIT_DIMENSIONS.ACCOUNT_QUOTA,
      limit: 100,
      remaining: Math.max(0, Math.min(100, Math.round(ratio * 100))),
      resetAtMs: accountQuota.earliestPackageExpiry ? parseResetAtMs(accountQuota.earliestPackageExpiry, nowMs) : null,
      retryAfterMs: null,
      sources: ["account:aggregateRemainingRatio"],
    });
  }
  // 储值余额：只记录数值，重置时间取最早到期包。
  const credit = Number(accountQuota.creditBalance);
  if (Number.isFinite(credit)) {
    observations.push({
      dimension: RATE_LIMIT_DIMENSIONS.ACCOUNT_CREDIT,
      limit: null,
      remaining: Math.max(0, Math.floor(credit)),
      resetAtMs: accountQuota.earliestPackageExpiry ? parseResetAtMs(accountQuota.earliestPackageExpiry, nowMs) : null,
      retryAfterMs: null,
      sources: ["account:creditBalance"],
    });
  }
  // 每日赠送剩余。
  const daily = Number(accountQuota.dailyGrantRemaining);
  if (Number.isFinite(daily)) {
    observations.push({
      dimension: RATE_LIMIT_DIMENSIONS.ACCOUNT_DAILY,
      limit: Number.isFinite(Number(accountQuota.dailyGrantTotal)) ? Math.max(0, Math.floor(Number(accountQuota.dailyGrantTotal))) : null,
      remaining: Math.max(0, Math.floor(daily)),
      resetAtMs: null,
      retryAfterMs: null,
      sources: ["account:dailyGrantRemaining"],
    });
  }
  return observations;
}

/**
 * 把一次上游响应（成功或失败）归一成窗口观测。
 * 纯函数：不读写全局状态，不抛异常，返回数组可能为空。
 * @param {object} input
 * @param {string} input.provider 供应商（支持别名）
 * @param {string} [input.accountId] 连接 ID
 * @param {string} [input.model] 请求模型段
 * @param {number} [input.status] HTTP 状态码
 * @param {Headers|object} [input.headers] 上游响应头
 * @param {object} [input.body] 已解析的错误体（不要传原始响应全文）
 * @param {string} [input.errorText] 归一化后的错误文本
 * @param {number} [input.resetsAtMs] 上游明确的重置时间（毫秒时间戳）
 * @param {object} [input.accountQuota] 连接行上的账号额度字段
 * @param {number} [input.now] 采集时间
 * @returns {Array<object>} 归一化窗口观测
 */
export function extractRateLimitObservations(input = {}) {
  try {
    // 供应商必须可识别，否则窗口无法归属。
    const provider = normalizeRateLimitProvider(input.provider);
    if (!provider) return [];
    // 采集时间固定一次，保证同一响应内所有观测使用同一时间口径。
    const nowMs = Number.isFinite(Number(input.now)) ? Number(input.now) : Date.now();
    // 账号与模型维度统一字符串，避免 undefined 进入键。
    const accountId = typeof input.accountId === "string" ? input.accountId.trim() : "";
    const model = typeof input.model === "string" ? input.model.trim() : "";
    const status = Number(input.status) || 0;
    const reader = createHeaderReader(input.headers);
    // 响应头与错误体分别提取，再按维度合并。
    const merged = new Map();
    const add = (observation) => {
      if (!observation?.dimension) return;
      const existing = merged.get(observation.dimension);
      if (!existing) {
        merged.set(observation.dimension, { ...observation, sources: [...(observation.sources || [])] });
        return;
      }
      // 同维度合并：保留更明确的字段与全部来源。
      if (existing.limit === null && observation.limit !== null) existing.limit = observation.limit;
      if (existing.remaining === null && observation.remaining !== null) existing.remaining = observation.remaining;
      // 重置时间取更早的有效值，预测时更保守。
      if (observation.resetAtMs && (!existing.resetAtMs || observation.resetAtMs < existing.resetAtMs)) {
        existing.resetAtMs = observation.resetAtMs;
      }
      if (observation.retryAfterMs) {
        existing.retryAfterMs = Math.max(existing.retryAfterMs || 0, observation.retryAfterMs);
      }
      existing.sources = [...new Set([...(existing.sources || []), ...(observation.sources || [])])];
    };
    for (const observation of extractHeaderObservations(reader, nowMs)) add(observation);
    for (const observation of extractBodyObservations(input.body, input.errorText, nowMs)) add(observation);
    for (const observation of extractAccountObservations(input.accountQuota, nowMs)) add(observation);
    // 上游明确 resetsAtMs 时补进请求维度，作为最可靠的确定性重置信号。
    const explicitReset = Number(input.resetsAtMs);
    if (Number.isFinite(explicitReset) && explicitReset > nowMs) {
      const existing = merged.get(RATE_LIMIT_DIMENSIONS.REQUESTS);
      if (existing) {
        existing.resetAtMs = existing.resetAtMs
          ? Math.min(existing.resetAtMs, explicitReset)
          : explicitReset;
        existing.sources = [...new Set([...(existing.sources || []), "upstream:resetsAtMs"])];
      } else {
        merged.set(RATE_LIMIT_DIMENSIONS.REQUESTS, {
          dimension: RATE_LIMIT_DIMENSIONS.REQUESTS,
          limit: null,
          remaining: null,
          resetAtMs: explicitReset,
          retryAfterMs: Math.max(0, explicitReset - nowMs),
          sources: ["upstream:resetsAtMs"],
        });
      }
    }
    // 输出统一结构；只保留归一化数值与来源，不携带任何原始正文。
    return [...merged.values()].map((observation) => ({
      provider,
      accountId,
      model,
      dimension: observation.dimension,
      limit: observation.limit === null || observation.limit === undefined ? null : Math.max(0, Math.floor(observation.limit)),
      remaining: observation.remaining === null || observation.remaining === undefined ? null : Math.max(0, Math.floor(observation.remaining)),
      resetAtMs: Number.isFinite(observation.resetAtMs) ? Math.round(observation.resetAtMs) : null,
      retryAfterMs: Number.isFinite(observation.retryAfterMs) ? Math.max(0, Math.round(observation.retryAfterMs)) : null,
      status,
      observedAt: nowMs,
      // 来源用逗号分隔的短字符串落库，避免存数组 JSON 膨胀。
      source: [...new Set(observation.sources || [])].join(","),
    }));
  } catch {
    // 采集永远不能影响请求主流程。
    return [];
  }
}
