// Direct single-model pre-commit gate (issue #181).
//
// Combo seats already get a head-of-line gate with member fallback
// (sensitiveRetry.js / combo.js retryOnEmpty). A DIRECT request has no member
// to switch to: when the upstream opens HTTP 200 and then dies before the
// first valuable content — silent content filter, upstream stall, abrupt
// close — the client sat on an idle stream until its own watchdog fired, and
// the details row read "success" with 0 in / 0 out.
//
// This module gives the direct path the same protection with a same-model
// retry instead of a member switch:
//   - buffer the stream head; commit on the first valuable content and replay
//     the buffered bytes losslessly (the client cannot tell a gate ran);
//   - empty terminal before any content → discard the attempt, retry;
//   - no valuable content within the pre-commit deadline (upstream stalled) →
//     cancel the attempt and retry;
//   - a client disconnect never triggers a retry (nothing has been committed,
//     but re-posting to a dead client only bills input twice).
//
// The scanner and empty/valuable classification are reused from
// sensitiveRetry.js UNCHANGED — combo's gate behavior must not drift. This
// module adds only what the direct path needs on top: the deadline race, the
// client-abort check, and usage capture from the frames it consumes.
//
// Binary/protobuf upstreams (kiro EventStream, cursor, commandcode NDJSON)
// never round-trip through an SSE scanner — non-SSE, non-JSON content types
// pass through untouched.

import { createStreamScanner, inspectNonStream } from "../../services/sensitiveRetry.js";

// Pull a usage object out of one parsed SSE frame (or a non-stream JSON body)
// across the formats the scanner understands. Fields merge by max() across
// frames: Claude splits input (message_start) and output (message_delta) over
// two frames; OpenAI chat / Responses send one terminal usage frame.
function pickUsage(parsed) {
  if (!parsed || typeof parsed !== "object") return null;
  const u = parsed.usage || parsed.response?.usage || parsed.message?.usage;
  const num = (v) => (Number.isFinite(v) && v >= 0 ? v : null);
  let prompt = u && typeof u === "object" ? num(u.prompt_tokens ?? u.input_tokens) : null;
  let completion = u && typeof u === "object" ? num(u.completion_tokens ?? u.output_tokens) : null;
  // Gemini/Antigravity SSE frames carry usageMetadata inside the `response`
  // envelope with camelCase keys; the abandoned-attempt row must still book
  // the billed tokens even though the classifier skips the envelope.
  const meta = parsed.response?.usageMetadata || parsed.usageMetadata;
  if (meta && typeof meta === "object") {
    const geminiPrompt = num(meta.promptTokenCount);
    const geminiCompletion = num(meta.candidatesTokenCount);
    if (prompt == null && geminiPrompt != null) prompt = geminiPrompt;
    if (completion == null && geminiCompletion != null) completion = geminiCompletion;
  }
  if (prompt == null && completion == null) return null;
  return {
    ...(prompt != null ? { prompt_tokens: prompt } : {}),
    ...(completion != null ? { completion_tokens: completion } : {}),
  };
}

function mergeUsage(a, b) {
  if (!b) return a;
  if (!a) return { ...b };
  return {
    prompt_tokens: Math.max(a.prompt_tokens || 0, b.prompt_tokens || 0),
    completion_tokens: Math.max(a.completion_tokens || 0, b.completion_tokens || 0),
  };
}

// Scan raw SSE byte chunks for usage frames only (separate from the
// sensitiveRetry scanner, which must stay behavior-frozen for combo).
function createUsageScanner() {
  const dec = new TextDecoder();
  let buf = "";
  let usage = null;
  return {
    push(bytes) {
      buf += dec.decode(bytes, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop() || "";
      for (const line of lines) {
        const t = line.trim();
        if (!t.startsWith("data:") || !t.includes("{")) continue;
        try {
          usage = mergeUsage(usage, pickUsage(JSON.parse(t.slice(5).trim())));
        } catch { /* partial or non-JSON frame — ignore */ }
      }
    },
    get usage() {
      return usage;
    },
  };
}

function replayResponse(response, reader, headChunks) {
  const body = new ReadableStream({
    async start(controller) {
      for (const c of headChunks) controller.enqueue(c);
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          if (value) controller.enqueue(value);
        }
      } catch (e) {
        controller.error(e);
        return;
      }
      controller.close();
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason);
      } catch {
        /* ignore */
      }
    },
  });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

/**
 * Gate one 2xx upstream response before anything is committed to the client.
 * Returns:
 *   { action: "commit", response }  — valuable content seen (or nothing
 *                                     gateable); response replays the buffered
 *                                     head then the live remainder.
 *   { action: "retry", reason, usage? } — the attempt produced no valuable
 *                                     content (empty terminal / pre-commit
 *                                     stall / upstream error mid-head); the
 *                                     body has been consumed or cancelled.
 *   { action: "abort" }             — the CLIENT disconnected; never retry.
 * @param {Response} response - the upstream response to gate
 * @param {{ deadlineMs: number, signal?: AbortSignal }} opts
 */
export async function gateDirectResponseHead(response, { deadlineMs, signal } = {}) {
  const ct = (response.headers.get("content-type") || "").toLowerCase();
  const isSSE = ct.includes("text/event-stream");
  const isJson = ct.includes("json");
  // Gate ONLY SSE and JSON. Anything else (kiro EventStream, cursor protobuf,
  // commandcode NDJSON — note "vnd.amazon.eventstream" CONTAINS the substring
  // "stream") must pass through untouched: the scanner would read it as garbage
  // and the deadline would kill every healthy binary stream.
  if (!response.body || (!isSSE && !isJson)) {
    return { action: "commit", response };
  }

  // True non-streaming JSON: bounded body, decide directly.
  if (!isSSE) {
    const text = await response.text().catch(() => null);
    let json = null;
    try {
      json = text == null ? null : JSON.parse(text);
    } catch {
      /* unparseable body — commit it as-is */
    }
    if (json) {
      const { retryable } = inspectNonStream(json);
      if (retryable) {
        return { action: "retry", reason: "empty-terminal", usage: pickUsage(json) ?? undefined };
      }
    }
    return {
      action: "commit",
      response: new Response(text ?? "", { status: response.status, statusText: response.statusText, headers: response.headers }),
    };
  }

  // SSE head-of-line scan with a pre-commit deadline. The deadline race is the
  // piece sensitiveRetry.gateResponse does NOT have: it blocks on read() until
  // terminal, which is exactly the stall this gate must catch.
  const reader = response.body.getReader();
  const scanner = createStreamScanner();
  const usageScanner = createUsageScanner();
  const deadlineAt = Date.now() + Math.max(deadlineMs || 0, 1000);

  while (true) {
    if (signal?.aborted) {
      try { await reader.cancel(signal.reason || "client gone"); } catch { /* ignore */ }
      return { action: "abort" };
    }
    const remaining = deadlineAt - Date.now();
    let read;
    if (remaining <= 0) {
      try { await reader.cancel("direct-stream-gate deadline"); } catch { /* ignore */ }
      return { action: "retry", reason: "deadline", usage: usageScanner.usage ?? undefined };
    }
    read = await Promise.race([
      reader.read().then((r) => ({ r })).catch((err) => ({ err })),
      new Promise((resolve) => setTimeout(() => resolve(null), remaining)),
    ]);
    if (read === null) {
      // Deadline fired while still buffered: upstream opened, sent no valuable
      // content, and went quiet. Cancel — no terminal flush to wait for.
      try { await reader.cancel("direct-stream-gate deadline"); } catch { /* ignore */ }
      return { action: "retry", reason: "deadline", usage: usageScanner.usage ?? undefined };
    }
    if (read.err) {
      // The body reader errored mid-head (upstream reset / client abort).
      if (signal?.aborted) return { action: "abort" };
      return { action: "retry", reason: "upstream-error", usage: usageScanner.usage ?? undefined };
    }
    const { value, done } = read.r;
    if (value) {
      usageScanner.push(value);
      const r = scanner.push(value);
      if (r.kind === "commit") {
        return { action: "commit", response: replayResponse(response, reader, scanner.bufferedBytes) };
      }
      if (r.kind === "retry") {
        // Empty terminal. Drain the remaining usage/[DONE] frames so the
        // upstream's own accounting completes, then report retry (same
        // reasoning as sensitiveRetry.gateResponse — never reader.cancel() a
        // terminal-reaching attempt, it kills the metering flush).
        try {
          while (true) {
            const { done: d } = await reader.read();
            if (d) break;
          }
        } catch { /* upstream errored while draining — nothing left to meter */ }
        return { action: "retry", reason: "empty-terminal", usage: usageScanner.usage ?? undefined };
      }
      continue;
    }
    if (done) {
      const r = scanner.finish();
      if (r.kind === "commit") {
        return { action: "commit", response: replayResponse(response, reader, scanner.bufferedBytes) };
      }
      return { action: "retry", reason: "empty-terminal", usage: usageScanner.usage ?? undefined };
    }
  }
}

/**
 * Run the gate across the configured attempt budget, re-dispatching the same
 * model on the same connection between attempts. `execute()` must produce a
 * fresh executor result ({ response, url, headers, transformedBody });
 * `onAbandoned(attempt, info)` receives every discarded attempt so the caller
 * can book an honest error row — a retried attempt must never land in the
 * details as a green 0-token success.
 */
export async function runDirectPreCommitGate({
  firstResponse,
  attempts,
  deadlineMs,
  signal,
  execute,
  onAbandoned,
  onRetryLog,
}) {
  let response = firstResponse;
  let lastInfo = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (attempt > 1) {
      try {
        const result = await execute();
        response = result.response;
        try {
          onRetryLog?.(attempt);
        } catch {
          /* bookkeeping must never break delivery */
        }
      } catch (error) {
        if (error?.name === "AbortError" || signal?.aborted) return { action: "abort" };
        // The retry dispatch itself failed (transport-level). Attempt 1's body
        // is already consumed — nothing to fall back on.
        return { action: "fail", reason: `retry dispatch failed: ${error?.message || error}`, lastInfo };
      }
    }
    const gate = await gateDirectResponseHead(response, { deadlineMs, signal });
    if (gate.action === "commit") return gate;
    if (gate.action === "abort") return gate;
    lastInfo = { attempt, ...gate };
    try {
      onAbandoned?.(attempt, gate);
    } catch {
      /* bookkeeping must never break delivery */
    }
  }
  return { action: "fail", reason: lastInfo?.reason || "no valuable content", lastInfo };
}
