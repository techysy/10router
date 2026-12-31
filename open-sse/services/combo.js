/**
 * Shared combo (model combo) handling with fallback support
 */

import { checkFallbackError, withRateLimitHint } from "./accountFallback.js";
import { gateResponse } from "./sensitiveRetry.js";
import { isTransportFault } from "../utils/error.js";
import { isTransportCooling, recordTransportFailure, recordTransportSuccess, transportCoolingRemainingMs, resetComboBreaker, resetAllBreakers, _breakState } from "./comboTransportBreaker.js";
import { recordModelRateLimit, recordModelRateLimitSuccess, inspectModelRateLimits, buildRateLimitCoolingResponse, buildRateHeadroomResponse, normalizeRateLimitProvider, acquireProbe, onProbeSuccess, onProbeFailure, releaseProbeLease } from "./modelRateLimitCooldown.js";
import { evaluateRoutingError, computeCooldownMs, getDefaultCooldownConfig, scopeKindForCategory } from "./errorRouter.js";
import { extractModelFromError, autoClassifyError, isCapabilityMismatchError } from "./errorSignature.js";
import { record as recordPrefilter, finishTrace, updateLastAttempt } from "./prefilterTrace.js";
import { getCapabilitiesForModel } from "../providers/capabilities.js";
import { extractTextContent } from "../translator/formats/gemini.js";
import { SESSION_ROUND_ROBIN } from "../config/routingStrategies.js";
import { MAX_FAMILY_FIRST_BYTE_ATTEMPTS, UPSTREAM_FAMILY_ALIASES } from "../config/optimizerRules.js";
import { comboSessions } from "./sessionAffinity.js";
import { onSessionResponse } from "./sessionResponse.js";
import { modelSatisfiesCapabilities } from "./capacityAdapter.js";
import { resolveProviderAlias } from "./model.js";
import { CLAUDE_BLOCK, RESPONSES_ITEM } from "../translator/schema/blocks.js";

// Hard capabilities = input modalities; missing one drops request data (e.g. image
// stripped). Must be prioritized. Soft (e.g. search) only degrades a feature.
const HARD_CAPS = new Set(["vision", "pdf", "audioInput", "videoInput"]);

// 只有这些类别的模型级决策允许同供应商其他模型继续尝试（模型配置态/传输类）。
// 429 等账号/供应商级限流仍按既有供应商级阻断处理，避免放大上游压力。
const MODEL_ONLY_BLOCK_CATEGORIES = new Set(["model_missing", "model_unavailable", "unsupported_model", "capability_mismatch", "transport"]);

// 判断一次规则决策是否需要阻断整个供应商。
function blocksWholeProvider(decision) {
  // 无决策不阻断。
  if (!decision) return false;
  // 供应商级决策整组阻断。
  if (decision.scope !== "model") return true;
  // 模型级决策仅对模型配置态/传输类放行兄弟模型。
  return !MODEL_ONLY_BLOCK_CATEGORIES.has(decision.category);
}

// Tool outputs carry their own payload array: Claude's tool_result.content and
// Responses' function_call_output.output / custom_tool_call_output.output.
// Media nested there is still media the model is asked to read (issue #215).
const TOOL_OUTPUT_BLOCKS = new Set([
  CLAUDE_BLOCK.TOOL_RESULT,
  RESPONSES_ITEM.FUNCTION_CALL_OUTPUT,
  RESPONSES_ITEM.CUSTOM_TOOL_CALL_OUTPUT,
]);

// Only SSE / JSON bodies can be classified by the empty-response gate (issue #10);
// binary payloads (audio, images) must never be buffered or rewrapped.
function isGateableContent(res) {
  const ct = String(res?.headers?.get?.("content-type") || "").toLowerCase();
  return ct.includes("event-stream") || ct.includes("json");
}

// 从已解析的上游响应块识别业务错误，返回错误文本；正常数据块返回 null。
function extractInlineErrorPayload(payload) {
  // 只处理对象载荷。
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  // 错误帧标记：error 字段、error 类型或被标记 success=false。
  const isErrorFrame = Boolean(payload.error)
    || payload.type === "error"
    || payload.type === "response.failed"
    || payload.success === false;
  // 非错误帧直接返回 null。
  if (!isErrorFrame) return null;
  // 读取错误对象或文本。
  const raw = payload.error ?? payload;
  // 字符串错误直接返回。
  if (typeof raw === "string" && raw.trim()) return raw.trim();
  // 对象错误按常见字段提取。
  if (raw && typeof raw === "object") {
    // 候选消息字段。
    const candidates = [raw.message, raw.msg, raw.error_description, raw.detail, raw.reason, payload.message];
    // 返回首个非空字符串字段。
    for (const candidate of candidates) {
      // 非空即可用。
      if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
    }
    // 兜底序列化错误对象。
    try {
      const serialized = JSON.stringify(raw);
      // 排除空对象。
      if (serialized && serialized !== "{}") return serialized.slice(0, 500);
    } catch {
      // 序列化失败忽略。
    }
  }
  // 无法提取时给出通用文本。
  return "upstream returned an error payload";
}

// 窥探 2xx SSE 流头部：在有限时间内检测流内业务错误帧，不消费原始响应。
// 流内错误窥探窗口：仅在“尚未向客户端提交任何字节”时执行（本函数在返回
// Response 之前调用，此时输出必然未提交）。窗口放宽到 6 分片 / 800ms 是为了
// 捕获“延迟突发保护”——上游往往在请求已建立后才回 error 帧。为避免给健康流
// 增加首包延迟：一旦在某一分片内读到正常数据帧，扫完该分片剩余行即停止窥探，
// 不再继续等待后续分片。
const PEEK_MAX_CHUNKS = 6;
const PEEK_TIMEOUT_MS = 800;

async function peekStreamInlineError(response) {
  // 无克隆能力时跳过。
  if (!response?.body || typeof response.clone !== "function") return null;
  // 克隆响应，避免影响原始流。
  let clone;
  try {
    clone = response.clone();
  } catch {
    return null;
  }
  // 读取克隆流。
  const reader = clone.body?.getReader?.();
  // 无法读取时跳过。
  if (!reader) return null;
  // 解码器。
  const decoder = new TextDecoder();
  // 累积文本缓存。
  let buffer = "";
  // 超时定时器句柄。
  let timer = null;
  // 超时竞争 Promise，避免慢首包拖慢响应头返回。
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ timeout: true }), PEEK_TIMEOUT_MS);
  });
  try {
    // 最多读取 PEEK_MAX_CHUNKS 个分片。
    for (let index = 0; index < PEEK_MAX_CHUNKS; index += 1) {
      // 在超时与读取之间竞争。
      const outcome = await Promise.race([reader.read(), timeout]);
      // 超时或流结束则停止。
      if (!outcome || outcome.timeout || outcome.done) break;
      // 追加解码文本。
      if (outcome.value) buffer += decoder.decode(outcome.value, { stream: true });
      // 本分片是否已看到正常数据帧：看到后扫完本分片剩余行即停止，避免额外延迟。
      let sawNormalFrame = false;
      // 逐行检查 SSE data 帧。
      for (const rawLine of buffer.split(/\r?\n/)) {
        // 只处理 data 行。
        const line = rawLine.trim();
        if (!line.startsWith("data:")) continue;
        // 读取载荷。
        const payload = line.slice(5).trim();
        if (!payload || payload === "[DONE]") continue;
        // 尝试解析 JSON 帧。
        try {
          const parsed = JSON.parse(payload);
          // 错误帧检测（兼容 antigravity response 包装）。
          const errorText = extractInlineErrorPayload(parsed) || (parsed?.response ? extractInlineErrorPayload(parsed.response) : null);
          // 命中错误帧直接返回错误文本。
          if (errorText) return errorText;
          // 正常数据帧：标记后继续扫本分片剩余行（同一分片内可能紧跟错误帧）。
          sawNormalFrame = true;
        } catch {
          // 半截行继续等待后续分片。
        }
      }
      // 已经看到正常数据帧：不再等待后续分片，直接结束窥探。
      if (sawNormalFrame) break;
    }
  } catch {
    // 读取异常按无内联错误处理。
  } finally {
    // 清理定时器。
    if (timer) clearTimeout(timer);
    // 取消克隆流，释放上游资源但保留原始流。
    try {
      reader.cancel().catch(() => null);
    } catch {
      // 取消失败忽略。
    }
  }
  // 未发现错误。
  return null;
}

// 200 业务错误的客户端可见状态码：按错误文案映射到更贴近真实语义的状态。
function inlineErrorSyntheticStatus(errorText) {
  // 统一小写便于匹配。
  const text = String(errorText || "").toLowerCase();
  // 账号停用/鉴权类。
  if (/账号.*(?:无法使用|停用|封禁)|非官方客户端|forbidden|unauthorized|permission denied|invalid api key/.test(text)) return 403;
  // 突发保护（斜率限流）：归到 429 语义，让下游按限流处理并带上重试提示。
  if (/request\s*burst|system\s*protection\s*trigger|limit[\s_-]?burst[\s_-]?rate|突发|请求量激增/.test(text)) return 429;
  // 限流/额度类。
  if (/quota|rate\s*limit|too many requests|限流|频繁|isqueued/.test(text)) return 429;
  // 其余按上游网关错误处理。
  return 502;
}

// P1-7: 全失败且没有任何明确 Retry-After 时的保守重试间隔（秒）。
const COMBO_UNAVAILABLE_DEFAULT_RETRY_AFTER_SECONDS = 30;

// P1-7: 把一次成员失败归类，供全失败响应输出按类别聚合的摘要。
function classifyAttemptFailure(status, errorText) {
  // 统一错误文案便于匹配（保留原始文案用于判断中文关键词）。
  const text = String(errorText || "");
  // 小写副本用于英文关键词匹配。
  const lower = text.toLowerCase();
  // 空响应属于上游“成功但无内容”，单独归类。
  if (/zero usable content|empty response/i.test(lower)) return "empty_response";
  // 凭证缺失/鉴权失败。
  if (/no\s+(?:active\s+)?credentials/i.test(lower) || status === 401 || status === 403) return "credentials";
  // 余额/额度耗尽。
  if (status === 402 || /insufficient\s+balance|quota\s*(?:exceeded|exhausted)|余额|额度/.test(text)) return "quota";
  // 限流/突发保护。
  if (status === 429 || /rate\s*limit|too\s+many\s+requests|限流|频繁/.test(text)) return "rate_limit";
  // 首字节/传输层超时与不可达。
  if (status === 504 || /first_byte_timeout|timeout|econn|etimedout|socket\s*hang\s*up|transport/i.test(lower)) return "timeout";
  // 其余 5xx 归为上游服务错误。
  if (Number(status) >= 500) return "server_error";
  // 其余 4xx 归为客户端/模型错误。
  if (Number(status) >= 400) return "client_error";
  // 兜底未知错误。
  return "error";
}

// P1-7: 按错误类别汇总全部失败成员，形成可读摘要。
function summarizeAttemptFailures(failures, fallbackMessage) {
  // 没有任何失败明细时退回原错误文案。
  if (!Array.isArray(failures) || failures.length === 0) return fallbackMessage || "All combo models unavailable";
  // 按类别聚合成员与状态码。
  const grouped = new Map();
  // 逐条记录失败成员。
  for (const failure of failures) {
    // 读取或初始化当前类别桶。
    const bucket = grouped.get(failure.category) || [];
    // 记录成员与状态码。
    bucket.push(`${failure.model}(${failure.status || "error"})`);
    // 写回桶。
    grouped.set(failure.category, bucket);
  }
  // 拼接类别摘要。
  const parts = [...grouped.entries()].map(([category, items]) => `${category}: ${items.join(", ")}`);
  // 从摘要中提取最后一次错误文案，保留可操作提示。
  const lastError = typeof fallbackMessage === "string" ? ` | last: ${fallbackMessage}` : "";
  // 返回完整聚合摘要。
  return `All combo models failed (${failures.length} attempts) — ${parts.join("; ")}${lastError}`;
}

// Issue #10 review requirement: a replay re-bills the FULL input context (the
// reporter's case was 1.5M tokens), so one request may only burn a bounded
// number of models on empty answers before the gate stops engaging.
const DEFAULT_EMPTY_RETRY_LIMIT = 2;

// Combo models are "provider/model" strings; the provider prefix decides the
// same-vendor warning (a sibling model on the same upstream very likely hits
// the very same content filter).
function providerPrefix(modelStr) {
  return String(modelStr || "").split("/")[0];
}

// 上游家族：qoder / qoder-cn 是不同 provider（冷却键与路由顺序都不合并），
// 但共用同一条排队上游，请求级首字节预算需要按家族合并计算。
function upstreamFamily(modelStr) {
  const provider = providerPrefix(modelStr).toLowerCase();
  return UPSTREAM_FAMILY_ALIASES[provider] || provider;
}

// Prefixes used when flattening tool turns into plain prose for panel models.
const TOOL_CALL_PREFIX = "[Called tools: ";
const TOOL_RESULT_PREFIX = "[Tool result: ";

// Bind the session to the member that answered — but only when it really is one
// of the combo's members. A capacity-fallback seat (a capacity-adapter pool
// model) is not a member and must not become the session's bound model.
function commitSessionMember(plan, modelStr, members) {
  if (!plan || !Array.isArray(members) || !members.includes(modelStr)) return null;
  return (ids) => plan.commit(modelStr, ids);
}

// Flatten tool turns into prose so panel models keep the context but can't loop
// on tools: drop the request's tools, turn tool/function results into assistant
// text, and inline assistant tool_calls names instead of the structured field.
function flattenToolHistory(messages) {
  return messages
    .filter((msg) => msg)
    .map((msg) => {
      if (msg.role === "tool" || msg.role === "function") {
        return { role: "assistant", content: `${TOOL_RESULT_PREFIX}${extractTextContent(msg.content) || String(msg.content ?? "")}]` };
      }
      if (msg.role === "assistant" && Array.isArray(msg.tool_calls)) {
        const { tool_calls, ...rest } = msg;
        const names = tool_calls.map((c) => c?.function?.name || c?.name || "tool").join(", ");
        const base = extractTextContent(rest.content) || (typeof rest.content === "string" ? rest.content : "");
        return { ...rest, content: `${base}${base ? "\n" : ""}${TOOL_CALL_PREFIX}${names}]` };
      }
      if (Array.isArray(msg.content)) {
        const hasToolUse = msg.content.some((c) => c.type === "tool_use");
        const hasToolResult = msg.content.some((c) => c.type === "tool_result");
        if (hasToolUse || hasToolResult) {
          const textParts = [];
          const toolNames = [];
          const toolResults = [];
          for (const block of msg.content) {
            if (block.type === "text" && block.text) textParts.push(block.text);
            if (block.type === "tool_use") toolNames.push(block.name || "tool");
            if (block.type === "tool_result") toolResults.push(extractTextContent(block.content) || String(block.content ?? ""));
          }
          const { ...rest } = msg;
          let newContent = textParts.join("\n");
          if (toolNames.length > 0) {
            newContent = `${newContent}${newContent ? "\n" : ""}${TOOL_CALL_PREFIX}${toolNames.join(", ")}]`;
          }
          if (toolResults.length > 0) {
            newContent = `${newContent}${newContent ? "\n" : ""}${TOOL_RESULT_PREFIX}${toolResults.join("\n")}]`;
          }
          return { ...rest, content: newContent };
        }
      }
      return msg;
    });
}

// 优化器暂停/排除候选的稳定后置：保留完整 fallback，不删除成员。
// 全部候选都后置时保持原顺序，确保最终兜底能力仍然可用。
function deferOptimizerModels(models, optimizerDeferredModels = []) {
  if (!Array.isArray(models) || models.length <= 1) return models;
  if (!Array.isArray(optimizerDeferredModels) || optimizerDeferredModels.length === 0) return models;
  const deferred = new Set(optimizerDeferredModels);
  const healthy = models.filter((model) => !deferred.has(model));
  if (healthy.length === 0) return models;
  const parked = models.filter((model) => deferred.has(model));
  return [...healthy, ...parked];
}

// Reorder combo models by capability fit. Stable; never drops a model (fallback intact).
// Tier 0: satisfies all hard + all soft. Tier 1: all hard only. Tier 2: rest.
export function reorderByCapabilities(models, required, deferredModels = null, resolveComboMembers = null) {
  if (!required || required.size === 0 || !Array.isArray(models) || models.length <= 1) return models;
  const hard = [...required].filter((c) => HARD_CAPS.has(c));
  const soft = [...required].filter((c) => !HARD_CAPS.has(c));

  const tierOf = (m, visited = null, depth = 0) => {
    const slash = typeof m === "string" ? m.indexOf("/") : -1;
    if (slash <= 0 && typeof resolveComboMembers === "function" && depth < 4) {
      const seen = visited instanceof Set ? visited : new Set();
      if (!seen.has(m)) {
        const members = resolveComboMembers(m);
        if (Array.isArray(members) && members.length > 0) {
          const nextVisited = new Set(seen);
          nextVisited.add(m);
          let best = 2;
          for (const sub of members) {
            const subTier = tierOf(sub, nextVisited, depth + 1);
            if (subTier < best) best = subTier;
            if (best === 0) break;
          }
          return best;
        }
      }
    }
    const provider = slash > 0 ? m.slice(0, slash) : "";
    const model = slash > 0 ? m.slice(slash + 1) : m;
    const caps = getCapabilitiesForModel(provider, model);
    if (!hard.every((c) => caps[c] === true)) return 2;
    return soft.every((c) => caps[c] === true) ? 0 : 1;
  };

  // 优化器暂停/排除的模型作为 deferred 集合传入；保留模型键的精确匹配。
  const deferred = deferredModels instanceof Set ? deferredModels : null;
  // 先判断是否存在至少一个未后置候选，全部不可用时仍允许最终兜底。
  const hasPreferred = deferred ? models.some((model) => !deferred.has(model)) : true;
  // Stable sort by tier；有可用候选时，后置组整体排在可用组之后，避免能力分把排除项重新提到首位。
  return models
    .map((m, i) => ({ m, i, t: tierOf(m), d: deferred && hasPreferred && deferred.has(m) ? 1 : 0 }))
    .sort((a, b) => a.d - b.d || a.t - b.t || a.i - b.i)
    .map((x) => x.m);
}

/**
 * Track rotation state per combo (for round-robin strategy)
 * @type {Map<string, { index: number, consecutiveUseCount: number, lastUsedAt: number }>}
 */
const comboRotationState = new Map();

/**
 * Track provider-level rotation state per combo: 供应商维度轮换（按 provider
 * 整体置前，内部模型保持 L2 排序）。key = comboName，value 维护已知成员顺序
 * （历次并集，供差集判定）与当前领头的供应商。差集出现新增供应商时重置，
 * 冷却导致的成员临时缺失不重置（顺延到下一个可用供应商）。
 * @type {Map<string, { knownProviders: string[], leadProvider: string }>}
 */
const providerRotationState = new Map();

// Default idle window (minutes) for time-window sticky rotation: within the
// window every request pins to the same combo member; only after the combo has
// been idle longer than the window does the ring step to the next member.
// Motivation (2026-11-24 用户报): group assistants (Hermes / openclaw) interleave
// requests from many people — per-request count stickiness still switches members
// mid-conversation. An idle window is the sticky-session semantics that fits:
// a burst of activity keeps one member; quiet periods rotate the ring fairly.
export const DEFAULT_COMBO_STICKY_WINDOW_MINUTES = 5;

// Idle-window rotation granularity: the ring steps one member per window expiry,
// never zero or several at once, however long the quiet stretch was. This keeps
// distribution fair (N idle windows → N steps) and predictable to reason about.
function normalizeStickyWindowMinutes(windowMinutes) {
  const parsed = Number.parseFloat(windowMinutes);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_COMBO_STICKY_WINDOW_MINUTES;
}

// Trailing run of items after the last assistant/model turn = the current user
// turn. It may span several messages (e.g. text + image split across blocks),
// so we return all of them. History media (older turns) must not pin the combo
// to a vision model — those get stripped + placeholdered downstream instead.
function trailingUserItems(arr) {
  if (!Array.isArray(arr) || arr.length === 0) return [];
  const isAssistant = (r) => r === "assistant" || r === "model";
  let i = arr.length - 1;
  while (i >= 0 && !isAssistant(arr[i]?.role)) i--;
  return arr.slice(i + 1);
}

// Detect which capabilities a request needs. Modalities (vision/pdf) are scanned
// only on the current user turn; "search" is request-wide (lives in tools).
// Returns a Set of: "vision" | "pdf" | "search".
export function detectRequiredCapabilities(body) {
  const required = new Set();
  if (!body || typeof body !== "object") return required;

  const addByMime = (mime) => {
    if (typeof mime !== "string") return;
    if (mime.startsWith("image/")) required.add("vision");
    else if (mime === "application/pdf") required.add("pdf");
    else if (mime.startsWith("audio/")) required.add("audioInput");
    else if (mime.startsWith("video/")) required.add("videoInput");
  };

  const scanBlock = (b) => {
    if (!b || typeof b !== "object") return;
    const t = b.type;
    if (t === "image_url" || t === "image" || t === "input_image") required.add("vision");
    if (t === "input_audio" || t === "audio_url" || t === "audio") required.add("audioInput");
    if (t === "input_video" || t === "video_url" || t === "video") required.add("videoInput");
    if (t === "file" || t === "document" || t === "input_file") {
      // Infer modality from embedded mime when available; fall back to pdf for generic files.
      let fmime = null;
      if (b.input_audio?.format) fmime = `audio/${b.input_audio.format}`;
      else if (b.file?.file_data) fmime = String(b.file.file_data).match(/^data:([^;,]+)/)?.[1];
      else if (b.source?.media_type) fmime = b.source.media_type;
      else if (b.source?.data) fmime = String(b.source.data).match(/^data:([^;,]+)/)?.[1];
      if (fmime) addByMime(fmime);
      else required.add("pdf");
    }
    // gemini parts: inlineData/fileData carry a mime
    addByMime(b.inlineData?.mimeType || b.fileData?.mimeType);

    // Tool outputs nest their own payload array (Claude tool_result.content,
    // Responses function_call_output.output / custom_tool_call_output.output).
    // Media inside it is media the model is asked to read — a screenshot handed
    // back by a tool counts exactly like one attached to the prompt (#215).
    if (TOOL_OUTPUT_BLOCKS.has(t)) {
      scanContent(b.content);
      scanContent(b.output);
    }
  };

  const scanContent = (content) => {
    if (Array.isArray(content)) for (const b of content) scanBlock(b);
  };

  const scanMessage = (m) => {
    if (!m || typeof m !== "object") return;

    // Ollama / Hermes images array (strings or objects)
    if (Array.isArray(m.images) && m.images.length > 0) {
      required.add("vision");
    }

    // Vercel AI SDK / Hermes attachments / experimental_attachments
    const attachments = m.experimental_attachments || m.attachments;
    if (Array.isArray(attachments)) {
      for (const att of attachments) {
        if (!att) continue;
        const mime = att.contentType || att.mediaType || (typeof att.url === "string" && att.url.match(/^data:([^;,]+)/)?.[1]);
        if (mime) addByMime(mime);
        else if (att.url || att.data) required.add("vision");
      }
    }

    // Direct message-level modality properties
    if (m.image_url || m.image) required.add("vision");
    if (m.audio_url || m.audio) required.add("audioInput");

    // Scan array content blocks
    scanContent(m.content);

    // Scan string content for embedded data URIs
    if (typeof m.content === "string") {
      if (m.content.includes("data:image/")) required.add("vision");
      else if (m.content.includes("data:audio/")) required.add("audioInput");
      else if (m.content.includes("data:application/pdf")) required.add("pdf");
    }
  };

  // Modalities: current user turn only (trailing user run across each known shape).
  for (const m of trailingUserItems(body.messages)) scanMessage(m);              // openai / claude / hermes / ollama
  for (const it of trailingUserItems(body.input)) {                               // responses
    scanContent(it?.content);
    // A trailing function_call_output / custom_tool_call_output item carries
    // its payload in `output`, not in `content` (#215).
    if (TOOL_OUTPUT_BLOCKS.has(it?.type)) scanContent(it.output);
  }
  const contents = body.contents || body.request?.contents;                      // gemini / antigravity
  for (const c of trailingUserItems(contents)) scanContent(c.parts);

  // search: temporarily disabled in auto-switch (feature not wired yet).

  return required;
}

/**
 * Per-request count cap for sticky rotation. 0/absent = no count cap — the
 * idle window alone governs switching (the default since the time-window
 * sticky change). A positive value caps consecutive requests per member even
 * inside the window (old pre-window behavior, still available as a cap).
 */
function normalizeStickyLimit(stickyLimit) {
  const parsed = Number.parseInt(stickyLimit, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : Number.POSITIVE_INFINITY;
}
function rotateModelsFromIndex(models, currentIndex) {
  const rotatedModels = [...models];
  for (let i = 0; i < currentIndex; i++) {
    const moved = rotatedModels.shift();
    rotatedModels.push(moved);
  }
  return rotatedModels;
}

/**
 * Get rotated model list based on strategy
 * @param {string[]} models - Array of model strings
 * @param {string} comboName - Name of the combo
 * @param {string} strategy - "fallback" or "round-robin"
 * @param {number|string} [stickyLimit=0] - Max consecutive requests per combo model
 *   (0/absent = no cap; the idle window below governs switching)
 * @param {number|string} [stickyWindowMinutes=5] - Idle window: within it the same
 *   member keeps answering; only idle time beyond the window steps the ring
 * @returns {string[]} Rotated models array
 */
export function getRotatedModels(models, comboName, strategy, stickyLimit = 0, stickyWindowMinutes = DEFAULT_COMBO_STICKY_WINDOW_MINUTES, log = null) {
  if (!models || models.length <= 1 || strategy !== "round-robin") {
    return models;
  }

  const rotationKey = comboName || "__default__";
  const normalizedStickyLimit = normalizeStickyLimit(stickyLimit);
  const normalizedWindowMs = normalizeStickyWindowMinutes(stickyWindowMinutes) * 60_000;
  const state = comboRotationState.get(rotationKey) || { index: 0, consecutiveUseCount: 0, lastUsedAt: 0 };

  const now = Date.now();
  const windowExpired = state.lastUsedAt > 0 && now - state.lastUsedAt >= normalizedWindowMs;

  // Time-window sticky (primary): idle time beyond the window steps the ring
  // exactly one member, however long the quiet stretch was. Within the window
  // (or on the very first request, lastUsedAt=0) the current member stays.
  let currentIndex = state.index % models.length;
  let consecutiveUseCount = state.consecutiveUseCount;
  let switchedFrom = -1;
  let switchReason = null;
  if (windowExpired) {
    switchedFrom = currentIndex;
    currentIndex = (currentIndex + 1) % models.length;
    consecutiveUseCount = 0;
    switchReason = "idle_window_expired";
  }

  // Per-request count cap (secondary, opt-in): after a member has served its
  // full burst allowance, the NEXT request starts the next member even inside
  // the window (pre-window switching semantics). Infinity by default.
  if (consecutiveUseCount + 1 > normalizedStickyLimit) {
    if (switchedFrom === -1) switchedFrom = currentIndex;
    currentIndex = (currentIndex + 1) % models.length;
    consecutiveUseCount = 0;
    switchReason = switchReason || `sticky_limit_exceeded(${normalizedStickyLimit})`;
  }

  comboRotationState.set(rotationKey, {
    index: currentIndex,
    consecutiveUseCount: consecutiveUseCount + 1,
    lastUsedAt: now,
  });

  // 轮换成员切换日志：仅在 log 存在且确实发生切换时输出；无 log 或无切换则静默。
  if (log && switchedFrom >= 0 && switchedFrom !== currentIndex) {
    log.info("COMBO-ROTATION", `${comboName || "(default)"} | ${switchReason} | member ${models[switchedFrom]} → ${models[currentIndex]} | window=${normalizedWindowMs / 60_000}m, sticky=${normalizedStickyLimit === Number.POSITIVE_INFINITY ? "∞" : normalizedStickyLimit}`);
  }

  return rotateModelsFromIndex(models, currentIndex);
}

/**
 * 按供应商维度轮换：把候选集按 provider 分组后，整体推进 ring 下标，
 * 让不同供应商轮流占据首位。供应商内部模型保持传入顺序（通常是 L2 排序）。
 * 只有 0-1 个供应商时直接返回原列表（没必要轮换）。
 *
 * 典型用途：在 optimizeCandidates 之后、路由分支之前统一调用，让决策模型
 * 每次看到不同的供应商排序，变相实现 router 模式下的供应商轮询。
 *
 * @param {string[]} models - 已过滤+已排序的候选模型列表
 * @param {string} comboName - 组合名（作为 rotation state key）
 * @param {object} [log] - 可选 logger；传入时发生切换会打日志
 * @param {object} [options] - { peek: true } 只计算顺序、不推进轮换游标；{ strategy: "fallback" } 豁免轮换保持原序
 * @returns {string[]} 供应商轮换后的模型列表
 */
export function getProviderRotatedModels(models, comboName, log = null, options = null) {
  // 空列表、单模型或 fallback 策略直接返回，严格保持成员顺序（#261）。
  if (!models || models.length <= 1 || options?.strategy === "fallback") return models;

  // 按供应商分组，保持首次出现顺序。
  const providerBuckets = new Map();
  for (const m of models) {
    // 从 "provider/model" 提取 provider 段。
    const provider = String(m).split("/")[0] || "";
    if (!provider) continue;
    // 该供应商首次出现时初始化 bucket。
    if (!providerBuckets.has(provider)) providerBuckets.set(provider, []);
    // 保持 L2 原始排序。
    providerBuckets.get(provider).push(m);
  }

  // 只有 0-1 个供应商 → 没必要轮换。
  const providerList = [...providerBuckets.keys()];
  if (providerList.length <= 1) {
    if (log) log.info("COMBO-PROVIDER-ROTATION", `${comboName || "(default)"} | skipped (single provider: ${providerList[0] || "none"})`);
    return models;
  }

  // 无条件入口日志：打印完整输入顺序，确认轮换前 L2 给出的候选次序。
  if (log) log.info("COMBO-PROVIDER-ROTATION", `${comboName || "(default)"} | input providers=[${providerList.join(",")}] order=[${models.join(" > ")}]`);

  // 读 rotation state。
  const rotationKey = comboName || "__default__";
  const prev = providerRotationState.get(rotationKey);

  // 已知成员顺序：首次请求为空，之后按「已知顺序 + 本次新增」累积。
  const knownProviders = prev?.knownProviders ?? [];

  // 差集判定：只看「新增供应商」方向——新增成员才算成员集合变化。
  // 冷却剔除只会造成成员缺失（已知供应商本次没进候选），若把缺失也算变化，
  // ring 会在每次冷却波动时被重置，永远推进不了。
  const addedProviders = providerList.filter((provider) => !knownProviders.includes(provider));

  // 首次请求或出现新增成员 → 集合变化 → 重置到首个供应商。
  const providersChanged = !prev || addedProviders.length > 0;

  // 已知成员顺序 = 旧顺序 + 本次新增（新增追加到尾部，保持首次出现顺序）。
  const knownOrder = [...knownProviders, ...addedProviders];

  // 推进 ring：在已知顺序里从「上次领头的供应商」的下一个成员开始找首个可用供应商。
  // 上次领头的供应商被冷却剔除时顺延到下一个可用成员，ring 不会因长度变化而错位。
  let leadProvider = providerList[0];
  if (!providersChanged) {
    // 上次领头成员在已知顺序中的位置。
    const leadPos = knownOrder.indexOf(prev.leadProvider);
    // 从下一个位置开始绕圈找首个本次可用的供应商。
    for (let step = 1; step <= knownOrder.length; step++) {
      // 候选供应商（绕圈取模）。
      const candidate = knownOrder[(leadPos + step) % knownOrder.length];
      // 该供应商本次在候选集内 → 作为新的领头。
      if (providerList.includes(candidate)) {
        leadProvider = candidate;
        break;
      }
    }
  }

  // 重建顺序：从领头供应商开始，先该供应商的全部模型，再依次后续供应商。
  const leadIndex = providerList.indexOf(leadProvider);
  const result = [];
  for (let i = 0; i < providerList.length; i++) {
    // 供应商（从领头开始绕圈）。
    const provider = providerList[(leadIndex + i) % providerList.length];
    result.push(...providerBuckets.get(provider));
  }

  // 保存新的 rotation state：记录已知成员顺序与本次领头供应商。
  // peek 预览只读：返回本次顺序但不消耗轮换游标。
  if (options?.peek !== true) providerRotationState.set(rotationKey, { knownProviders: knownOrder, leadProvider });

  // 输出完整轮换后顺序：即使首位没变也打印，便于把「换序」和「最终落点」对齐。
  if (log) {
    // 轮换前首位供应商。
    const oldFirst = models[0].split("/")[0];
    // 轮换后首位供应商。
    const newFirst = result[0].split("/")[0];
    // 本次推进原因：首次/新增成员为 reset，其余为 advance。
    const reason = providersChanged ? "reset" : "advance";
    // 首位未变时追加 unchanged 标注。
    const changed = result[0] !== models[0] ? "" : ", unchanged";
    log.info("COMBO-PROVIDER-ROTATION", `${comboName || "(default)"} | ${oldFirst} → ${newFirst} | ring=${leadIndex}/${providerList.length} (${reason}${changed}) order=[${result.join(" > ")}]`);
  }

  return result;
}

/**
 * Reset in-memory rotation state when combo/settings change
 * @param {string} [comboName] - Combo name to reset; omit to clear all
 */
export function resetComboRotation(comboName) {
  if (comboName) {
    comboRotationState.delete(comboName);
    providerRotationState.delete(comboName);
  } else {
    comboRotationState.clear();
    providerRotationState.clear();
  }
  comboSessions.reset(comboName);
  // #176: the transport breaker is the same kind of in-memory scheduling state,
  // and the caller is always a config save (combo PUT/DELETE) or a global
  // settings PATCH. Editing a combo must not leave it parked behind a cooldown
  // earned by the OLD topology. Kept here rather than at the call sites so a
  // future caller cannot invalidate one and forget the other.
  if (comboName) resetComboBreaker(comboName);
  else resetAllBreakers();
  // P1-6: 在途探测锁同样属于内存调度状态，配置重置时一并清理并唤醒等待者。
  clearTransportProbeLocks(comboName);
}

// P1-6 半开探测互斥：comboName|memberModel -> { promise, resolve }。
const transportProbeLocks = new Map();

// 组合与成员组成唯一的探测锁键。
function transportProbeKey(comboName, memberModel) {
  return `${comboName}|${memberModel}`;
}

// 判断成员是否曾熔断过：冷却到期后进入半开态，需要串行探活。
function needsTransportProbe(comboName, memberModel) {
  // 读取熔断记录（只读，不改变状态）。
  const record = _breakState(comboName, memberModel);
  // 只有熔断过的成员才需要探测互斥，正常成员保持原有并发能力。
  return Boolean(record && record.trips > 0);
}

// 清理在途探测锁并唤醒等待者，避免配置重置后 Promise 悬空。
function clearTransportProbeLocks(comboName) {
  // 指定组合时只清理该组合的锁。
  const prefix = comboName ? `${comboName}|` : null;
  // 逐个检查并清理锁表条目。
  for (const [key, entry] of transportProbeLocks) {
    // 非目标组合的锁保持不动。
    if (prefix && !key.startsWith(prefix)) continue;
    // 先移除条目，避免后续请求继续命中。
    transportProbeLocks.delete(key);
    // 以失败结果唤醒等待者，让它们跳过已失效的探测。
    entry.resolve(false);
  }
}

/**
 * 申请一次成员探测资格：同一成员的半开探活同一时刻只允许一个在途。
 * 返回 { proceed, release }：
 * - proceed=false：在途探测已失败，本请求跳过该成员；
 * - release=null：普通成员或在途探测成功，无需释放；
 * - release(ok)：本请求是唯一探测者，结束时上报结果并释放锁。
 */
async function acquireTransportProbe(comboName, memberModel, log) {
  // 未熔断过的健康成员保持原有并发，不加锁。
  if (!needsTransportProbe(comboName, memberModel)) return { proceed: true, release: null };
  // 计算探测锁键。
  const probeKey = transportProbeKey(comboName, memberModel);
  // 读取已有在途探测。
  const existing = transportProbeLocks.get(probeKey);
  // 已有探测在途时等待其共享结果。
  if (existing) {
    // 记录等待日志，便于观测并发踩踏是否收敛。
    log.info("COMBO", `Wait in-flight probe of ${memberModel}`);
    // 等待探测者回报结果。
    const probeOk = await existing.promise;
    // 探测成功说明成员已恢复，继续尝试；失败则跳过去试下一个成员。
    return probeOk ? { proceed: true, release: null } : { proceed: false, release: null };
  }
  // 无在途探测时登记自己为唯一探测者。
  let resolveProbe;
  // 构造共享结果 Promise。
  const promise = new Promise((resolve) => { resolveProbe = resolve; });
  // 保存条目供其他请求等待。
  const entry = { promise, resolve: resolveProbe };
  // 写入锁表。
  transportProbeLocks.set(probeKey, entry);
  // 返回释放函数，调用方在尝试结束时上报结果。
  return {
    proceed: true,
    release: (probeOk) => {
      // 只删除自己登记的条目，避免误删后来者。
      if (transportProbeLocks.get(probeKey) === entry) transportProbeLocks.delete(probeKey);
      // 唤醒等待者并传递探测结果。
      resolveProbe(Boolean(probeOk));
    },
  };
}

function canonicalizeComboModelId(modelStr) {
  if (typeof modelStr !== "string") return "";
  const slash = modelStr.indexOf("/");
  if (slash <= 0) return modelStr;
  const provider = modelStr.slice(0, slash);
  const model = modelStr.slice(slash + 1);
  return `${resolveProviderAlias(provider)}/${model}`;
}

export function isModelGloballyDisabled(modelStr, globalDisabledByProvider) {
  if (!globalDisabledByProvider || typeof globalDisabledByProvider !== "object") return false;
  if (typeof modelStr !== "string") return false;
  const slash = modelStr.indexOf("/");
  if (slash <= 0) return false;
  const rawProvider = modelStr.slice(0, slash);
  const model = modelStr.slice(slash + 1);
  const canonical = resolveProviderAlias(rawProvider);
  const byRaw = globalDisabledByProvider[rawProvider];
  if (Array.isArray(byRaw) && byRaw.includes(model)) return true;
  if (canonical && canonical !== rawProvider) {
    const byCanonical = globalDisabledByProvider[canonical];
    if (Array.isArray(byCanonical) && byCanonical.includes(model)) return true;
  }
  return false;
}

/**
 * Filter disabled entries out of a combo's model list (issue #91 方案 A + global
 * disabledModels linkage).
 * disabledModels 是旁挂数组（combos.disabledModels），models 数组本身不动——
 * 排序位天然保留，编辑器置灰即可恢复。同时支持别名归一化匹配与供应商级
 * 全局 disabledModels 联动过滤。全禁用时返回空数组。
 * @param {string[]} models
 * @param {string[]|null|undefined} disabledModels
 * @param {Record<string, string[]>|null|undefined} [globalDisabledByProvider]
 * @returns {string[]}
 */
export function filterDisabledComboModels(models, disabledModels, globalDisabledByProvider = null) {
  if (!Array.isArray(models)) return models;
  const hasLocal = Array.isArray(disabledModels) && disabledModels.length > 0;
  const hasGlobal = globalDisabledByProvider && typeof globalDisabledByProvider === "object"
    && Object.keys(globalDisabledByProvider).length > 0;
  if (!hasLocal && !hasGlobal) return models;

  const disabledExact = hasLocal ? new Set(disabledModels) : null;
  const disabledCanonical = hasLocal ? new Set(disabledModels.map(canonicalizeComboModelId)) : null;

  return models.filter((m) => {
    if (disabledExact && (disabledExact.has(m) || disabledCanonical.has(canonicalizeComboModelId(m)))) {
      return false;
    }
    if (hasGlobal && isModelGloballyDisabled(m, globalDisabledByProvider)) {
      return false;
    }
    return true;
  });
}

/**
 * Partition combo models into active entries and filtered-out entries with
 * explicit reasons ("combo-disabled" | "global-disabled" | "duplicate").
 * Used by both the runtime combo dispatch pipeline and the diagnostic API.
 */
export function partitionDisabledComboModels(models, disabledModels, globalDisabledByProvider = null) {
  const active = [];
  const filteredOut = [];
  if (!Array.isArray(models)) return { active, filteredOut };

  const hasLocal = Array.isArray(disabledModels) && disabledModels.length > 0;
  const hasGlobal = globalDisabledByProvider && typeof globalDisabledByProvider === "object"
    && Object.keys(globalDisabledByProvider).length > 0;
  const disabledExact = hasLocal ? new Set(disabledModels) : null;
  const disabledCanonical = hasLocal ? new Set(disabledModels.map(canonicalizeComboModelId)) : null;
  const seen = new Set();

  for (const m of models) {
    if (!m || typeof m !== "string") continue;
    if (seen.has(m)) {
      filteredOut.push({ model: m, reason: "duplicate" });
      continue;
    }
    seen.add(m);
    if (disabledExact && (disabledExact.has(m) || disabledCanonical.has(canonicalizeComboModelId(m)))) {
      filteredOut.push({ model: m, reason: "combo-disabled" });
      continue;
    }
    if (hasGlobal && isModelGloballyDisabled(m, globalDisabledByProvider)) {
      filteredOut.push({ model: m, reason: "global-disabled" });
      continue;
    }
    active.push(m);
  }
  return { active, filteredOut };
}

/**
 * Get combo models from combos data
 * @param {string} modelStr - Model string to check
 * @param {Array|Object} combosData - Array of combos or object with combos
 * @returns {string[]|null} Array of models or null if not a combo
 */
export function getComboModelsFromData(modelStr, combosData) {
  // Don't check if it's in provider/model format
  if (modelStr.includes("/")) return null;

  // Handle both array and object formats
  const combos = Array.isArray(combosData) ? combosData : (combosData?.combos || []);

  const combo = combos.find(c => c.name === modelStr);
  if (combo && combo.models && combo.models.length > 0) {
    return filterDisabledComboModels(combo.models, combo.disabledModels);
  }
  return null;
}

/**
 * Detect whether a 2xx JSON response contains zero usable content
 * (e.g. empty assistant message with in_progress/incomplete)
 * so combo fallback can continue to the next model.
 */
export function isZeroContentResponse(data) {
  if (!data || typeof data !== "object") return false;

  // OpenAI chat format
  if (Array.isArray(data.choices)) {
    if (data.choices.length === 0) return true;
    const choice = data.choices[0];
    if (!choice) return true;

    const msg = choice.message || choice.delta;
    const content = msg?.content;
    let hasContent = typeof content === "string" ? content.trim().length > 0 : (Array.isArray(content) && content.length > 0);
    const hasToolCalls = (Array.isArray(msg?.tool_calls) && msg.tool_calls.length > 0) || Boolean(msg?.function_call);
    // Both spellings count here — `reasoning_content` (DeepSeek-style) and
    // `reasoning` (OpenRouter/xAI) — because normalizeReasoningOnlyChoice, the
    // step whose result we are unwinding below, promotes from both.
    const reasoningText =
      typeof msg?.reasoning_content === "string" ? msg.reasoning_content
        : typeof msg?.reasoning === "string" ? msg.reasoning
          : "";
    const hasReasoning = reasoningText.trim().length > 0;

    // Issue #96: the non-streaming pipeline promotes a reasoning-only answer into
    // `content` before a combo ever sees it (handleNonStreamingResponse →
    // normalizeReasoningOnlyChoice), so plain `content !== ""` would report every
    // promoted member as healthy and the fallback below could never fire. Undo
    // that promotion for the purpose of this judgement: an answer whose content
    // is nothing but the reasoning echoed back is still reasoning-only.
    if (hasContent && hasReasoning && typeof content === "string" && content.trim() === reasoningText.trim()) {
      hasContent = false;
    }
    // OpenAI audio 方言（acemusic 整曲 base64）：一首只有音频没有歌词文本的歌是
    // 完整可用的回答，绝不能被当成空响应顺延掉。
    const hasAudio = Array.isArray(msg?.audio) && msg.audio.length > 0;

    const finish = choice.finish_reason;
    const isNormalFinish = finish === "stop" || finish === "length" || finish === "tool_calls" || finish === "function_call";

    if (!hasContent && !hasToolCalls && !hasReasoning && !hasAudio && (!isNormalFinish || finish === "in_progress" || finish === "incomplete")) {
      return true;
    }

    // Issue #96: 上游只返回了 reasoning_content，但 content 为空且无任何 tool_calls（Reasoning-only response）。
    // 大多数客户端（如 Hermes Agent 等）将 content 为空判为空回复，导致整轮丢弃并重试失败。
    // 在 combo 存在备用模型时，必须将这种“正文中断/空正文”视为该成员的软失败，自动顺延到下一模型。
    // 带音频的响应不受此条影响——那是完整的音乐回答。
    if (!hasContent && !hasToolCalls && !hasAudio && hasReasoning) {
      return true;
    }
  }

  // Anthropic messages format
  if (Array.isArray(data.content)) {
    const hasContent = data.content.some((c) => (c.type === "text" && c.text?.trim().length > 0) || c.type === "tool_use");
    const stopReason = data.stop_reason;
    if (!hasContent && (!stopReason || stopReason === "in_progress" || stopReason === "incomplete")) {
      return true;
    }
  }

  return false;
}

/**
 * Handle combo chat with fallback
 * @param {Object} options
 * @param {Object} options.body - Request body
 * @param {string[]} options.models - Array of model strings to try
 * @param {Function} options.handleSingleModel - Function to handle single model: (body, modelStr) => Promise<Response>
 * @param {Object} options.log - Logger object
 * @param {string} [options.comboName] - Name of the combo (for round-robin tracking)
 * @param {string} [options.comboStrategy] - Strategy: "fallback" or "round-robin"
 * @param {number|string} [options.comboStickyLimit=0] - Max consecutive requests per combo model
 *   (0/absent = no cap; the idle window governs switching)
 * @param {number|string} [options.comboStickyWindowMinutes] - Idle window minutes for time-window
 *   sticky rotation (default DEFAULT_COMBO_STICKY_WINDOW_MINUTES)
 * @param {boolean} [options.retryOnEmpty=false] - Opt-in (issue #10): when a model answers 2xx with an
 *   empty content-filtered stream, fall through to the next model instead of returning the blank answer
 * @param {number} [options.retryOnEmptyLimit=2] - How many models ONE request may burn on empty answers
 *   before the gate stops engaging (each replay re-bills the full input context)
 * @param {string[]} [options.capabilityFallbacks=[]] - Capacity-adapter pool models that satisfy the
 *   request's required capabilities. They are inserted as last-resort seats BEFORE the first member
 *   that cannot serve the request, so a failing capable member does not degrade the request into a
 *   media-stripped one (issue #215).
 * @returns {Promise<Response>}
 */
export async function handleComboChat({ body, models, handleSingleModel, log, comboName, comboStrategy, comboStickyLimit = 0, comboStickyWindowMinutes, autoSwitch = true, retryOnEmpty = false, retryOnEmptyLimit = DEFAULT_EMPTY_RETRY_LIMIT, routingIdentity, optimizerDeferredModels = [], modelRateLimitPolicy = null, ruleEngine = null, capabilityFallbacks = [], rateHeadroom = null, onTrace = null, resolveComboMembers = null }) {
  const recordTrace = (m, s, a, ms = 0) => {
    if (typeof onTrace === "function") {
      try { onTrace({ m, s, a, ms }); } catch { /* tracing is best-effort */ }
    }
  };
  if (!Array.isArray(models) || models.length === 0) {
    const emptyMsg = comboName
      ? `All models in combo "${comboName}" are disabled or unavailable`
      : "All combo models unavailable";
    log.warn("COMBO", emptyMsg);
    return new Response(
      JSON.stringify({ error: { message: emptyMsg } }),
      { status: 503, headers: { "Content-Type": "application/json", "X-10Router-Combo-Trace": "all-disabled" } },
    );
  }


  // Only chat callers opt in (routingIdentity is undefined for the media paths,
  // null = chat without a reliable identity → session plan never engages).
  const bySession = comboStrategy === SESSION_ROUND_ROBIN && routingIdentity !== undefined;
  const plan = bySession && comboName && routingIdentity ? comboSessions.plan(comboName, routingIdentity, models) : null;
  let rotatedModels = plan?.order
    || getRotatedModels(models, comboName, comboStrategy === SESSION_ROUND_ROBIN ? "round-robin" : comboStrategy, comboStickyLimit, comboStickyWindowMinutes, log);

  // 优化器后置必须在轮换/会话计划选首之后立即生效，避免被默认顺序抢先调用暂停/排除模型。
  rotatedModels = deferOptimizerModels(rotatedModels, optimizerDeferredModels);

  // Auto-switch: float models that satisfy the request's required capabilities to the front.
  const required = detectRequiredCapabilities(body);
  if (autoSwitch) {
    if (required.size > 0) {
      // 优化器已后置的暂停/排除候选不能被能力排序重新提前。
      const deferredModels = new Set(optimizerDeferredModels);
      const reordered = reorderByCapabilities(rotatedModels, required, deferredModels, resolveComboMembers);
      if (reordered[0] !== rotatedModels[0]) {
        log.info("COMBO", `auto-switch for [${[...required].join(",")}] → ${reordered[0]}`);
      }
      rotatedModels = reordered;
    }
  }
  
  // #176 transport breaker: a seat whose upstream has repeatedly given NO answer
  // at all (no HTTP status — TCP hangs or refuses) gets pushed to the BACK of the
  // order instead of being probed first on every request. Deferred, never
  // dropped: if every healthier member also fails, the cooled one still runs as
  // the last resort, so a live-but-flaky channel is never removed from rotation.
  // Runs AFTER capability auto-switch (a member that stays reachable keeps its
  // front seat) and keeps relative order inside each group.
  if (comboName && rotatedModels.length > 1) {
    const healthy = [];
    const cooled = [];
    for (const m of rotatedModels) {
      (isTransportCooling(comboName, m) ? cooled : healthy).push(m);
    }
    if (cooled.length && healthy.length) {
      rotatedModels = [...healthy, ...cooled];
      log.warn("COMBO", `${cooled.length}/${rotatedModels.length} member(s) transport-dead, deferred to the back: ${cooled.map((m) => `${m}(${Math.round(transportCoolingRemainingMs(comboName, m) / 1000)}s)`).join(", ")}`);
    }
  }

  // Capability fallback (issue #215, related boundary): the combo's own
  // capable member can fail (504 / 403 / empty answer). Falling straight onto
  // a member that cannot read the media strips the image and the model answers
  // "I can't see it" — the request asked for the picture. The capacity-adapter
  // pool models are therefore inserted right BEFORE the first member that
  // cannot serve the request: the combo's own capable members keep their
  // seats (the pool never overrides them), and a capable model still gets the
  // request when the combo's member dies. Runs AFTER auto-switch and the
  // transport breaker so both keep their say over the front seats.
  const fallbackSeats = new Set();
  if (Array.isArray(capabilityFallbacks) && capabilityFallbacks.length > 0 && required.size > 0) {
    const hard = [...required].filter((c) => HARD_CAPS.has(c));
    if (hard.length > 0) {
      const canServe = (m) => modelSatisfiesCapabilities(m, hard, resolveComboMembers);
      const extra = capabilityFallbacks.filter((m) => !rotatedModels.includes(m) && canServe(m));
      if (extra.length > 0) {
        const firstIncapable = rotatedModels.findIndex((m) => !canServe(m));
        const at = firstIncapable === -1 ? rotatedModels.length : firstIncapable;
        rotatedModels = [...rotatedModels.slice(0, at), ...extra, ...rotatedModels.slice(at)];
        for (const m of extra) fallbackSeats.add(m);
        log.info("COMBO", `capability fallback for [${hard.join(",")}] → ${extra.join(", ")}`);
      }
    }
  }

  if (plan) plan.advance(rotatedModels[0]);

  let lastError = null;
  let earliestRetryAfter = null;
  let lastStatus = null;
  let emptyRetries = 0; // issue #10: bounded by retryOnEmptyLimit
  // 记录本轮因实时冷却跳过的模型；全部未请求时用于快速失败响应。
  const skippedByRateLimit = [];
  // 记录本轮因本地速率余量不足被跳过的成员，全部本地跳过时返回统一 429。
  const headroomSkipped = [];
  // 记录本轮因半开探测在途被跳过的成员，全部本地跳过时返回统一 429。
  const probeSkipped = [];
  // P1-7: 记录每个失败成员的状态与类别，供全失败时聚合摘要。
  const attemptedFailures = [];
  // 记录一次成员失败，供全失败响应按类别聚合。
  const recordAttemptFailure = (model, status, errorText) => {
    // 统一状态为数字，异常情况保底 0。
    const numericStatus = Number(status) || 0;
    // 追加失败明细与分类。
    attemptedFailures.push({ model, status: numericStatus, errorText, category: classifyAttemptFailure(numericStatus, errorText) });
  };
  // 记录本轮规则命中后需跳过的供应商（cooldown/avoid/exclude/pause 动作）。
  const ruleBlockedProviders = new Set();
  // 前置过滤解释：由 optimizeCandidates 生成并通过策略透传；缺失时所有记录调用都是空操作。
  const traceId = modelRateLimitPolicy?.prefilterTraceId || null;
  // 定序完成后单独打一条 first_try：PREFILTER 里的 effective 只反映 L2 + 限流预测后的顺序，
  // router 直选、cache_miss 的 ordered fallback、auto-switch 与 transport breaker 都会在之后重排。
  // 这条日志与紧接的 `Trying model 1/N` 必然一致，便于把“摘要说先试谁”和“实际先试谁”对齐。
  // 用 COMBO 标签而不是 PREFILTER：保持“每次请求只打一条 PREFILTER 摘要”的既有契约。
  if (traceId) {
    log.info("COMBO", `req=${traceId} first_try=${rotatedModels[0] || ""}`);
    // 把真实第一尝试写回 trace，摘要可区分“L2 首选”和“轮换/能力排序后的实际首选”。
    recordPrefilter(traceId, { firstTry: rotatedModels[0] || null });
  }

  // 处理 HTTP 200 响应中的业务错误正文/流内错误帧：改写尝试状态、走规则引擎冷却并阻断同供应商。
  const handleInlineBusinessError = ({ modelStr, rawStatus, body, errorText }) => {
    // 映射客户端可见状态码。
    const syntheticStatus = inlineErrorSyntheticStatus(errorText);
    // 修正前置过滤摘要里的尝试状态，避免显示“失败（200）”造成误读。
    updateLastAttempt(traceId, { status: syntheticStatus, inlineError: true });
    // 交给规则引擎与自动分类器判定冷却。
    const ruleResult = evaluateRoutingError({
      provider: providerPrefix(modelStr),
      model: modelStr,
      candidates: models,
      status: syntheticStatus,
      headers: null,
      body: body || null,
      rawText: errorText,
      traceId,
      nowMs: Date.now(),
    }, ruleEngine);
    // 读取需要阻断供应商的决策动作集合。
    const blocking = ruleResult?.decision && ["cooldown", "avoid", "exclude", "excludeAll", "pause"].includes(ruleResult.decision.action);
    // 需要阻断时记录供应商，避免本轮继续撞。
    if (blocking) {
      // 模型配置态/传输类的模型级阻断只跳过该模型，不拉黑同供应商其他模型。
      if (blocksWholeProvider(ruleResult.decision)) ruleBlockedProviders.add(normalizeRateLimitProvider(modelStr));
      // 日志标识规则或自动分类类别。
      const ruleLabel = ruleResult.decision.ruleId || (ruleResult.decision.autoClassified ? `auto:${ruleResult.decision.category || "classifier"}` : "unknown");
      log.warn("COMBO", `Model ${modelStr} blocked by rule ${ruleLabel} (${ruleResult.decision.action}, ${Math.round((ruleResult.decision.cooldownMs || 0) / 1000)}s)`);
    } else {
      // 规则引擎未给出冷却决策时，尝试自动分类兜底，避免 200 业务错误无冷却。
      const auto = autoClassifyError({ status: syntheticStatus, errorText, body });
      // 自动分类给出冷却动作时写入供应商级冷却。
      if (auto?.action === "cooldown") {
        // 读取类别冷却配置。
        const config = getDefaultCooldownConfig(auto.category);
        // 计算冷却时长。
        const computed = computeCooldownMs({ category: auto.category, extracted: {}, config, nowMs: Date.now() });
        // 写入供应商级冷却记录。
        recordModelRateLimit(modelStr, {
          enabled: true,
          status: syntheticStatus,
          baseSeconds: config.baseSeconds,
          maxSeconds: config.maxSeconds,
          backoffMultiplier: config.backoffMultiplier,
          errorText,
          scope: "provider",
          // 业务错误类别决定换账号是否有用。
          scopeKind: scopeKindForCategory(auto.category),
          dedupeMs: 5000,
          fallbackMs: computed.cooldownMs,
        });
        // 阻断同供应商后续成员。
        ruleBlockedProviders.add(normalizeRateLimitProvider(modelStr));
      }
    }
    // 输出业务错误告警（截断文案避免刷屏）。
    log.warn("COMBO", `Model ${modelStr} failed: ${String(errorText).slice(0, 240)}`, { status: rawStatus, syntheticStatus });
    // 返回真实状态码供最终响应使用。
    return { status: syntheticStatus };
  };

  // 记录本轮每个上游家族已消耗的首字节超时次数（qoder + qoder-cn 合并计数）。
  const familyFirstByteAttempts = new Map();
  for (let i = 0; i < rotatedModels.length; i++) {
    const modelStr = rotatedModels[i];
    // 家族预算：同一上游家族最多 2 次首字节超时预算，用满后整族跳过，
    // 避免一个请求内 4~5 个同族模型各等 12s（日志 p361kj / p22wcl 实测 48s）。
    const family = upstreamFamily(modelStr);
    if ((familyFirstByteAttempts.get(family) || 0) >= MAX_FAMILY_FIRST_BYTE_ATTEMPTS) {
      recordPrefilter(traceId, { skip: { model: modelStr, reason: `同家族 ${family} 已用满 ${MAX_FAMILY_FIRST_BYTE_ATTEMPTS} 次首字节预算` } });
      log.info("COMBO", `Skip ${modelStr}: family ${family} already spent ${MAX_FAMILY_FIRST_BYTE_ATTEMPTS} first-byte attempts this request`);
      continue;
    }
    // 本轮前面成员的规则冷却/避让已覆盖该供应商时直接跳过，避免重复撞错误。
    if (ruleBlockedProviders.has(normalizeRateLimitProvider(modelStr))) {
      log.info("COMBO", `Skip ${modelStr}: rule engine blocked provider for this request`);
      continue;
    }
    // 并发请求可能在本轮开始后才记录限流，尝试前再次检查当前模型。
    // 只有 filter 为真才跳过候选：未授权组合仍然记录 429，但不得改动执行顺序。
    // 未显式给出 filter 的旧调用方回退到 enabled，保持原有"启用即过滤"的行为。
    if (modelRateLimitPolicy?.filter ?? modelRateLimitPolicy?.enabled) {
      const current = inspectModelRateLimits([modelStr], {
        ...modelRateLimitPolicy,
        exemptAccountWithSibling: true,
      });
      if (!current.available.length && !current.fallbackAllowed) {
        skippedByRateLimit.push(...current.cooling);
        // 解释链路：记录本次因冷却被跳过的成员，让摘要能回答“为什么没请求它”。
        recordPrefilter(traceId, { skip: { model: modelStr, reason: `冷却中，${Math.ceil((current.cooling[0]?.remainingMs || 0) / 1000)}s 后恢复` } });
        log.info("COMBO", `Skip ${modelStr}: rate-limit cooldown, retry in ${Math.ceil(current.cooling[0]?.remainingMs / 1000 || 1)}s`);
        continue;
      }
    }
    // P1-6 半开探测互斥：熔断成员同一时刻只允许一个探活在途，避免并发请求重复踩踏。
    const probeGate = comboName ? await acquireTransportProbe(comboName, modelStr, log) : { proceed: true, release: null };
    // 在途探测已失败时跳过该成员，避免并发请求重复等待同一个死成员。
    if (!probeGate.proceed) {
      // 记录跳过原因，便于摘要解释“为什么没请求它”。
      recordPrefilter(traceId, { skip: { model: modelStr, reason: "在途探测失败，跳过该成员" } });
      // 输出跳过日志。
      log.info("COMBO", `Skip ${modelStr}: in-flight probe failed`);
      // 继续尝试下一个候选成员。
      continue;
    }
    // 速率余量准入：peek 全排除兜底时由宿主设置 rateHeadroomFallback，本次请求跳过拦截。
    const bypassHeadroom = modelRateLimitPolicy?.rateHeadroomFallback === true;
    // 保存本次占用令牌，供 finally 释放并发名额；无限制或未占位时为 null。
    let admission = null;
    // 未兜底且注入了运行时才做准入检查。
    if (!bypassHeadroom && rateHeadroom) {
      // 原子占用，余量不足返回 ok=false。
      admission = rateHeadroom.tryAcquire?.(modelStr) || null;
      // 本地余量不足时跳过该成员，不请求上游、不写冷却、不计尝试。
      if (admission && !admission.ok) {
        // 有明确等待时间时补充恢复秒数。
        const waitText = admission.retryAfterMs ? `，约 ${Math.ceil(admission.retryAfterMs / 1000)}s 后恢复` : "";
        // 记录结构化跳过原因，trace 中可见 rate_headroom_low。
        recordPrefilter(traceId, { skip: { model: modelStr, reason: `速率余量不足（${admission.metric} ${admission.used}/${admission.cap}${waitText}）`, reasonCode: "rate_headroom_low" } });
        // 汇总本地跳过信息，供全部跳过时构造 429。
        headroomSkipped.push({ model: modelStr, retryAfterMs: admission.retryAfterMs || 0, metric: admission.metric || null });
        // 输出跳过日志。
        log.info("COMBO", `Skip ${modelStr}: rate headroom low (${admission.metric} ${admission.used}/${admission.cap})`);
        // 尝试下一个候选。
        continue;
      }
    }
    // 半开探测准入：冷却到期后的供应商只放行一个探测请求，其余并发请求本地跳过。
    const halfOpen = acquireProbe(modelStr);
    // 并发刚写入的新冷却窗口：释放本次余量名额后按冷却跳过处理。
    if (halfOpen.state === "open") {
      // 释放已占用的并发名额，避免泄漏。
      if (admission?.token) rateHeadroom?.release?.(admission.token);
      // 计入冷却跳过，供全部跳过时返回统一 429。
      skippedByRateLimit.push({ provider: halfOpen.provider, models: [modelStr], expiresAt: halfOpen.expiresAt });
      // 记录跳过原因。
      recordPrefilter(traceId, { skip: { model: modelStr, reason: `冷却中，${Math.max(0, Math.ceil((halfOpen.expiresAt - Date.now()) / 1000))}s 后恢复`, reasonCode: "rate_limited" } });
      // 输出跳过日志。
      log.info("COMBO", `Skip ${modelStr}: rate-limit cooldown (concurrent window)`);
      // 尝试下一个候选。
      continue;
    }
    // 半开但已有探测在途：释放本次余量名额并本地跳过，不写冷却、不计尝试。
    if (halfOpen.state === "half_open" && !halfOpen.granted) {
      // 释放已占用的并发名额。
      if (admission?.token) rateHeadroom?.release?.(admission.token);
      // 记录跳过原因，trace 中可见 half_open_busy。
      recordPrefilter(traceId, { skip: { model: modelStr, reason: "半开探测在途，稍后重试", reasonCode: "half_open_busy" } });
      // 汇总半开占用信息，供全部跳过时构造 429。
      probeSkipped.push({ provider: halfOpen.provider, expiresAt: halfOpen.probeLeaseUntil || 0, models: [modelStr] });
      // 输出跳过日志。
      log.info("COMBO", `Skip ${modelStr}: half-open probe already in flight`);
      // 尝试下一个候选。
      continue;
    }
    // 保存本次探测租约凭证，结果返回后在成功/失败分支结算。
    const probeLease = halfOpen.granted ? halfOpen : null;
    const legT0 = Date.now();
    log.info("COMBO", `Trying model ${i + 1}/${rotatedModels.length}: ${modelStr}`);

    // 探测结果默认失败；成员给出真实 HTTP 应答后置为成功，供等待者复用。
    let probeSucceeded = false;
    try {
      const result = await handleSingleModel(body, modelStr, { lastSeat: i === rotatedModels.length - 1, attemptIndex: i });
      // 解释链路：先记录真实尝试，成功/失败的叙事由结束时的结果行汇总。
      recordPrefilter(traceId, { attempt: { model: modelStr, status: result.status } });
      // 半开探测结算：拿到真实非限流应答视为恢复；429 或传输故障视为探测失败重新打开冷却。
      if (probeLease) {
        // 只有 429 与传输故障算探测失败，其余 HTTP 应答说明限流已解除。
        const probeFailed = (!result.ok && result.status === 429) || isTransportFault(result);
        // 按结果结算探测租约。
        if (probeFailed) onProbeFailure(modelStr, { leaseId: probeLease.leaseId, model: modelStr });
        else onProbeSuccess(modelStr, { leaseId: probeLease.leaseId, model: modelStr });
      }
      // 首字节超时按家族累计：达到上限后同族候选不再消耗预算。
      if (result.status === 504) familyFirstByteAttempts.set(family, (familyFirstByteAttempts.get(family) || 0) + 1);

      // #176 transport breaker verdict, BEFORE the zero-content / empty-retry
      // paths below (those also end in a `continue`, and must still record).
      // The symbol is read here because a JSON .clone() of the Response drops it.
      //   - a 2xx seat, or any seat that answered with a real HTTP status, RESETS
      //     the streak (came back → deferred, not removed);
      //   - only a seat that produced NO HTTP answer AT ALL accumulates one.
      if (comboName) {
        if (result.ok || !isTransportFault(result)) {
          recordTransportSuccess(comboName, modelStr);
          // 成员已给出真实应答，探测成功。
          probeSucceeded = true;
        } else {
          const { trips, cooldownMs } = recordTransportFailure(comboName, modelStr);
          if (cooldownMs) {
            log.warn("COMBO", `member ${modelStr} transport-dead (trip ${trips}) → cooling ${Math.round(cooldownMs / 1000)}s (deferred, not dropped)`);
          }
        }
      }

      // Success (2xx) - return response
      if (result.ok) {
        // Success (2xx) - return response unless empty/zero-content on a non-final seat
        const isLastModel = i === rotatedModels.length - 1;
        // 是否存在后续可切换成员。
        const hasFallback = i < rotatedModels.length - 1;
        // 响应内容类型。
        const contentType = result.headers?.get?.("content-type") || "";
        // 是否为流式响应。
        const isStream = contentType.includes("text/event-stream");
        // 最终交付给客户端的响应（门控后可能被重建）。
        let effectiveResult = result;

        // 非流式 JSON：检测 200 业务错误正文与空内容；业务错误在最后一个成员也要识别。
        if (!isStream && contentType.includes("application/json")) {
          try {
            const peekBody = await result.clone().json();
            // 先检测业务错误（例如账号被停用的 200 响应）。
            const inlineError = extractInlineErrorPayload(peekBody);
            // 命中业务错误时走错误路由并切换到下一个模型。
            if (inlineError) {
              const routed = handleInlineBusinessError({ modelStr, rawStatus: result.status, body: peekBody, errorText: inlineError });
              lastError = inlineError;
              lastStatus = routed.status;
              // P1-7: 记录业务错误失败明细。
              recordAttemptFailure(modelStr, routed.status, inlineError);
              recordTrace(modelStr, routed.status, "inline-error", Date.now() - legT0);
              continue;
            }
            // 非最后成员的空内容按原有逻辑切换下一个模型。
            if (!isLastModel && isZeroContentResponse(peekBody)) {
              log.warn("COMBO", `Model ${modelStr} returned HTTP 200 with zero usable content, falling back to next model`);
              lastError = "Zero usable content";
              lastStatus = 200;
              // P1-7: 记录空内容失败明细。
              recordAttemptFailure(modelStr, 200, "Zero usable content");
              recordTrace(modelStr, 200, "zero-content", Date.now() - legT0);
              continue;
            }
          } catch {
            // Ignore JSON parse errors
          }
        }

        // Issue #10: stream head gate. Peek streaming 2xx head for in-band
        // business error frames (a 200 SSE stream can carry an account-disabled
        // message); empty-retry behavior stays behind the retryOnEmpty opt-in.
        const canEmptyRetry = retryOnEmpty && hasFallback && emptyRetries < retryOnEmptyLimit;
        if (isStream && result.body) {
          // 先探测流内业务错误帧（不消费原始流）。
          const streamInlineError = await peekStreamInlineError(result);
          // 命中流内错误帧时按业务错误路由并切换下一个模型。
          if (streamInlineError) {
            const routed = handleInlineBusinessError({ modelStr, rawStatus: result.status, body: null, errorText: streamInlineError });
            lastError = streamInlineError;
            lastStatus = routed.status;
            // P1-7: 记录流内业务错误失败明细。
            recordAttemptFailure(modelStr, routed.status, streamInlineError);
            continue;
          }
          // 原有空回答重试门控（仅 retryOnEmpty 启用且非最后成员时生效）。
          if (canEmptyRetry) {
            const gate = await gateResponse(result);
            if (gate.action === "retry") {
              emptyRetries++;
              lastError = "empty response (content filtered or zero output tokens)";
              // P1-7: 记录流式空回答失败明细。
              recordAttemptFailure(modelStr, 200, lastError);
              const nextModel = rotatedModels[i + 1];
              const sameVendor = providerPrefix(nextModel) === providerPrefix(modelStr);
              log.warn(
                "COMBO",
                `Model ${modelStr} ended with an empty filtered answer, trying next` +
                  (sameVendor ? ` (WARNING: ${nextModel} is the same provider — likely the same filter)` : "") +
                  ` [empty-retry ${emptyRetries}/${retryOnEmptyLimit}]`
              );
              continue;
            }
            if (gate.response) effectiveResult = gate.response;
          }
        } else if (canEmptyRetry && isGateableContent(result)) {
          // 非流式 JSON 启用空回答重试：复用门控检测空内容。
          const gate = await gateResponse(result);
          if (gate.action === "retry") {
            emptyRetries++;
            lastError = "empty response (content filtered or zero output tokens)";
            // P1-7: 记录非流式空回答失败明细。
            recordAttemptFailure(modelStr, 200, lastError);
            recordTrace(modelStr, result.status, "empty-retry", Date.now() - legT0);
            const nextModel = rotatedModels[i + 1];
            const sameVendor = providerPrefix(nextModel) === providerPrefix(modelStr);
            log.warn(
              "COMBO",
              `Model ${modelStr} ended with an empty filtered answer, trying next` +
                (sameVendor ? ` (WARNING: ${nextModel} is the same provider — likely the same filter)` : "") +
                ` [empty-retry ${emptyRetries}/${retryOnEmptyLimit}]`
            );
            continue;
          }
          if (gate.response) effectiveResult = gate.response;
        }

        // 到这里才是真正成功：更新供应商恢复统计与繁忙度，避免把 200 业务错误记成成功。
        if (modelRateLimitPolicy?.enabled) recordModelRateLimitSuccess(modelStr);
        if (retryOnEmpty && hasFallback && emptyRetries >= retryOnEmptyLimit) {
          log.warn("COMBO", `Model ${modelStr}: empty-retry budget (${retryOnEmptyLimit}) exhausted, returning response as-is`);
        }
        if (isStream) log.info("COMBO", `Model ${modelStr} streaming (HTTP ${result.status})`);
        else log.info("COMBO", `Model ${modelStr} succeeded`);
        recordTrace(modelStr, result.status, isStream ? "stream" : "ok", Date.now() - legT0);
        if (plan) onSessionResponse(effectiveResult, commitSessionMember(plan, modelStr, models));
        else if (routingIdentity && effectiveResult !== result) onSessionResponse(effectiveResult, null, result);
        // 通知宿主记录成员成功，用于衰减繁忙度慢变量。
        if (ruleEngine && typeof ruleEngine.onSuccess === "function") ruleEngine.onSuccess(modelStr);
        // 解释链路：正常 2xx 交付，记录最终成员与状态。
        finishTrace(traceId, { outcome: "served", finalModel: modelStr, finalStatus: effectiveResult.status }, log);
        return effectiveResult;
      }

      // Extract error info from response
      let errorText = result.statusText || "";
      let retryAfter = null;
      let errorBody = null;
      try {
        errorBody = await result.clone().json();
        errorText = errorBody?.error?.message || errorBody?.error || errorBody?.message || errorText;
        retryAfter = errorBody?.retryAfter || null;
      } catch {
        // Ignore JSON parse errors
      }

      // Track earliest retryAfter across all combo models
      if (retryAfter && (!earliestRetryAfter || new Date(retryAfter) < new Date(earliestRetryAfter))) {
        earliestRetryAfter = retryAfter;
      }

      // Normalize error text to string (Worker-safe)
      if (typeof errorText !== "string") {
        try { errorText = JSON.stringify(errorText); } catch { errorText = String(errorText); }
      }

      // 供应商级限流冷却的明确信号：429，以及带 operation_in_progress /
      // solo_agent_parallel_limit（991210/991502）这类并发上限信号的 409/502。
      // 普通 5xx、鉴权和请求错误不进入该窗口（账号层也只对明确信号记账）。
      if (result.status === 429 && modelRateLimitPolicy?.enabled) {
        // 由引擎层统一判定作用域：错误文本点名候选模型时只冷却该模型，否则回退供应商级。
        const extractedModel = extractModelFromError(errorText, errorBody, models);
        // 按作用域记录响应头、正文重置时间和跨模型限流间隔，供后续跳过及面板展示。
        const cooled = recordModelRateLimit(modelStr, {
          ...modelRateLimitPolicy,
          status: result.status,
          headers: result.headers,
          body: errorBody,
          errorText,
          // scope/model 由统一判定入口传入，调用点不自行判断。
          scope: extractedModel ? "model" : "provider",
          // 上游 429 是账号级信号：同供应商其他账号可能仍然可用。
          scopeKind: "account",
          model: extractedModel || undefined,
          // 账号层通常已为同一次 429 记过账：短时间内同模型同状态码不再重复计数。
          dedupeMs: 5000,
        });
        // 日志只输出时长和来源，不输出可能含账号信息的上游响应正文。
        if (cooled) log.warn("COMBO", `Model ${modelStr} rate-limited; cooldown ${Math.ceil(cooled.cooldownMs / 1000)}s (${cooled.source}), interval ${cooled.lastIntervalMs == null ? "first" : `${Math.round(cooled.lastIntervalMs / 1000)}s`}`);
      }

      // 规则引擎同步评估错误：命中 cooldown/avoid/exclude/pause 时写供应商级冷却并阻止继续请求同供应商。
      const ruleResult = evaluateRoutingError({
        provider: providerPrefix(modelStr),
        model: modelStr,
        candidates: models,
        status: result.status,
        headers: result.headers,
        body: errorBody,
        rawText: errorText,
        traceId,
        nowMs: Date.now(),
      }, ruleEngine);
      // 判断规则是否要求阻断当前供应商。
      // matched=true 是规则模板命中；auto_classifier 兜底时 matched=false 但 decision.action=cooldown。
      const ruleBlocks = Boolean(ruleResult && ruleResult.decision && ["cooldown", "avoid", "exclude", "excludeAll", "pause"].includes(ruleResult.decision.action));
      // 阻断时记录供应商，供本轮后续候选跳过；模型配置态/传输类的模型级阻断只影响当前模型。
      if (ruleBlocks) {
        if (blocksWholeProvider(ruleResult.decision)) ruleBlockedProviders.add(normalizeRateLimitProvider(modelStr));
        // 自动分类器兜底没有 ruleId，用 auto:<category> 标识以便日志区分于真实规则。
        const ruleLabel = ruleResult.decision.ruleId || (ruleResult.decision.autoClassified ? `auto:${ruleResult.decision.category || "classifier"}` : "unknown");
        log.warn("COMBO", `Model ${modelStr} blocked by rule ${ruleLabel} (${ruleResult.decision.action}, ${Math.round((ruleResult.decision.cooldownMs || 0) / 1000)}s)`);
      }

      // Check if should fallback to next model
      // 能力不匹配（纯文本模型收到图片/PDF 等）：只切换成员，不按 404 走账号级 fallback。
      const capabilityMismatch = isCapabilityMismatchError(result.status, errorText);
      const { shouldFallback, cooldownMs, switchMember } = capabilityMismatch
        ? { shouldFallback: false, cooldownMs: 0, switchMember: true }
        : checkFallbackError(
          result.status,
          errorText,
          0,
          resolveProviderAlias(providerPrefix(modelStr)),
        );

      // shouldFallback:false is the ACCOUNT layer's verdict (no cooldown, don't
      // walk accounts). switchMember carves out volume/context overflow (issue
      // #187): this member cannot hold the request, the next one may — switch
      // without touching account state. 规则引擎显式阻断时同样切换到下一个候选。
      if (!shouldFallback && !switchMember && !ruleBlocks) {
        // A capability-fallback seat is strictly additive: it must never end the
        // round on its own error — the remaining members still get their turn
        // (and the error stays in lastError/lastStatus for the final answer).
        if (fallbackSeats.has(modelStr)) {
          recordTrace(modelStr, result.status, "cap-fallback-skip", Date.now() - legT0);
          lastError = errorText || String(result.status);
          lastStatus = result.status;
          // P1-7: 记录能力兜底成员失败明细。
          recordAttemptFailure(modelStr, result.status, errorText || String(result.status));
          log.warn("COMBO", `Capability fallback ${modelStr} failed (no fallback), trying next`, { status: result.status });
          continue;
        }
        recordTrace(modelStr, result.status, "abort", Date.now() - legT0);
        log.warn("COMBO", `Model ${modelStr} failed (no fallback)`, { status: result.status });
        // 解释链路：账号层判定不切换，原样返回该成员的错误响应。
        finishTrace(traceId, { outcome: "failed_through", finalModel: modelStr, finalStatus: result.status }, log);
        return result;
      }

      // For transient errors (503/502/504), wait for cooldown before falling through
      // so a briefly-overloaded provider gets a chance to recover rather than being
      // skipped immediately (fixes: combo falls through on transient 503)
      if (cooldownMs && cooldownMs > 0 && cooldownMs <= 5000 &&
          (result.status === 503 || result.status === 502 || result.status === 504)) {
        log.info("COMBO", `Model ${modelStr} transient ${result.status}, waiting ${cooldownMs}ms before next`);
        await new Promise(r => setTimeout(r, cooldownMs));
      }

      // Fallback to next model
      recordTrace(modelStr, result.status, switchMember ? "switchMember" : "fallback", Date.now() - legT0);
      lastError = errorText || String(result.status);
      // lastStatus follows lastError so the final response's status and body
      // describe the SAME attempt — reporting the first attempt's 402 with the
      // last attempt's "no active credentials" body told clients it was a quota
      // problem and sent them into slow quota retries (issue #186).
      lastStatus = result.status;
      // P1-7: 记录本次成员失败明细。
      recordAttemptFailure(modelStr, result.status, errorText || String(result.status));
      log.warn("COMBO", `Model ${modelStr} failed, trying next`, { status: result.status });
    } catch (error) {
      // Catch unexpected exceptions to ensure fallback continues
      recordTrace(modelStr, 500, "throw", Date.now() - legT0);
      lastError = error.message || String(error);
      lastStatus = 500;
      // 半开探测请求抛错视为探测失败，重新打开冷却。
      if (probeLease) onProbeFailure(modelStr, { leaseId: probeLease.leaseId, model: modelStr });
      // P1-7: 抛错成员同样计入失败聚合。
      recordAttemptFailure(modelStr, 500, lastError);
      // 解释链路：抛错也记为一次尝试，避免摘要里“尝试次数”与实际不符。
      recordPrefilter(traceId, { attempt: { model: modelStr, status: 0 } });
      log.warn("COMBO", `Model ${modelStr} threw error, trying next`, { error: lastError });
    } finally {
      // 释放本次占用的并发名额；rpm 窗口计数保留表示请求已发出。
      if (admission?.token) rateHeadroom?.release?.(admission.token);
      // 兜底释放本轮探测租约：成功/失败结算后已清空则此调用为空操作。
      if (probeLease) releaseProbeLease(modelStr, { leaseId: probeLease.leaseId });
      // 释放探测锁：探测者上报结果，等待者据此继续尝试或跳过该成员。
      probeGate.release?.(probeSucceeded);
    }
  }

  // 本轮所有成员都在尝试前被冷却跳过，且没有任何上游错误时，直接返回统一的 429。
  if (!lastError && skippedByRateLimit.length) {
    // 解释链路：快速失败没有请求任何上游，摘要里要明确写出来。
    finishTrace(traceId, { outcome: "fast_fail", finalStatus: 429 }, log);
    return buildRateLimitCoolingResponse({
      cooling: skippedByRateLimit,
      earliestExpiresAt: Math.min(...skippedByRateLimit.map((record) => record.expiresAt)),
    });
  }

  // 本轮所有成员都被本地速率余量跳过且没有请求任何上游时，返回统一格式的本地 429。
  if (!lastError && headroomSkipped.length) {
    // 快速失败没有请求任何上游，摘要里明确写出。
    finishTrace(traceId, { outcome: "fast_fail", finalStatus: 429 }, log);
    // 取所有本地跳过成员里最早的恢复等待时间。
    const retryCandidates = headroomSkipped.map((item) => item.retryAfterMs).filter((ms) => ms > 0);
    // 有明确等待时间取最小值，否则给 1 秒兜底。
    const retryAfterMs = retryCandidates.length ? Math.min(...retryCandidates) : 1000;
    // 返回与冷却 429 同结构的响应，客户端解析保持兼容。
    return buildRateHeadroomResponse({
      retryAfterMs,
      metric: headroomSkipped[0]?.metric || null,
      models: headroomSkipped.map((item) => item.model),
    });
  }

  // 本轮所有成员都在半开探测在途期间被跳过：返回统一 429，等待租约释放后重试。
  if (!lastError && !skippedByRateLimit.length && probeSkipped.length) {
    // 快速失败没有请求任何上游，摘要里明确写出。
    finishTrace(traceId, { outcome: "fast_fail", finalStatus: 429 }, log);
    // 取最早租约到期时间作为 Retry-After。
    const leaseCandidates = probeSkipped.map((item) => item.expiresAt).filter((ms) => ms > 0);
    // 没有有效租约时间时给 1 秒兜底。
    const earliestLeaseExpiry = leaseCandidates.length ? Math.min(...leaseCandidates) : Date.now() + 1000;
    // 复用冷却 429 结构，客户端解析保持兼容。
    return buildRateLimitCoolingResponse({
      cooling: probeSkipped,
      earliestExpiresAt: earliestLeaseExpiry,
      now: Date.now(),
    });
  }

  // P1-7: 全失败统一返回 503 + Retry-After + 按错误类别聚合的摘要，
  // 不再让最后一个尝试成员的 4xx/5xx 状态码单独决定客户端看到的响应。
  // 统一状态码为 503（可重试的上游整体不可用）。
  const status = 503;
  // 把最后一次错误交给提示增强，保留既有可操作文案。
  const lastHinted = withRateLimitHint(lastError || "All combo models unavailable");
  // 按类别汇总全部失败成员；没有明细时退回最后一次错误文案。
  const msg = summarizeAttemptFailures(attemptedFailures, lastHinted);

  // 合并本轮跳过成员的冷却截止时间，确保存在冷却候选时客户端不会过早重试。
  const earliestCoolingExpiry = skippedByRateLimit.length
    ? Math.min(...skippedByRateLimit.map((record) => record.expiresAt))
    : null;
  // 将内存冷却时间转换为可解析的时间。
  const coolingRetryAt = earliestCoolingExpiry ? new Date(earliestCoolingExpiry).toISOString() : null;
  // 优先使用上游明确给出的 Retry-After；没有时使用本地冷却的最早恢复时间。
  const finalRetryAfter = earliestRetryAfter || coolingRetryAt;
  // 解析明确恢复时间的毫秒值。
  const retryAtMs = finalRetryAfter ? new Date(finalRetryAfter).getTime() : NaN;
  // 计算 retry-after 秒数；非法或已过期时回退保守默认间隔。
  const retryAfterSeconds = Number.isFinite(retryAtMs) && retryAtMs > Date.now()
    ? Math.max(1, Math.ceil((retryAtMs - Date.now()) / 1000))
    : COMBO_UNAVAILABLE_DEFAULT_RETRY_AFTER_SECONDS;
  // 日志：记录聚合摘要、最后一次尝试状态与重试间隔。
  log.warn("COMBO", `All models failed | ${msg} | lastStatus=${lastStatus || 0} retry-after=${retryAfterSeconds}s`);
  // 解释链路：全部成员失败，记录最终状态码。
  finishTrace(traceId, { outcome: "unavailable", finalStatus: status }, log);
  // 统一错误响应体：携带 combo_unavailable 标记与按类别聚合的摘要。
  return new Response(
    JSON.stringify({
      type: "error",
      error: {
        type: "api_error",
        code: "combo_unavailable",
        message: msg,
      },
    }),
    {
      status,
      headers: {
        "Content-Type": "application/json",
        "retry-after": String(retryAfterSeconds),
      },
    }
  );
}

/**
 * Extract assistant text from a non-stream completion across formats
 * (OpenAI chat, Claude messages, Gemini, OpenAI Responses). Returns "" if none.
 * Panel responses are already translated to the client format by chatCore, so the
 * leaf content→string step reuses the translator's own extractTextContent.
 */
function extractPanelText(json) {
  if (!json || typeof json !== "object") return "";

  // OpenAI chat completion
  const choice = json.choices?.[0];
  if (choice) {
    const msg = choice.message ?? choice.delta ?? {};
    const t = extractTextContent(msg.content);
    if (t.trim()) return t;
    if (typeof choice.text === "string" && choice.text.trim()) return choice.text;
  }

  // Claude messages (text blocks share OpenAI's {type:"text"} shape)
  const claudeText = extractTextContent(json.content);
  if (claudeText.trim()) return claudeText;

  // Gemini (parts carry .text without a type discriminator)
  const parts = json.candidates?.[0]?.content?.parts;
  if (Array.isArray(parts)) {
    const t = parts.map((p) => p?.text || "").join("");
    if (t.trim()) return t;
  }

  // OpenAI Responses API
  if (Array.isArray(json.output)) {
    const t = json.output
      .flatMap((o) => (Array.isArray(o.content) ? o.content.map((c) => c?.text || "") : []))
      .join("");
    if (t.trim()) return t;
  }

  return "";
}

/**
 * Append a synthesized user turn to whichever message array the request format uses.
 * Preserves the original conversation + system prompt so the judge has full context.
 */
function appendUserTurn(body, text) {
  const next = { ...body };
  if (Array.isArray(body.messages)) {
    next.messages = [...body.messages, { role: "user", content: text }];
  } else if (Array.isArray(body.input)) {
    next.input = [...body.input, { role: "user", content: text }];
  } else if (Array.isArray(body.contents)) {
    next.contents = [...body.contents, { role: "user", parts: [{ text }] }];
  } else {
    next.messages = [{ role: "user", content: text }];
  }
  return next;
}

/**
 * Build the judge directive. Per OpenRouter's Fusion design, the judge does NOT
 * merge — it analyzes (consensus / contradictions / partial coverage / unique
 * insights / blind spots) then writes one answer grounded in that analysis.
 * ~3/4 of fusion's quality lift comes from this synthesis step.
 *
 * Sources are anonymized ("Source N") so the judge weighs substance, not the
 * reputation of a model brand.
 */
function buildJudgePrompt(answers) {
  const panel = answers
    .map((a, i) => `[Source ${i + 1}]\n${a.text}`)
    .join("\n\n");

  return [
    `You are the JUDGE in a model-fusion panel. ${answers.length} expert models independently answered the user's most recent request. Their responses are below, anonymized by source.`,
    "",
    "Do NOT mention that multiple models were used, and do NOT refer to the sources. Produce ONE authoritative final answer addressed directly to the user.",
    "",
    "First, internally analyze the panel along these dimensions: consensus (points most sources agree on — treat as higher-confidence), contradictions (where they disagree — resolve with your own judgment), partial coverage, unique insights only one source surfaced, and blind spots every source missed. Then write the best possible final answer grounded in that analysis — more complete and correct than any single response, with no filler.",
    "",
    "=== PANEL RESPONSES ===",
    panel,
    "=== END PANEL RESPONSES ===",
    "",
    "Now write the final answer to the user's original request.",
  ].join("\n");
}

// Fusion tuning. Overridable per-combo via settings.comboStrategies[name].
const FUSION_DEFAULTS = {
  minPanel: 2,             // answers needed before stragglers get a grace window
  stragglerGraceMs: 8000,  // wait this long for laggards once quorum is reached
  panelHardTimeoutMs: 90000, // absolute cap so one hung model can't stall forever
};

// Resolve a Response (or {__error}) within ms; the loser keeps running but is ignored.
function withTimeout(promise, ms) {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve({ __timeout: true }), ms);
    Promise.resolve(promise)
      .then((v) => { clearTimeout(t); resolve(v); })
      .catch((e) => { clearTimeout(t); resolve({ __error: e }); });
  });
}

/**
 * Collect panel responses with quorum-grace: as soon as `minPanel` calls succeed,
 * start a short grace timer for the rest, then proceed with whatever arrived. This
 * caps the straggler penalty (the slowest model otherwise dominates wall time) while
 * still preferring a full panel when everyone is fast. Bounded by a hard timeout.
 * Returns a sparse array aligned to `calls` (undefined = not yet / dropped).
 */
function collectPanel(calls, { minPanel, stragglerGraceMs, panelHardTimeoutMs }) {
  return new Promise((resolve) => {
    const out = new Array(calls.length);
    let settled = 0;
    let ok = 0;
    let finished = false;
    let graceTimer = null;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(hardTimer);
      if (graceTimer) clearTimeout(graceTimer);
      resolve(out);
    };
    const hardTimer = setTimeout(finish, panelHardTimeoutMs);
    calls.forEach((p, i) => {
      Promise.resolve(p)
        .then((v) => { out[i] = v; })
        .catch((e) => { out[i] = { __error: e }; })
        .finally(() => {
          settled++;
          if (out[i] && out[i].ok) ok++;
          if (settled === calls.length) return finish();
          if (ok >= minPanel && !graceTimer) graceTimer = setTimeout(finish, stragglerGraceMs);
        });
    });
  });
}

/**
 * Handle a fusion combo: fan the prompt out to every panel model in parallel,
 * then a judge model synthesizes one final answer from all panel responses.
 *
 * Panel calls are forced non-streaming with tools stripped (the judge needs
 * complete prose to synthesize). The judge call keeps the client's original
 * stream flag + tools, so streaming and downstream tool use still work.
 *
 * Speed: quorum-grace collection caps the straggler penalty. Quality: the judge
 * runs the consensus/contradiction/blind-spot analysis before writing.
 *
 * Degrades gracefully: 0 panel answers -> 503, exactly 1 -> return it directly.
 *
 * @param {Object} options
 * @param {Object} options.body - Request body (client format)
 * @param {string[]} options.models - Panel model strings
 * @param {Function} options.handleSingleModel - (body, modelStr) => Promise<Response>
 * @param {Object} options.log - Logger
 * @param {string} [options.comboName] - Combo name (logging)
 * @param {string} [options.judgeModel] - Judge model; falls back to panel[0]
 * @param {Object} [options.tuning] - Override FUSION_DEFAULTS (minPanel, grace, timeout)
 * @returns {Promise<Response>}
 */
export async function handleFusionChat({ body, models, handleSingleModel, log, comboName, judgeModel, tuning, disabledModels = null, globalDisabledByProvider = null, modelRateLimitPolicy = null, ruleEngine = null }) {
  const activeModels = filterDisabledComboModels(Array.isArray(models) ? models.filter(Boolean) : [], disabledModels, globalDisabledByProvider);
  let panel = activeModels;
  if (panel.length === 0) {
    return new Response(
      JSON.stringify({ error: { message: "Fusion combo has no enabled models" } }),
      { status: 503, headers: { "Content-Type": "application/json", "X-10Router-Combo-Trace": "all-disabled" } }
    );
  }

  // Defer transport-dead panel members when at least one healthier member exists.
  if (comboName && panel.length > 1) {
    const healthy = [];
    const cooled = [];
    for (const m of panel) (isTransportCooling(comboName, m) ? cooled : healthy).push(m);
    if (cooled.length && healthy.length) {
      panel = healthy;
      log.warn("FUSION", `Combo "${comboName}": skipping ${cooled.length} transport-dead panel member(s): ${cooled.join(", ")}`);
    }
  }

  // A single-model fusion has nothing to fuse — just answer directly.
  if (panel.length === 1) {
    return handleSingleModel(body, panel[0]);
  }

  const cfg = { ...FUSION_DEFAULTS, ...(tuning || {}) };
  const minPanel = Math.min(Math.max(2, cfg.minPanel), panel.length);
  let judge = judgeModel && judgeModel.trim() ? judgeModel.trim() : panel[0];
  if (judge && filterDisabledComboModels([judge], disabledModels, globalDisabledByProvider).length === 0) {
    log.warn("FUSION", `Judge model ${judge} is disabled — falling back to ${panel[0]}`);
    judge = panel[0];
  }
  log.info("FUSION", `Combo "${comboName}" | panel=${panel.length} [${panel.join(", ")}] | judge=${judge} | quorum=${minPanel}`);

  // 1. Fan out to the panel in parallel: non-streaming, tools stripped (we want prose).
  const { tools, tool_choice, stream_options, ...rest } = body;
  // Fusion runs panel models non-streaming; drop stream_options too, or providers
  // like DeepSeek reject it with "stream_options should be set along with stream = true".
  // See issue #3024.
  const panelBody = { ...rest, stream: false };

  // Flatten tool turns to prose so panel models keep context without emitting tool_calls.
  if (Array.isArray(panelBody.messages)) {
    panelBody.messages = flattenToolHistory(panelBody.messages);
  } else if (Array.isArray(panelBody.input)) {
    panelBody.input = flattenToolHistory(panelBody.input);
  }

  const t0 = Date.now();
  const calls = panel.map((m) => withTimeout(handleSingleModel(panelBody, m, true), cfg.panelHardTimeoutMs));
  const settled = await collectPanel(calls, { ...cfg, minPanel });
  log.info("FUSION", `fan-out collected in ${Date.now() - t0}ms`);

  // 2. Collect successful answers.
  const answers = [];
  for (let i = 0; i < settled.length; i++) {
    const res = settled[i];
    const model = panel[i];
    if (!res) { log.warn("FUSION", `Panel ${model} dropped (straggler/timeout)`); continue; }
    if (res.__timeout) {
      if (comboName) recordTransportFailure(comboName, model);
      log.warn("FUSION", `Panel ${model} timed out`);
      continue;
    }
    if (res.__error) {
      if (comboName) recordTransportFailure(comboName, model);
      log.warn("FUSION", `Panel ${model} threw`, { error: res.__error?.message || String(res.__error) });
      continue;
    }
    if (comboName) {
      if (res.ok || !isTransportFault(res)) recordTransportSuccess(comboName, model);
      else recordTransportFailure(comboName, model);
    }
    if (!res.ok) {
      // 先解析失败响应体，供 429 作用域判定与规则引擎共用。
      let panelBody = null;
      let panelText = res.statusText || "";
      try {
        panelBody = await res.clone().json();
        panelText = panelBody?.error?.message || panelBody?.error || panelBody?.message || panelText;
      } catch {
        // 解析失败时保留状态文本。
      }
      // 并发面板的 429 同样写入冷却；错误文本点名候选模型时只冷却该模型。
      if (res.status === 429 && modelRateLimitPolicy?.enabled) {
        // 由统一入口在候选面板内反查被点名的模型。
        const extractedModel = extractModelFromError(
          typeof panelText === "string" ? panelText : String(panelText || ""),
          panelBody,
          panel
        );
        // 按判定作用域写入冷却记录。
        recordModelRateLimit(model, {
          ...modelRateLimitPolicy,
          status: 429,
          headers: res.headers,
          body: panelBody,
          errorText: typeof panelText === "string" ? panelText : String(panelText || ""),
          scope: extractedModel ? "model" : "provider",
          // 并发面板的 429 同样按账号级信号处理。
          scopeKind: "account",
          model: extractedModel || undefined,
        });
      }
      // 面板失败同样交给规则引擎归一化/匹配，命中规则时写冷却并记录日志。
      evaluateRoutingError({
        provider: providerPrefix(model),
        model,
        candidates: panel,
        status: res.status,
        headers: res.headers,
        body: panelBody,
        rawText: typeof panelText === "string" ? panelText : String(panelText || ""),
        traceId: modelRateLimitPolicy?.prefilterTraceId || null,
        nowMs: Date.now(),
      }, ruleEngine);
      log.warn("FUSION", `Panel ${model} failed`, { status: res.status });
      continue;
    }
    if (res.ok && modelRateLimitPolicy?.enabled) {
      recordModelRateLimitSuccess(model);
    }
    try {
      const json = await res.clone().json();
      const text = extractPanelText(json);
      if (text) {
        answers.push({ model, text });
        log.info("FUSION", `Panel ${model} ok (${text.length} chars)`);
      } else {
        log.warn("FUSION", `Panel ${model} returned empty content`);
      }
    } catch (e) {
      log.warn("FUSION", `Panel ${model} unparseable`, { error: e.message || String(e) });
    }
  }

  // 3. Degrade gracefully when the panel is too thin to fuse.
  if (answers.length === 0) {
    log.warn("FUSION", "All panel models failed");
    return new Response(
      JSON.stringify({ error: { message: "All fusion panel models failed" } }),
      { status: 503, headers: { "Content-Type": "application/json" } }
    );
  }
  if (answers.length === 1) {
    log.info("FUSION", `Only ${answers[0].model} succeeded — answering directly (no fusion)`);
    return handleSingleModel(body, answers[0].model);
  }

  // 4. Judge analyzes + writes one final answer (streams to client if requested).
  // Degrade gracefully to the first successful panel answer if the judge fails.
  const judgeBody = appendUserTurn(body, buildJudgePrompt(answers));
  log.info("FUSION", `Judging ${answers.length} answers with ${judge}`);
  const judgeRes = await handleSingleModel(judgeBody, judge);
  if (judgeRes && !judgeRes.ok) {
    log.warn("FUSION", `Judge ${judge} failed (${judgeRes.status}) — falling back to direct answer from ${answers[0].model}`);
    return handleSingleModel(body, answers[0].model);
  }
  return judgeRes;
}
