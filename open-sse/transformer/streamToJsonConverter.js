/**
 * Stream-to-JSON Converter
 * Converts Responses API SSE stream to single JSON response
 * Used when client requests non-streaming but provider forces streaming (e.g., Codex)
 */

import { readWithIdleTimeout, ResponsesJsonIdleTimeoutError } from "../utils/idleRead.js";

/**
 * Process a single SSE message and update state accordingly.
 */
function processSSEMessage(msg, state) {
  if (!msg.trim()) return;

  const eventMatch = msg.match(/^event:\s*(.+)$/m);
  const dataMatch = msg.match(/^data:\s*(.+)$/m);
  const dataStr = dataMatch ? dataMatch[1].trim() : "";
  if (!dataStr || dataStr === "[DONE]") return;

  let parsed;
  try { parsed = JSON.parse(dataStr); }
  catch { return; }

  // Proxies sometimes strip `event:` lines; the payload's own `type` field
  // carries the same name on every Responses event, so fall back to it.
  const eventType = (eventMatch ? eventMatch[1].trim() : "")
    || (typeof parsed?.type === "string" ? parsed.type : "");
  if (!eventType) return;

  if (eventType === "response.created") {
    state.responseId = parsed.response?.id || state.responseId;
    state.created = parsed.response?.created_at || state.created;
  } else if (eventType === "response.output_item.done") {
    state.items.set(parsed.output_index ?? 0, parsed.item);
  } else if (eventType === "response.completed" || eventType === "response.done") {
    state.status = "completed";
    if (parsed.response?.usage) {
      state.usage.input_tokens = parsed.response.usage.input_tokens || 0;
      state.usage.output_tokens = parsed.response.usage.output_tokens || 0;
      state.usage.total_tokens = parsed.response.usage.total_tokens || 0;
    }
  } else if (eventType === "response.failed") {
    state.status = "failed";
    // #192: surface WHY it failed — the error object rides under response.error.
    if (parsed.response?.error) state.error = parsed.response.error;
  }
}

const EMPTY_RESPONSE = { input_tokens: 0, output_tokens: 0, total_tokens: 0 };

/**
 * Convert Responses API SSE stream to single JSON response
 * @param {ReadableStream} stream - SSE stream from provider
 * @returns {Promise<Object>} Final JSON response in Responses API format
 */
export async function convertResponsesStreamToJson(stream) {
  if (!stream || typeof stream.getReader !== "function") {
    return { id: `resp_${Date.now()}`, object: "response", created_at: Math.floor(Date.now() / 1000), status: "failed", output: [], usage: { ...EMPTY_RESPONSE } };
  }

  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  const state = {
    responseId: "",
    created: Math.floor(Date.now() / 1000),
    status: "in_progress",
    usage: { ...EMPTY_RESPONSE },
    items: new Map()
  };

  try {
    while (true) {
      // Idle deadline per chunk: a stalled upstream must surface as a routable
      // timeout (504), not hang the non-streaming client forever. Kept sending
      // streams (reasoning, long generations) are never interrupted — each
      // chunk restarts the window.
      const { done, value } = await readWithIdleTimeout(reader);
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const messages = buffer.split("\n\n");
      buffer = messages.pop() || "";

      for (const msg of messages) {
        processSSEMessage(msg, state);
      }
    }

    // Flush remaining buffer (last event may not end with \n\n)
    if (buffer.trim()) {
      processSSEMessage(buffer, state);
    }
  } catch (e) {
    if (e instanceof ResponsesJsonIdleTimeoutError) {
      // Surface the stall as a failed response carrying the error, so the
      // handler's failed/error branch returns a routable 504 (combo falls back)
      // instead of an unhandled rejection.
      state.status = "failed";
      state.error = { name: "ResponsesJsonIdleTimeoutError", message: e.message, code: 504 };
    } else {
      throw e;
    }
  } finally {
    reader.releaseLock();
  }

  // Build output array from accumulated items (ordered by index)
  const output = [];
  const maxIndex = state.items.size > 0 ? Math.max(...state.items.keys()) : -1;
  for (let i = 0; i <= maxIndex; i++) {
    output.push(state.items.get(i) || { type: "message", content: [], role: "assistant" });
  }

  return {
    id: state.responseId || `resp_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    object: "response",
    created_at: state.created,
    status: state.status || "completed",
    output,
    usage: state.usage,
    ...(state.error ? { error: state.error } : {}),
  };
}

/**
 * Detect the Responses-API SSE dialect from raw frames (#192). An
 * apiType=responses node may answer a non-streaming chat request with
 * Responses SSE — the chat-shaped aggregator must not swallow it silently.
 */
export function looksLikeResponsesSSE(rawSSE) {
  for (const line of String(rawSSE || "").split(/\r?\n/)) {
    if (/^event:\s*response\./.test(line)) return true;
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;
    if (/^\{"type"\s*:\s*"response\./.test(payload)) return true;
  }
  return false;
}

/**
 * Aggregate Responses SSE into the equivalent single `response` JSON object.
 * Thin wrapper over convertResponsesStreamToJson for raw-text callers (the
 * non-streaming handler has already consumed the body as text).
 */
export async function convertResponsesSSETextToJson(rawSSE) {
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(String(rawSSE || "")));
      controller.close();
    },
  });
  return convertResponsesStreamToJson(stream);
}
