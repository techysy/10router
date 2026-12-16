// Non-streaming Responses SSE must never hang forever: the aggregator and the
// Codex bootstrap peek both read upstream chunks with an idle deadline, and a
// stalled stream surfaces as a routable 504 (combo/account fallback proceeds).
import { afterEach, describe, expect, it, vi } from "vitest";
import { BaseExecutor } from "../../open-sse/executors/base.js";
import { CodexExecutor } from "../../open-sse/executors/codex.js";
import { convertResponsesStreamToJson } from "../../open-sse/transformer/streamToJsonConverter.js";
import { handleForcedSSEToJson } from "../../open-sse/handlers/chatCore/sseToJsonHandler.js";
import { FORMATS } from "../../open-sse/translator/formats.js";
import { handleComboChat } from "../../open-sse/services/combo.js";
import { ResponsesJsonIdleTimeoutError } from "../../open-sse/utils/idleRead.js";

vi.mock("@/lib/usageDb.js", () => ({
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {}),
}));

const encoder = new TextEncoder();
const created = 'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_test"}}\n\n';
const done = 'event: response.completed\ndata: {"type":"response.completed","response":{"usage":{"input_tokens":2,"output_tokens":1,"total_tokens":3}}}\n\n';

function stallableUpstream() {
  let controller;
  const cancel = vi.fn(() => {
    // Real streams settle the pending read on cancel; a broken upstream may
    // not — the deadline must still reject, so the cancel promise hangs here.
    return new Promise(() => {});
  });
  const body = new ReadableStream({ start(c) { controller = c; }, cancel });
  return {
    body,
    cancel,
    send: (frame) => controller.enqueue(encoder.encode(frame)),
    close: () => controller.close(),
    response: new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }),
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Responses SSE idle timeout (non-streaming)", () => {
  it("aggregator: times out a stalled stream, cancels upstream, and unlocks the reader", async () => {
    vi.useFakeTimers();
    const stream = stallableUpstream();
    stream.send(created);
    const pending = convertResponsesStreamToJson(stream.body);

    await vi.advanceTimersByTimeAsync(120_000);
    if (!stream.cancel.mock.calls.length) stream.close();
    const result = await pending;
    expect(result.status).toBe("failed");
    expect(result.error?.name).toBe("ResponsesJsonIdleTimeoutError");
    expect(stream.cancel).toHaveBeenCalledOnce();
    expect(stream.body.locked).toBe(false);
  });

  it("aggregator: completes normally when the stream keeps flowing", async () => {
    vi.useFakeTimers();
    const stream = stallableUpstream();
    const pending = convertResponsesStreamToJson(stream.body);
    // Send chunks just inside the deadline, repeatedly — each chunk restarts
    // the idle window, so a live stream is never interrupted.
    for (let i = 0; i < 4; i++) {
      await vi.advanceTimersByTimeAsync(119_000);
      stream.send(created);
    }
    stream.send(done);
    stream.close();
    const result = await pending;
    expect(result.status).toBe("completed");
    expect(result.usage.total_tokens).toBe(3);
    expect(stream.cancel).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("handler: returns a routable 504 so the combo falls back", async () => {
    vi.useFakeTimers();
    const stream = stallableUpstream();
    stream.send(created);
    const backup = Response.json({ choices: [{ message: { content: "backup" } }] });
    const handleSingleModel = vi.fn(async (_body, model) => model === "cx/test"
      ? (await handleForcedSSEToJson({
        providerResponse: stream.response,
        sourceFormat: FORMATS.OPENAI,
        targetFormat: FORMATS.OPENAI_RESPONSES,
        provider: "codex",
        model: "test",
        body: { messages: [] },
        stream: true,
        translatedBody: { messages: [] },
        finalBody: { messages: [] },
        requestStartTime: Date.now(),
        connectionId: "conn-1",
        apiKey: null,
        clientRawRequest: { endpoint: "/v1/chat/completions" },
        onRequestSuccess: vi.fn(),
        onCompletedResponse: undefined,
        customToolNames: null,
        toolNameMap: null,
        translateToClientFormat: null,
        trackDone: vi.fn(),
        appendLog: vi.fn(),
        reqTag: "t",
        log: null,
        privacyCtx: null,
      })).response
      : backup);

    const pending = handleComboChat({
      body: { stream: false, messages: [{ role: "user", content: "hello" }] },
      models: ["cx/test", "openai/backup"],
      handleSingleModel,
      comboStrategy: "fallback",
      log: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn(), line: vi.fn() },
    });
    await vi.runAllTimersAsync();
    const delivered = await pending;
    expect(handleSingleModel.mock.calls.map(([, m]) => m)).toEqual(["cx/test", "openai/backup"]);
    const payload = await delivered.json();
    expect(payload.choices?.[0]?.message?.content).toBe("backup");
  });

  it("codex bootstrap peek: non-streaming client gets a real 504 instead of an empty 200", async () => {
    vi.useFakeTimers();
    const stream = stallableUpstream();
    stream.send(created);
    const execute = vi.spyOn(BaseExecutor.prototype, "execute").mockResolvedValue({ response: stream.response });
    const pending = new CodexExecutor().execute({ body: {}, stream: true, clientRequestedStreaming: false });

    await vi.advanceTimersByTimeAsync(120_000);
    if (!stream.cancel.mock.calls.length) stream.close();
    const { response } = await pending;
    expect(response.status).toBe(504);
    expect(execute).toHaveBeenCalledOnce();
    expect(stream.cancel).toHaveBeenCalledOnce();
    expect(stream.body.locked).toBe(false);
  });

  it("idle helper: rejects even when the underlying cancel itself stalls", async () => {
    vi.useFakeTimers();
    const stream = stallableUpstream();
    const reader = stream.body.getReader();
    const pending = expect((async () => {
      const { readWithIdleTimeout } = await import("../../open-sse/utils/idleRead.js");
      return readWithIdleTimeout(reader, 120_000);
    })()).rejects.toBeInstanceOf(ResponsesJsonIdleTimeoutError);
    await vi.advanceTimersByTimeAsync(120_000);
    await pending;
    expect(stream.cancel).toHaveBeenCalledOnce();
    // The pending read stays pending (stalled cancel); the timer is cleared.
    expect(vi.getTimerCount()).toBe(0);
  });
});
