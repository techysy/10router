// 错误签名归一化与关键参数提取：纯函数，请求侧与离线分析共用，不碰 DB 与网络。
import { canonicalProviderId } from "./optimizerProviderAliases.js";

// 签名文本最大长度，防止异常长正文进入签名键。
const SIGNATURE_MAX_LENGTH = 200;

// 从对象中安全读取指定字段并按字符串输出。
function pickText(value) {
  // 只接受字符串和数字，其他类型返回空串。
  if (typeof value === "string") return value;
  // 数值状态码等允许转成文本。
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  // 其余类型统一视为空。
  return "";
}

// 从常见错误响应结构中提取错误文案，优先结构化字段，其次原始文本。
export function extractErrorText(body, rawText) {
  // 原始文本作为兜底来源。
  const fallback = pickText(rawText);
  // 字符串 body 直接使用。
  if (typeof body === "string" && body.trim()) return body;
  // 对象 body 尝试读取常见错误字段。
  if (body && typeof body === "object") {
    // 候选字段按优先级排列。
    const candidates = [
      body.message,
      body.msg,
      body.error?.message,
      body.error?.msg,
      typeof body.error === "string" ? body.error : "",
      body.detail,
      body.reason,
      body.error_description,
    ];
    // 返回第一个非空候选字段。
    for (const candidate of candidates) {
      const text = pickText(candidate);
      if (text.trim()) return text;
    }
    // 字段都不存在时退回序列化文本（截断防止超大对象）。
    try {
      const serialized = JSON.stringify(body);
      if (serialized && serialized !== "{}") return serialized.slice(0, 2000);
    } catch {
      // 循环引用等序列化失败时忽略，继续使用 rawText。
    }
  }
  // 最终退回原始行文本。
  return fallback;
}

// 保护候选模型 ID 中的版本数字：gpt-4 / claude-3-opus 不能被 \b\d+\b 抹成 <n>。
// 先替换成不含数字的占位符，变量归一化结束后再还原，避免不同模型签名碰撞。
function protectModelTokens(value, candidates) {
  // 同时保护完整候选 ID 与模型段；只处理带数字的候选。
  const needles = [];
  for (const candidate of Array.isArray(candidates) ? candidates : []) {
    if (typeof candidate !== "string" || !candidate.trim()) continue;
    const text = candidate.trim();
    for (const needle of [text, candidateModelPart(text)]) {
      if (needle.length >= 2 && /\d/.test(needle)) needles.push(needle.toLowerCase());
    }
  }
  // 去重并按长度降序优先匹配更长的模型名。
  const parts = [...new Set(needles)].sort((left, right) => right.length - left.length);
  // 记录占位符与原始模型段，供归一化后还原。
  const restored = [];
  let text = value;
  for (const part of parts) {
    // 占位符不包含数字，避免被后续纯数字正则再次替换。
    const marker = `\u0000model${"x".repeat(restored.length)}\u0000`;
    // 边界包含 /：模型段不能在 provider/model 中跨段命中，完整候选 ID 仍可命中。
    const source = `(?<![A-Za-z0-9_.\\/-])${escapeRegExp(part)}(?![A-Za-z0-9_.\\/-])`;
    // 未出现在文本中的候选不占用占位符。
    if (!new RegExp(source).test(text)) continue;
    text = text.replace(new RegExp(source, "g"), marker);
    restored.push({ marker, part });
  }
  return { text, restored };
}

// 剥离错误文本中的变量部分，得到稳定的归一化文本。
// candidates 可选：提供时保护其中的模型 ID，避免版本数字被当作变量。
export function normalizeErrorText(text, candidates = []) {
  // 非字符串输入返回空串。
  let value = pickText(text);
  // 统一小写，避免大小写差异导致签名分裂。
  value = value.toLowerCase();
  // 先保护候选模型 ID，归一化后再还原。
  const protectedModels = protectModelTokens(value, candidates);
  value = protectedModels.text;
  // 剥离 UUID。
  value = value.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<uuid>");
  // 剥离 ISO 时间戳（带或不带毫秒/时区）。
  value = value.replace(/\b\d{4}-\d{2}-\d{2}[t ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:z|[+-]\d{2}:?\d{2})?\b/g, "<ts>");
  // 剥离 URL。
  value = value.replace(/https?:\/\/[^\s"']+/g, "<url>");
  // 剥离请求/追踪 ID 等键值对，保留键名。
  value = value.replace(/\b(req[_\-]?id|request[_\-]?id|trace[_\-]?id|session[_\-]?id|id)\s*[:=]\s*[a-z0-9\-_]+/g, "$1=<id>");
  // 剥离 10 到 13 位 epoch 时间戳。
  value = value.replace(/\b\d{10,13}\b/g, "<epoch>");
  // 先合并“2m 47s / 1h 5m”这类复合时长，避免拆成两个占位符。
  value = value.replace(/\b\d+(?:\.\d+)?\s*(?:h|hr|hrs|hours?|m|min|mins|minutes?)(?:\s+\d+(?:\.\d+)?\s*(?:m|min|mins|minutes?|s|sec|secs|seconds?))?\b/g, "<dur>");
  // 剥离带单位的时长（毫秒/秒/分钟/小时等，含 2m47s 这类简写）。
  value = value.replace(/\b\d+(?:\.\d+)?\s*(?:ms|msec|milliseconds?|s|sec|secs|seconds?|min|mins|minutes?|h|hr|hrs|hours?|m)\b/g, "<dur>");
  // 剥离中文时长文案中的数字（如“3 分钟后重试”）。
  value = value.replace(/(\d+(?:\.\d+)?)(?=\s*(?:毫秒|秒钟|秒|分钟|小时|天))/g, "<n>");
  // 剥离剩余纯数字。
  value = value.replace(/\b\d+\b/g, "<n>");
  // 还原被保护的模型 ID，保留版本号差异。
  for (const { marker, part } of protectedModels.restored) {
    value = value.split(marker).join(part);
  }
  // 压缩连续空白。
  value = value.replace(/\s+/g, " ").trim();
  // 截断到最大长度。
  return value.slice(0, SIGNATURE_MAX_LENGTH);
}

// 读取请求头，兼容普通对象、Headers 实例和 "k: v" 字符串数组。
export function getHeaderValue(headers, name) {
  // 目标头名统一小写。
  const target = String(name || "").toLowerCase();
  // 空请求头或空名称直接返回空串。
  if (!headers || !target) return "";
  // Headers 实例支持 get 方法。
  if (typeof headers.get === "function") {
    const value = headers.get(name);
    return value == null ? "" : String(value);
  }
  // 数组形式按 "k: v" 拆分查找。
  if (Array.isArray(headers)) {
    for (const entry of headers) {
      const text = pickText(entry);
      const index = text.indexOf(":");
      if (index < 0) continue;
      if (text.slice(0, index).trim().toLowerCase() === target) return text.slice(index + 1).trim();
    }
    return "";
  }
  // 普通对象忽略大小写比较键名。
  if (typeof headers === "object") {
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() === target) return pickText(value);
    }
  }
  // 未命中返回空串。
  return "";
}

// 把 Retry-After 值（秒数或 HTTP 日期）转换为毫秒。
function parseRetryAfterValue(value, nowMs) {
  // 空值返回 0。
  if (!value) return 0;
  // 纯数字按秒处理。
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds > 0) return Math.round(seconds * 1000);
  // 否则按 HTTP 日期解析为绝对时间差。
  const at = Date.parse(value);
  if (!Number.isFinite(at)) return 0;
  // 过去时间按 0 处理。
  return Math.max(0, at - nowMs);
}

// 把 ISO 或 epoch（秒/毫秒）值转换为绝对毫秒时间戳。
export function parseAbsoluteTimeMs(value) {
  // 空值返回 0。
  if (value == null || value === "") return 0;
  // 数字直接按大小判断秒或毫秒。
  if (typeof value === "number" && Number.isFinite(value)) {
    // 小于 1e12 视为秒级 epoch。
    return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
  }
  // 纯数字字符串同样按秒/毫秒处理。
  const numeric = Number(value);
  if (Number.isFinite(numeric) && /^\d+(?:\.\d+)?$/.test(String(value).trim())) {
    // 小于 1e12 视为秒级 epoch。
    return numeric < 1e12 ? Math.round(numeric * 1000) : Math.round(numeric);
  }
  // 其余按日期字符串解析。
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : 0;
}

// 从请求头、body 和文案中提取 Retry-After 对应的毫秒等待时间。
export function extractRetryAfterMs({ headers, body, rawText, nowMs = Date.now() } = {}) {
  // 1. 请求头 Retry-After 优先。
  const header = getHeaderValue(headers, "retry-after");
  if (header) {
    const ms = parseRetryAfterValue(header, nowMs);
    if (ms > 0) return ms;
  }
  // 2. body 中的 retry_after_ms / retry_after 字段。
  if (body && typeof body === "object") {
    const msField = Number(body.retry_after_ms ?? body.retryAfterMs);
    if (Number.isFinite(msField) && msField > 0) return Math.round(msField);
    const secField = Number(body.retry_after ?? body.retryAfter);
    if (Number.isFinite(secField) && secField > 0) return Math.round(secField * 1000);
  }
  // 3. 文案中的“reset after 2m 47s / 23s”格式（日志与上游文案常见）。
  const text = `${pickText(rawText)} ${typeof body === "string" ? body : ""}`;
  const resetAfterMatch = text.match(/reset after\s+(?:(\d+(?:\.\d+)?)\s*m\s*)?(\d+(?:\.\d+)?)\s*s/i);
  if (resetAfterMatch) return Math.round(((Number(resetAfterMatch[1]) || 0) * 60 + Number(resetAfterMatch[2])) * 1000);
  // 4. 文案中的“N 秒/分钟后重试”。
  const minuteMatch = text.match(/(\d+(?:\.\d+)?)\s*分钟后(?:重试|再试)/);
  if (minuteMatch) return Math.round(Number(minuteMatch[1]) * 60 * 1000);
  const secondMatch = text.match(/(\d+(?:\.\d+)?)\s*(?:秒|s)\s*后(?:重试|再试)/i);
  if (secondMatch) return Math.round(Number(secondMatch[1]) * 1000);
  // 5. 解析不到时返回 0，由调用方走退避兜底。
  return 0;
}

// 从 body 和文案中提取配额恢复时间（reset_at/resets_at/resetAt）。
export function extractResetAtMs({ body, rawText } = {}) {
  // body 对象字段优先。
  if (body && typeof body === "object") {
    const raw = body.reset_at ?? body.resets_at ?? body.resetAt ?? body.resetsAt ?? body.error?.reset_at;
    const parsed = parseAbsoluteTimeMs(raw);
    if (parsed > 0) return parsed;
  }
  // 文案兜底匹配 ISO 时间。
  const text = pickText(rawText);
  const isoMatch = text.match(/\d{4}-\d{2}-\d{2}[t ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:z|[+-]\d{2}:?\d{2})?/i);
  if (isoMatch) {
    const parsed = parseAbsoluteTimeMs(isoMatch[0]);
    if (parsed > 0) return parsed;
  }
  // 没有可解析字段返回 0。
  return 0;
}

// 从 body 中提取账号锁定时长（毫秒）。
export function extractAccountLockMs({ body } = {}) {
  // 非对象 body 无法提取。
  if (!body || typeof body !== "object") return 0;
  // 常见账号锁字段。
  const raw = body.accountLockMs ?? body.account_lock_ms ?? body.lock_ms;
  const ms = Number(raw);
  // 合法正数直接返回。
  if (Number.isFinite(ms) && ms > 0) return Math.round(ms);
  // 返回 0 表示未提供。
  return 0;
}

// 转义正则元字符，避免候选模型名中的符号影响匹配。
function escapeRegExp(value) {
  // 使用标准字符类转义所有特殊字符。
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// 提取候选模型 ID 的模型段（最后一段）。
function candidateModelPart(candidate) {
  // 非字符串或空白候选直接忽略。
  if (typeof candidate !== "string") return "";
  // 统一去除首尾空白。
  const text = candidate.trim();
  // 空值返回空串。
  if (!text) return "";
  // 含斜杠时取最后一段，否则整体就是模型段。
  return text.includes("/") ? text.slice(text.lastIndexOf("/") + 1) : text;
}

// 用候选模型段反查错误文本，多个命中按最长、最先出现、候选顺序决胜。
function matchCandidateInText(errorText, candidates) {
  // 空白文本无法反查。
  if (!errorText || typeof errorText !== "string") return null;
  // 收集所有命中候选。
  const matches = [];
  // 遍历候选集，候选集顺序用于最终平局决胜。
  candidates.forEach((candidate, order) => {
    // 统一清理候选文本。
    const text = typeof candidate === "string" ? candidate.trim() : "";
    // 空候选跳过。
    if (!text) return;
    // 提取该候选的模型段。
    const modelPart = candidateModelPart(text);
    // 完整 ID 与模型段都尝试；完整 ID 更长，优先胜出。
    const needles = new Set([modelPart]);
    if (text.includes("/")) needles.add(text);
    for (const needle of needles) {
      // 空模型段跳过。
      if (!needle) continue;
      // 边界包含 /：模型段不能命中 provider/model 中的子串（P1-6）。
      const match = new RegExp(`(?<![A-Za-z0-9_.\\/-])${escapeRegExp(needle)}(?![A-Za-z0-9_.\\/-])`, "i").exec(errorText);
      // 未命中不收集。
      if (!match) continue;
      // 记录候选、匹配长度、出现位置与候选顺序。
      matches.push({ candidate, partLength: needle.length, index: match.index, order });
    }
  });
  // 无命中返回 null。
  if (!matches.length) return null;
  // 先取最长模型段，再取文本中最先出现，最后取候选集顺序靠前。
  matches.sort((left, right) => right.partLength - left.partLength
    || left.index - right.index
    || left.order - right.order);
  // 返回胜出候选的完整模型 ID。
  return matches[0].candidate;
}

// 读取响应体中的 model/model_id 并匹配候选集。
function matchCandidateInBody(body, candidates) {
  // 只处理对象响应体。
  if (!body || typeof body !== "object") return null;
  // 读取常见模型字段。
  const raw = body.model ?? body.model_id ?? body.error?.model ?? body.error?.model_id;
  // 非字符串或空白不参与匹配。
  if (typeof raw !== "string" || !raw.trim()) return null;
  // 归一化为小写去空白。
  const normalized = raw.trim().toLowerCase();
  // 先尝试完整 ID 精确匹配。
  const direct = candidates.find((candidate) => candidate.trim().toLowerCase() === normalized);
  // 命中直接返回。
  if (direct) return direct;
  // 再尝试只比较模型段。
  const byPart = candidates.find((candidate) => candidateModelPart(candidate).toLowerCase() === normalized);
  // 返回匹配候选或 null。
  return byPart || null;
}

// 从错误文本与响应体中识别被点名的候选模型；无法确定时返回 null（回退 provider scope）。
export function extractModelFromError(errorText, body, candidates) {
  // 清理候选列表，仅保留非空字符串。
  const list = Array.isArray(candidates)
    ? candidates.filter((candidate) => typeof candidate === "string" && candidate.trim())
    : [];
  // 没有候选集无法判断是否在候选内，直接回退 provider 级。
  if (!list.length) return null;
  // b) 响应体 model/model_id 字段精确命中候选集。
  const byBody = matchCandidateInBody(body, list);
  // 命中响应体字段优先返回。
  if (byBody) return byBody;
  // 统一错误文本。
  const text = typeof errorText === "string" ? errorText : pickText(errorText);
  // a) 独立候选集反查：错误文本包含候选模型段即判定点名。
  const byText = matchCandidateInText(text, list);
  // 命中候选集反查则返回完整候选 ID。
  if (byText) return byText;
  // c) 点名模式（is still queued / model ... busy / unavailable）是 a 的收紧条件：
  // 两者共用 matchCandidateInText，仅是否要求前置点名模式不同；a 独立执行后此处无需重复，
  // 找不到候选时统一返回 null 回退 provider scope。
  return null;
}

// 将一次错误事件归一化为签名、规范供应商、状态码、归一化文本和提取参数。
export function normalizeErrorSignature(input = {}) {
  // 规范供应商 ID；未知供应商保留小写原值。
  const providerCanonical = canonicalProviderId(input.provider) || "unknown";
  // 状态码统一为整数，无法解析时为 0。
  const statusCode = Number(input.status ?? input.statusCode) || 0;
  // 提取错误正文文本。
  const rawText = extractErrorText(input.body, input.rawText ?? input.rawLine);
  // 候选集缺失时用当前 model 兜底，保证单模型请求也能保护版本数字。
  const candidates = Array.isArray(input.candidates) && input.candidates.length
    ? input.candidates
    : (input.model ? [input.model] : []);
  // 归一化文本并剥离变量；候选模型 ID 中的版本数字会被保护。
  const normalizedText = normalizeErrorText(rawText, candidates);
  // 正文为空时用 unknown 占位，避免签名尾部为空造成歧义。
  const textPart = normalizedText || "unknown";
  // 组合签名键：provider|status|text。
  const signature = `${providerCanonical}|${statusCode}|${textPart}`;
  // 参数提取不参与签名，失败时返回 0。
  const extracted = {
    retryAfterMs: extractRetryAfterMs({ headers: input.headers, body: input.body, rawText, nowMs: input.nowMs }),
    resetAtMs: extractResetAtMs({ body: input.body, rawText }),
    accountLockMs: extractAccountLockMs({ body: input.body }),
  };
  // 返回完整归一化结果；rawText 供规则匹配同时匹配原始文案。
  return { signature, providerCanonical, status: statusCode, normalizedText, rawText, extracted };
}

// 确定性模板的有界避让时长：400 配置态错误绝不能落进 avoid 的 24h 默认值。
// 上游明确“没有可用供应商”属于模型与渠道配置不匹配，15 分钟后重探即可。
export const AUTO_UNSUPPORTED_MODEL_AVOID_TTL_MS = 15 * 60 * 1000;
// 上游“已暂停使用 / paused until further notice”：模型级不可用，30 分钟后再探。
export const AUTO_MODEL_UNAVAILABLE_AVOID_TTL_MS = 30 * 60 * 1000;
// 首字节超时（B 项）的模型级短冷却默认值，与 settings 的 firstByteTimeoutCooldownSeconds 默认 15s 对齐。
export const AUTO_FIRST_BYTE_TIMEOUT_COOLDOWN_MS = 15 * 1000;
// 能力不匹配（如纯文本模型收到图片）只做模型级短避让，不冷却整个供应商。
export const AUTO_CAPABILITY_MISMATCH_AVOID_TTL_MS = 60 * 1000;

// 能力不匹配文案：纯文本模型收到图片/PDF/音频，或模型明确不支持该 modality。
// 这类 404 描述的是“模型不能读这个请求”，不是账号/凭据故障，不能按 404 锁账号。
const CAPABILITY_MISMATCH_RE = /no\s+endpoints\s+found\s+that\s+support|does\s+not\s+support\s+(?:image|vision|audio|video|pdf)|model\s+does\s+not\s+support|不支持(?:图片|图像|视觉|音频|视频|pdf)/i;

// 供宿主层（auth.js）与组合层（combo.js）在调用 checkFallbackError 前复用：
// 命中时只切换成员、不锁账号、不写账号级冷却。
export function isCapabilityMismatchError(status, errorText) {
  // 只看 4xx；5xx 即使文案包含类似词也不是能力问题。
  const numeric = Number(status);
  if (!(numeric >= 400 && numeric < 500)) return false;
  // 字符串直接使用；对象先序列化，避免把错误体丢成 "[object Object]"。
  const text = typeof errorText === "string" ? errorText : JSON.stringify(errorText || "");
  // 统一转小写后做包含匹配。
  return CAPABILITY_MISMATCH_RE.test(text.toLowerCase());
}

// 内置错误分类器：当规则模板未命中时，按 status + errorText 自动判断类别与动作。
// 不依赖宿主层规则存储，纯引擎侧的持久化错误兜底。
export function autoClassifyError({ status, errorText = "", body = null } = {}) {
  // 空输入直接返回 null。
  if (!status) return null;
  // 统一处理 body 和 errorText，合并后转小写便于匹配。
  const combined = `${extractErrorText(body, errorText)} ${typeof body === "string" ? body : ""}`.toLowerCase();
  // 确定性模板（中英文）优先于额度/账号类判断：这几种文案此前会被误判成 quota_exhausted 或
  // unknown 后交给 AI 分类（15.5s / 3204 tokens 的实例），且长冷却会误伤同供应商其他模型。
  // 上游明确“该模型没有可用供应商”（ZhipuAI 实测 400）：模型配置不匹配，模型级有界避让。
  if (/has\s+no\s+provider\s+supported|no\s+provider\s+supported|没有(?:可用的?)?供应商|无可用供应商/i.test(combined)) {
    return { category: "unsupported_model", action: "avoid", reason: "auto:unsupported_model", ttlMs: AUTO_UNSUPPORTED_MODEL_AVOID_TTL_MS, scope: "model" };
  }
  // 模型被上游暂停/下线（“已暂停使用 … 恢复时间另行通知” / “paused until further notice”）。
  // 是模型可用性问题而非额度耗尽：不能按额度触发长冷却，也不应把同供应商其他模型一起锁住。
  if (/已暂停使用|暂停使用[，,、]?\s*恢复时间|paused\s+until\s+further\s+notice|\bis\s+paused\b/i.test(combined)) {
    return { category: "model_unavailable", action: "avoid", reason: "auto:model_unavailable", ttlMs: AUTO_MODEL_UNAVAILABLE_AVOID_TTL_MS, scope: "model" };
  }
  // 首字节超时（B 项）：属于传输类，但只影响本次模型尝试；模型级短冷却后继续 fallback。
  if (/first[_ ]byte[_ ]timeout|first\s+byte\s+timeout/i.test(combined)) {
    return { category: "transport", action: "cooldown", reason: "auto:first_byte_timeout", ttlMs: AUTO_FIRST_BYTE_TIMEOUT_COOLDOWN_MS, scope: "model" };
  }
  // 请求体超过供应商上限（413 / payload too large / this request is larger than 4 MB）：
  // 是请求大小问题，不是模型故障；只做模型级短冷却，避免同一大请求反复撞同一供应商。
  if (Number(status) === 413 || /payload\s+too\s+large|request\s+entity\s+too\s+large|request\s+is\s+larger\s+than/i.test(combined)) {
    return { category: "payload_too_large", action: "cooldown", reason: "auto:payload_too_large", scope: "model" };
  }
  // 能力不匹配（"No endpoints found that support image" 等）：模型不支持该 modality，
  // 不是模型挂掉；只做模型级短避让，绝不按 404 通用冷却锁整个供应商。
  if ([400, 404, 422].includes(Number(status)) && isCapabilityMismatchError(status, combined)) {
    return { category: "capability_mismatch", action: "avoid", reason: "auto:capability_mismatch", ttlMs: AUTO_CAPABILITY_MISMATCH_AVOID_TTL_MS, scope: "model" };
  }
  // 请求参数不匹配（reasoning_effort invalid option / unsupported parameter 等）：
  // 是请求与接口契约不符，不应冷却任何供应商或模型，只观察并直接返回给调用方。
  if ([400, 422].includes(Number(status)) && /invalid\s+option|invalid\s+value|unsupported\s+(?:value|parameter)|unrecognized\s+(?:field|parameter)|extra\s+(?:inputs?|fields?)\s+are\s+not\s+permitted|reasoning_effort|参数.*(?:无效|错误)|不支持的参数|选项无效/i.test(combined)) {
    return { category: "parameter_mismatch", action: "observe", reason: "auto:parameter_mismatch" };
  }
  // 账号被永久/长期停用/封禁（非暂时限流）：封顶 24h。
  // 包含 LobsterAI "账号暂时无法使用相关服务"、小浣熊 "检测到异常调用/非官方客户端"。
  if (/账号.*无法使用|账号.*停用|账号.*封禁|永久.*停用|永久.*ban|permanent.*(?:ban|disable|deactivate)|account.*(?:disabled|suspended|blocked|banned)|非官方客户端|异常调用.*限制|账号.*临时.*限制/.test(combined)) {
    return { category: "account_disabled", action: "cooldown", reason: "auto:account_disabled" };
  }
  // 上游渠道级安全风控（CodeBuddy 11128 unapproved channel / 上游渠道风控临时冷却中）：
  // 与账号无关的渠道级拦截。单独成类有两个原因：
  //   1) 换账号无效，必须按供应商整组冷却，不能沿用 auth_or_forbidden 的账号级作用域；
  //   2) 400 状态码的文案同样是渠道级风控（日志 15:52:03 / 15:53:30 被降级成 observe 后
  //      模型又被选回主模型，连续两次撞同一风控），必须保留冷却。
  if (/unapproved channel|illegal api invocation|渠道级安全风控|渠道风控/.test(combined)) {
    return { category: "channel_risk", action: "cooldown", reason: "auto:channel_risk" };
  }
  // 上游突发保护（斜率限流）：RequestBurstTooFast / System protection triggered /
  // limit_burst_rate 等文案描述的是“请求增长太快”，既不是额度耗尽、也不是账号问题。
  // 归类为 burst_rate_limit 走短冷却，让智能路由与冷却表能“看见”它；若归到 429
  // 长退避，会在上游几秒已恢复时仍长时间剔除该供应商。
  if (/request\s*burst|system\s*protection\s*trigger|limit[\s_-]?burst[\s_-]?rate|突发|请求量激增/i.test(combined)) {
    return { category: "burst_rate_limit", action: "cooldown", reason: "auto:burst_rate_limit" };
  }
  // 持久化凭据缺失：404 + no active credentials / no credentials 或 401 + invalid credentials。
  if (
    (status === 404 || status === 401) &&
    /no\s+(?:active\s+)?credentials|credential.*(?:missing|invalid|not\s*found)|api\s*key.*(?:missing|invalid|not\s*found)/i.test(combined)
  ) {
    return { category: "no_credentials", action: "cooldown", reason: "auto:no_credentials" };
  }
  // 额度/余额耗尽信号：402/403/429 + quota exhausted / insufficient balance / out of credits。
  // 注意 429 也会被上游用作额度耗尽（ModelScope、商汤小浣熊等），不能只查 402/403。
  if ((status === 402 || status === 403 || status === 429) && /quota.*(?:exhaust|out)|insufficient.*(?:balance|credit)|out\s*of\s*credit|额度.*耗尽|余额.*不足|预扣失败/i.test(combined)) {
    return { category: "quota_exhausted", action: "cooldown", reason: "auto:quota_exhausted" };
  }
  // 上游 quota exceeded / 余额或积分耗尽（任意状态码，含英文 Credits exhausted、insufficient balance 与中文"配额已用完"）。
  // insufficient balance 可能出现在 429 响应体（ModelScope），也可能混在任意状态码文案中，独立兜底。
  if (/quota\s*exceeded|credits?\s+(?:are\s+)?exhaust|insufficient\s+(?:balance|credits?)|out\s+of\s+credits?|配额.*耗尽|配额.*用完|额度.*已用完|余额.*耗尽/i.test(combined)) {
    return { category: "quota_exhausted", action: "cooldown", reason: "auto:quota_exceeded" };
  }
  // 排队型限流（isqueued/operation_in_progress/parallel_limit 等）：只做短退避，不按长限流冷却。
  if (/isqueued["'\s:]*true|queue\s*throttle|operation[\s_-]*in[\s_-]*progress|parallel_limit|排队(?:限流|中|等待)|in\s+queue/i.test(combined)) {
    return { category: "queue", action: "cooldown", reason: "auto:queue" };
  }
  // 网络传输错误：供应商整体不可达，换账号无效，应冷却整组供应商。
  if (/econnreset|econnrefused|etimedout|socket\s*hang\s*up|connection\s*(?:reset|refused|closed)|fetch\s*failed|network\s*error/i.test(combined)) {
    return { category: "transport", action: "cooldown", reason: "auto:transport" };
  }
  // 5xx：上游服务端整体错误，模板未覆盖时也要写冷却，避免继续打故障供应商。
  if (status >= 500) {
    return { category: "server_error", action: "cooldown", reason: "auto:server_error" };
  }
  // 模型不存在/下线：属于配置态问题，按长冷却并提示更换或禁用模型。
  // 上游 ModelScope 的 invalid model id 以 400 返回（日志 10:18:49 kimi-k3），
  // 不是 404，必须显式扩展 400 + invalid model 文案，否则会掉到 400 请求自身
  // 兜底分支 → RULE_MISS → combo shouldFallback:false → 直接断流。
  if ((status === 404 || status === 400) && /model.*(?:not\s*found|not\s*exist|does\s*not\s*exist|unavailable|gone|deleted|invalid\s+model)|invalid\s+model\s+id|no\s+such\s+model|模型.*(?:不存在|未找到|已下线|不可用|无效)/i.test(combined)) {
    return { category: "model_missing", action: "cooldown", reason: "auto:model_missing" };
  }
  // 其余 404：网关/路径/瞬时不存在，用短冷却，避免被长规则误伤。
  if (status === 404) {
    return { category: "transient_not_found", action: "cooldown", reason: "auto:404" };
  }
  // 短时限流 429（通常应该走 recordModelRateLimit，但规则模板未命中时兜底）。
  if (status === 429) {
    return { category: "short_rate_limit", action: "cooldown", reason: "auto:429" };
  }
  // 401（非 credentials 模式，纯授权失败）。
  if (status === 401) {
    return { category: "auth_or_forbidden", action: "cooldown", reason: "auto:401" };
  }
  // 403（非 quota 模式，纯禁止访问）。
  if (status === 403) {
    return { category: "auth_or_forbidden", action: "cooldown", reason: "auto:403" };
  }
  // 未命中任何内置模式返回 null，让调用方决定怎么处理。
  return null;
}
