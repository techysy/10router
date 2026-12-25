/**
 * Shared combo (model combo) handling with fallback support
 */

import { checkFallbackError, formatRetryAfter, withRateLimitHint } from "./accountFallback.js";
import { gateResponse } from "./sensitiveRetry.js";
import { unavailableResponse, isTransportFault } from "../utils/error.js";
import { isTransportCooling, recordTransportFailure, recordTransportSuccess, transportCoolingRemainingMs, resetComboBreaker, resetAllBreakers } from "./comboTransportBreaker.js";
import { getCapabilitiesForModel } from "../providers/capabilities.js";
import { extractTextContent } from "../translator/formats/gemini.js";
import { SESSION_ROUND_ROBIN } from "../config/routingStrategies.js";
import { comboSessions } from "./sessionAffinity.js";
import { onSessionResponse } from "./sessionResponse.js";
import { modelSatisfiesCapabilities } from "./capacityAdapter.js";
import { resolveProviderAlias } from "./model.js";
import { CLAUDE_BLOCK, RESPONSES_ITEM } from "../translator/schema/blocks.js";

// Hard capabilities = input modalities; missing one drops request data (e.g. image
// stripped). Must be prioritized. Soft (e.g. search) only degrades a feature.
const HARD_CAPS = new Set(["vision", "pdf", "audioInput", "videoInput"]);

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

// Reorder combo models by capability fit. Stable; never drops a model (fallback intact).
// Tier 0: satisfies all hard + all soft. Tier 1: all hard only. Tier 2: rest.
export function reorderByCapabilities(models, required) {
  if (!required || required.size === 0 || !Array.isArray(models) || models.length <= 1) return models;
  const hard = [...required].filter((c) => HARD_CAPS.has(c));
  const soft = [...required].filter((c) => !HARD_CAPS.has(c));

  const tierOf = (m) => {
    const slash = typeof m === "string" ? m.indexOf("/") : -1;
    const provider = slash > 0 ? m.slice(0, slash) : "";
    const model = slash > 0 ? m.slice(slash + 1) : m;
    const caps = getCapabilitiesForModel(provider, model);
    if (!hard.every((c) => caps[c] === true)) return 2;
    return soft.every((c) => caps[c] === true) ? 0 : 1;
  };

  // Stable sort by tier (Array.prototype.sort is stable in modern engines).
  return models
    .map((m, i) => ({ m, i, t: tierOf(m) }))
    .sort((a, b) => a.t - b.t || a.i - b.i)
    .map((x) => x.m);
}

/**
 * Track rotation state per combo (for round-robin strategy)
 * @type {Map<string, { index: number, consecutiveUseCount: number, lastUsedAt: number }>}
 */
const comboRotationState = new Map();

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
export function getRotatedModels(models, comboName, strategy, stickyLimit = 0, stickyWindowMinutes = DEFAULT_COMBO_STICKY_WINDOW_MINUTES) {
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
  if (windowExpired) {
    currentIndex = (currentIndex + 1) % models.length;
    consecutiveUseCount = 0;
  }

  // Per-request count cap (secondary, opt-in): after a member has served its
  // full burst allowance, the NEXT request starts the next member even inside
  // the window (pre-window switching semantics). Infinity by default.
  if (consecutiveUseCount + 1 > normalizedStickyLimit) {
    currentIndex = (currentIndex + 1) % models.length;
    consecutiveUseCount = 0;
  }

  comboRotationState.set(rotationKey, {
    index: currentIndex,
    consecutiveUseCount: consecutiveUseCount + 1,
    lastUsedAt: now,
  });

  return rotateModelsFromIndex(models, currentIndex);
}

/**
 * Reset in-memory rotation state when combo/settings change
 * @param {string} [comboName] - Combo name to reset; omit to clear all
 */
export function resetComboRotation(comboName) {
  if (comboName) comboRotationState.delete(comboName);
  else comboRotationState.clear();
  comboSessions.reset(comboName);
  // #176: the transport breaker is the same kind of in-memory scheduling state,
  // and the caller is always a config save (combo PUT/DELETE) or a global
  // settings PATCH. Editing a combo must not leave it parked behind a cooldown
  // earned by the OLD topology. Kept here rather than at the call sites so a
  // future caller cannot invalidate one and forget the other.
  if (comboName) resetComboBreaker(comboName);
  else resetAllBreakers();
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
export async function handleComboChat({ body, models, handleSingleModel, log, comboName, comboStrategy, comboStickyLimit = 0, comboStickyWindowMinutes, autoSwitch = true, retryOnEmpty = false, retryOnEmptyLimit = DEFAULT_EMPTY_RETRY_LIMIT, routingIdentity, capabilityFallbacks = [], onTrace = null }) {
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
    || getRotatedModels(models, comboName, comboStrategy === SESSION_ROUND_ROBIN ? "round-robin" : comboStrategy, comboStickyLimit, comboStickyWindowMinutes);

  // Auto-switch: float models that satisfy the request's required capabilities to the front.
  const required = detectRequiredCapabilities(body);
  if (autoSwitch) {
    if (required.size > 0) {
      const reordered = reorderByCapabilities(rotatedModels, required);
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
      const canServe = (m) => modelSatisfiesCapabilities(m, hard);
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

  for (let i = 0; i < rotatedModels.length; i++) {
    const modelStr = rotatedModels[i];
    const legT0 = Date.now();
    log.info("COMBO", `Trying model ${i + 1}/${rotatedModels.length}: ${modelStr}`);

    try {
      const result = await handleSingleModel(body, modelStr, { lastSeat: i === rotatedModels.length - 1 });

      // #176 transport breaker verdict, BEFORE the zero-content / empty-retry
      // paths below (those also end in a `continue`, and must still record).
      // The symbol is read here because a JSON .clone() of the Response drops it.
      //   - a 2xx seat, or any seat that answered with a real HTTP status, RESETS
      //     the streak (came back → deferred, not removed);
      //   - only a seat that produced NO HTTP answer AT ALL accumulates one.
      if (comboName) {
        if (result.ok || !isTransportFault(result)) {
          recordTransportSuccess(comboName, modelStr);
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
        if (!isLastModel) {
          const contentType = result.headers?.get?.("content-type") || "";
          if (contentType.includes("application/json")) {
            try {
              const peekBody = await result.clone().json();
              if (isZeroContentResponse(peekBody)) {
                log.warn("COMBO", `Model ${modelStr} returned HTTP 200 with zero usable content, falling back to next model`);
                recordTrace(modelStr, 200, "zero-content", Date.now() - legT0);
                lastError = "Zero usable content";
                lastStatus = 200;
                continue;
              }
            } catch {
              // Ignore JSON parse errors
            }
          }
        }

        // Issue #10: some providers signal a content-safety kill with a *successful*
        // stream that ends with zero output tokens — `result.ok` alone would hand the
        // client a blank answer. When the combo opted in AND a fallback model remains,
        // peek at the stream head: "terminal with no valuable content" falls through
        // to the next model. The abandoned attempt is consumed to its terminal, so
        // its usage still gets logged; the gate replays buffered bytes losslessly on
        // commit. Never engages on the last model — an empty answer beats a synthetic
        // 5xx for clients that tolerate empty completions.
        const hasFallback = i < rotatedModels.length - 1;
        // result.ok on a streaming Response only means the stream STARTED (HTTP
        // 2xx head). A mid-stream upstream failure still arrives as 200, so
        // claiming "succeeded" here books failures as successes. Only a complete
        // non-streaming body is a success at this point; streaming legs report
        // their real outcome from onStreamComplete (streamingHandler).
        const isStream = (result.headers?.get?.("content-type") || "").includes("text/event-stream");
        if (retryOnEmpty && hasFallback && emptyRetries < retryOnEmptyLimit && isGateableContent(result)) {
          const gate = await gateResponse(result);
          if (gate.action === "retry") {
            emptyRetries++;
            lastError = "empty response (content filtered or zero output tokens)";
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
          if (isStream) log.info("COMBO", `Model ${modelStr} streaming (HTTP ${result.status})`);
          else log.info("COMBO", `Model ${modelStr} succeeded`);
          recordTrace(modelStr, result.status, isStream ? "stream" : "ok", Date.now() - legT0);
          if (plan) onSessionResponse(gate.response, commitSessionMember(plan, modelStr, models), result);
          else if (routingIdentity && gate.response !== result) onSessionResponse(gate.response, null, result);
          return gate.response;
        }
        if (retryOnEmpty && hasFallback && emptyRetries >= retryOnEmptyLimit) {
          log.warn("COMBO", `Model ${modelStr}: empty-retry budget (${retryOnEmptyLimit}) exhausted, returning response as-is`);
        }
        if (isStream) log.info("COMBO", `Model ${modelStr} streaming (HTTP ${result.status})`);
        else log.info("COMBO", `Model ${modelStr} succeeded`);
        recordTrace(modelStr, result.status, isStream ? "stream" : "ok", Date.now() - legT0);
        if (plan) onSessionResponse(result, commitSessionMember(plan, modelStr, models));
        return result;
      }

      // Extract error info from response
      let errorText = result.statusText || "";
      let retryAfter = null;
      try {
        const errorBody = await result.clone().json();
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

      // Check if should fallback to next model.
      // Resolve alias → canonical provider id so rule.provider entries in
      // ERROR_RULES (e.g. "codebuddy-intl", "xiaohuanxiong", "codex") match
      // aliases stored in combos ("cbai/...", "xhx/...", "cx/...").
      const { shouldFallback, cooldownMs, switchMember } = checkFallbackError(
        result.status,
        errorText,
        0,
        resolveProviderAlias(providerPrefix(modelStr)),
      );

      // shouldFallback:false is the ACCOUNT layer's verdict (no cooldown, don't
      // walk accounts). switchMember carves out volume/context overflow (issue
      // #187): this member cannot hold the request, the next one may — switch
      // without touching account state.
      if (!shouldFallback && !switchMember) {
        // A capability-fallback seat is strictly additive: it must never end the
        // round on its own error — the remaining members still get their turn
        // (and the error stays in lastError/lastStatus for the final answer).
        if (fallbackSeats.has(modelStr)) {
          recordTrace(modelStr, result.status, "cap-fallback-skip", Date.now() - legT0);
          lastError = errorText || String(result.status);
          lastStatus = result.status;
          log.warn("COMBO", `Capability fallback ${modelStr} failed (no fallback), trying next`, { status: result.status });
          continue;
        }
        recordTrace(modelStr, result.status, "abort", Date.now() - legT0);
        log.warn("COMBO", `Model ${modelStr} failed (no fallback)`, { status: result.status });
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
      log.warn("COMBO", `Model ${modelStr} failed, trying next`, { status: result.status });
    } catch (error) {
      // Catch unexpected exceptions to ensure fallback continues
      recordTrace(modelStr, 500, "throw", Date.now() - legT0);
      lastError = error.message || String(error);
      lastStatus = 500;
      log.warn("COMBO", `Model ${modelStr} threw error, trying next`, { error: lastError });
    }
  }

  // All models failed
  // Use 503 (Service Unavailable) rather than 406 (Not Acceptable) — 406 implies
  // the request itself is invalid, but here the providers are simply unavailable
  // or have no active credentials. 503 is more accurate and retryable by clients.
  // "no credentials" cannot be matched as a bare substring: the gateway's actual
  // body is "No active credentials for provider: <id>" — "active" sits between
  // the two words, so the old includes() never fired (issue #186).
  const allDisabled = lastError && /no\s+(?:active\s+)?credentials/i.test(lastError);
  const status = allDisabled ? 503 : (lastStatus || 503);
  // When the last failure was an upstream rate limit, translate the raw 429
  // blob into an actionable sentence (non-429 passes through untouched); the
  // retry timing below is appended by unavailableResponse as before.
  const msg = withRateLimitHint(lastError || "All combo models unavailable");

  if (earliestRetryAfter) {
    const retryHuman = formatRetryAfter(earliestRetryAfter);
    log.warn("COMBO", `All models failed | ${msg} (${retryHuman})`);
    return unavailableResponse(status, msg, earliestRetryAfter, retryHuman);
  }

  log.warn("COMBO", `All models failed | ${msg}`);
  return new Response(
    JSON.stringify({ error: { message: msg } }),
    { status, headers: { "Content-Type": "application/json" } }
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
export async function handleFusionChat({ body, models, handleSingleModel, log, comboName, judgeModel, tuning, disabledModels = null, globalDisabledByProvider = null }) {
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
    if (!res.ok) { log.warn("FUSION", `Panel ${model} failed`, { status: res.status }); continue; }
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
