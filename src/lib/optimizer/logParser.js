import { isRuleEngineLogLine } from "./ruleEngineLog.js";

// 优化器可识别的固定错误类别。
export const OPTIMIZER_CATEGORIES = Object.freeze([
  "short_rate_limit",
  "queue",
  "quota_exhausted",
  "auth_or_forbidden",
  "transport",
  "server_error",
  "unknown",
]);

// 已由供应商注册表确认的少量 provider 别名，不按模型名猜测供应商。
const PROVIDER_ALIASES = Object.freeze({ oc: "opencode" });

// 带时区的 ISO 时间戳匹配规则。
const ISO_TIMESTAMP_RE = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})/;

// 明确的 HTTP 状态码匹配规则，避免把嵌套业务 code 当成真实状态。
const STATUS_PATTERNS = [
  /\bERROR\s+(4\d\d|5\d\d)\b/i,
  /\bHTTP(?:\s+status)?\s+(4\d\d|5\d\d)\b/i,
  /\bstatus(?:Code)?\s*["']?\s*[:=]\s*["']?(4\d\d|5\d\d)\b/i,
  /\[(4\d\d|5\d\d)\]/,
  /(?:^|[\s:·\[])(4\d\d|5\d\d)(?=\s*(?:[\]:·]|\[[^\]]+\]|$))/,
  /\bcode\s*["']?\s*:\s*["']?(401|403|429|5\d\d)\b/i,
];

// 免费额度、余额和周期配额的语义规则。
const QUOTA_RE = /free usage limit|usage limit reached|insufficient[_\s-]?quota|quota (?:exhausted|exceeded)|daily (?:usage|quota|limit)|weekly (?:usage|quota|limit)|monthly (?:usage|quota|limit)|insufficient (?:balance|credits?)|credit (?:balance|limit|exhausted)|billing (?:limit|quota)|余额不足|额度(?:耗尽|不足|已用完)/i;

// 供应商排队和全局 per-model 队列规则。
const QUEUE_RE = /\bisQueued\b[^,}]{0,24}\btrue\b|queue throttle|still queued|global\s+(?:per-model\s+)?queue|queueCount\s*["']?\s*[:=]\s*["']?\d+|waiting in queue|request queued|模型请求正在排队/i;

// 明确的全局队列或全模型共享等待标记。
const GLOBAL_QUEUE_RE = /global\s+(?:per-model\s+)?queue|["']?global["']?\s*[:=]\s*["']?true\b|all accounts share it|全局(?:模型)?队列/i;

// 鉴权、权限和风控验证规则。
const AUTH_RE = /\bunauthorized\b|\bforbidden\b|invalid (?:api[_ -]?key|credentials?|token)|authentication (?:failed|required)|access denied|permission denied|validation_required|channel blocked|verify your account|实名|鉴权失败|无权限/i;

// 传输层故障规则。
const TRANSPORT_RE = /fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|UND_ERR_SOCKET|socket (?:hang up|closed)|network (?:error|failure)|connection (?:reset|refused|closed)|connect timeout|timeout|timed out/i;

// 普通限流和账号锁定规则。
const RATE_RE = /rate[_\s-]?limit|too many requests|resource[_\s-]?exhausted|retry[_\s-]?after|account.{0,40}locked|locked\s+modelLock_|all accounts (?:unavailable|rate limited)|限流|请求过于频繁/i;

// 错误或失败日志的通用标记。
const ERROR_LIKE_RE = /\berror\b|\bfailed\b|\bfailure\b|\bunavailable\b|\bexception\b|\b429\b|\b403\b|\b401\b|\b5\d\d\b|rate[_\s-]?limit|quota|usage limit reached|limit reached|locked|queue|forbidden|unauthorized|timeout|fetch failed|错误|失败|限流|额度|锁定/i;

// 固定原因到安全签名的映射，不保留原始错误正文。
const SIGNATURE_RULES = [
  { re: /free usage limit/i, name: "free_usage_limit" },
  { re: /qoder queue throttle/i, name: "qoder_queue_throttle" },
  { re: /global\s+(?:per-model\s+)?queue/i, name: "global_model_queue" },
  { re: /locked\s+modelLock_/i, name: "model_lock" },
  { re: /all\s+\d+\s+accounts?\s+locked/i, name: "all_accounts_locked" },
  { re: /insufficient[_\s-]?quota|quota (?:exhausted|exceeded)/i, name: "quota_exhausted" },
  { re: /insufficient (?:balance|credits?)/i, name: "insufficient_balance" },
  { re: /invalid (?:api[_ -]?key|credentials?|token)|authentication failed/i, name: "invalid_credentials" },
  { re: /validation_required|verify your account/i, name: "account_verification_required" },
  { re: /channel blocked/i, name: "channel_blocked" },
  { re: /fetch failed/i, name: "fetch_failed" },
  { re: /ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|UND_ERR_SOCKET/i, name: "transport_error" },
  { re: /timeout|timed out/i, name: "timeout" },
  { re: /too many requests|rate[_\s-]?limit/i, name: "rate_limit" },
];

/**
 * 提取并规范化带时区的日志时间。
 */
function extractTimestamp(line) {
  // 查找第一个完整的 ISO 时间戳。
  const match = line.match(ISO_TIMESTAMP_RE);
  // 没有时间戳时返回空值，由调用方决定是否使用快照时间。
  if (!match) return null;
  // 解析时间戳并拒绝非法日期。
  const milliseconds = Date.parse(match[0]);
  // 非法日期不能作为聚合时间依据。
  if (!Number.isFinite(milliseconds)) return null;
  // 统一输出 ISO 字符串。
  return new Date(milliseconds).toISOString();
}

/**
 * 规范化 provider 标识，拒绝 URL 和保留危险键。
 */
function normalizeProvider(value) {
  // 非字符串或空值无法形成 provider。
  if (typeof value !== "string") return null;
  // 去除首尾空白并转成小写。
  const provider = value.trim().toLowerCase();
  // 只接受现有供应商常见的安全字符集。
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(provider)) return null;
  // URL 协议和对象原型键不能作为供应商。
  if (/^(?:https?|wss?|ftp|__proto__|prototype|constructor)$/.test(provider)) return null;
  // 返回规范化 provider。
  return provider;
}

/**
 * 规范化模型标识，不根据模型名前缀推断供应商。
 */
function normalizeModel(value) {
  // 非字符串或空值无法形成模型。
  if (typeof value !== "string") return null;
  // 去除引号、空白和句末标点。
  const model = value.trim().replace(/^["'`]+|["'`]+$/g, "").replace(/[.,;]+$/g, "");
  // 模型长度和字符集必须保持保守。
  if (!model || model.length > 190) return null;
  // 禁止空白、邮箱符号、查询参数和明显 URL 残留。
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/+-]*$/.test(model)) return null;
  // 拒绝路径片段和协议残留。
  if (model.includes("//") || /^v1(?:\/|$)/i.test(model)) return null;
  // 返回原始大小写的模型标识。
  return model;
}

/**
 * 拆分显式的 provider/model 字符串。
 */
function splitModelToken(token) {
  // 非字符串不能拆分。
  if (typeof token !== "string") return null;
  // 清理字段引号和首尾空白。
  const cleaned = token.trim().replace(/^["'`]+|["'`]+$/g, "");
  // 定位第一个斜杠，斜杠后的内容全部属于模型。
  const slashIndex = cleaned.indexOf("/");
  // 没有斜杠或任一侧为空时不能得到完整键。
  if (slashIndex <= 0 || slashIndex === cleaned.length - 1) return null;
  // 分别规范化 provider 和 model。
  const provider = normalizeProvider(cleaned.slice(0, slashIndex));
  const model = normalizeModel(cleaned.slice(slashIndex + 1));
  // 任一字段非法则放弃整个候选。
  if (!provider || !model) return null;
  // 返回完整身份。
  return { provider, model };
}

/**
 * 只从显式文本结构提取 provider/model。
 */
function extractIdentity(line) {
  // 优先读取方括号内的 [provider/model]。
  // 方括号中可能是日志级别；逐个检查所有候选，避免把 [ERROR] 当成唯一括号内容。
  const bracketMatches = [...line.matchAll(/\[([a-z0-9_-]{1,64}\/[^\]\s]{1,190})\]/gi)];
  // 对每个括号候选执行严格拆分，直到获得完整模型身份。
  let bracketIdentity = null;
  for (const match of bracketMatches) {
    bracketIdentity = splitModelToken(match[1]);
    if (bracketIdentity) break;
  }
  // 括号候选有效时直接采用。
  if (bracketIdentity) return withModelKey(bracketIdentity);

  // 读取 model=、model:、"model":"..." 等显式字段。
  const modelField = line.match(/\bmodel(?:Id)?\s*["']?\s*[:=]\s*["']?([a-z0-9_-]+\/[A-Za-z0-9._:+-]+(?:\/[A-Za-z0-9._:+-]+)*)/i);
  // 对字段值执行严格拆分。
  const fieldIdentity = modelField ? splitModelToken(modelField[1]) : null;
  // 字段候选有效时直接采用。
  if (fieldIdentity) return withModelKey(fieldIdentity);

  // 读取 provider | all N accounts locked for model 的真实格式。
  const locked = line.match(/\b([a-z][a-z0-9_-]{1,63})\s*\|\s*all\s+\d+\s+accounts?\s+(?:locked|unavailable)\s+for\s+([A-Za-z0-9._:+-]+)/i);
  // 锁定行中的 provider 和 model 都是显式字段。
  if (locked) {
    // 规范化锁定行身份。
    const lockedIdentity = { provider: normalizeProvider(locked[1]), model: normalizeModel(locked[2]) };
    // 两侧有效才返回完整键。
    if (lockedIdentity.provider && lockedIdentity.model) return withModelKey(lockedIdentity);
  }

  // 匹配普通文本中的 provider/model，斜杠前必须有非 URL 边界。
  const direct = line.match(/(?<![A-Za-z0-9_./:-])([a-z][a-z0-9_-]{1,31})\/([A-Za-z0-9][A-Za-z0-9._:+-]*(?:\/[A-Za-z0-9._:+-]+)*)/);
  // 对直接候选执行严格拆分。
  const directIdentity = direct ? splitModelToken(`${direct[1]}/${direct[2]}`) : null;
  // 直接候选有效时返回；显式 provider/model 优先于账号锁的裸模型名。
  if (directIdentity) return withModelKey(directIdentity);

  // 单账号锁行（<连接名> locked modelLock_<model> for 2s [429]）只有裸模型名，
  // 没有 provider。这里只保留日志里确有的模型，绝不按连接名猜供应商；
  // 供应商由调用方按当前组合成员唯一归属反查。
  const accountLock = line.match(/\blocked\s+modelLock_([A-Za-z0-9._:+-]{1,190})\s+for\s+\d/i);
  // 命中时返回不带键的部分身份，避免这类 429 完全从聚集中消失。
  if (accountLock) {
    // 规范化裸模型名；modelLock___all 之类账号级键不满足模型字符集，会被拒绝。
    const lockedModel = normalizeModel(accountLock[1]);
    // 只有模型可用时才返回身份。
    if (lockedModel) return { provider: null, model: lockedModel, key: null };
  }
  // 分别读取 provider 和裸 model 字段。
  const providerField = line.match(/\bprovider\s*["']?\s*[:=]\s*["']?([a-z0-9_-]+)/i);
  const bareModelField = line.match(/\bmodel(?:Id)?\s*["']?\s*[:=]\s*["']?([A-Za-z0-9][A-Za-z0-9._:+-]*)/i);
  // 规范化两个字段。
  const provider = providerField ? normalizeProvider(providerField[1]) : null;
  const model = bareModelField ? normalizeModel(bareModelField[1]) : null;
  // 两个字段同时存在才组成完整模型键。
  if (provider && model) return withModelKey({ provider, model });

  // 识别 ❌ provider [429] 中显式出现的 provider，但不猜测缺失模型。
  const providerPrefix = line.match(/❌\s*([a-z][a-z0-9_-]{1,63})\s+\[\d{3}\]/i);
  // 优先使用字段 provider，其次使用错误前缀 provider。
  const explicitProvider = provider || (providerPrefix ? normalizeProvider(providerPrefix[1]) : null);
  // 返回可能不完整的身份，key 在缺少模型时保持空值。
  return { provider: explicitProvider, model, key: null };
}

/**
 * 为完整身份生成规范化模型键。
 */
function withModelKey(identity) {
  // 缺少任一侧时不生成键。
  if (!identity.provider || !identity.model) return { ...identity, key: null };
  // 使用竖线之外的常见斜杠形式供面板和聚合使用。
  return { ...identity, key: `${identity.provider}/${identity.model}` };
}

/**
 * 提取首个可信的 HTTP 状态码。
 */
function extractStatus(line) {
  // 按优先级遍历状态表达式。
  for (const pattern of STATUS_PATTERNS) {
    // 执行当前表达式匹配。
    const match = line.match(pattern);
    // 命中后转成整数状态码。
    if (match) return Number(match[1]);
  }
  // 没有显式状态时返回空值。
  return null;
}

/**
 * 把 1m 4s、9m 50s 等时长文本换算成秒。
 */
function parseDurationSeconds(text) {
  // 空文本没有可解析时长。
  if (typeof text !== "string" || !text) return null;
  // 新建全局匹配器以避免共享 lastIndex。
  const pattern = /(\d+)\s*(h|hours?|m|mins?|minutes?|s|secs?|seconds?)(?![a-z])/gi;
  // 保存总秒数。
  let total = 0;
  // 记录是否至少命中一个单位。
  let matched = false;
  // 逐个累加时长片段。
  for (const match of text.matchAll(pattern)) {
    // 当前数值必须有限。
    const amount = Number(match[1]);
    // 根据单位首字母确定换算倍率。
    const unit = match[2].toLowerCase()[0];
    // 小时换算为 3600 秒，分钟为 60 秒，其余按秒。
    const multiplier = unit === "h" ? 3600 : unit === "m" ? 60 : 1;
    // 累加当前片段。
    total += amount * multiplier;
    // 标记解析成功。
    matched = true;
  }
  // 没有合法单位时返回空值。
  return matched ? total : null;
}

/**
 * 提取服务端 retry-after 或明确的重置倒计时。
 */
function extractRetryAfterSeconds(line) {
  // 嵌套 retryAfterSeconds 优先级最高。
  const nested = line.match(/retryAfterSeconds[^0-9]{0,24}(\d+(?:\.\d+)?)/i);
  // 命中服务端字段时向上取整。
  if (nested) return Math.max(0, Math.ceil(Number(nested[1])));

  // 标准 Retry-After 数字头。
  const header = line.match(/retry-after\s*["']?\s*:\s*["']?(\d+(?:\.\d+)?)/i);
  // 命中响应头时向上取整。
  if (header) return Math.max(0, Math.ceil(Number(header[1])));

  // 供应商日志中的 retry after 60 seconds。
  const phrase = line.match(/retry\s+after\s+(\d+)\s*(seconds?|secs?|s|minutes?|mins?|m)?/i);
  // 命中短语时按单位换算。
  if (phrase) {
    // 提取数值和可选单位。
    const amount = Number(phrase[1]);
    // 分钟单位使用 60 倍，其余按秒。
    const seconds = phrase[2] && /^m/i.test(phrase[2]) ? amount * 60 : amount;
    // 返回整数秒。
    return Math.max(0, Math.ceil(seconds));
  }

  // 读取 reset after 1m 4s 等人类可读倒计时。
  const reset = line.match(/reset\s+after\s+([^|)\]]{1,40})/i);
  // 对重置文本执行时长解析。
  const resetSeconds = reset ? parseDurationSeconds(reset[1]) : null;
  // 重置时间存在时直接返回。
  if (resetSeconds !== null) return resetSeconds;

  // 单账号 locked modelLock_x for 30s 也提供明确锁定时长。
  const lockDuration = line.match(/locked\s+modelLock_[A-Za-z0-9._:+-]+\s+for\s+(\d+)\s*(seconds?|secs?|s|minutes?|mins?|m)?/i);
  // 命中锁定时长时按单位换算。
  if (lockDuration) return Math.max(0, Math.ceil(Number(lockDuration[1]) * (/^m/i.test(lockDuration[2] || "") ? 60 : 1)));
  // 没有可证实的时长时返回空值。
  return null;
}

/**
 * 提取队列深度、等待时间和全局标记。
 */
function extractQueueFacts(line) {
  // 判断是否存在明确排队语义。
  const queue = QUEUE_RE.test(line);
  // 提取 queueCount，但不把它当作账号数。
  const queueCountMatch = line.match(/queueCount[^0-9]{0,20}(\d+)/i);
  // 提取上游 waitTime，它不等于 retryAfterSeconds。
  const waitMatch = line.match(/waitTime[^0-9]{0,20}(\d+)/i);
  // 返回结构化队列事实。
  return {
    queue,
    global: GLOBAL_QUEUE_RE.test(line),
    queueCount: queueCountMatch ? Number(queueCountMatch[1]) : null,
    queueWaitSeconds: waitMatch ? Number(waitMatch[1]) : null,
  };
}

/**
 * 提取账号锁定和全账号不可用事实，不读取账号标识。
 */
function extractAccountFacts(line) {
  // 匹配 all N accounts locked/unavailable。
  const allWithCount = line.match(/all\s+(\d+)\s+accounts?\s+(locked|unavailable|rate limited)/i);
  // 匹配没有数量的全账号描述。
  const allWithoutCount = /all\s+accounts?\s+(?:locked|unavailable|rate limited)|no more accounts available|allRateLimited|skipping all accounts/i.test(line);
  // 判断是否存在账号锁。
  const locked = /all\s+\d+\s+accounts?\s+locked|all\s+accounts?\s+locked|accounts?\s+locked|locked\s+modelLock_/i.test(line);
  // 全账号不可用包括显式全锁和跳过全部账号。
  const allAccountsUnavailable = Boolean(allWithCount) || allWithoutCount;
  // 全账号事件优先使用显式数量，单账号锁记为 1，其余未知。
  const accountCount = allWithCount ? Number(allWithCount[1]) : locked ? 1 : null;
  // 返回仅含计数和布尔值的事实。
  return { accountsLocked: locked, allAccountsUnavailable, accountCount };
}

/**
 * 按固定优先级判定错误类别。
 */
function classifyEvent(line, status, retryAfterSeconds, accountFacts) {
  // 免费额度和周期配额优先于普通 429。
  if (QUOTA_RE.test(line)) return "quota_exhausted";
  // 队列优先于嵌套 403 或通用限流。
  if (QUEUE_RE.test(line)) return "queue";
  // 明确限流、账号锁或 Retry-After 归为短期限流。
  if (status === 429 || RATE_RE.test(line) || retryAfterSeconds !== null || accountFacts.accountsLocked) return "short_rate_limit";
  // 401、403 和权限语义归为鉴权或禁止访问。
  if (status === 401 || status === 403 || AUTH_RE.test(line)) return "auth_or_forbidden";
  // 请求超时/请求体处理失败归为传输/请求错误。
  if (status === 408 || status === 422 || status === 424 || status === 428) return "transport";
  // 无 HTTP 响应的连接故障归为传输错误。
  if (TRANSPORT_RE.test(line)) return "transport";
  // 其余 5xx 归为上游服务错误。
  if (status !== null && status >= 500) return "server_error";
  // 其余可识别错误保留 unknown，不推断具体原因。
  return "unknown";
}

/**
 * 生成只含固定类别、原因代码和范围的安全签名。
 */
function buildMessageSignature(line, category, facts, status = null) {
  // 默认使用错误类别作为原因。
  let reason = category;
  // 按顺序匹配第一个已知原因。
  for (const rule of SIGNATURE_RULES) {
    // 命中固定规则后保存原因并停止。
    if (rule.re.test(line)) {
      reason = rule.name;
      break;
    }
  }
  // unknown 类别追加 status 码后缀，让不同 status 的 unknown 错误被分开归纳。
  // AI 分析时能按 status 分组提取 bodyContains，规则匹配也更精确。
  if (category === "unknown" && status !== null && status !== undefined) {
    reason = `${reason}_s${status}`;
  }
  // qoder 数字业务码只允许 10605 这一已知安全值。
  const qoderCode = reason === "qoder_queue_throttle" && /\b10605\b/.test(line) ? ":10605" : "";
  // 全局队列追加固定范围标记。
  const scope = facts.global ? ":global" : facts.accountsLocked ? ":accounts_locked" : "";
  // 返回长度受限的安全签名。
  return `${category}:${reason}${qoderCode}${scope}`.slice(0, 120);
}

/**
 * 内部解析结果同时暴露是否存在显式时间戳，供快照去重使用。
 */
// 生成不含日志正文的稳定事件指纹。
// 进程内自增 ID 重启后会从 1 重来，用它做事件身份会让旧覆盖命中新事件；
// 这里对整行做两路 32 位 FNV-1a（偏移基数不同）拼成 16 位十六进制，
// 同一行日志在任何进程、任何重启后都得到同一个值，且无需引入额外依赖。
function fingerprintLine(line) {
  let left = 0x811c9dc5;
  let right = 0x01000193;
  for (let index = 0; index < line.length; index += 1) {
    const code = line.charCodeAt(index);
    left = Math.imul(left ^ code, 0x01000193) >>> 0;
    right = Math.imul(right ^ code, 0x85ebca6b) >>> 0;
  }
  return `${left.toString(16).padStart(8, "0")}${right.toString(16).padStart(8, "0")}`;
}

function analyzeConsoleLine(line, index = 0, nowIso = new Date().toISOString(), entryId = null) {
  // 非字符串和空白行不是日志事件。
  if (typeof line !== "string" || !line.trim()) return null;
  // 规则引擎新前缀行由 ruleEngineLog 单独解析，旧解析器跳过避免与原始错误行重复计数。
  if (isRuleEngineLogLine(line)) return null;
  // 提取显式时间戳。
  const explicitTimestamp = extractTimestamp(line);
  // 没有显式时间戳时校验快照时间，非法值退回当前时间。
  const fallbackMilliseconds = Date.parse(nowIso);
  // 选择显式时间、合法快照时间或当前时间。
  const timestamp = explicitTimestamp || (Number.isFinite(fallbackMilliseconds) ? new Date(fallbackMilliseconds).toISOString() : new Date().toISOString());
  // 提取模型身份。
  const identity = extractIdentity(line);
  // 提取 HTTP 状态。
  const status = extractStatus(line);
  // 提取账号事实。
  const accountFacts = extractAccountFacts(line);
  // 非错误普通行直接忽略，即使其中包含模型名。
  if ((status === null || status < 400) && !ERROR_LIKE_RE.test(line)) return null;
  // 提取重试秒数。
  const retryAfterSeconds = extractRetryAfterSeconds(line);
  // 提取队列事实。
  const queueFacts = extractQueueFacts(line);
  // 判定固定类别。
  const category = classifyEvent(line, status, retryAfterSeconds, accountFacts);
  // 组合所有安全事件字段，不保留原始整行。
  const event = {
    key: identity.key,
    provider: identity.provider,
    model: identity.model,
    category,
    status,
    retryAfterSeconds,
    global: queueFacts.global,
    accountsLocked: accountFacts.accountsLocked,
    accountCount: accountFacts.accountCount,
    queue: queueFacts.queue,
    messageSignature: buildMessageSignature(line, category, { ...queueFacts, ...accountFacts }, status),
    timestamp,
    entryId: entryId ?? null,
    // 跨重启稳定的事件身份：只保存日志行的指纹，不保存正文。
    entryFingerprint: fingerprintLine(line),
    lineIndex: Number.isInteger(index) && index >= 0 ? index : 0,
    allAccountsUnavailable: accountFacts.allAccountsUnavailable,
    queueCount: queueFacts.queueCount,
    queueWaitSeconds: queueFacts.queueWaitSeconds,
  };
  // 返回事件和去重所需的内部元数据。
  return { event, explicitTimestamp };
}

/**
 * 解析单行控制台日志。
 */
export function parseConsoleLine(line, index = 0, nowIso = new Date().toISOString()) {
  // 调用内部解析器。
  const analysis = analyzeConsoleLine(line, index, nowIso);
  // 无法识别为错误事件时返回空值。
  return analysis ? analysis.event : null;
}

/**
 * 比较两个 ISO 时间字符串的先后顺序。
 */
function compareTimestamps(left, right) {
  // 优先使用时间戳毫秒值比较。
  const leftMilliseconds = Date.parse(left);
  const rightMilliseconds = Date.parse(right);
  // 两侧都合法时按数值比较。
  if (Number.isFinite(leftMilliseconds) && Number.isFinite(rightMilliseconds)) return leftMilliseconds - rightMilliseconds;
  // 非法时间退化为字符串比较。
  return String(left || "").localeCompare(String(right || ""));
}

/**
 * 安全累加普通计数对象。
 */
function incrementCount(map, key, amount = 1) {
  // 空键不进入模型或状态分布。
  if (!key) return;
  // 首次出现时初始化计数。
  if (!Object.hasOwn(map, key)) map[key] = 0;
  // 累加计数。
  map[key] += amount;
}

/**
 * 创建模型或类别聚合桶。
 */
function createAggregateBucket(fields = {}) {
  // 返回固定白名单字段，避免聚合对象携带日志原文。
  return {
    ...fields,
    count: 0,
    firstSeen: null,
    lastSeen: null,
    lastLineIndex: null,
    lastEntryId: null,
    lastEntryFingerprint: null,
    retryAfterSeconds: null,
    lastRetryAfterSeconds: null,
    maxRetryAfterSeconds: null,
    global: false,
    globalCount: 0,
    accountsLocked: false,
    accountsLockedCount: 0,
    allAccountsUnavailable: false,
    accountCount: null,
    queue: false,
    queueCount: null,
    queueWaitSeconds: null,
    maxQueueWaitSeconds: null,
    signatures: {},
    categories: {},
    categoryCounts: {},
    models: {},
    statuses: {},
    byMinute: {},
  };
}

/**
 * 将单个事件合并进聚合桶。
 */
function updateAggregateBucket(bucket, event) {
  // 计数加一。
  bucket.count += 1;
  // 首次出现时记录开始时间。
  if (!bucket.firstSeen || compareTimestamps(event.timestamp, bucket.firstSeen) < 0) bucket.firstSeen = event.timestamp;
  // 判断当前事件是否为最近时间，相同时间按输入顺序后者更新。
  const isLatest = !bucket.lastSeen || compareTimestamps(event.timestamp, bucket.lastSeen) >= 0;
  // 最近事件更新最后时间和证据行号。
  if (isLatest) {
    bucket.lastSeen = event.timestamp;
    bucket.lastLineIndex = event.lineIndex;
    bucket.lastEntryId = event.entryId ?? null;
    // 最近一次事件的稳定指纹，供建议生成跨重启一致的事件身份。
    bucket.lastEntryFingerprint = event.entryFingerprint ?? null;
  }
  // 有重试秒数时保留最近一次已知值和最大值。
  if (event.retryAfterSeconds !== null && event.retryAfterSeconds !== undefined) {
    // 最近已知值供策略读取。
    if (isLatest) {
      bucket.retryAfterSeconds = event.retryAfterSeconds;
      bucket.lastRetryAfterSeconds = event.retryAfterSeconds;
    }
    // 最大值反映窗口内最长等待。
    bucket.maxRetryAfterSeconds = Math.max(bucket.maxRetryAfterSeconds || 0, event.retryAfterSeconds);
  }
  // 任一全局事件都保留全局标记和次数。
  if (event.global) {
    bucket.global = true;
    bucket.globalCount += 1;
  }
  // 任一账号锁事件都保留锁定标记和次数。
  if (event.accountsLocked) {
    bucket.accountsLocked = true;
    bucket.accountsLockedCount += 1;
  }
  // 保留全账号不可用标记。
  if (event.allAccountsUnavailable) bucket.allAccountsUnavailable = true;
  // 账号总数取已知最大值，避免重复行累加账号数。
  if (event.accountCount !== null && event.accountCount !== undefined) bucket.accountCount = Math.max(bucket.accountCount || 0, event.accountCount);
  // 队列标记和队列深度取最大值，不把多次采样深度相加。
  if (event.queue) bucket.queue = true;
  // 保留最大队列采样数。
  if (event.queueCount !== null && event.queueCount !== undefined) bucket.queueCount = Math.max(bucket.queueCount || 0, event.queueCount);
  // 等待秒数保留最大值。
  if (event.queueWaitSeconds !== null && event.queueWaitSeconds !== undefined) {
    bucket.queueWaitSeconds = event.queueWaitSeconds;
    bucket.maxQueueWaitSeconds = Math.max(bucket.maxQueueWaitSeconds || 0, event.queueWaitSeconds);
  }
  // 聚合安全错误签名。
  incrementCount(bucket.signatures, event.messageSignature || `${event.category}:unknown`);
  // 聚合状态码，空状态不伪造为 0。
  if (event.status !== null && event.status !== undefined) incrementCount(bucket.statuses, String(event.status));
  // 按 UTC 分钟聚合时间窗口。
  const minute = typeof event.timestamp === "string" ? event.timestamp.slice(0, 16) : "unknown";
  // 累加分钟计数。
  incrementCount(bucket.byMinute, minute);
}

/**
 * 聚合事件到模型和类别维度。
 */
export function aggregateEvents(events) {
  // 容忍非数组输入并按空集合处理。
  const source = Array.isArray(events) ? events : [];
  // 初始化模型、类别和总时间范围。
  const byModel = {};
  const byCategory = {};
  let totalEvents = 0;
  let firstSeen = null;
  let lastSeen = null;

  // 逐个处理有效事件。
  for (const rawEvent of source) {
    // 空值不是有效事件。
    if (!rawEvent || typeof rawEvent !== "object") continue;
    // 未知类别统一归入 unknown。
    const category = OPTIMIZER_CATEGORIES.includes(rawEvent.category) ? rawEvent.category : "unknown";
    // 复制事件并修正类别，避免修改调用方对象。
    const event = { ...rawEvent, category };
    // 类别桶不存在时创建。
    if (!Object.hasOwn(byCategory, category)) byCategory[category] = createAggregateBucket({ category });
    // 更新类别桶。
    const categoryBucket = byCategory[category];
    updateAggregateBucket(categoryBucket, event);
    // 记录类别下各模型的事件数。
    incrementCount(categoryBucket.models, event.key);

    // 完整 provider/model 进模型聚合；只有 provider 的行（如 ❌ openai [429]）
    // 按供应商维度聚合，键使用 provider 本身并标记 providerLevel，供供应商级建议和规则使用。
    if (event.provider && event.key && event.model) {
      // 模型桶不存在时创建。
      if (!Object.hasOwn(byModel, event.key)) byModel[event.key] = createAggregateBucket({ key: event.key, provider: event.provider, model: event.model });
      // 更新模型桶。
      const modelBucket = byModel[event.key];
      updateAggregateBucket(modelBucket, event);
      // 记录模型下各类别次数。
      incrementCount(modelBucket.categories, category);
      incrementCount(modelBucket.categoryCounts, category);
    } else if (event.provider) {
      // 供应商级桶使用 provider 作为键，避免与完整模型键冲突时误合并。
      if (!Object.hasOwn(byModel, event.provider)) byModel[event.provider] = createAggregateBucket({ key: event.provider, provider: event.provider, model: null, providerLevel: true });
      // 更新供应商级桶。
      const providerBucket = byModel[event.provider];
      updateAggregateBucket(providerBucket, event);
      // 记录供应商下各类别次数。
      incrementCount(providerBucket.categories, category);
      incrementCount(providerBucket.categoryCounts, category);
    }

    // 更新整体时间范围和事件数。
    totalEvents += 1;
    // 更新最早时间。
    if (!firstSeen || compareTimestamps(event.timestamp, firstSeen) < 0) firstSeen = event.timestamp;
    // 更新最近时间。
    if (!lastSeen || compareTimestamps(event.timestamp, lastSeen) > 0) lastSeen = event.timestamp;
  }

  // 生成便于数组消费方使用的模型列表。
  const models = Object.values(byModel);
  // 返回两种视图及总数。
  return { totalEvents, eventCount: totalEvents, firstSeen, lastSeen, byModel, byCategory, categories: byCategory, models };
}

/**
 * 解析快照中的多行日志，并聚合安全事件。
 */
export function parseLogSnapshot(lines, options = {}) {
  // 字符串输入按换行拆行，数组输入直接使用。
  const sourceLines = typeof lines === "string" ? lines.split(/\r?\n/) : Array.isArray(lines) ? lines : [];
  // 可选的条目 ID 与行数组一一对应，只用于生成不含正文的事件指纹。
  const entryIds = Array.isArray(options.entryIds) ? options.entryIds : [];
  // 快照时间可由调用方注入，保证测试和重放确定性。
  const nowIso = options.nowIso || new Date().toISOString();
  // 默认合并完全相同的相邻重复行，显式时间戳相同的重复行也合并。
  const dedupe = options.dedupe !== false;
  // 保存解析记录和统计计数。
  const records = [];
  let unparsedLines = 0;
  let blankLines = 0;
  let duplicateCount = 0;
  let rawEventCount = 0;
  let previousRaw = null;
  const seenTimestampedLines = new Set();

  // 逐行解析，保留原始行号。
  for (let index = 0; index < sourceLines.length; index += 1) {
    // 读取当前行。
    const raw = sourceLines[index];
    // 空白行单独计数，不增加未分类错误数。
    if (typeof raw !== "string" || !raw.trim()) {
      blankLines += 1;
      previousRaw = raw;
      continue;
    }
    // 检查显式时间戳，用于识别跨位置的重复采集行。
    const explicitTimestamp = extractTimestamp(raw);
    // 生成时间戳与原文的去重键。
    const timestampedKey = explicitTimestamp ? `${explicitTimestamp}\u0000${raw}` : null;
    // 相邻相同原文视为重复采集，不重复计为独立事件。
    const adjacentDuplicate = dedupe && !explicitTimestamp && raw === previousRaw;
    // 相同时间戳和原文也视为重复采集。
    const timestampedDuplicate = dedupe && timestampedKey && seenTimestampedLines.has(timestampedKey);
    // 命中重复规则时跳过解析并增加重复计数。
    if (adjacentDuplicate || timestampedDuplicate) {
      duplicateCount += 1;
      previousRaw = raw;
      continue;
    }
    // 登记带时间戳的原文键。
    if (timestampedKey) seenTimestampedLines.add(timestampedKey);
    // 解析当前行。
    const analysis = analyzeConsoleLine(raw, index, nowIso, entryIds[index] ?? null);
    // 非空普通行和无法识别行进入未分类计数。
    if (!analysis) {
      unparsedLines += 1;
      previousRaw = raw;
      continue;
    }
    // 历史归档可要求近期窗口只使用明确时间戳，避免旧行被扫描时间误判为刚刚发生。
    if (options.explicitTimestampsOnly && !analysis.explicitTimestamp) analysis.event.timestamp = null;
    // 保存事件及原文，仅用于快照内部上下文和重复头合并。
    records.push({ event: analysis.event, raw, explicitTimestamp: analysis.explicitTimestamp });
    // 原始事件数包含随后可合并的请求摘要头。
    rawEventCount += 1;
    // 更新上一行原文。
    previousRaw = raw;
  }

  // 为紧邻的多行错误详情补充已经由上方摘要头明确给出的模型身份。
  let lastScopedRecord = null;
  // 最多向前关联四行，避免把无关错误串到旧模型。
  for (const record of records) {
    // 仅处理没有模型键且形如 [429]: 详情的 continuation 行。
    const continuation = /^\s*\[\d{3}\]\s*:/.test(record.raw);
    // 缺少模型且存在近期明确上下文时继承 provider/model。
    if (!record.event.key && continuation && lastScopedRecord && record.event.lineIndex - lastScopedRecord.event.lineIndex <= 4) {
      record.event.provider = lastScopedRecord.event.provider;
      record.event.model = lastScopedRecord.event.model;
      record.event.key = lastScopedRecord.event.key;
      // 详情行没有独立时间时沿用摘要头时间。
      if (!record.explicitTimestamp) record.event.timestamp = lastScopedRecord.event.timestamp;
    }
    // 记录最近一个有完整模型的事件作为后续上下文。
    if (record.event.key) lastScopedRecord = record;
  }

  // 同一次失败会同时打印请求级 ✗ ERROR 行和账号锁 [AUTH] 行；账号锁行只有裸模型名。
  // 相邻 4 行内已有同模型同状态的完整身份事件时，把锁定事实并入该事件并丢弃锁行，
  // 避免一次 429 在“短锁次数”里被算成两次。
  const keyedByModelStatus = new Map();
  // 先按「模型 + 状态码」给完整身份事件建索引。
  for (const record of records) {
    // 只索引带完整身份的请求级事件。
    if (!record.event.key || !record.event.model) continue;
    // 组合索引键，模型名大小写不敏感。
    const indexKey = `${record.event.model.toLowerCase()}|${record.event.status}`;
    // 追加到对应列表，保持日志顺序。
    const list = keyedByModelStatus.get(indexKey) || [];
    list.push(record);
    keyedByModelStatus.set(indexKey, list);
  }
  // 逐条处理只有模型名的账号锁事件。
  for (const record of records) {
    // 已有完整身份或不是账号锁的事件不需要配对。
    if (record.event.key || !record.event.model || !record.event.accountsLocked) continue;
    // 读取同模型同状态的请求级事件候选。
    const candidates = keyedByModelStatus.get(`${record.event.model.toLowerCase()}|${record.event.status}`) || [];
    // 行距不超过四行，且时间相距不超过三秒才视为同一次失败；只靠行距会把
    // 同一模型几十秒后的另一次失败并进旧事件，短锁次数会被少算。
    const lockTime = Date.parse(record.event.timestamp);
    const match = candidates.find((candidate) => {
      // 行距约束。
      if (Math.abs(candidate.event.lineIndex - record.event.lineIndex) > 4) return false;
      // 两侧都有明确时间时按时间约束；缺少时间时退回行距。
      const candidateTime = Date.parse(candidate.event.timestamp);
      if (!Number.isFinite(lockTime) || !Number.isFinite(candidateTime)) return true;
      // 同一次失败的请求级日志和账号锁日志几乎同时产生。
      return Math.abs(candidateTime - lockTime) <= 3000;
    });
    // 没有对应请求级事件时保留独立锁事件。
    if (!match) continue;
    // 账号锁时长比上游错误正文更准确，覆盖请求级事件的等待时间。
    if (record.event.retryAfterSeconds !== null && record.event.retryAfterSeconds !== undefined) {
      match.event.retryAfterSeconds = record.event.retryAfterSeconds;
    }
    // 锁定事实并入请求级事件。
    match.event.accountsLocked = true;
    if (record.event.accountCount !== null && record.event.accountCount !== undefined) {
      match.event.accountCount = Math.max(match.event.accountCount || 0, record.event.accountCount);
    }
    if (record.event.allAccountsUnavailable) match.event.allAccountsUnavailable = true;
    // 标记锁行不再单独成为事件。
    record.mergedLock = true;
  }

  // 合并 opencode 等“摘要头 + 缩进错误详情”产生的重复事件。
  const events = [];
  let collapsedHeaderCount = 0;
  // 顺序检查每个摘要头及其后的第一条详情。
  for (let index = 0; index < records.length; index += 1) {
    // 读取当前记录。
    const record = records[index];
    // 已并入请求级事件的账号锁行不重复计数。
    if (record.mergedLock) continue;
    // 读取可能的下一条记录。
    const next = records[index + 1];
    // 判断当前行是否为请求摘要头。
    const summaryHeader = /ERROR\s+(4\d\d|5\d\d)\s*·\s*[a-z0-9_-]+\//i.test(record.raw);
    // 仅合并同模型、同状态且距离很近的详情行。
    const canCollapse = summaryHeader && next && next.event.key === record.event.key && next.event.status === record.event.status && /^\s*\[\d{3}\]\s*:/.test(next.raw) && next.event.lineIndex - record.event.lineIndex <= 4;
    // 摘要头被详情替代时跳过头部，下一轮保留详情事件。
    if (canCollapse) {
      next.event.lineIndex = record.event.lineIndex;
      collapsedHeaderCount += 1;
      continue;
    }
    // 不需要合并时保留事件。
    events.push(record.event);
  }

  // 聚合去重后的事件。
  const aggregation = aggregateEvents(events);
  // 初始化状态和模型计数。
  const byStatus = {};
  const byModel = {};
  const byMinute = {};
  let globalEvents = 0;
  let accountsLockedEvents = 0;
  let queueEvents = 0;

  // 生成整体分布计数。
  for (const event of events) {
    // 状态码按字符串键计数。
    if (event.status !== null && event.status !== undefined) incrementCount(byStatus, String(event.status));
    // 模型计数只包含完整身份。
    incrementCount(byModel, event.key);
    // 全局事件计数。
    if (event.global) globalEvents += 1;
    // 账号锁定事件计数。
    if (event.accountsLocked) accountsLockedEvents += 1;
    // 队列事件计数。
    if (event.queue) queueEvents += 1;
    // 按分钟统计整体事件量。
    incrementCount(byMinute, typeof event.timestamp === "string" ? event.timestamp.slice(0, 16) : "unknown");
  }

  // 构造安全的快照统计对象。
  const stats = {
    totalLines: sourceLines.length,
    blankLines,
    unparsedLines,
    duplicateCount,
    rawEventCount,
    collapsedHeaderCount,
    parsedLines: events.length,
    eventCount: events.length,
    totalEvents: events.length,
    byCategory: Object.fromEntries(Object.entries(aggregation.byCategory).map(([category, bucket]) => [category, bucket.count])),
    byStatus,
    byModel,
    byMinute,
    globalEvents,
    accountsLockedEvents,
    queueEvents,
    firstSeen: aggregation.firstSeen,
    lastSeen: aggregation.lastSeen,
  };

  // 返回事件、未分类计数、统计和模型聚合。
  return {
    events,
    unparsedLines,
    stats,
    models: aggregation.byModel,
    modelList: aggregation.models,
    categories: aggregation.byCategory,
    firstSeen: aggregation.firstSeen,
    lastSeen: aggregation.lastSeen,
  };
}

// 给实时缓冲里只有 [HH:mm:ss] 的行补上日期，便于复用 ISO 时间解析。
export function stampLiveLogLines(lines, generatedAt) {
  // 没有生成时间时无法合成，原样返回。
  if (!generatedAt) return lines;
  // 记录最大可接受时间，超过它的行按前一天处理。
  const base = Date.parse(generatedAt);
  // 生成时间非法时原样返回。
  if (!Number.isFinite(base)) return lines;
  // 取生成时间的本地年月日作为日期基准。
  const now = new Date(base);
  // 记录合成后的结果。
  const stamped = [];
  // 遍历所有行，只处理带 [HH:mm:ss] 的行。
  for (const line of lines) {
    // 非字符串行原样保留。
    if (typeof line !== "string") { stamped.push(line); continue; }
    // 已有 ISO 日期前缀的行不再合成。
    if (/^\d{4}-\d{2}-\d{2}T/.test(line)) { stamped.push(line); continue; }
    // 匹配行首或行内的 [HH:mm:ss]。
    const match = line.match(/\[(\d{2}):(\d{2}):(\d{2})\]/);
    // 没有时分秒的行原样保留，这类行在小时窗口下不会被计入。
    if (!match) { stamped.push(line); continue; }
    // 合成时间：基准日期 + 匹配到的时分秒。
    const candidate = new Date(now.getFullYear(), now.getMonth(), now.getDate(), Number(match[1]), Number(match[2]), Number(match[3]));
    // 合成时间晚于生成时间时，视为前一天的同名时间。
    if (candidate.getTime() > base) candidate.setTime(candidate.getTime() - 24 * 60 * 60 * 1000);
    // 将 ISO 时间戳插到行首，交给 parseLogSnapshot 的 ISO 识别。
    stamped.push(candidate.toISOString() + " " + line);
  }
  // 返回合成后的行集合。
  return stamped;
}
