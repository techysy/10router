// Issue #173 (re-implemented on main after the PR went stale — never merged).
// 2026-11-25 field incident (Xingchi relay): a Responses upstream answered an
// in-flight stream with `response.failed`, and the gateway:
//   (a) poured the upstream error text into the assistant message as an
//       `[Error] ...` content chunk with finish_reason "stop" + HTTP 200 —
//       the client kept chatting with a dead turn;
//   (b) wrote NO usage row for the failed turn (0-token successes were dropped)
//       — the failure was invisible in the usage/quota views;
//   (c) had already logged `[COMBO] Model … succeeded` when the stream HEAD
//       arrived and never corrected it.
// This file pins the honest shape at every layer the incident touched:
// translator error frames (not text), stream-layer capture in both lanes,
// SSE→JSON real errors, and failure bookings (detail row + usage row + COMBO
// verdict logged from the terminal callback, not at head time).
import { describe, expect, it, vi } from "vitest";
import "../translator/registerAll.js";

vi.mock("@/lib/usageDb.js", () => ({
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {}),
  trackPendingRequest: vi.fn(),
}));

import { FORMATS } from "../../open-sse/translator/formats.js";
import { translateResponse, initState } from "../../open-sse/translator/index.js";
import {
  createSSETransformStreamWithLogger,
  createPassthroughStreamWithLogger,
} from "../../open-sse/utils/stream.js";
import { parseSSEToOpenAIResponse } from "../../open-sse/handlers/chatCore/sseToJsonHandler.js";
import { buildOnStreamComplete } from "../../open-sse/handlers/chatCore/streamingHandler.js";
import { saveUsageStats } from "../../open-sse/handlers/chatCore/requestDetail.js";
import { checkFallbackError } from "../../open-sse/services/accountFallback.js";

const usageDb = await import("@/lib/usageDb.js");

const UPSTREAM_MESSAGE = "gpt-6.1-sol requires Responses for tool calls; this account only supports Chat Completions";
const FAILED_EVENT = {
  type: "response.failed",
  response: {
    id: "resp_bfd108b1ca374ac79448305c35de765f",
    status: "failed",
    error: { message: UPSTREAM_MESSAGE, type: "invalid_request_error", code: "unsupported_tool_calls" },
  },
};

function responsesSSE(...events) {
  return events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}`).join("\n\n") + "\n";
}

async function runThrough(stream, input) {
  const encoder = new TextEncoder();
  const source = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(input));
      controller.close();
    },
  });
  const reader = source.pipeThrough(stream).getReader();
  const decoder = new TextDecoder();
  let text = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

describe("translator: an upstream Responses error is a real error frame, not assistant text", () => {
  it("response.failed → { error } chunk (never an [Error] content chunk), and state.error records it for the accountant", () => {
    const state = initState(FORMATS.OPENAI);
    const out = translateResponse(FORMATS.OPENAI_RESPONSES, FORMATS.OPENAI, FAILED_EVENT, state);
    const frames = Array.isArray(out) ? out : [out];
    expect(frames.some((f) => f?.error?.message === UPSTREAM_MESSAGE)).toBe(true);
    expect(JSON.stringify(frames)).not.toContain("[Error]");
    expect(state.error?.message).toBe(UPSTREAM_MESSAGE);
  });

  it("a bare error event is an error frame too", () => {
    const state = initState(FORMATS.OPENAI);
    const out = translateResponse(FORMATS.OPENAI_RESPONSES, FORMATS.OPENAI, { type: "error", error: { message: "model_not_found" } }, state);
    const frames = Array.isArray(out) ? out : [out];
    expect(frames.some((f) => f?.error?.message === "model_not_found")).toBe(true);
  });
});

describe("stream layer captures the upstream error in every lane", () => {
  // NB the (long-)parameter order of createSSETransformStreamWithLogger is
  // (upstream/provider format, client format) — same as the golden tests.
  it("translate lane (Responses upstream → OpenAI client): error frame out, upstreamError booked, turn not complete", async () => {
    const seen = [];
    const input = responsesSSE(
      { type: "response.created", response: { id: "resp_1", status: "in_progress" } },
      { type: "response.output_text.delta", delta: "OK" },
      FAILED_EVENT,
    );
    const output = await runThrough(
      createSSETransformStreamWithLogger(FORMATS.OPENAI_RESPONSES, FORMATS.OPENAI, "xc", null, null, "xc/gpt-6.1-sol", null, null, (c) => seen.push(c)),
      input,
    );
    // The partial text produced before the failure survives; the error is a
    // frame, never text; the turn is booked failed.
    expect(output).toContain("OK");
    expect(output).toContain(UPSTREAM_MESSAGE);
    expect(output).not.toContain("[Error]");
    expect(seen).toHaveLength(1);
    expect(seen[0].upstreamError).toMatchObject({ message: UPSTREAM_MESSAGE, type: "invalid_request_error", code: "unsupported_tool_calls" });
    expect(seen[0].upstreamTurnComplete).toBe(false);
  });

  it("passthrough lane forwards the raw response.failed AND books the turn as failed", async () => {
    const seen = [];
    const input = responsesSSE(
      { type: "response.created", response: { id: "resp_1", status: "in_progress" } },
      FAILED_EVENT,
    );
    const output = await runThrough(
      createPassthroughStreamWithLogger("xc", null, "xc/gpt-6.1-sol", null, null, (c) => seen.push(c)),
      input,
    );
    expect(output).toContain("response.failed");
    expect(output).toContain(UPSTREAM_MESSAGE);
    expect(seen).toHaveLength(1);
    expect(seen[0].upstreamError?.message).toBe(UPSTREAM_MESSAGE);
  });
});

describe("non-streaming SSE→JSON: response.failed is an error, not HTTP 200 + empty", () => {
  it("detects the error nested under response.error", () => {
    const rawSSE = [
      `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "partial" })}`,
      `data: ${JSON.stringify(FAILED_EVENT)}`,
      "data: [DONE]",
    ].join("\n");
    const parsed = parseSSEToOpenAIResponse(rawSSE, "gpt-6.1-sol");
    expect(parsed?.error?.message).toBe(UPSTREAM_MESSAGE);
    expect(parsed?.error?.type).toBe("invalid_request_error");
  });

  it("a failed response with no error object still surfaces as an error", () => {
    const rawSSE = `data: ${JSON.stringify({ type: "response.failed", response: { id: "resp_1", status: "failed" } })}\n`;
    const parsed = parseSSEToOpenAIResponse(rawSSE, "gpt-6.1-sol");
    expect(parsed?.error).toBeTruthy();
  });
});

describe("a failed streaming turn is booked as failed everywhere it is visible", () => {
  const baseArgs = () => ({
    provider: "xc",
    model: "gpt-6.1-sol",
    connectionId: "conn-1",
    apiKey: "test-key",
    requestStartTime: Date.now(),
    body: { model: "xc/gpt-6.1-sol", messages: [{ role: "user", content: "hello" }] },
    stream: true,
    finalBody: null,
    translatedBody: null,
    clientRawRequest: { endpoint: "/v1/chat/completions" },
    pxpipe: null,
    reqTag: "TEST",
    log: { line: vi.fn(), info: vi.fn(), warn: vi.fn() },
  });

  it("detail row + usage row carry the failure even with zero tokens", () => {
    usageDb.saveRequestUsage.mockClear();
    usageDb.saveRequestDetail.mockClear();
    const { onStreamComplete } = buildOnStreamComplete({ ...baseArgs(), comboLegLabel: "xc/gpt-6.1-sol" });
    onStreamComplete(
      { content: "partial", upstreamError: { message: UPSTREAM_MESSAGE, type: "invalid_request_error", code: "unsupported_tool_calls" }, upstreamTerminalSeen: true, upstreamTurnComplete: false },
      null,
      null,
    );
    const usageRow = usageDb.saveRequestUsage.mock.calls.at(-1)[0];
    expect(usageRow.status).toBe("error");
    expect(usageRow.meta.upstreamError.message).toBe(UPSTREAM_MESSAGE);
    const detailRow = usageDb.saveRequestDetail.mock.calls.at(-1)[0];
    expect(detailRow.status).toBe("error");
    expect(detailRow.response.error).toBe(UPSTREAM_MESSAGE);
  });

  it("COMBO verdict comes from the terminal callback, not the head", () => {
    const log = { line: vi.fn(), info: vi.fn(), warn: vi.fn() };
    const onCompletedResponse = vi.fn();
    const { onStreamComplete } = buildOnStreamComplete({ ...baseArgs(), log, onCompletedResponse, comboLegLabel: "xc/gpt-6.1-sol" });
    onStreamComplete(
      { content: "partial", upstreamError: { message: UPSTREAM_MESSAGE }, upstreamTerminalSeen: true, upstreamTurnComplete: false },
      null,
      null,
    );
    expect(log.warn).toHaveBeenCalledWith("COMBO", expect.stringContaining("Model xc/gpt-6.1-sol failed"));
    expect(log.info).not.toHaveBeenCalledWith("COMBO", expect.stringContaining("succeeded"));
    expect(onCompletedResponse).not.toHaveBeenCalled();
  });

  it("a genuinely completed leg still logs succeeded and fires onCompletedResponse", async () => {
    const log = { line: vi.fn(), info: vi.fn(), warn: vi.fn() };
    const onCompletedResponse = vi.fn();
    const { onStreamComplete } = buildOnStreamComplete({ ...baseArgs(), log, onCompletedResponse, comboLegLabel: "xc/gpt-6.1-sol" });
    onStreamComplete(
      { content: "done", upstreamTerminalSeen: true, upstreamTurnComplete: true },
      { prompt_tokens: 10, completion_tokens: 5 },
      null,
    );
    expect(log.info).toHaveBeenCalledWith("COMBO", "Model xc/gpt-6.1-sol succeeded");
    await new Promise((r) => setTimeout(r, 0));
    expect(onCompletedResponse).toHaveBeenCalledTimes(1);
    const usageRow = usageDb.saveRequestUsage.mock.calls.at(-1)[0];
    expect(usageRow.status).toBe("ok");
    expect(usageRow.meta?.upstreamError).toBeUndefined();
  });

  it("a solo (non-combo) request logs no COMBO line at all", () => {
    const log = { line: vi.fn(), info: vi.fn(), warn: vi.fn() };
    const { onStreamComplete } = buildOnStreamComplete({ ...baseArgs(), log });
    onStreamComplete({ content: "done", upstreamTerminalSeen: true, upstreamTurnComplete: true }, { prompt_tokens: 1 }, null);
    expect(log.info).not.toHaveBeenCalledWith("COMBO", expect.anything());
  });
});

describe("saveUsageStats failure rows (invisible-failure fix)", () => {
  it("a failed turn with no tokens at all still lands a row", () => {
    usageDb.saveRequestUsage.mockClear();
    saveUsageStats({ provider: "xc", model: "m", tokens: null, status: "error", error: { message: "boom", type: "server_error" } });
    const row = usageDb.saveRequestUsage.mock.calls.at(-1)[0];
    expect(row.status).toBe("error");
    expect(row.tokens.prompt_tokens).toBe(0);
    expect(row.tokens.completion_tokens).toBe(0);
    expect(row.meta.upstreamError.message).toBe("boom");
  });

  it("a successful zero-token row keeps being dropped", () => {
    usageDb.saveRequestUsage.mockClear();
    saveUsageStats({ provider: "xc", model: "m", tokens: { prompt_tokens: 0, completion_tokens: 0 } });
    expect(usageDb.saveRequestUsage).not.toHaveBeenCalled();
  });
});

describe("combo head-time honesty (source contract)", () => {
  it("a streaming leg never logs succeeded at head time", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const comboSrc = readFileSync(resolve(__dirname, "../../open-sse/services/combo.js"), "utf8");
    // Both success logs sit behind the isStream gate; the real verdict comes
    // from onStreamComplete via comboLegLabel.
    const bareSucceeded = comboSrc.match(/^\s*log\.info\("COMBO", `Model \$\{modelStr\} succeeded`\);$/gm) || [];
    expect(bareSucceeded).toHaveLength(0);
    expect(comboSrc).toContain('if (isStream) log.info("COMBO", `Model ${modelStr} streaming (HTTP ${result.status})`)');
    // comboLegLabel must reach onStreamComplete through chatCore's sharedCtx.
    const chatSrc = readFileSync(resolve(__dirname, "../../src/sse/handlers/chat.js"), "utf8");
    expect(chatSrc).toContain("comboLegLabel: m");
    const coreSrc = readFileSync(resolve(__dirname, "../../open-sse/handlers/chatCore.js"), "utf8");
    expect(coreSrc).toContain("comboLegLabel,");
  });
});

describe("failure booking does not misclassify the account", () => {
  it("a mid-stream failure text with quota wording still cools normally (this layer only changes the LOGS, not account scoring)", () => {
    // Guards against an over-eager refactor reusing upstreamError to alter
    // checkFallbackError — the account layer verdict for these bodies is
    // unchanged by issue #173's collection.
    expect(checkFallbackError(429, "rate limit reached").shouldFallback).toBe(true);
  });
});
