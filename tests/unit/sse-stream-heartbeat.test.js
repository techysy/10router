// Two concurrent streaming sessions used to break on long first-byte silence:
// the client saw no bytes, no reverse-proxy buffering hint, and the disconnect
// diagnostics were emitted as bare console.log lines outside the request log
// channel. These guards lock the three accepted low-risk fixes:
//   1. client-facing SSE headers disable proxy buffering (upstream headers stay put);
//   2. STREAM-CANCEL / DISCONNECT go through log.line with their diagnostic fields;
//   3. the pre-first-byte keep-alive still fires while silent and stops once data arrives.
import { describe, it, expect, vi, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  SSE_HEADERS,
  SSE_HEADERS_CORS,
  SSE_HEADERS_NO_BUFFER,
} from "../../open-sse/utils/sseConstants.js";
import {
  createDisconnectAwareStream,
  createStreamController,
} from "../../open-sse/utils/streamHandler.js";

const rootDir = resolve(__dirname, "../..");
const read = (p) => readFileSync(resolve(rootDir, p), "utf8").replace(/\r\n/g, "\n");
const streamHandlerSource = read("open-sse/utils/streamHandler.js");
const streamingHandlerSource = read("open-sse/handlers/chatCore/streamingHandler.js");
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function makeLog() {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    line: vi.fn(),
    errorLine: vi.fn(),
  };
}

function makeWritable() {
  return { getWriter: () => ({ abort: () => Promise.resolve() }) };
}

async function readAll(reader) {
  let text = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("client-facing SSE headers disable reverse-proxy buffering", () => {
  it("adds X-Accel-Buffering/no-transform to the client group only", () => {
    expect(SSE_HEADERS_CORS["X-Accel-Buffering"]).toBe("no");
    expect(SSE_HEADERS_CORS["Cache-Control"]).toContain("no-transform");
    expect(SSE_HEADERS_CORS["Access-Control-Allow-Origin"]).toBe("*");

    // The upstream-facing groups must keep their existing header sets.
    expect(SSE_HEADERS["X-Accel-Buffering"]).toBeUndefined();
    expect(SSE_HEADERS["Cache-Control"]).toBe("no-cache");
    expect(SSE_HEADERS_NO_BUFFER["Cache-Control"]).toBe("no-cache");
  });

  it("is the header group the chat streaming handler sends to the client", () => {
    expect(streamingHandlerSource).toMatch(/SSE_HEADERS_CORS as SSE_HEADERS/);
    expect(streamingHandlerSource).toMatch(/new Response\(transformedBody, \{ headers: \{ \.\.\.SSE_HEADERS/);
  });
});

describe("stream disconnect diagnostics survive the log gate", () => {
  it("emits STREAM-CANCEL and DISCONNECT through log.line with their fields", async () => {
    const log = makeLog();
    const controller = createStreamController({ log, provider: "prov", model: "mod", reqTag: "TAG" });
    const upstream = new ReadableStream({ start() { /* never yields */ } });
    const out = createDisconnectAwareStream({ readable: upstream, writable: makeWritable() }, controller);
    const reader = out.getReader();

    // Start pull() (waits on upstream), then close the client side mid-flight.
    reader.read().catch(() => {});
    await reader.cancel("client_closed");
    await Promise.resolve();

    const messages = log.line.mock.calls.map((call) => call[2]);
    const cancelLine = messages.find((message) => message.includes("STREAM-CANCEL"));
    expect(cancelLine, "STREAM-CANCEL must go through log.line").toBeTruthy();
    expect(cancelLine).toContain("cancel reason=client_closed");
    expect(cancelLine).toContain("firstByteSeen=false");
    expect(cancelLine).toContain("keepalivesSent=0");
    expect(cancelLine).toContain("sawUpstreamDone=false");
    expect(cancelLine).toContain("sinceStart=");

    expect(messages.some((message) => message.includes("DISCONNECT: client_closed"))).toBe(true);
    // Every disconnect line carries the request tag, not just a bare timestamp.
    expect(log.line.mock.calls.every(([tag]) => tag === "TAG")).toBe(true);
  });

  it("logs a post-[DONE] client close as a normal completion", async () => {
    const log = makeLog();
    const controller = createStreamController({ log, provider: "prov", model: "mod", reqTag: "TAG" });
    const upstream = new ReadableStream({
      start(c) { c.enqueue(encoder.encode("data: [DONE]\n\n")); },
    });
    const out = createDisconnectAwareStream({ readable: upstream, writable: makeWritable() }, controller);
    const reader = out.getReader();

    const { value } = await reader.read();
    expect(decoder.decode(value)).toContain("[DONE]");

    await reader.cancel("client_closed");

    const messages = log.line.mock.calls.map((call) => call[2]);
    expect(messages.some((message) => message.includes("STREAM-CANCEL after upstream [DONE]"))).toBe(true);
    expect(messages.some((message) => message.includes("DISCONNECT:"))).toBe(false);
    expect(controller.isConnected()).toBe(false);
  });

  it("no longer writes STREAM-CANCEL with a bare console.log", () => {
    expect(streamHandlerSource).not.toMatch(/console\.log\(`\[\$\{getTimeString\(\)\}\] 🔍 STREAM-CANCEL/);
    expect(streamHandlerSource).toMatch(/emitLine\("🔍", `STREAM-CANCEL/);
    expect(streamHandlerSource).toMatch(/emitLine\("✅", "STREAM-CANCEL after upstream \[DONE\]/);
  });
});

describe("pre-first-byte keep-alive", () => {
  it("emits every 5s while silent, stops at the first byte, and leaves [DONE] intact", async () => {
    vi.useFakeTimers();
    const log = makeLog();
    const controller = createStreamController({ log, provider: "prov", model: "mod", reqTag: "TAG" });
    let upstreamController;
    const upstream = new ReadableStream({ start(c) { upstreamController = c; } });
    const out = createDisconnectAwareStream({ readable: upstream, writable: makeWritable() }, controller);
    const reader = out.getReader();

    const firstRead = reader.read();

    // Still silent at 4999ms: no keep-alive yet.
    await vi.advanceTimersByTimeAsync(4999);
    const at4999 = await Promise.race([
      firstRead.then(() => "chunk"),
      Promise.resolve("pending"),
    ]);
    expect(at4999).toBe("pending");

    // At 5s the SSE comment is emitted.
    await vi.advanceTimersByTimeAsync(1);
    const firstChunk = await firstRead;
    expect(decoder.decode(firstChunk.value)).toBe(": keep-alive\n\n");

    // First upstream byte stops the timer and flows through unchanged.
    upstreamController.enqueue(encoder.encode('data: {"choices":[]}\n\n'));
    const secondChunk = await reader.read();
    expect(decoder.decode(secondChunk.value)).toContain('data: {"choices":[]}');
    expect(vi.getTimerCount()).toBe(0);

    // The sentinel is still delivered verbatim after the keep-alive phase.
    upstreamController.enqueue(encoder.encode("data: [DONE]\n\n"));
    upstreamController.close();
    const rest = await readAll(reader);
    expect(rest).toContain("data: [DONE]");
    expect(controller.isConnected()).toBe(false);
  });
});
