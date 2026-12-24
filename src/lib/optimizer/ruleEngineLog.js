// 规则引擎日志行格式、解析与采样：7 类固定前缀，写现有 app-YYYY-MM-DD.log，不新建日志文件。

// 7 类规则引擎日志前缀（统一写进现有归档文件，由前缀区分）。
export const RULE_ENGINE_PREFIXES = Object.freeze([
  "ERROR_EVENT",
  "RULE_HIT",
  "RULE_MISS",
  "COOLDOWN_SET",
  "ANALYZE_JOB",
  "ANALYZE_CANDIDATE",
  "RULE_LIFECYCLE",
]);

// 高频规则引擎日志采样：同一键每分钟最多一条。
const SAMPLE_PER_MINUTE = 1;

// 采样状态：采样键 → { minute, count }，仅进程内使用。
const sampleState = new Map();

// 判断一行日志是否属于规则引擎前缀事件。
export function detectRuleEnginePrefix(line) {
  // 非字符串无法识别。
  if (typeof line !== "string") return null;
  // 快速匹配标记。
  const match = line.match(/\[([A-Z_]+)\]/);
  // 取第一个方括号前缀。
  if (!match) return null;
  // 只接受登记的 7 类前缀。
  return RULE_ENGINE_PREFIXES.includes(match[1]) ? match[1] : null;
}

// 判断一行日志是否由规则引擎产生（旧解析器据此跳过，避免与原始错误行重复计数）。
export function isRuleEngineLogLine(line) {
  // 直接复用前缀检测。
  return detectRuleEnginePrefix(line) !== null;
}

// 过滤出规则引擎日志行，可按前缀筛选（prefix 为空表示全部前缀）。
export function filterRuleEngineLogs(lines, prefix = "") {
  // 非数组输入返回空列表。
  if (!Array.isArray(lines)) return [];
  // 按前缀过滤并保持原始顺序。
  return lines.filter((line) => {
    // 识别当前行前缀。
    const detected = detectRuleEnginePrefix(line);
    // 非规则引擎行直接排除。
    if (!detected) return false;
    // 未指定前缀时全部保留。
    return !prefix || detected === prefix;
  });
}

// 序列化单个字段值：对象/数组转紧凑 JSON，含空白的字符串加引号。
function serializeFieldValue(value) {
  // 字符串值：含空白、引号或等号时用 JSON 字符串包裹。
  if (typeof value === "string") {
    // 安全字符串直接输出。
    if (value && !/[\s"=]/.test(value)) return value;
    // 其余用 JSON 转义并加引号。
    return JSON.stringify(value);
  }
  // 数字与布尔值直接输出。
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  // 对象与数组转紧凑 JSON。
  if (value && typeof value === "object") {
    try {
      return JSON.stringify(value);
    } catch {
      return JSON.stringify(String(value));
    }
  }
  // null/undefined 不输出字段。
  return "";
}

// 格式化一条规则引擎日志行：[PREFIX] k=v k=v。
export function formatRuleEngineLine(prefix, fields = {}) {
  // 前缀必须在允许列表内。
  if (!RULE_ENGINE_PREFIXES.includes(prefix)) throw new Error(`unknown rule engine prefix: ${prefix}`);
  // 按固定顺序收集字段片段，跳过空值。
  const parts = [];
  // 遍历字段并序列化。
  for (const [key, value] of Object.entries(fields || {})) {
    // 跳过 null/undefined/空字符串。
    if (value == null || value === "") continue;
    // 序列化字段值。
    const serialized = serializeFieldValue(value);
    // 无法序列化时跳过。
    if (!serialized) continue;
    // 追加 k=v 片段。
    parts.push(`${key}=${serialized}`);
  }
  // 拼接为单行文本。
  return `[${prefix}] ${parts.join(" ")}`.trim();
}

// 解析单个字段值：支持引号字符串、JSON 对象/数组、数字与布尔。
function parseFieldValue(raw) {
  // 空值返回空串。
  if (!raw) return "";
  // 引号字符串尝试 JSON 解析。
  if (raw.startsWith('"')) {
    try {
      return JSON.parse(raw);
    } catch {
      return raw.slice(1, -1);
    }
  }
  // 对象/数组尝试 JSON 解析。
  if ((raw.startsWith("{") && raw.endsWith("}")) || (raw.startsWith("[") && raw.endsWith("]"))) {
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }
  // 布尔值。
  if (raw === "true") return true;
  if (raw === "false") return false;
  // 纯数字转 number。
  if (/^-?\d+(?:\.\d+)?$/.test(raw)) return Number(raw);
  // 其他保持字符串。
  return raw;
}

// 解析规则引擎日志行，返回前缀与结构化字段。
export function parseRuleEngineLine(line) {
  // 非字符串或非规则引擎行返回 null。
  if (typeof line !== "string") return null;
  // 识别前缀。
  const prefix = detectRuleEnginePrefix(line);
  if (!prefix) return null;
  // 去掉前缀标记，读取剩余字段区。
  const rest = line.slice(line.indexOf(`[${prefix}]`) + prefix.length + 2).trim();
  // 用正则匹配 k=v，支持引号字符串与无空格 JSON。
  const pattern = /([A-Za-z_][\w-]*)=("(?:[^"\\]|\\.)*"|\{[^{}]*\}|\[[^\[\]]*\]|\S+)/g;
  // 保存解析字段。
  const fields = {};
  let match;
  while ((match = pattern.exec(rest)) !== null) {
    // 写入字段名与解析后的值。
    fields[match[1]] = parseFieldValue(match[2]);
  }
  // 返回结构化结果。
  return { prefix, fields, raw: line };
}

// 通用采样：同一采样键每分钟最多放行一条。
function sampleOnce(key, nowMs = Date.now()) {
  // 无键时保守放行。
  if (!key) return true;
  // 当前分钟键。
  const minute = Math.floor(nowMs / 60000);
  // 读取采样状态。
  const state = sampleState.get(key);
  // 新的一分钟重置计数。
  if (!state || state.minute !== minute) {
    sampleState.set(key, { minute, count: 1 });
    return true;
  }
  // 未达到每分钟上限时继续放行。
  if (state.count < SAMPLE_PER_MINUTE) {
    state.count += 1;
    return true;
  }
  // 超过上限则采样丢弃。
  return false;
}

// 判断 [RULE_HIT] 是否需要写入日志文件（每规则每分钟最多一条）。
export function shouldSampleRuleHit(ruleId, nowMs = Date.now()) {
  // 按规则维度采样。
  return sampleOnce(`hit:${ruleId || "unknown"}`, nowMs);
}

// 判断 [RULE_MISS] 是否需要写入日志文件（同签名每分钟最多一条）。
export function shouldSampleRuleMiss(signature, nowMs = Date.now()) {
  // 按签名维度采样。
  return sampleOnce(`miss:${signature || "unknown"}`, nowMs);
}

// 判断 [ERROR_EVENT] 是否需要写入日志文件（同签名每分钟最多一条）。
export function shouldSampleErrorEvent(signature, nowMs = Date.now()) {
  // 按签名维度采样。
  return sampleOnce(`err:${signature || "unknown"}`, nowMs);
}

// 清空采样状态（测试用）。
export function resetRuleHitSampling() {
  // 清空 Map。
  sampleState.clear();
}
