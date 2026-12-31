// 供应商级实时限流冷却：只保存进程内状态，不修改组合、账号或数据库配置。
// 同一供应商的任意模型收到最终 429 后，该供应商的所有组合候选共享冷却窗口，到期自动恢复。
// 与历史日志的长期降权不同，这里记录真实 429 后的硬跳过窗口。

// 复用项目已有的上游错误等待时间解析，支持中文“请约 N 秒后重试”和配额重置字段。
import { extractQuotaResetMs, extractRetrySeconds } from "./accountFallback.js";
// 复用供应商别名归一化，确保别名和正式 ID 共用同一份冷却状态。
import { parseModel, resolveProviderAlias } from "./model.js";
// 账号级冷却需核对兄弟账号可用性快照，避免单账号 403 连坐整条渠道（issue #267）。
import { hasUsableSiblingAccount } from "../../src/sse/services/accountSignalScope.js";

// 使用全局 Symbol 防止开发模式热重载产生多份冷却表。
const STATE_KEY = Symbol.for("10router.providerRateLimitCooldown.v2");

// 默认策略偏保守：第一次明确限流就跳过，全部冷却时也不请求上游。
export const DEFAULT_MODEL_RATE_LIMIT_POLICY = Object.freeze({
  enabled: true,
  respectRetryAfter: true,
  baseSeconds: 30,
  maxSeconds: 86400,
  // 上游 Retry-After 的绝对封顶（秒）；再长的等待只可能是额度窗口重置，
  // 用封顶保护避免上游给一次超长值就把该供应商锁半小时以上。
  retryAfterMaxSeconds: 900,
  backoffMultiplier: 2,
  allowAllCoolingFallback: false,
  // 模型级冷却总开关：默认开启，错误文本点名候选模型时只冷却该模型。
  modelScopeEnabled: true,
});

// 半开探测租约时长：探测请求在途占用名额，超时自动失效，避免挂起请求把供应商永久锁死。
const HALF_OPEN_PROBE_LEASE_MS = 30_000;
// 半开探测失败后的退避硬上限，与规则冷却硬上限保持一致。
const HALF_OPEN_PROBE_MAX_BACKOFF_MS = 24 * 60 * 60 * 1000;
// 半开探测失败且无历史冷却时长时的默认退避基准。
const HALF_OPEN_PROBE_DEFAULT_BACKOFF_MS = 30_000;

// 获取全局冷却状态；records 以规范化后的供应商 ID 为键。
function getState() {
  // 全局状态不存在时初始化。
  if (!globalThis[STATE_KEY]) globalThis[STATE_KEY] = { records: new Map() };
  // 返回唯一状态对象。
  return globalThis[STATE_KEY];
}

// 从完整模型 ID 或供应商 ID 中提取并规范化供应商。
export function normalizeRateLimitProvider(modelOrProvider) {
  // 非字符串或空值返回空键。
  if (typeof modelOrProvider !== "string") return "";
  // 清理首尾与内部空白，和优化器策略保持一致。
  const normalized = modelOrProvider.trim().replace(/\s+/g, "");
  // 含斜杠时按完整模型 ID 解析，避免把本地模型别名误当成供应商。
  if (normalized.includes("/")) return parseModel(normalized).provider || "";
  // 单独传入的值用于供应商状态查询或手动解除；别名统一为正式 ID。
  return resolveProviderAlias(normalized);
}

// 将当前时间输入转换为毫秒时间戳。
function nowMs(value) {
  // 未传时间时使用真实当前时间。
  if (value === undefined || value === null) return Date.now();
  // 数字直接视为毫秒。
  if (typeof value === "number" && Number.isFinite(value)) return value;
  // 字符串按 ISO 或日期格式解析。
  const parsed = Date.parse(value);
  // 非法时间回退当前时间，避免热路径异常。
  return Number.isFinite(parsed) ? parsed : Date.now();
}

// 将数值限制在指定范围。
function boundedNumber(value, fallback, min, max) {
  // 转换输入数字。
  const numeric = Number(value);
  // 非法值使用默认值。
  if (!Number.isFinite(numeric)) return fallback;
  // 夹取到安全区间。
  return Math.min(max, Math.max(min, numeric));
}

// 规范化冷却策略，防止 API 或旧设置传入异常值。
export function normalizeModelRateLimitPolicy(raw = {}) {
  // 空输入使用默认策略。
  const input = raw && typeof raw === "object" ? raw : {};
  // 基础冷却允许 1 秒到 1 小时，便于测试和不同供应商。
  const baseSeconds = Math.round(boundedNumber(input.baseSeconds, DEFAULT_MODEL_RATE_LIMIT_POLICY.baseSeconds, 1, 3600));
  // 最大冷却允许 1 秒到 30 天，并保证不小于基础值。
  const requestedMax = Math.round(boundedNumber(input.maxSeconds, DEFAULT_MODEL_RATE_LIMIT_POLICY.maxSeconds, 1, 2592000));
  // Retry-After 封顶：允许 10 秒到 2 小时，默认 15 分钟，单独控制避免上游长额度窗口把供应商锁死。
  const retryAfterMaxSeconds = Math.round(boundedNumber(
    input.retryAfterMaxSeconds,
    DEFAULT_MODEL_RATE_LIMIT_POLICY.retryAfterMaxSeconds,
    10,
    7200,
  ));
  // 返回完整策略。
  return {
    enabled: input.enabled !== false,
    respectRetryAfter: input.respectRetryAfter !== false,
    baseSeconds,
    maxSeconds: Math.max(baseSeconds, requestedMax),
    retryAfterMaxSeconds: Math.min(retryAfterMaxSeconds, requestedMax),
    backoffMultiplier: boundedNumber(input.backoffMultiplier, DEFAULT_MODEL_RATE_LIMIT_POLICY.backoffMultiplier, 1, 4),
    allowAllCoolingFallback: input.allowAllCoolingFallback === true,
    // 模型级冷却准入开关：显式 false 时强制回退 provider scope。
    modelScopeEnabled: input.modelScopeEnabled !== false,
  };
}

// 提取模型 ID 的模型段，用于构造 modelUntil 键。
function rateLimitModelPart(model) {
  // 非字符串或空白返回空串。
  if (typeof model !== "string") return "";
  // 去除首尾空白。
  const text = model.trim();
  // 空值返回空串。
  if (!text) return "";
  // 含斜杠时按完整 ID 解析模型段，解析失败退回最后一段。
  if (text.includes("/")) {
    try {
      const parsed = parseModel(text);
      if (parsed?.model) return parsed.model;
    } catch {
      // 解析异常时按字符串切分兜底。
    }
    return text.slice(text.lastIndexOf("/") + 1);
  }
  // 无斜杠时整体就是模型段。
  return text;
}

// 构造 modelUntil 的键：规范化供应商 + 模型段。
function modelUntilKey(provider, model) {
  // 拼接供应商与模型段，保证不同供应商同名模型互不影响。
  return `${provider}/${rateLimitModelPart(model)}`;
}

// 过滤 modelUntil 中已到期的条目，避免表无限增长。
function pruneModelUntil(map, currentTime) {
  // 非对象按空表处理。
  const source = map && typeof map === "object" ? map : {};
  // 仅保留截止时间晚于当前时间的条目。
  return Object.fromEntries(Object.entries(source).filter(([, until]) => Number(until) > currentTime));
}

// 解析标准 Retry-After：数字按秒，也支持 HTTP 日期。
export function parseRetryAfterMs(value, currentTime = Date.now()) {
  // 空值无法提供等待时间。
  if (value === null || value === undefined || value === "") return 0;
  // 数字直接按秒处理。
  if (typeof value === "number" && Number.isFinite(value)) return Math.max(0, Math.ceil(value * 1000));
  // 清理字符串。
  const text = String(value).trim();
  // 空字符串返回 0。
  if (!text) return 0;
  // 纯数字按秒处理，不把它误当成 Unix 时间戳。
  if (/^\d+(?:\.\d+)?$/.test(text)) return Math.max(0, Math.ceil(Number(text) * 1000));
  // 其他形式尝试解析为绝对日期。
  const date = Date.parse(text);
  // 非法日期返回 0。
  if (!Number.isFinite(date)) return 0;
  // 日期减去当前时间得到剩余等待。
  return Math.max(0, date - currentTime);
}

// 解析供应商常见的 reset 时间头；兼容相对秒、Unix 秒和 Unix 毫秒。
function parseResetHeaderMs(value, currentTime) {
  // 空值返回 0。
  if (value === null || value === undefined || value === "") return 0;
  // 先按普通 Retry-After 解析 HTTP 日期和相对秒。
  const plain = parseRetryAfterMs(value, currentTime);
  // 非纯数字或已按日期解析出结果时直接返回。
  if (!/^\d+(?:\.\d+)?$/.test(String(value).trim())) return plain;
  // 读取数字。
  const numeric = Number(value);
  // 毫秒级 Unix 时间戳。
  if (numeric > 1e12) return Math.max(0, numeric - currentTime);
  // 秒级 Unix 时间戳；当前时间远大于 1e9，因此可与相对秒区分。
  if (numeric > 1e9) return Math.max(0, numeric * 1000 - currentTime);
  // 其余数字视为从现在开始的相对秒。
  return Math.max(0, numeric * 1000);
}

// 从响应头提取明确的限流重置时间。
export function extractRateLimitHeaderMs(headers, currentTime = Date.now()) {
  // 没有 Headers 对象时返回 0。
  if (!headers || typeof headers.get !== "function") return 0;
  // 标准头优先。
  const retryAfter = parseRetryAfterMs(headers.get("retry-after"), currentTime);
  // 常见相对重置头，不同供应商命名略有差异。
  const relativeNames = ["x-ratelimit-reset-after", "x-rate-limit-reset-after", "x-ratelimit-retry-after-seconds"];
  // 保存所有头中的最大等待，避免采用较短值后提前请求。
  let maximum = retryAfter;
  // 逐个检查相对头。
  for (const name of relativeNames) {
    // 解析当前头。
    const parsed = parseRetryAfterMs(headers.get(name), currentTime);
    // 保留最大值。
    maximum = Math.max(maximum, parsed);
  }
  // 常见绝对或相对 reset 头。
  const resetNames = ["x-ratelimit-reset", "x-rate-limit-reset", "x-ratelimit-reset-requests", "x-ratelimit-reset-tokens"];
  // 逐个检查 reset 头。
  for (const name of resetNames) {
    // 解析当前头。
    const parsed = parseResetHeaderMs(headers.get(name), currentTime);
    // 保留最大等待。
    maximum = Math.max(maximum, parsed);
  }
  // 返回毫秒。
  return maximum;
}

// 从已解析的 JSON 错误体和错误文本中提取明确等待时间。
export function extractRateLimitBodyMs(body, errorText = "", currentTime = Date.now()) {
  // 保存所有来源中的最大等待。
  let maximum = 0;
  // JSON 中常见的 retryAfterSeconds 字段。
  const seconds = Number(body?.retryAfterSeconds ?? body?.retry_after_seconds);
  // 合法正数才参与计算。
  if (Number.isFinite(seconds) && seconds > 0) maximum = Math.max(maximum, seconds * 1000);
  // retryAfter 可能是秒数、日期或 ISO 字符串。
  if (body?.retryAfter !== undefined) maximum = Math.max(maximum, parseRetryAfterMs(body.retryAfter, currentTime));
  // 将错误体序列化后复用项目已有的配额重置解析。
  const serialized = body && typeof body === "object" ? JSON.stringify(body) : "";
  // 配额重置可能是几小时后的窗口。
  maximum = Math.max(maximum, extractQuotaResetMs(serialized) || 0);
  // 错误消息中的“23 秒后重试”等提示。
  maximum = Math.max(maximum, (extractRetrySeconds(errorText) || 0) * 1000);
  // 返回毫秒。
  return maximum;
}

// 连续限流的封顶值：与指数退避的 Math.min(10, n-1) 保持一致，
// 既让 UI 展示的 consecutive 不再无限增长，也让退避最多翻到 base×2^9。
export const MAX_CONSECUTIVE = 10;

// 记录某个供应商的一次真实限流响应，并计算本次冷却截止时间。
export function recordModelRateLimit(model, details = {}) {
  // 规范化策略。
  const policy = normalizeModelRateLimitPolicy(details.policy || details);
  // 关闭时不写状态。
  if (!policy.enabled) return null;
  // 从完整模型 ID 提取供应商，同供应商所有模型共享一条状态。
  const provider = normalizeRateLimitProvider(model);
  // 无法识别供应商时不记录，避免误伤无前缀的别名请求。
  if (!provider) return null;
  // 统一当前时间。
  const currentTime = nowMs(details.now);
  // 读取该供应商此前的记录。
  const previous = getState().records.get(provider);
  // 只有显式请求 model scope 且总开关未关闭时才降级为模型级冷却。
  const scope = details.scope === "model" && policy.modelScopeEnabled !== false ? "model" : "provider";
  // 计算模型级冷却键；scope 为 provider 时键不参与写入，仅用于清理已到期条目。
  const modelKey = modelUntilKey(provider, details.model || model);
  // 该模型自身是否仍在模型级冷却窗口内。
  const modelStillCooling = scope === "model" && Number(previous?.modelUntil?.[modelKey]) > currentTime;
  // 上一次窗口是否仍未到期：决定本次是同一轮事件的重复信号还是新一轮事件。
  const stillCooling = isCooling(previous, currentTime) || modelStillCooling;
  // 与上一次任意模型限流的发生间隔；第一次没有间隔。
  const intervalMs = previous?.lastRateLimitAt ? Math.max(0, currentTime - previous.lastRateLimitAt) : null;
  // 同一模型、同一状态码在极短时间内的第二次信号（例如组合层与账号锁各记一次），
  // 不重复计入总数，也不抬高连续次数，避免同一轮 429 被算两遍。
  const dedupeMs = Number(details.dedupeMs) || 0;
  const duplicate = dedupeMs > 0
    && Boolean(previous)
    && previous.lastModel === model
    && Number(previous.lastStatus) === (Number(details.status) || 429)
    && currentTime - (previous.lastRateLimitAt || 0) <= dedupeMs;
  // 窗口内重复 429 属于同一轮事件，保持原有连续次数；窗口过期后才 +1，并在 MAX_CONSECUTIVE 封顶。
  const consecutive = (duplicate || stillCooling)
    ? Math.max(1, previous.consecutive || 1)
    : Math.min(MAX_CONSECUTIVE, Math.max(1, (previous?.consecutive || 0) + 1));
  // 响应头和正文中的明确重置时间（原始值，未封顶，用于 record.rawRetryAfterMs）。
  const rawExplicitMs = policy.respectRetryAfter
    ? Math.max(extractRateLimitHeaderMs(details.headers, currentTime), extractRateLimitBodyMs(details.body, details.errorText, currentTime))
    : 0;
  // Retry-After 绝对封顶（仅用于上游明确等待）：上游给的额度窗口过长（比如 30 分钟）时，不把供应商锁死。
  // 真正的账户级配额耗尽会由账号锁（explicitUntilMs）或后续账号级错误单独处理。
  const retryAfterMs = rawExplicitMs > 0 ? Math.min(rawExplicitMs, policy.retryAfterMaxSeconds * 1000) : 0;
  // 账号锁绝对时长（调用方解析出的 resetsAtMs）：账号锁是内部判定，不是上游 Retry-After，
  // 走 maxSeconds 而非 retryAfterMaxSeconds，防止长账号锁被 900s 过早解除。
  const explicitUntilMs = Number(details.explicitUntilMs) || 0;
  const lockUntilMs = explicitUntilMs > currentTime
    ? Math.min(explicitUntilMs - currentTime, policy.maxSeconds * 1000)
    : 0;
  // 账号级锁已有确定时长但没有绝对 reset 时间时，用 fallbackMs 替代指数退避。
  const lockFallbackMs = Number(details.fallbackMs) > 0 ? Number(details.fallbackMs) : 0;
  // 指数退避（完全无线索时的防御），首次 baseSeconds 起步。
  const exponent = Math.min(10, consecutive - 1);
  const backoffMs = policy.baseSeconds * 1000 * Math.pow(policy.backoffMultiplier, exponent);
  // 明确的"优先级+max"链——不再是纯覆盖：
  // 评审第四轮 P0-2：账号锁绝对时长（resetsAtMs）是内部强信号，不应被上游短 Retry-After 覆盖。
  // 两者同时存在时取 Math.max(Retry-After 封顶后, 账号锁剩余)，source 标实际决定者。
  // Retry-After（封顶 retryAfterMax）+250ms 抖动 vs 账号锁绝对时长（maxSeconds 封顶，无抖动）
  // > 账号锁相对时长（fallbackMs）
  // > 指数退避（完全无线索时的防御）
  let source;
  let baseRequestedMs;
  if (retryAfterMs > 0 && lockUntilMs > 0) {
    // 两者同时存在：取较大值，source 标 Retry-After（它有明确来源）+ 备注实际决定者。
    const retryRequested = retryAfterMs + 250;
    if (retryRequested >= lockUntilMs) {
      source = "retry_after";
      baseRequestedMs = retryRequested;
    } else {
      // 账号锁更长：source 标 account_lock_until，但 Retry-After 头仍存在——两者合并取长。
      source = "account_lock_until";
      baseRequestedMs = lockUntilMs;
    }
  } else if (retryAfterMs > 0) {
    source = "retry_after";
    baseRequestedMs = retryAfterMs + 250;             // +250ms 抖动，独立于 retryAfterMax
  } else if (lockUntilMs > 0) {
    source = "account_lock_until";
    baseRequestedMs = lockUntilMs;                    // 账号锁绝对时长无额外抖动
  } else if (lockFallbackMs > 0) {
    source = "account_lock";
    baseRequestedMs = lockFallbackMs;
  } else {
    source = "backoff";
    baseRequestedMs = backoffMs;
  }
  // 限制最大冷却，防止异常头导致永久跳过。
  const cooldownMs = Math.min(policy.maxSeconds * 1000, Math.max(1000, Math.round(baseRequestedMs)));
  // 上一次仍未到期的截止时间，作为默认延长基准。
  const prevUntil = isCooling(previous, currentTime) ? previous.expiresAt : 0;
  // 本次是否有明确的冷却来源：明确信号可以打断上一次过长的冷却窗口。
  // 注意 respectRetryAfter=false 时 retryAfterMs=0，hasExplicitSignal 只看账号锁。
  const hasExplicitSignal = source !== "backoff";
  // 本次触发的错误类别（record 字段名 lastCategory，不是 category——评审第二轮 P0 字段名 bug）。
  const latestCategory = String(details.category || "");
  const prevCategory = String(previous?.lastCategory || "");
  // 跨类别一律不截断（评审第二轮：冷却键是 provider 覆盖多个模型，不同错误类别正交）。
  // 评审第四轮 P0-4：一方 category 为空（未知）时保守不截断；
  // 双方都为空（测试场景）时放行截断——无法判断不相同。
  const hasPrev = !!prevCategory;
  const hasLatest = !!latestCategory;
  // 一方有一方没有 → 跨类别（保守挡）；双方都有但不同 → 跨类别；双方都有且相同 → 允许截断。
  const crossCategory = (hasPrev !== hasLatest) || (hasPrev && hasLatest && prevCategory !== latestCategory);
  // 同类别但跨模型：模型 B 的短信号不代表模型 A 已恢复，也不允许截断（评审第四轮 P0-3）。
  const crossModel = !!previous?.lastModel && model !== previous.lastModel;
  // 截断生效条件：明确信号 + 真的更短 + 同类别（两者都非空且相等）+ 同模型。
  const canTruncate = hasExplicitSignal
    && currentTime + cooldownMs < prevUntil
    && !crossCategory
    && !crossModel;
  // 截断生效时取本次新冷却；否则取最晚值延长或保持。
  const candidateUntil = canTruncate
    ? currentTime + cooldownMs
    : Math.max(currentTime + cooldownMs, prevUntil);
  // provider 级最终截止时间用 maxSeconds 封顶。
  const providerExpiresAt = Math.min(candidateUntil, currentTime + policy.maxSeconds * 1000);
  // 模型级已有窗口作为延长基线（仅 scope=model 时使用）。
  const prevModelUntil = scope === "model" && Number(previous?.modelUntil?.[modelKey]) > currentTime
    ? Number(previous.modelUntil[modelKey])
    : 0;
  // 模型级截断规则：明确信号 + 更短 + 同类别（模型级键已限定同一模型）。
  const canTruncateModel = hasExplicitSignal
    && currentTime + cooldownMs < prevModelUntil
    && !crossCategory;
  // 模型级合并后的截止时间。
  const candidateModelUntil = canTruncateModel
    ? currentTime + cooldownMs
    : Math.max(currentTime + cooldownMs, prevModelUntil);
  // 模型级截止时间同样用 maxSeconds 封顶。
  const modelExpiresAt = Math.min(candidateModelUntil, currentTime + policy.maxSeconds * 1000);
  // 模型级冷却不改写 provider 级窗口，仅保留原有 provider 截止时间。
  const preservedProviderExpiresAt = previous?.expiresAt || 0;
  // 本次记录实际生效的冷却时长（含被上一次窗口延长的部分），供日志与状态列表展示。
  const effectiveCooldownMs = scope === "model"
    ? modelExpiresAt - currentTime
    : providerExpiresAt - currentTime;
  // 保留未到期的模型级窗口，并清理已到期条目。
  const nextModelUntil = pruneModelUntil(previous?.modelUntil, currentTime);
  // scope=model 时写入当前模型的截止时间，不影响同供应商其他模型。
  if (scope === "model") nextModelUntil[modelKey] = modelExpiresAt;
  // Retry-After 是否被封顶（供 record 内监控字段）。
  const retryAfterTruncated = rawExplicitMs > policy.retryAfterMaxSeconds * 1000;
  // 构造可展示、不可还原原始错误正文的记录。
  const record = {
    provider,
    key: provider,
    lastModel: model,
    lastRateLimitAt: currentTime,
    lastIntervalMs: intervalMs,
    // Retry-After 相关字段只在 source=retry_after 时才有意义。
    lastRetryAfterMs: source === "retry_after" ? retryAfterMs : null,
    rawRetryAfterMs: source === "retry_after" ? rawExplicitMs : null,
    retryAfterTruncated: source === "retry_after" && retryAfterTruncated,
    // 本次触发的错误类别（用于跨类别截断护栏）。
    lastCategory: latestCategory || null,
    lastStatus: Number(details.status) || 429,
    consecutive,
    total: duplicate ? (previous?.total || 0) : (previous?.total || 0) + 1,
    cooldownMs: effectiveCooldownMs,
    // provider scope 写 provider 级 expiresAt；model scope 保持原 provider 级窗口不变。
    expiresAt: scope === "model" ? preservedProviderExpiresAt : providerExpiresAt,
    prevExpiresAt: previous?.expiresAt || null,
    // 冷却来源：现在有 4 种，不再把账号锁绝对时长误标成 retry_after。
    source,
    lastSuccessAt: previous?.lastSuccessAt || null,
    lastSuccessModel: previous?.lastSuccessModel || null,
    lastRecoveryMs: previous?.lastRecoveryMs || null,
    // 本次写入的冷却作用域，便于日志与状态展示区分。
    lastScope: scope,
    // 显式作用域来源：account 表示换账号可能恢复，provider 表示供应商整体故障。
    lastScopeKind: details.scopeKind === "account" || details.scopeKind === "provider" ? details.scopeKind : null,
    // 冷却状态：provider 级新窗口直接进入 open；模型级写入保持原有状态，避免误改整组半开状态。
    cooldownStatus: scope === "model" ? (previous?.cooldownStatus || null) : "open",
    // 半开探测租约：provider 级新窗口清空旧租约；模型级写入保留既有租约。
    probeLeaseId: scope === "model" ? (previous?.probeLeaseId || null) : null,
    probeLeaseUntil: scope === "model" ? (Number(previous?.probeLeaseUntil) || 0) : 0,
    // 探测计数保留历史，供排查与退避参考。
    probes: Number(previous?.probes) || 0,
    probeFailures: Number(previous?.probeFailures) || 0,
    // 模型级冷却表：键为 "<provider>/<modelPart>"，值为绝对截止时间。
    modelUntil: nextModelUntil,
  };
  // 写入全局供应商表。
  getState().records.set(provider, record);
  // 返回记录副本。
  return { ...record };
}

// 规则引擎驱动的冷却：按明确时长写入并保留已有更长窗口，source 标记 rule_engine；
// scope=model 时只写模型级 modelUntil，不改写 provider 级整组窗口。
export function recordRuleCooldown(model, details = {}) {
  // 从完整模型 ID 提取并规范化供应商。
  const provider = normalizeRateLimitProvider(model);
  // 无法识别供应商时不记录。
  if (!provider) return null;
  // 读取请求冷却时长。
  const requested = Number(details.cooldownMs) || 0;
  // 非正时长不写记录。
  if (requested <= 0) return null;
  // 当前时间。
  const currentTime = nowMs(details.now);
  // 规则冷却硬上限 24 小时，最小 1 秒。
  const hardCapMs = 24 * 60 * 60 * 1000;
  const cooldownMs = Math.min(hardCapMs, Math.max(1000, Math.round(requested)));
  // 读取既有记录。
  const previous = getState().records.get(provider);
  // 读取作用域，只有显式 model 且能解析出模型段时才使用模型级。
  const scope = details.scope === "model" && rateLimitModelPart(details.model || model) ? "model" : "provider";
  // 模型级冷却键。
  const modelKey = modelUntilKey(provider, details.model || model);
  // provider 级延长基线。
  const prevUntil = isCooling(previous, currentTime) ? previous.expiresAt : 0;
  // provider 级合并结果。
  const providerExpiresAt = Math.max(currentTime + cooldownMs, prevUntil);
  // 模型级延长基线。
  const prevModelUntil = scope === "model" && Number(previous?.modelUntil?.[modelKey]) > currentTime
    ? Number(previous.modelUntil[modelKey])
    : 0;
  // 同一冷却窗口内的重复命中不累加退避次数；窗口过期后的新失败才继续累加（第三轮确认 3）。
  // 若每次失败都发生在窗口过期后，attempt 仍会从 1 递增到 2、3，指数退避不会失效。
  const sameCooldownWindow = scope === "model" ? prevModelUntil > 0 : prevUntil > 0;
  // 上一次连续失败次数。
  const previousFails = Math.max(0, Number(previous?.consecutiveFails) || 0);
  // 同窗口保持原值（至少 1），新窗口 +1。
  const consecutiveFails = sameCooldownWindow ? Math.max(1, previousFails) : previousFails + 1;
  // 模型级合并结果。
  const modelExpiresAt = Math.max(currentTime + cooldownMs, prevModelUntil);
  // 保留未到期的模型级窗口并清理已到期条目。
  const nextModelUntil = pruneModelUntil(previous?.modelUntil, currentTime);
  // 模型级写入当前模型截止时间。
  if (scope === "model") nextModelUntil[modelKey] = modelExpiresAt;
  // 构造冷却记录。
  const record = {
    ...(previous || {}),
    provider,
    key: provider,
    lastModel: model,
    lastRateLimitAt: currentTime,
    lastIntervalMs: previous?.lastRateLimitAt ? Math.max(0, currentTime - previous.lastRateLimitAt) : null,
    lastRateLimitMs: previous?.lastRateLimitMs || null,
    lastCategory: details.category || "unknown",
    lastStatus: Number(details.status) || 0,
    consecutive: Math.max(1, previous?.consecutive || 1),
    total: (previous?.total || 0) + 1,
    // 模型级只展示模型窗口时长，provider 级维持原聚合口径。
    cooldownMs: scope === "model" ? modelExpiresAt - currentTime : providerExpiresAt - currentTime,
    // 模型级不改写 provider 级 expiresAt。
    expiresAt: scope === "model" ? (previous?.expiresAt || 0) : providerExpiresAt,
    prevExpiresAt: previous?.expiresAt || null,
    source: details.source || "rule_engine",
    ruleId: details.ruleId || null,
    lastSuccessAt: previous?.lastSuccessAt || null,
    lastSuccessModel: previous?.lastSuccessModel || null,
    lastRecoveryMs: previous?.lastRecoveryMs || null,
    // 本次写入的作用域。
    lastScope: scope,
    // 规则冷却连续失败次数：同一冷却窗口内重复命中不累加，窗口过期后的新失败继续累加。
    consecutiveFails,
    // 显式作用域来源：account 表示换账号可能恢复，provider 表示供应商整体故障。
    lastScopeKind: details.scopeKind === "account" || details.scopeKind === "provider" ? details.scopeKind : null,
    // 冷却状态：provider 级新窗口进入 open；模型级写入保留原来的 provider 级状态。
    cooldownStatus: scope === "model" ? (previous?.cooldownStatus || null) : "open",
    // 半开探测租约：provider 级新窗口清空旧租约；模型级写入保留既有租约。
    probeLeaseId: scope === "model" ? (previous?.probeLeaseId || null) : null,
    probeLeaseUntil: scope === "model" ? (Number(previous?.probeLeaseUntil) || 0) : 0,
    // 探测计数保留历史。
    probes: Number(previous?.probes) || 0,
    probeFailures: Number(previous?.probeFailures) || 0,
    // 模型级冷却表。
    modelUntil: nextModelUntil,
  };
  // 写入全局状态表。
  getState().records.set(provider, record);
  // 返回记录副本。
  return { ...record };
}

// 启动时恢复规则驱动的供应商冷却：进程重启后内存表为空，但数据库里的 active
// cooldown/avoid/exclude 规则仍在，必须按剩余 TTL 重建，否则首个请求会再次撞上
// 已被规则挡住的供应商。只延长、不缩短已有窗口。
export function restoreProviderCooldown(provider, details = {}) {
  // 规范化供应商；无法识别时不写入。
  const key = normalizeRateLimitProvider(provider);
  if (!key) return null;
  // 目标到期时间（绝对毫秒）。
  const currentTime = nowMs(details.now);
  const requestedUntil = Number(details.expiresAt) || 0;
  // 半开状态恢复：窗口已过期但持久化时记录了 open 状态，用于重建半开探测门槛。
  const halfOpenRestore = details.cooldownStatus === "open" && !(requestedUntil > currentTime);
  // 已到期且不是半开恢复的记录不恢复。
  if (!(requestedUntil > currentTime) && !halfOpenRestore) return null;
  // 规则冷却同样受 24 小时硬上限约束，避免异常 TTL 长期锁死。
  const hardCapUntil = currentTime + 24 * 60 * 60 * 1000;
  // 半开恢复保留过去的到期时间，其余情况按硬上限截断。
  const until = halfOpenRestore ? requestedUntil : Math.min(requestedUntil, hardCapUntil);
  // 读取既有记录。
  const previous = getState().records.get(key);
  // 已有更晚的窗口时保留更晚值。
  const expiresAt = Math.max(until, isCooling(previous, currentTime) ? previous.expiresAt : 0);
  // 租约仍在有效期内才保留，过期租约自动失效。
  const restoredLeaseUntil = Number(details.probeLeaseUntil) || 0;
  // 有效租约保留原 leaseId，否则清空等待下一次探测。
  const leaseActive = restoredLeaseUntil > currentTime && Boolean(details.probeLeaseId);
  // 构造恢复记录；不伪造新的限流事件，保留原有观测字段。
  const record = {
    ...(previous || {}),
    provider: key,
    key,
    lastModel: previous?.lastModel || null,
    lastRateLimitAt: previous?.lastRateLimitAt || currentTime,
    lastCategory: details.category || previous?.lastCategory || "unknown",
    lastStatus: Number(details.status) || previous?.lastStatus || 0,
    consecutive: Math.max(1, previous?.consecutive || 1),
    total: previous?.total || 0,
    cooldownMs: Math.max(0, expiresAt - currentTime),
    expiresAt,
    prevExpiresAt: previous?.expiresAt || null,
    source: details.source || "rule_restore",
    ruleId: details.ruleId || null,
    // 恢复后仍以 open 状态等待到期；到期后进入半开探测。
    cooldownStatus: "open",
    probeLeaseId: leaseActive ? details.probeLeaseId : null,
    probeLeaseUntil: leaseActive ? restoredLeaseUntil : 0,
    probes: Number(previous?.probes) || Number(details.probes) || 0,
    probeFailures: Number(previous?.probeFailures) || Number(details.probeFailures) || 0,
    // 恢复时保留显式作用域来源；缺省回退旧记录。
    lastScopeKind: details.scopeKind === "account" || details.scopeKind === "provider"
      ? details.scopeKind
      : (previous?.lastScopeKind || null),
  };
  // 写入全局状态表。
  getState().records.set(key, record);
  // 返回记录副本。
  return { ...record };
}

// 启动时恢复规则驱动的模型级冷却：只写 modelUntil，绝不改写 provider 级 expiresAt。
// 模型级规则被错误恢复成供应商级会让整个供应商被剔除，因此单独入口。
export function restoreModelCooldown(model, details = {}) {
  // 供应商优先取显式值；仅当模型是完整 "provider/model" 时才从模型解析。
  const key = normalizeRateLimitProvider(details.provider || model);
  // 模型段用于构造 modelUntil 键；缺失时无法恢复。
  const targetModel = details.model || model;
  const modelPart = rateLimitModelPart(targetModel);
  if (!key || !modelPart) return null;
  // 目标到期时间（绝对毫秒）。
  const currentTime = nowMs(details.now);
  const requestedUntil = Number(details.expiresAt) || 0;
  // 已到期或没有有效时长时不恢复。
  if (!(requestedUntil > currentTime)) return null;
  // 与规则冷却一致，受 24 小时硬上限约束。
  const until = Math.min(requestedUntil, currentTime + 24 * 60 * 60 * 1000);
  const modelKey = modelUntilKey(key, targetModel);
  const previous = getState().records.get(key);
  const previousModelUntil = Number(previous?.modelUntil?.[modelKey]) || 0;
  // 幂等增量：已有更晚的模型窗口时不重复写入，也不缩短。
  if (until <= previousModelUntil) return previous ? { ...previous } : null;
  // 保留未到期的其他模型窗口并清理已到期条目。
  const nextModelUntil = pruneModelUntil(previous?.modelUntil, currentTime);
  nextModelUntil[modelKey] = until;
  // 构造恢复记录：provider 级 expiresAt 保持原值，只补模型级窗口。
  const record = {
    ...(previous || {}),
    provider: key,
    key,
    lastModel: previous?.lastModel || targetModel,
    lastRateLimitAt: previous?.lastRateLimitAt || currentTime,
    lastCategory: details.category || previous?.lastCategory || "unknown",
    lastStatus: Number(details.status) || previous?.lastStatus || 0,
    total: previous?.total || 0,
    // provider 级窗口沿用旧值，不因模型级恢复而整组冷却。
    expiresAt: previous?.expiresAt || 0,
    source: details.source || "rule_restore",
    ruleId: details.ruleId || null,
    lastScope: "model",
    lastScopeKind: details.scopeKind === "account" || details.scopeKind === "provider"
      ? details.scopeKind
      : (previous?.lastScopeKind || null),
    modelUntil: nextModelUntil,
  };
  // 写入全局状态表。
  getState().records.set(key, record);
  // 返回记录副本。
  return { ...record };
}

// 记录一次成功响应：连续退避清零，但保留累计次数和最近限流间隔供查看。
export function recordModelRateLimitSuccess(model, details = {}) {
  // 提取供应商，成功状态同样按供应商聚合。
  const provider = normalizeRateLimitProvider(model);
  // 没有历史记录时无需创建。
  if (!provider) return null;
  // 读取历史记录。
  const previous = getState().records.get(provider);
  // 当前时间。
  const currentTime = nowMs(details.now);
  // 从未限流过的供应商也记录最近成功时间，确保 L2 缓存亲和因子能正常参与计算。
  if (!previous) {
    // 构造仅含成功标记的最小记录，不产生任何冷却窗口。
    const created = {
      provider,
      key: provider,
      lastModel: model,
      lastRateLimitAt: 0,
      lastIntervalMs: 0,
      lastRetryAfterMs: null,
      rawRetryAfterMs: null,
      retryAfterTruncated: false,
      lastCategory: null,
      lastStatus: 0,
      consecutive: 0,
      consecutiveFails: 0,
      total: 0,
      cooldownMs: 0,
      expiresAt: 0,
      prevExpiresAt: null,
      source: "success_only",
      lastSuccessAt: currentTime,
      lastSuccessModel: model,
      lastRecoveryMs: null,
      lastScope: null,
      modelUntil: {},
    };
    // 写回供应商记录。
    getState().records.set(provider, created);
    // 返回副本。
    return { ...created };
  }
  // 并发面板可能在冷却窗口内返回成功；此时只记录成功，不把它误算为到期后的恢复。
  const stillCooling = isCooling(previous, currentTime);
  // 只有冷却已经结束后的成功，才记录从最近限流到恢复的观察时间。
  const recovered = !stillCooling && previous.expiresAt <= currentTime && previous.lastRateLimitAt
    ? currentTime - previous.lastRateLimitAt
    : previous.lastRecoveryMs;
  // 冷却已过期且处于 open（半开）时，一次真实成功即视为恢复关闭。
  const closedFromHalfOpen = previous.cooldownStatus === "open" && !stillCooling;
  // 冷却中的在途成功保留连续次数；真正恢复后的成功才清零，历史总数不删除。
  const next = {
    ...previous,
    consecutive: stillCooling ? previous.consecutive || 0 : 0,
    // 真正恢复后的成功清零规则退避次数；冷却中的在途成功保持原值。
    consecutiveFails: stillCooling ? previous.consecutiveFails || 0 : 0,
    lastSuccessAt: currentTime,
    lastSuccessModel: model,
    lastRecoveryMs: recovered,
    // 半开状态被真实成功关闭时清掉探测租约；窗口仍在冷却内则保持 open。
    cooldownStatus: closedFromHalfOpen ? "closed" : previous.cooldownStatus,
    probeLeaseId: closedFromHalfOpen ? null : previous.probeLeaseId,
    probeLeaseUntil: closedFromHalfOpen ? 0 : previous.probeLeaseUntil,
    // 成功时清理已到期的模型级窗口，仍在窗口内的条目保留。
    modelUntil: pruneModelUntil(previous.modelUntil, currentTime),
  };
  // 写回供应商记录。
  getState().records.set(provider, next);
  // 返回副本。
  return { ...next };
}

// 判断一条记录在当前时刻是否仍在冷却。
function isCooling(record, currentTime) {
  // 只有存在截止时间且尚未到期才跳过。
  return Boolean(record?.expiresAt && record.expiresAt > currentTime);
}

// 账号级冷却豁免判据（与 optimizerRuntime.classifyCooldownSets 对齐）：
// 显式 scopeKind=account（排除 404 no_credentials 配置态事实）且仍有健康兄弟账号时，
// 交给账号层排除被锁账号并轮换，不得连坐整条渠道（issue #267）。
function hasAccountScopedSiblingExemption(record, provider, currentTime) {
  if (String(record?.lastScopeKind || "").toLowerCase() !== "account") return false;
  const category = String(record?.lastCategory || "").toLowerCase();
  if (category === "no_credentials" && Number(record?.lastStatus) === 404) return false;
  return hasUsableSiblingAccount(provider, { now: currentTime });
}

// 检查一组候选，按供应商移除冷却成员，并返回可请求列表和供应商冷却详情。
export function inspectModelRateLimits(models = [], options = {}) {
  // 规范化策略。
  const policy = normalizeModelRateLimitPolicy(options.policy || options);
  // 当前时间。
  const currentTime = nowMs(options.now);
  // 关闭或空列表时直接透传。
  if (!policy.enabled || !Array.isArray(models) || models.length === 0) {
    return { enabled: policy.enabled, policy, available: models || [], cooling: [], allCooling: false, effectiveModels: models || [], skippedModels: [], earliestExpiresAt: null, fallbackAllowed: false };
  }
  // 保存可请求模型；同一供应商冷却时，其所有模型都不会进入该列表。
  const available = [];
  // 每个冷却供应商只保留一条记录，避免同供应商多个模型重复计算 Retry-After。
  const cooling = [];
  // 以供应商为索引合并本次被跳过的候选模型。
  const coolingByProvider = new Map();
  // 逐个检查完整模型 ID。
  for (const model of models) {
    // 提取供应商并读取该供应商的共享记录。
    const provider = normalizeRateLimitProvider(model);
    const record = getState().records.get(provider);
    // 匹配顺序固定：provider 级窗口优先，命中则整组剔除（覆盖 model 级）。
    // 显式传入 exemptAccountWithSibling 时，账号级冷却且仍有健康兄弟账号则豁免 provider 级跳过，
    // 仍会继续检查下方的模型级 modelUntil 窗口。
    const providerCooling = isCooling(record, currentTime)
      && !(options.exemptAccountWithSibling && hasAccountScopedSiblingExemption(record, provider, currentTime));
    if (providerCooling) {
      let coolingRecord = coolingByProvider.get(provider);
      if (!coolingRecord) {
        coolingRecord = { ...record, remainingMs: record.expiresAt - currentTime, models: [], scope: "provider" };
        coolingByProvider.set(provider, coolingRecord);
        cooling.push(coolingRecord);
      }
      coolingRecord.models.push(model);
    } else {
      // provider 级未冷却时，再查该模型的 modelUntil 窗口。
      const modelKey = modelUntilKey(provider, model);
      const modelUntil = Number(record?.modelUntil?.[modelKey]) || 0;
      // 模型级窗口命中只剔除该模型，同供应商其他模型继续可用。
      if (modelUntil > currentTime) {
        cooling.push({
          ...record,
          provider,
          scope: "model",
          models: [model],
          expiresAt: modelUntil,
          remainingMs: modelUntil - currentTime,
        });
      } else {
        available.push(model);
      }
    }
  }
  // 所有候选模型所属供应商都在冷却时，才称为全部冷却。
  const allCooling = available.length === 0 && cooling.length > 0;
  // 最早截止时间按供应商计算，用于 Retry-After 和界面提示。
  const earliestExpiresAt = allCooling ? Math.min(...cooling.map((record) => record.expiresAt)) : null;
  // 全部冷却且允许最后兜底时保留原列表；否则本次实际列表只含可用模型。
  const fallbackAllowed = allCooling && policy.allowAllCoolingFallback;
  // 有可用模型时严格移除所有冷却供应商的模型；全部冷却且允许兜底时才恢复全部。
  const effectiveModels = available.length ? available : fallbackAllowed ? models : [];
  // 本次真正跳过的模型；全冷却兜底时不跳过。
  const skippedModels = available.length || !fallbackAllowed ? cooling.flatMap((record) => record.models) : [];
  // 返回检查结果。
  return { enabled: true, policy, now: currentTime, available, cooling, allCooling, effectiveModels, skippedModels, earliestExpiresAt, fallbackAllowed };
}

// 读取某个供应商连续规则冷却失败次数；供错误路由计算指数退避 attempt。
export function getProviderConsecutiveFails(provider) {
  // 规范化供应商键；无法识别时返回 0。
  const key = normalizeRateLimitProvider(provider);
  if (!key) return 0;
  // 只返回非负整数。
  return Math.max(0, Math.floor(Number(getState().records.get(key)?.consecutiveFails) || 0));
}

// 读取某个供应商当前冷却记录的到期时间；无记录或已到期返回 0。
// 供规则恢复做幂等判断：只有规则的 cooldownUntil 更晚时才写入，避免重复延长。
export function getProviderCooldownExpiresAt(provider, options = {}) {
  // 规范化供应商键；无法识别时返回 0。
  const key = normalizeRateLimitProvider(provider);
  if (!key) return 0;
  // 读取当前记录。
  const record = getState().records.get(key);
  // 只返回有效数字。
  return Number(record?.expiresAt) || 0;
}

// 返回状态 API 可序列化的冷却与近期记录。
export function listProviderRateLimits(options = {}) {
  // 当前时间。
  const currentTime = nowMs(options.now);
  // 读取全部记录并转换为带剩余秒数的数组；默认不暴露只有成功时间、从未限流过的记录。
  return [...getState().records.values()]
    // 仅成功记录默认过滤，L2 缓存亲和等内部调用可显式包含。
    .filter((record) => options.includeSuccessOnly || record.lastRateLimitAt || record.total > 0)
    .map((record) => {
      // provider 级窗口与模型级窗口中取最晚截止时间作为展示口径。
      const modelExpiries = Object.values(record.modelUntil || {})
        .map((value) => Number(value))
        .filter((value) => Number.isFinite(value));
      // 计算记录整体最晚截止时间。
      const latestUntil = Math.max(Number(record.expiresAt) || 0, ...modelExpiries);
      // provider 级或任一模型级仍在窗口内都视为活跃。
      const active = isCooling(record, currentTime) || modelExpiries.some((until) => until > currentTime);
      // 剩余毫秒不小于 0。
      const remainingMs = Math.max(0, latestUntil - currentTime);
      // 返回附带统一展示字段的记录。
      return {
        ...record,
        active,
        remainingMs,
        remainingSeconds: Math.max(0, Math.ceil(remainingMs / 1000)),
      };
    })
    .sort((left, right) => right.lastRateLimitAt - left.lastRateLimitAt)
    .slice(0, 100);
}

// 手动清除一个供应商的冷却；不传供应商或传 all 时清空全部。
export function clearProviderRateLimit(provider = null) {
  // 空值表示全部清除。
  if (!provider || provider === "all") {
    getState().records.clear();
    return { cleared: "all" };
  }
  // 删除指定供应商，传入完整模型 ID 时也会提取其供应商。
  const normalized = normalizeRateLimitProvider(provider);
  const deleted = getState().records.delete(normalized);
  // 返回规范化后的供应商，便于 API 和前端直接展示。
  return { cleared: normalized || provider, provider: normalized, deleted };
}

// 读取供应商冷却状态：open（冷却中）、half_open（已到期等待探测）、closed（可正常请求）。
// 读取路径保持只读，不迁移状态、不占用探测名额。
export function getCooldownState(modelOrProvider, options = {}) {
  // 规范化供应商键。
  const key = normalizeRateLimitProvider(modelOrProvider);
  // 无法识别时按关闭处理。
  if (!key) return { state: "closed", provider: null, expiresAt: 0, remainingMs: 0, probeLeaseUntil: 0, probeInFlight: false, probeLeaseId: null };
  // 当前时间。
  const currentTime = nowMs(options.now);
  // 读取记录。
  const record = getState().records.get(key);
  // 无记录视为关闭。
  if (!record) return { state: "closed", provider: key, expiresAt: 0, remainingMs: 0, probeLeaseUntil: 0, probeInFlight: false, probeLeaseId: null };
  // provider 级截止时间。
  const expiresAt = Number(record.expiresAt) || 0;
  // 尚未到期时仍处于 open。
  if (expiresAt > currentTime) {
    return { state: "open", provider: key, expiresAt, remainingMs: expiresAt - currentTime, probeLeaseUntil: 0, probeInFlight: false, probeLeaseId: null };
  }
  // open 状态且窗口已到期时进入半开，读取路径只报告不迁移。
  if (record.cooldownStatus === "open") {
    // 当前探测租约到期时间。
    const leaseUntil = Number(record.probeLeaseUntil) || 0;
    // 是否已有在途探测占用名额（租约未过期且存在 leaseId）。
    const probeInFlight = Boolean(record.probeLeaseId && leaseUntil > currentTime);
    // 返回半开状态。
    return { state: "half_open", provider: key, expiresAt, remainingMs: 0, probeLeaseUntil: leaseUntil, probeInFlight, probeLeaseId: record.probeLeaseId || null };
  }
  // 其余情况视为已关闭（含旧版无状态字段的已过期记录）。
  return { state: "closed", provider: key, expiresAt, remainingMs: 0, probeLeaseUntil: 0, probeInFlight: false, probeLeaseId: null };
}

// 半开探测占用：仅当供应商处于半开且无在途租约时放行一个探测请求。
// 返回 state=closed 表示普通请求无需探测，可直接继续；state=open 表示仍在冷却；
// state=half_open 且 granted=false 表示已有探测在途或租约占用，本次应跳过。
export function acquireProbe(modelOrProvider, options = {}) {
  // 规范化供应商键；按 provider 维度共享探测名额。
  const key = normalizeRateLimitProvider(modelOrProvider);
  // 无法识别时按关闭放行。
  if (!key) return { state: "closed", granted: false, provider: null };
  // 当前时间。
  const currentTime = nowMs(options.now);
  // 读取记录。
  const record = getState().records.get(key);
  // 无记录或非 open 状态时属于普通可用路径。
  if (!record || record.cooldownStatus !== "open") return { state: "closed", granted: false, provider: key };
  // 窗口未到期仍然是 open，不能进入探测；但账号级冷却且仍有健康兄弟账号时，
  // 返回 closed 交给账号层排除被锁账号并轮换，不发放探测租约也不修改记录（issue #267）。
  if (Number(record.expiresAt) > currentTime) {
    if (hasAccountScopedSiblingExemption(record, key, currentTime)) {
      return { state: "closed", granted: false, provider: key };
    }
    return { state: "open", granted: false, provider: key, expiresAt: Number(record.expiresAt) };
  }
  // 已有在途探测且租约未过期时不再放行第二个探测。
  if (record.probeLeaseId && Number(record.probeLeaseUntil) > currentTime) {
    return {
      state: "half_open",
      granted: false,
      provider: key,
      leaseId: record.probeLeaseId,
      probeLeaseUntil: Number(record.probeLeaseUntil),
      reason: "probe_in_flight",
    };
  }
  // 租约时长：调用方可通过 options.leaseMs 覆盖，默认 30 秒。
  const leaseMs = Number(options.leaseMs) > 0 ? Math.max(1000, Math.round(Number(options.leaseMs))) : HALF_OPEN_PROBE_LEASE_MS;
  // 递增探测次数，并构造本次租约 id。
  const probes = (Number(record.probes) || 0) + 1;
  // 租约 id：调用方可显式传入便于测试，默认由供应商、时间与次数组成。
  const leaseId = options.leaseId || `${key}#${currentTime}#${probes}`;
  // 租约到期时间。
  const probeLeaseUntil = currentTime + leaseMs;
  // 写回占用状态，其他并发请求会被拒绝。
  const next = { ...record, probeLeaseId: leaseId, probeLeaseUntil, probes };
  // 写入全局表。
  getState().records.set(key, next);
  // 返回放行结果与租约凭证。
  return { state: "half_open", granted: true, provider: key, leaseId, probeLeaseUntil };
}

// 半开探测成功：持有当前租约的回调关闭半开状态，只更新必要字段，保留历史统计。
export function onProbeSuccess(modelOrProvider, details = {}) {
  // 规范化供应商键。
  const key = normalizeRateLimitProvider(modelOrProvider);
  // 无键不处理。
  if (!key) return null;
  // 当前时间。
  const currentTime = nowMs(details.now);
  // 读取记录。
  const record = getState().records.get(key);
  // 必须仍是 open 状态且租约属于本次探测，避免旧回调误关新探测。
  if (!record || record.cooldownStatus !== "open") return null;
  if (!details.leaseId || record.probeLeaseId !== details.leaseId) return null;
  // 构造关闭后的记录：保留 total / lastRateLimitAt / modelUntil 等历史字段。
  const next = {
    ...record,
    cooldownStatus: "closed",
    probeLeaseId: null,
    probeLeaseUntil: 0,
    lastSuccessAt: currentTime,
    lastSuccessModel: details.model || record.lastSuccessModel || record.lastModel || null,
    lastRecoveryMs: Number(record.lastRateLimitAt) > 0 ? Math.max(0, currentTime - Number(record.lastRateLimitAt)) : record.lastRecoveryMs,
  };
  // 写回全局表。
  getState().records.set(key, next);
  // 返回更新后的副本。
  return { ...next };
}

// 半开探测失败：持有当前租约的回调重新打开冷却窗口，退避时长翻倍并受硬上限约束。
export function onProbeFailure(modelOrProvider, details = {}) {
  // 规范化供应商键。
  const key = normalizeRateLimitProvider(modelOrProvider);
  // 无键不处理。
  if (!key) return null;
  // 当前时间。
  const currentTime = nowMs(details.now);
  // 读取记录。
  const record = getState().records.get(key);
  // 必须仍是 open 状态且租约属于本次探测；新探测占用后旧回调不得覆盖。
  if (!record || record.cooldownStatus !== "open") return null;
  if (!details.leaseId || record.probeLeaseId !== details.leaseId) return null;
  // 历史冷却时长作为退避基准，缺失时使用默认基准。
  const previousMs = Number(record.cooldownMs) > 0 ? Number(record.cooldownMs) : HALF_OPEN_PROBE_DEFAULT_BACKOFF_MS;
  // 本次退避翻倍并限制在硬上限内。
  const nextCooldownMs = Math.min(HALF_OPEN_PROBE_MAX_BACKOFF_MS, Math.max(1000, Math.round(previousMs * 2)));
  // 构造重新打开后的记录，保留历史统计与 modelUntil。
  const next = {
    ...record,
    cooldownStatus: "open",
    expiresAt: currentTime + nextCooldownMs,
    cooldownMs: nextCooldownMs,
    probeLeaseId: null,
    probeLeaseUntil: 0,
    probeFailures: (Number(record.probeFailures) || 0) + 1,
    lastProbeFailureAt: currentTime,
  };
  // 写回全局表。
  getState().records.set(key, next);
  // 返回更新后的副本。
  return { ...next };
}

// 仅释放本探测持有的租约，不改变半开/关闭状态；租约已被新探测覆盖时忽略。
export function releaseProbeLease(modelOrProvider, details = {}) {
  // 规范化供应商键。
  const key = normalizeRateLimitProvider(modelOrProvider);
  // 无键不处理。
  if (!key) return null;
  // 读取记录。
  const record = getState().records.get(key);
  // 非 open 或租约不匹配时不做任何修改。
  if (!record || record.cooldownStatus !== "open") return null;
  if (!details.leaseId || record.probeLeaseId !== details.leaseId) return null;
  // 清空租约，允许下一次请求重新探测。
  const next = { ...record, probeLeaseId: null, probeLeaseUntil: 0 };
  // 写回全局表。
  getState().records.set(key, next);
  // 返回更新后的副本。
  return { ...next };
}

// 生成“全部候选冷却中”的快速失败响应，不访问任何上游。
export function buildRateLimitCoolingResponse(inspection = {}, options = {}) {
  // 当前时间可由调用方或测试传入，生产默认使用真实时钟。
  const currentTime = nowMs(options.now ?? inspection.now);
  // 最早恢复时间。
  const expiresAt = inspection.earliestExpiresAt || currentTime + 60000;
  // 至少等待 1 秒，避免客户端立即重试。
  const retryAfterSeconds = Math.max(1, Math.ceil((expiresAt - currentTime) / 1000));
  // 提取最多十个供应商，避免错误体过大。
  const providers = (inspection.cooling || []).slice(0, 10).map((record) => record.provider);
  // 列出本次因供应商冷却而跳过的模型，最多二十个。
  const models = (inspection.cooling || []).flatMap((record) => record.models || []).slice(0, 20);
  // 可读的英文错误消息，明确冷却是供应商维度且没有发送上游请求。
  const message = `All candidate providers are in rate-limit cooldown; no upstream request was sent. Earliest automatic retry is in ${retryAfterSeconds}s.`;
  // 返回带标准 Retry-After 的 429 响应。
  return new Response(JSON.stringify({
    error: {
      message,
      type: "rate_limit_cooldown",
      code: "model_rate_limit_cooling",
      retryAfterSeconds,
      providers,
      models,
    },
  }), {
    status: 429,
    headers: {
      "Content-Type": "application/json",
      "Retry-After": String(retryAfterSeconds),
      "Cache-Control": "no-store",
    },
  });
}

// 本地速率余量不足时的 429 响应：与冷冷却 429 保持同一结构与响应头，不写上游冷却。
export function buildRateHeadroomResponse(options = {}) {
  // 当前时间可由调用方或测试传入。
  const currentTime = nowMs(options.now);
  // 重试等待至少 1 秒，避免客户端立即重试。
  const retryAfterSeconds = Math.max(1, Math.ceil(Math.max(1, Number(options.retryAfterMs) || 1000) / 1000));
  // 列出去重后的跳过模型，最多二十个。
  const models = Array.from(new Set(options.models || [])).slice(0, 20);
  // 瓶颈维度，供调用端排查。
  const metric = options.metric || null;
  // 与冷却 429 同风格的英文错误消息。
  const message = `Local rate headroom exceeded; no upstream request was sent. Retry is allowed in ${retryAfterSeconds}s.`;
  // 返回带标准 Retry-After 的 429 响应，字段形态与 buildRateLimitCoolingResponse 对齐。
  return new Response(JSON.stringify({
    error: {
      message,
      type: "rate_limit_headroom",
      code: "local_rate_headroom",
      retryAfterSeconds,
      metric,
      models,
      checkedAt: currentTime,
    },
  }), {
    status: 429,
    headers: {
      "Content-Type": "application/json",
      "Retry-After": String(retryAfterSeconds),
      "Cache-Control": "no-store",
    },
  });
}
