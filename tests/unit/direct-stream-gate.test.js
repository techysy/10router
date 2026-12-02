// issue #181: direct single-model pre-commit gate.
//
// A 2xx stream that dies before its first valuable content (silent filter,
// upstream stall, abrupt close) used to reach the client as a 0-token HTTP 200
// and sit there until the client's own watchdog fired. The direct path has no
// combo member to fall through to, so gateDirectResponseHead buffers the head,
// commits on first valuable content (replaying the buffered bytes losslessly),
// and reports "retry" on an empty terminal / pre-commit deadline stall /
// upstream error — runDirectPreCommitGate re-dispatches the same model and
// gives up with an explicit failure after the budget. Once content has flowed,
// the gate is out of the way and nothing is ever replayed.
import { describe, expect, it, vi } from "vitest";

const { executeMock, saveRequestDetailMock } = vi.hoisted(() => ({
  executeMock: vi.fn(),
  saveRequestDetailMock: vi.fn(async () => {}),
}));
vi.mock("../../open-sse/executors/index.js", () => ({
  getExecutor: () => ({ noAuth: true, execute: executeMock }),
}));
vi.mock("../../open-sse/utils/requestLogger.js", () => ({
  createRequestLogger: async () => ({
    logClientRawRequest: vi.fn(), logRawRequest: vi.fn(), logTargetRequest: vi.fn(),
    logProviderResponse: vi.fn(), logConvertedResponse: vi.fn(), logError: vi.fn(),
  }),
}));
vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(),
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: (...a) => saveRequestDetailMock(...a),
  saveRequestUsage: vi.fn(async () => {}),
}));

import { gateDirectResponseHead, runDirectPreCommitGate } from "../../open-sse/handlers/chatCore/directStreamGate.js";
import { handleChatCore } from "../../open-sse/handlers/chatCore.js";

const enc = new TextEncoder();
const sseResponse = (chunks, { headers = { "content-type": "text/event-stream" }, status = 200 } = {}) =>
  new Response(chunks instanceof ReadableStream ? chunks : chunksToStream(chunks), { status, headers });

function chunksToStream(chunks) {
  return new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(enc.encode(c));
      controller.close();
    },
  });
}

async function readAll(response) {
  const reader = response.body.getReader();
  const parts = [];
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    parts.push(new TextDecoder().decode(value));
  }
  return parts.join("");
}

describe("gateDirectResponseHead — SSE head scan", () => {
  it("commits on the first valuable content and replays buffered bytes losslessly", async () => {
    const upstream = new ReadableStream({
      start(controller) {
        controller.enqueue(enc.encode('data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n'));
        setTimeout(() => {
          controller.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"Hello"}}]}\n\n'));
          controller.enqueue(enc.encode('data: {"choices":[{"delta":{"content":" world"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'));
          controller.close();
        }, 10);
      },
    });
    const gate = await gateDirectResponseHead(sseResponse(upstream), { deadlineMs: 5000 });
    expect(gate.action).toBe("commit");
    const out = await readAll(gate.response);
    expect(out).toContain('"role":"assistant"');
    expect(out).toContain("Hello");
    expect(out).toContain("world");
    expect(out).toContain("[DONE]");
  });

  it("commits an Antigravity SSE stream with the real response envelope (#191)", async () => {
    // Exact wire shape captured from daily-cloudcode-pa.googleapis.com:
    // the candidates sit under `response`, not at the top level.
    const gate = await gateDirectResponseHead(sseResponse([
      'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"收到"}]}}],"usageMetadata":{"promptTokenCount":37,"candidatesTokenCount":1,"totalTokenCount":117,"thoughtsTokenCount":79},"modelVersion":"gemini-4-hydrogen-sonar","responseId":"abc"},"traceId":"t1","metadata":{}}\n\n',
      'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"thoughtSignature":"sig","text":""}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":37,"candidatesTokenCount":1,"totalTokenCount":117}},"traceId":"t1","metadata":{}}\n\n',
      "data: [DONE]\n\n",
    ]), { deadlineMs: 5000 });
    expect(gate.action).toBe("commit");
    const out = await readAll(gate.response);
    expect(out).toContain("收到");
    expect(out).toContain("traceId");
    expect(out).toContain("[DONE]");
  });

  it("reports retry for an Antigravity envelope with only an empty terminal (#191)", async () => {
    const gate = await gateDirectResponseHead(sseResponse([
      'data: {"response":{"candidates":[{"content":{"parts":[{"text":""}]},"finishReason":"SAFETY"}],"usageMetadata":{"promptTokenCount":37,"candidatesTokenCount":0}},"traceId":"t2","metadata":{}}\n\n',
      "data: [DONE]\n\n",
    ]), { deadlineMs: 5000 });
    expect(gate.action).toBe("retry");
    expect(gate.reason).toBe("empty-terminal");
    expect(gate.usage).toEqual({ prompt_tokens: 37, completion_tokens: 0 });
  });

  it("reports retry on an empty terminal and captures the usage frame", async () => {
    const gate = await gateDirectResponseHead(sseResponse([
      'data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":123,"completion_tokens":0}}\n\n',
      "data: [DONE]\n\n",
    ]), { deadlineMs: 5000 });
    expect(gate.action).toBe("retry");
    expect(gate.reason).toBe("empty-terminal");
    expect(gate.usage).toEqual({ prompt_tokens: 123, completion_tokens: 0 });
  });

  it("reports retry when the upstream stalls before any valuable content (deadline)", async () => {
    const upstream = new ReadableStream({
      start(controller) {
        controller.enqueue(enc.encode('data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n'));
        // never enqueues content, never closes
      },
    });
    const gate = await gateDirectResponseHead(sseResponse(upstream), { deadlineMs: 80 });
    expect(gate.action).toBe("retry");
    expect(gate.reason).toBe("deadline");
  });

  it("never retries once valuable content has been seen, even if the deadline passes later", async () => {
    const gate = await gateDirectResponseHead(sseResponse([
      'data: {"choices":[{"delta":{"content":"early answer"}}]}\n\n',
    ]), { deadlineMs: 5000 });
    expect(gate.action).toBe("commit");
    expect(await readAll(gate.response)).toContain("early answer");
  });

  it("does not retry a pre-aborted signal (client gone)", async () => {
    const controller = new AbortController();
    controller.abort();
    const gate = await gateDirectResponseHead(sseResponse(chunksToStream([
      'data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n',
    ])), { deadlineMs: 5000, signal: controller.signal });
    expect(gate.action).toBe("abort");
  });

  it("passes non-SSE non-JSON bodies through untouched (kiro EventStream, cursor protobuf)", async () => {
    const raw = sseResponse(chunksToStream(["\x00\x01\x02eventstream-bytes"]), {
      headers: { "content-type": "application/vnd.amazon.eventstream" },
    });
    const gate = await gateDirectResponseHead(raw, { deadlineMs: 80 });
    expect(gate.action).toBe("commit");
    expect(gate.response).toBe(raw);
  });

  it("reports retry for a non-streaming empty JSON completion", async () => {
    const gate = await gateDirectResponseHead(sseResponse([
      JSON.stringify({ choices: [{ message: { content: "" }, finish_reason: "stop" }] }),
    ], { headers: { "content-type": "application/json" } }), { deadlineMs: 5000 });
    expect(gate.action).toBe("retry");
    expect(gate.reason).toBe("empty-terminal");
  });

  it("commits a non-streaming JSON completion that has content", async () => {
    const gate = await gateDirectResponseHead(sseResponse([
      JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] }),
    ], { headers: { "content-type": "application/json" } }), { deadlineMs: 5000 });
    expect(gate.action).toBe("commit");
    expect(await readAll(gate.response)).toContain("ok");
  });

  it("commits Claude content_block_delta frames (thinking counts as valuable)", async () => {
    const gate = await gateDirectResponseHead(sseResponse([
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":42}}}\n\n',
      'data: {"type":"content_block_delta","delta":{"thinking":"hmm"}}\n\n',
    ]), { deadlineMs: 5000 });
    expect(gate.action).toBe("commit");
  });

  it("reports retry on an upstream error mid-head with no valuable content seen", async () => {
    const upstream = new ReadableStream({
      start(controller) {
        controller.enqueue(enc.encode('data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n'));
        setTimeout(() => controller.error(new Error("ECONNRESET")), 5);
      },
    });
    const gate = await gateDirectResponseHead(sseResponse(upstream), { deadlineMs: 5000 });
    expect(gate.action).toBe("retry");
    expect(gate.reason).toBe("upstream-error");
  });
});

describe("runDirectPreCommitGate — same-model retry orchestration", () => {
  const empty = () => sseResponse([
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":7,"completion_tokens":0}}\n\n',
    "data: [DONE]\n\n",
  ]);
  const valuable = () => sseResponse([
    'data: {"choices":[{"delta":{"content":"real answer"}}]}\n\n',
  ]);

  it("retries the same model once and commits the second attempt", async () => {
    const execute = vi.fn().mockResolvedValue({ response: valuable() });
    const abandoned = vi.fn();
    const retryLog = vi.fn();
    const gate = await runDirectPreCommitGate({
      firstResponse: empty(), attempts: 2, deadlineMs: 5000, execute, onAbandoned: abandoned, onRetryLog: retryLog,
    });
    expect(gate.action).toBe("commit");
    expect(await readAll(gate.response)).toContain("real answer");
    expect(execute).toHaveBeenCalledTimes(1);
    expect(abandoned).toHaveBeenCalledTimes(1);
    expect(abandoned.mock.calls[0][0]).toBe(1);
    expect(abandoned.mock.calls[0][1].usage).toEqual({ prompt_tokens: 7, completion_tokens: 0 });
    expect(retryLog).toHaveBeenCalledWith(2);
  });

  it("gives up with an explicit failure when every attempt is empty", async () => {
    const execute = vi.fn().mockResolvedValue({ response: empty() });
    const abandoned = vi.fn();
    const gate = await runDirectPreCommitGate({
      firstResponse: empty(), attempts: 2, deadlineMs: 5000, execute, onAbandoned: abandoned,
    });
    expect(gate.action).toBe("fail");
    expect(gate.reason).toBe("empty-terminal");
    expect(execute).toHaveBeenCalledTimes(1); // attempts=2 → first try + one retry
    expect(abandoned).toHaveBeenCalledTimes(2);
  });

  it("reports abort when the client disconnects during the retry dispatch", async () => {
    const controller = new AbortController();
    const err = new Error("The operation was aborted");
    err.name = "AbortError";
    const execute = vi.fn().mockRejectedValue(err);
    const gate = await runDirectPreCommitGate({
      firstResponse: empty(), attempts: 2, deadlineMs: 5000, signal: controller.signal, execute,
    });
    expect(gate.action).toBe("abort");
  });
});

// Orchestration through the real chatCore pipeline: a direct SSE request whose
// first upstream attempt is empty-terminal gets one same-model retry, and the
// abandoned attempt lands in the details as an ERROR row — never a green
// 0-token success.
describe("handleChatCore direct pre-commit gate wiring (issue #181)", () => {
  it("retries an empty stream head transparently and books the abandoned attempt as error", async () => {
    saveRequestDetailMock.mockClear();
    executeMock
      .mockImplementationOnce(async () => ({
        response: sseResponse([
          'data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n',
          'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":9,"completion_tokens":0}}\n\n',
          "data: [DONE]\n\n",
        ]),
        url: "https://offline.invalid/chat/completions", headers: {}, transformedBody: {},
      }))
      .mockImplementationOnce(async () => ({
        response: sseResponse([
          'data: {"choices":[{"delta":{"content":"second attempt works"}}]}\n\ndata: [DONE]\n\n',
        ]),
        url: "https://offline.invalid/chat/completions", headers: {}, transformedBody: {},
      }));

    const response = await handleChatCore({
      body: { model: "deepseek/deepseek-chat", stream: true, messages: [{ role: "user", content: "hi" }] },
      modelInfo: { provider: "deepseek", model: "deepseek-chat" },
      credentials: { apiKey: "offline-fixture", providerSpecificData: {} },
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), line: vi.fn(), errorLine: vi.fn() },
      connectionId: "offline-gate",
      clientRawRequest: { endpoint: "/v1/chat/completions", headers: { accept: "text/event-stream" } },
      rtkEnabled: false, headroomEnabled: false, cavemanEnabled: false, ponytailEnabled: false,
    });

    expect(response.success).toBe(true);
    const bodyText = await response.response.text();
    expect(bodyText).toContain("second attempt works");
    expect(executeMock).toHaveBeenCalledTimes(2);

    const rows = saveRequestDetailMock.mock.calls.map((c) => c[0]);
    const abandonedRow = rows.find((r) => r.status === "error" && (r.response?.error || "").includes("attempt 1 discarded"));
    expect(abandonedRow).toBeTruthy();
    expect(abandonedRow.tokens).toEqual({ prompt_tokens: 9, completion_tokens: 0 });
    // The only success row belongs to the second attempt's real answer — the
    // abandoned attempt must never land as a green 0-token success.
    const successRows = rows.filter((r) => r.status === "success");
    for (const r of successRows) {
      expect(r.response?.content || "").toContain("second attempt works");
    }
  });
});
