import { OPTIMIZER_CATEGORIES, aggregateEvents } from "./logParser.js";

// 统一的脱敏占位文本。
const REDACTED = "[REDACTED]";

// 邮箱匹配覆盖常见用户名和域名形式。
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

// 常见 API Key、JWT 和云厂商密钥格式。
const SECRET_TEXT_RES = [
  /\bsk-[A-Za-z0-9_-]{6,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bAKIA[0-9A-Z]{12,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{16,}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
];

// Bearer/Basic 等认证头值。
const AUTH_SCHEME_RE = /\b(Bearer|Basic|Digest)\s+[A-Za-z0-9._~+/=-]{4,}/gi;

// URL 用户信息中的账号和密码。
const URL_USERINFO_RE = /\b(https?|wss?):\/\/[^/\s@]+@/gi;

// URL 查询字符串中的凭证字段。
const URL_SECRET_QUERY_RE = /([?&](?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth|authorization|token|secret|password|passwd|signature|sig|key)=)([^&#\s"']*)/gi;

// 通用 UUID，通常对应连接、账号或请求标识。
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/gi;

// 带中文账号前缀的标识。
const CN_ACCOUNT_RE = /(?:用户|账号|账户)\s*[A-Za-z0-9_.-]*\d[A-Za-z0-9_.-]*/g;

// ACC、conn、pool、connectionId 等显式账号或连接字段。
const ACCOUNT_KV_RE = /\b(ACC:|account(?:Name|Id)?=|conn=|connection(?:Id|Name)?\s*[:=]\s*|pool=|userId=|x-connection-id\s*[:=]\s*)[^\s,;}\])"']+/gi;

// 账号名后紧跟锁定或不可用日志的真实格式。
const ACCOUNT_BEFORE_LOCK_RE = /\b[A-Za-z][A-Za-z0-9_-]*\s+(?=locked\s+modelLock_)/g;

// 已知供应商账号昵称后紧跟锁定或不可用状态。
const NAMED_ACCOUNT_RE = /\b(?:Qoder|ZCode|OpenCode|Trae|CodeBuddy|Claude|Google)-[A-Za-z0-9_-]*\d[A-Za-z0-9_-]*(?=\s+(?:locked|UNAVAILABLE)\b)/gi;

// 原始 Authorization 和 Cookie 头，匹配到行尾。
const RAW_HEADER_RE = /\b(Authorization|Cookie|Set-Cookie|X-Api-Key)\s*:\s*[^\r\n]+/gi;

// 对话角色标记及其后的正文。
const CONVERSATION_ROLE_RE = /(?:^|\n)\s*(?:user|assistant|system)\s*:\s*[\s\S]*?(?=\n\s*(?:user|assistant|system)\s*:|$)/gi;

// 方括号包裹的对话角色正文。
const CONVERSATION_BRACKET_RE = /\[(?:USER|ASSISTANT|SYSTEM)\][^\r\n]*/gi;

// 成对的 conversation 标签及内容。
const CONVERSATION_TAG_RE = /<conversation\b[^>]*>[\s\S]*?<\/conversation>/gi;

// 对象中需要整体移除内容的字段名，统一转为小写无分隔形式后比较。
const SENSITIVE_KEYS = new Set([
  "authorization",
  "proxyauthorization",
  "cookie",
  "setcookie",
  "apikey",
  "xapikey",
  "accesskey",
  "secretkey",
  "clientsecret",
  "token",
  "accesstoken",
  "refreshtoken",
  "idtoken",
  "authtoken",
  "password",
  "passwd",
  "secret",
  "credential",
  "credentials",
  "connectionid",
  "connectionname",
  "accountid",
  "accountname",
  "account",
  "userid",
  "username",
  "conn",
  "pool",
  "acc",
  "messages",
  "message",
  "prompt",
  "prompts",
  "conversation",
  "conversations",
  "content",
  "contents",
  "requestbody",
  "responsebody",
  "body",
  "choices",
  "output",
  "outputtext",
  "completion",
  "completions",
  "response",
  "responses",
  "rawresponse",
  "rawbody",
  "rawline",
  "raw",
  "line",
  "stack",
]);

// 这些键即使包含 account/token 等词根也属于安全计数或 token 用量。
const SAFE_COUNT_KEY_RE = /(?:count|total|tokens|tokencount|tokenscount|duration|seconds|ms|status|code)$/i;

// AI 载荷中允许保留的时间字段。
const SAFE_TIME_KEYS = new Set(["timestamp", "firstSeen", "lastSeen", "windowStart", "windowEnd", "createdAt", "updatedAt"]);

// 模型桶允许保留的数值和布尔字段。
const MODEL_SCALAR_KEYS = [
  "count",
  "retryAfterSeconds",
  "lastRetryAfterSeconds",
  "maxRetryAfterSeconds",
  "global",
  "globalCount",
  "accountsLocked",
  "accountsLockedCount",
  "allAccountsUnavailable",
  "accountCount",
  "queue",
  "queueCount",
  "queueWaitSeconds",
  "maxQueueWaitSeconds",
  "lastLineIndex",
];

// 模型桶允许保留的安全计数分布。
const MODEL_MAP_KEYS = ["categories", "categoryCounts", "statuses", "signatures", "byMinute", "models"];

// 确定性建议允许进入 AI 输入的字段。
const SUGGESTION_SCALAR_KEYS = new Set([
  "action",
  "type",
  "category",
  "model",
  "key",
  "provider",
  "targetModel",
  "reasonCode",
  "priority",
  "scope",
  "confidence",
  "durationSeconds",
  "pauseSeconds",
  "retryAfterSeconds",
  "evidenceKey",
]);

/**
 * 判断对象键是否属于敏感字段。
 */
function isSensitiveKey(key) {
  // 非字符串键不做敏感判断。
  if (typeof key !== "string") return false;
  // 统一移除大小写和分隔符差异。
  const normalized = key.replace(/[^A-Za-z0-9]/g, "").toLowerCase();
  // 计数、耗时、状态和 token 用量不是凭证或正文。
  if (SAFE_COUNT_KEY_RE.test(key) && /count|total|tokens|duration|seconds|ms|status|code/i.test(key)) return false;
  // 精确命中敏感字段集合时需要脱敏。
  return SENSITIVE_KEYS.has(normalized);
}

/**
 * 对字符串执行多轮保守替换。
 */
function redactString(input) {
  // 非字符串由上层递归处理。
  if (typeof input !== "string") return input;
  // 复制输入，避免修改调用方字符串。
  let text = input;
  // 先移除原始认证和 Cookie 头，避免头值中的空格绕过 token 正则。
  text = text.replace(RAW_HEADER_RE, `$1: ${REDACTED}`);
  // 移除 URL 用户信息。
  text = text.replace(URL_USERINFO_RE, `$1://${REDACTED}@`);
  // 移除 URL 查询中的凭证值。
  text = text.replace(URL_SECRET_QUERY_RE, `$1${REDACTED}`);
  // 替换邮箱。
  text = text.replace(EMAIL_RE, "[REDACTED_EMAIL]");
  // 逐个替换常见密钥格式。
  for (const pattern of SECRET_TEXT_RES) text = text.replace(pattern, "[REDACTED_KEY]");
  // 替换 Bearer/Basic 等认证方案后的值。
  text = text.replace(AUTH_SCHEME_RE, `$1 ${REDACTED}`);
  // 替换中文账号标识。
  text = text.replace(CN_ACCOUNT_RE, "[REDACTED_ACCOUNT]");
  // 替换已知供应商账号昵称。
  text = text.replace(NAMED_ACCOUNT_RE, "[REDACTED_ACCOUNT]");
  // 替换 locked 前的任意账号名。
  text = text.replace(ACCOUNT_BEFORE_LOCK_RE, "[REDACTED_ACCOUNT] ");
  // 替换显式账号、连接和池字段值。
  text = text.replace(ACCOUNT_KV_RE, `$1${REDACTED}`);
  // 替换独立 UUID。
  text = text.replace(UUID_RE, "[REDACTED_ID]");
  // 移除带角色的多行对话正文。
  text = text.replace(CONVERSATION_ROLE_RE, `$1${REDACTED}`);
  // 移除方括号角色正文。
  text = text.replace(CONVERSATION_BRACKET_RE, `[REDACTED_CONVERSATION]`);
  // 移除完整 conversation 标签内容。
  text = text.replace(CONVERSATION_TAG_RE, `<conversation>${REDACTED}</conversation>`);
  // 移除原始 JSON 或日志中的消息、提示词、响应正文块。
  text = text.replace(/(["']?(?:messages|prompt|responseBody|response_body|requestBody|choices|conversation|completion)["']?\s*[:=]\s*)[\s\S]+$/i, `$1"${REDACTED}"`);
  // 返回脱敏文本。
  return text;
}

/**
 * 递归脱敏字符串、数组和普通对象。
 */
export function redactOptimizerText(value, seen = new WeakSet()) {
  // 字符串直接执行文本脱敏。
  if (typeof value === "string") return redactString(value);
  // 空值和基础类型保持原值。
  if (value === null || typeof value !== "object") return value;
  // Date 只保留时间，不读取其他属性。
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : REDACTED;
  // 循环引用返回固定标记，避免递归爆栈。
  if (seen.has(value)) return "[REDACTED_CIRCULAR]";
  // 登记当前对象用于循环检测。
  seen.add(value);
  // 数组逐项递归。
  if (Array.isArray(value)) {
    const result = value.map((item) => redactOptimizerText(item, seen));
    seen.delete(value);
    return result;
  }
  // 使用条目数组构造对象，避免 __proto__ 等特殊键修改原型。
  const entries = [];
  // 遍历对象自有可枚举字段。
  for (const [key, child] of Object.entries(value)) {
    // 敏感字段整体替换，不再遍历可能的正文结构。
    if (isSensitiveKey(key)) {
      entries.push([key, REDACTED]);
      continue;
    }
    // 非敏感字段继续递归。
    entries.push([key, redactOptimizerText(child, seen)]);
  }
  // 当前分支处理完毕后允许同一对象在非循环位置再次出现。
  seen.delete(value);
  // 从条目创建普通安全对象。
  return Object.fromEntries(entries);
}

/**
 * 判断值是否为有限数值。
 */
function isFiniteNumber(value) {
  // 只接受 number 类型，避免把任意字符串伪装成计数。
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * 判断字符串是否为安全 ISO 时间。
 */
function isSafeTimestamp(value) {
  // 必须是字符串且可解析。
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) return false;
  // 只接受 ISO 日期时间形式。
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(value);
}

/**
 * 清理模型、类别、状态或签名等计数键。
 */
function sanitizeCountMap(value, kind = "generic") {
  // 非对象无法生成计数映射。
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  // 保存安全条目。
  const entries = [];
  // 遍历计数映射。
  for (const [rawKey, rawCount] of Object.entries(value)) {
    // 计数必须是非负有限数值。
    if (!isFiniteNumber(rawCount) || rawCount < 0) continue;
    // 去除键两端空白。
    const key = rawKey.trim();
    // 空键和超长键不发送。
    if (!key || key.length > 190) continue;
    // 类别只接受固定枚举。
    if (kind === "category" && !OPTIMIZER_CATEGORIES.includes(key)) continue;
    // 状态只接受三位 HTTP 状态。
    if (kind === "status" && !/^[1-5]\d\d$/.test(key)) continue;
    // 分钟只接受 UTC 年-月-日T时:分格式。
    if (kind === "minute" && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(key)) continue;
    // 模型键只允许规范化 provider/model 字符。
    if (kind === "model" && !/^[A-Za-z0-9][A-Za-z0-9._:+-]{0,63}\/[A-Za-z0-9][A-Za-z0-9._:/+-]{0,189}$/.test(key)) continue;
    // 签名只允许固定机器字符，不保留任意错误句子。
    if (kind === "signature" && !/^[a-z0-9_:-]{1,120}$/i.test(key)) continue;
    // 通用键也必须是机器安全形式。
    if (kind === "generic" && !/^[A-Za-z0-9_.:/ -]{1,190}$/.test(key)) continue;
    // 加入经过验证的键值。
    entries.push([key, rawCount]);
  }
  // 通过 fromEntries 避免特殊键触发原型污染。
  return Object.fromEntries(entries);
}

/**
 * 仅保留统计对象中的数值、安全时间和计数分布。
 */
function sanitizeStats(stats) {
  // 非对象返回空统计。
  if (!stats || typeof stats !== "object" || Array.isArray(stats)) return {};
  // 保存白名单结果。
  const result = {};
  // 遍历统计字段并按类型筛选。
  for (const [key, value] of Object.entries(stats)) {
    // 键必须是普通统计字段名。
    if (!/^[A-Za-z][A-Za-z0-9]{0,63}$/.test(key) || isSensitiveKey(key)) continue;
    // 有限数值可直接保留。
    if (isFiniteNumber(value)) {
      result[key] = value;
      continue;
    }
    // 时间字段只保留合法 ISO 时间。
    if (SAFE_TIME_KEYS.has(key) && isSafeTimestamp(value)) {
      result[key] = value;
      continue;
    }
    // 常见分布按各自键格式校验。
    if (value && typeof value === "object" && !Array.isArray(value)) {
      // 根据字段名选择分布规则。
      const kind = key === "byCategory" ? "category" : key === "byStatus" ? "status" : key === "byMinute" ? "minute" : key === "byModel" || key === "byProviderModel" ? "model" : "generic";
      // 清理计数映射。
      const countMap = sanitizeCountMap(value, kind);
      // 仅在存在条目时加入，避免无意义空对象。
      if (Object.keys(countMap).length) result[key] = countMap;
    }
  }
  // 返回安全统计。
  return result;
}

/**
 * 从模型键或模型桶中提取并校验身份。
 */
function sanitizeModelIdentity(key, bucket) {
  // 优先使用桶内显式 key，其次使用映射键。
  const candidate = typeof bucket?.key === "string" ? bucket.key : key;
  // 按第一个斜杠拆分完整模型键。
  const slash = typeof candidate === "string" ? candidate.indexOf("/") : -1;
  // 没有斜杠时不能伪造 provider。
  if (slash <= 0) return null;
  // 提取 provider 和 model。
  const provider = candidate.slice(0, slash);
  const model = candidate.slice(slash + 1);
  // 校验 provider 字符集。
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(provider)) return null;
  // 校验 model 字符集和长度。
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,189}$/.test(model)) return null;
  // 返回规范化键及身份。
  return { key: `${provider}/${model}`, provider, model };
}

/**
 * 清理单个模型聚合桶。
 */
function sanitizeModelBucket(key, bucket) {
  // 数字桶是简化的模型计数。
  if (isFiniteNumber(bucket)) {
    const identity = sanitizeModelIdentity(key, null);
    return identity ? { ...identity, count: bucket } : null;
  }
  // 非对象桶无法提取统计。
  if (!bucket || typeof bucket !== "object" || Array.isArray(bucket)) return null;
  // 校验模型身份。
  const identity = sanitizeModelIdentity(key, bucket);
  // 非法身份直接跳过。
  if (!identity) return null;
  // 初始化安全模型对象。
  const result = { ...identity };
  // 复制白名单标量。
  for (const field of MODEL_SCALAR_KEYS) {
    // 读取字段值。
    const value = bucket[field];
    // 数值字段只接受有限数值，布尔字段只接受布尔值。
    if ((field === "global" || field === "accountsLocked" || field === "allAccountsUnavailable" || field === "queue") && typeof value === "boolean") {
      result[field] = value;
    } else if (!["global", "accountsLocked", "allAccountsUnavailable", "queue"].includes(field) && isFiniteNumber(value)) {
      result[field] = value;
    }
  }
  // 复制安全时间。
  for (const field of ["firstSeen", "lastSeen"]) {
    if (isSafeTimestamp(bucket[field])) result[field] = bucket[field];
  }
  // 复制并校验各类计数分布。
  for (const field of MODEL_MAP_KEYS) {
    // 签名字段使用严格机器签名规则。
    const kind = field === "signatures" ? "signature" : field === "statuses" ? "status" : field === "byMinute" ? "minute" : field === "models" ? "model" : "generic";
    // 清理当前分布。
    const map = sanitizeCountMap(bucket[field], kind);
    // 非空时保留。
    if (Object.keys(map).length) result[field] = map;
  }
  // 没有计数时至少给零，避免 AI 虚构事件量。
  if (!isFiniteNumber(result.count)) result.count = 0;
  // 返回安全模型桶。
  return result;
}

/**
 * 将各种模型聚合输入统一为条目数组。
 */
function normalizeModelEntries(models) {
  // 数组直接映射为键和桶。
  if (Array.isArray(models)) return models.map((bucket) => [bucket?.key, bucket]);
  // 聚合结果可能包在 byModel 中。
  if (models && typeof models === "object" && models.byModel && typeof models.byModel === "object") return Object.entries(models.byModel);
  // 普通映射按 key/value 处理。
  if (models && typeof models === "object") return Object.entries(models);
  // 其他输入返回空列表。
  return [];
}

/**
 * 清理模型聚合并保留数组或映射的输入形态。
 */
function sanitizeModels(models) {
  // 先规范化为条目。
  const entries = normalizeModelEntries(models);
  // 逐项清洗。
  const cleaned = [];
  for (const [key, bucket] of entries) {
    const safe = sanitizeModelBucket(key, bucket);
    if (safe) cleaned.push(safe);
  }
  // 数组输入仍输出数组。
  if (Array.isArray(models)) return cleaned;
  // 映射输入输出以模型键为字段的安全对象。
  return Object.fromEntries(cleaned.map((bucket) => [bucket.key, bucket]));
}

/**
 * 从事件提取严格安全签名，拒绝任意原始句子。
 */
function sanitizeSignature(signature, category) {
  // 只接受预定义字符和长度。
  if (typeof signature === "string" && /^[a-z0-9_:-]{1,120}$/i.test(signature)) return signature;
  // 其他情况退回固定类别签名。
  return `${category || "unknown"}:unknown`;
}

/**
 * 将事件数组压缩为按模型、类别、状态和签名分组的计数。
 */
function summarizeEvents(events) {
  // 非数组事件不生成摘要。
  if (!Array.isArray(events)) return [];
  // 使用映射保存分组。
  const groups = new Map();
  // 遍历事件并只读取白名单字段。
  for (const event of events) {
    // 空事件跳过。
    if (!event || typeof event !== "object") continue;
    // 类别必须属于固定枚举。
    const category = OPTIMIZER_CATEGORIES.includes(event.category) ? event.category : "unknown";
    // 模型身份非法时归入无模型维度，不猜测 provider。
    const identity = sanitizeModelIdentity(event.key, event);
    // 状态仅接受三位数字。
    const status = isFiniteNumber(event.status) && event.status >= 100 && event.status <= 599 ? Math.trunc(event.status) : null;
    // 生成安全错误签名。
    const signature = sanitizeSignature(event.messageSignature, category);
    // 生成分组键，使用 JSON 避免分隔符碰撞。
    const groupKey = JSON.stringify([identity?.key || null, category, status, signature]);
    // 不存在分组时初始化固定字段。
    if (!groups.has(groupKey)) {
      groups.set(groupKey, {
        key: identity?.key || null,
        provider: identity?.provider || null,
        model: identity?.model || null,
        category,
        status,
        messageSignature: signature,
        count: 0,
        firstSeen: null,
        lastSeen: null,
        retryAfterSeconds: null,
        maxRetryAfterSeconds: null,
        global: false,
        accountsLocked: false,
        accountCount: null,
        queue: false,
        queueCount: null,
      });
    }
    // 读取当前分组。
    const group = groups.get(groupKey);
    // 累加事件数。
    group.count += 1;
    // 更新最早时间。
    if (isSafeTimestamp(event.timestamp) && (!group.firstSeen || event.timestamp < group.firstSeen)) group.firstSeen = event.timestamp;
    // 更新最近时间和最近重试值。
    if (isSafeTimestamp(event.timestamp) && (!group.lastSeen || event.timestamp >= group.lastSeen)) {
      group.lastSeen = event.timestamp;
      if (isFiniteNumber(event.retryAfterSeconds)) group.retryAfterSeconds = event.retryAfterSeconds;
    }
    // 保留最长重试时间。
    if (isFiniteNumber(event.retryAfterSeconds)) group.maxRetryAfterSeconds = Math.max(group.maxRetryAfterSeconds || 0, event.retryAfterSeconds);
    // 合并布尔和计数事实。
    group.global = group.global || event.global === true;
    group.accountsLocked = group.accountsLocked || event.accountsLocked === true;
    group.queue = group.queue || event.queue === true;
    // 账号数和队列深度取最大采样值。
    if (isFiniteNumber(event.accountCount)) group.accountCount = Math.max(group.accountCount || 0, event.accountCount);
    if (isFiniteNumber(event.queueCount)) group.queueCount = Math.max(group.queueCount || 0, event.queueCount);
  }
  // 返回分组数组，避免传输原始事件对象。
  return Array.from(groups.values());
}

/**
 * 清理可选建议，只保留机器枚举、模型身份、数值和证据键。
 */
function sanitizeSuggestions(suggestions) {
  // 空建议返回空数组。
  if (!Array.isArray(suggestions)) return [];
  // 保存安全建议。
  const result = [];
  // 逐条处理。
  for (const suggestion of suggestions) {
    // 非对象建议跳过。
    if (!suggestion || typeof suggestion !== "object") continue;
    // 初始化安全对象。
    const safe = {};
    // 遍历允许字段。
    for (const key of SUGGESTION_SCALAR_KEYS) {
      // 读取原值。
      const value = suggestion[key];
      // 数值和布尔值直接保留。
      if (isFiniteNumber(value) || typeof value === "boolean") {
        safe[key] = value;
        continue;
      }
      // 字符串只接受短机器值或安全模型标识。
      if (typeof value === "string" && value.length <= 190 && /^[A-Za-z0-9_.:/ -]+$/.test(value) && !value.includes("@")) safe[key] = value;
    }
    // 证据列表只保留短机器键。
    if (Array.isArray(suggestion.evidenceKeys)) {
      safe.evidenceKeys = suggestion.evidenceKeys.filter((item) => typeof item === "string" && /^[a-z0-9_.:-]{1,120}$/i.test(item));
    }
    // 至少保留动作或模型信息，避免发送空对象。
    if (Object.keys(safe).length) result.push(safe);
  }
  // 返回安全建议列表。
  return result;
}

/**
 * 构建可发送给决策模型的最小聚合载荷。
 */
export function buildOptimizerAiPayload({ stats, models, events, suggestions } = {}) {
  // 如果模型缺失但事件存在，则从事件聚合得到模型数据。
  const derived = !models && Array.isArray(events) ? aggregateEvents(events) : null;
  // 清理模型输入或派生模型。
  const safeModels = sanitizeModels(models || derived?.byModel);
  // 构造不含原始 events 字段的载荷。
  const payload = {
    schemaVersion: 1,
    stats: sanitizeStats(stats),
    models: safeModels,
    eventAggregates: summarizeEvents(events),
  };
  // 仅在调用方提供建议时加入安全建议字段。
  if (suggestions !== undefined) payload.suggestions = sanitizeSuggestions(suggestions);
  // 返回可 JSON 序列化的对象。
  return payload;
}
