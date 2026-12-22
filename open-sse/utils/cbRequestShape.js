// ─── CodeBuddy 11128 脱敏请求形态诊断（默认关闭）───────────────────────────
// 背景：Mirasim → cbcn/hy4-flash（claude→openai 翻译）约 6% 间歇 11128
// "Illegal API invocation from an unapproved channel"。触发判据在请求的
// **内容/形态特征**（工具数、消息数、体积都只是相关，不是因果；见
// docs/zh-CN/codebuddy-cn-error-codes.md 11128 专节），默认日志不记录被拒
// 请求的 body/headers，所以只能靠猜。
//
// 打开方式：DEBUG_CB_REQUEST_SHAPE=1（默认 off）。**只在命中 11128 时**记录
// 一行脱敏形态摘要：不回写原文（system prompt / 工具 schema / 消息内容一律
// 不出），只输出结构计数、字段名集合、长度与 sha256 前 12 位（供成功/失败
// 样本做哈希对账）。
//
// 隐私边界（必须守住）：
//   - 不输出任何 message content / tool schema / system prompt 原文；
//   - 不输出任何 header、cookie、token、apiKey、connectionId 明文；
//   - 哈希只取 12 位 hex，且只对「长度/角色/字段名」这类结构信息做哈希，
//     不对用户原文做哈希（原文哈希在可猜测内容下等于泄露）。
import { createHash } from "node:crypto";

const DEBUG_FLAG = "DEBUG_CB_REQUEST_SHAPE";

/** 是否开启 11128 脱敏诊断（每次调用时读 env，测试可动态切换）。 */
export function isCbRequestShapeDebugEnabled() {
  const v = typeof process !== "undefined" ? process.env?.[DEBUG_FLAG] : "";
  return v === "1" || v === "true";
}

const MAX_FIELD_SAMPLES = 40;

function shortHash(text) {
  try {
    return createHash("sha256").update(String(text)).digest("hex").slice(0, 12);
  } catch {
    return "?";
  }
}

function collectKeys(obj, depth = 0, out = new Set()) {
  if (!obj || typeof obj !== "object" || depth > 3 || out.size >= MAX_FIELD_SAMPLES) return out;
  if (Array.isArray(obj)) {
    for (const item of obj.slice(0, 5)) collectKeys(item, depth + 1, out);
    return out;
  }
  for (const [k, v] of Object.entries(obj)) {
    out.add(k);
    if (out.size >= MAX_FIELD_SAMPLES) break;
    if (v && typeof v === "object") collectKeys(v, depth + 1, out);
  }
  return out;
}

function messageRoles(body) {
  const msgs = Array.isArray(body?.messages) ? body.messages : [];
  const counts = {};
  for (const m of msgs) {
    const role = m && typeof m.role === "string" ? m.role : "?";
    counts[role] = (counts[role] || 0) + 1;
  }
  return counts;
}

function toolShape(body) {
  const tools = Array.isArray(body?.tools) ? body.tools : [];
  let nameLen = 0;
  let descLen = 0;
  let paramKeys = 0;
  for (const t of tools) {
    if (!t || typeof t !== "object") continue;
    const fn = t.function && typeof t.function === "object" ? t.function : t;
    const name = typeof fn.name === "string" ? fn.name : "";
    const desc = typeof fn.description === "string" ? fn.description : "";
    nameLen += name.length;
    descLen += desc.length;
    const props = fn.parameters?.properties;
    if (props && typeof props === "object") paramKeys += Object.keys(props).length;
  }
  return { count: tools.length, nameLen, descLen, paramKeys };
}

function contentShape(body) {
  // 只统计「结构」，不碰内容：消息条数、各角色条数、content 是字符串还是数组、
  // 是否含 tool_calls、thinking 字段是否存在等。
  const msgs = Array.isArray(body?.messages) ? body.messages : [];
  let contentStr = 0;
  let contentArr = 0;
  let contentNull = 0;
  let toolCalls = 0;
  let thinkingFields = 0;
  for (const m of msgs) {
    if (!m || typeof m !== "object") continue;
    if (typeof m.content === "string") contentStr += 1;
    else if (Array.isArray(m.content)) contentArr += 1;
    else if (m.content == null) contentNull += 1;
    if (Array.isArray(m.tool_calls) && m.tool_calls.length) toolCalls += 1;
    if (m.thinking || m.reasoning || m.reasoning_content) thinkingFields += 1;
  }
  return { contentStr, contentArr, contentNull, toolCalls, thinkingFields };
}

/**
 * 生成一行脱敏请求形态摘要（纯结构，不含原文）。
 * @param {object} input
 * @param {object} [input.body] - 发往上游的最终请求体（translatedBody / finalBody）
 * @param {string} [input.provider]
 * @param {string} [input.model]
 * @param {string} [input.sourceFormat]
 * @param {string} [input.targetFormat]
 * @param {string} [input.clientTool]
 * @param {number} [input.bytes] - 请求体字节数（可由调用方传入，避免重复序列化）
 * @returns {string}
 */
export function describeCbRequestShape(input = {}) {
  const body = input.body && typeof input.body === "object" ? input.body : {};
  let bytes = input.bytes;
  if (!Number.isFinite(bytes)) {
    try { bytes = Buffer.byteLength(JSON.stringify(body)); } catch { bytes = 0; }
  }
  const keys = [...collectKeys(body)].sort();
  const roles = messageRoles(body);
  const tools = toolShape(body);
  const content = contentShape(body);
  // 结构哈希：只把「字段名集合 + 角色分布 + 工具数/名字长度」拼起来做哈希，
  // 不把任何消息文本放进哈希输入。
  const structKey = JSON.stringify({
    keys,
    roles,
    tools: { count: tools.count, nameLen: tools.nameLen, descLen: tools.descLen, paramKeys: tools.paramKeys },
    content,
  });
  return [
    `shape hash=${shortHash(structKey)}`,
    `fmt=${input.sourceFormat || "?"}→${input.targetFormat || "?"}`,
    `client=${input.clientTool || "?"}`,
    `provider=${input.provider || "?"}`,
    `model=${input.model || "?"}`,
    `bytes=${bytes}`,
    `msgs=${Array.isArray(body.messages) ? body.messages.length : 0}`,
    `roles=${JSON.stringify(roles)}`,
    `tools=${JSON.stringify(tools)}`,
    `content=${JSON.stringify(content)}`,
    `keys=[${keys.join(",")}]`,
  ].join(" ");
}

/**
 * 命中 11128 时调用：仅在 DEBUG_CB_REQUEST_SHAPE=1 时向 log 打一行。
 * 不抛错（诊断永远不能影响主流程）。
 * @param {object} log - logger（需要 warn 或 info 方法）
 * @param {string} tag - 日志 tag（如 "CB_SHAPE"）
 * @param {object} input - 同 describeCbRequestShape
 * @returns {string|null} 生成的摘要（未开启时返回 null）
 */
export function logCbRequestShape(log, tag, input) {
  if (!isCbRequestShapeDebugEnabled()) return null;
  try {
    const line = describeCbRequestShape(input);
    const fn = log?.warn || log?.info || log?.debug;
    if (typeof fn === "function") fn.call(log, tag || "CB_SHAPE", line);
    return line;
  } catch {
    return null;
  }
}
