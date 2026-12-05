// Issue #192: apiType=responses node (openai-compatible-*) + non-streaming
// chat client → HTTP 200 with empty `content`.
//
// Three defects stacked:
// 1. openaiToOpenAIResponsesRequest hardcoded stream:true, so a JSON request
//    reached the upstream as a streaming one (its only Responses-era callers
//    were forceStream providers, where chatCore already forced stream:true).
// 2. When the upstream answered Responses SSE to a non-streaming request, the
//    aggregator (parseSSEToOpenAIResponse) only understood chat `choices`
//    deltas — every Responses event was dropped → empty chat.completion.
// 3. A completed-but-empty turn booked a 0-token success instead of failing.
//
// The fix: the translator honors the caller's stream intent; the forced-SSE
// handler sniffs the Responses dialect regardless of provider registry
// markers; empty-but-complete turns surface as 502 (Claude clients keep the
// empty-text contract — see claude-forced-sse-json.test.js).
import { describe, expect, it, vi, beforeEach } from "vitest";

vi.mock("@/lib/usageDb.js", () => ({
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {})
}));

const { FORMATS } = await import("../../open-sse/translator/formats.js");
const { openaiToOpenAIResponsesRequest } = await import("../../open-sse/translator/request/openai-responses.js");
const { looksLikeResponsesSSE, convertResponsesSSETextToJson } = await import("../../open-sse/transformer/streamToJsonConverter.js");
const { handleForcedSSEToJson } = await import("../../open-sse/handlers/chatCore/sseToJsonHandler.js");
const { parseSSEToOpenAIResponse } = await import("../../open-sse/handlers/chatCore/sseToJsonHandler.js");

// The exact wire shape omniai-class gateways return for /v1/responses:
// event lines + Responses payloads, text in a message output item.
const OMNIAI_SSE = [
  'event: response.created',
  'data: {"type":"response.created","response":{"id":"resp_9","created_at":1764900000}}',
  '',
  'event: response.output_item.done',
  'data: {"type":"response.output_item.done","output_index":0,"item":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"收到"}]}}',
  '',
  'event: response.completed',
  'data: {"type":"response.completed","response":{"id":"resp_9","status":"completed","usage":{"input_tokens":4392,"output_tokens":5,"total_tokens":4397}}}',
  '',
  'data: [DONE]',
  '',
].join("\n");

describe("#192 请求侧：translator 尊重调用方 stream 意图", () => {
  it("stream:false 时不再硬编码 stream:true", () => {
    const out = openaiToOpenAIResponsesRequest("gpt-6.2-sol", {
      messages: [{ role: "user", content: "说一句你好" }],
      max_tokens: 300,
    }, false, null);
    expect(out.stream).toBe(false);
    expect(out.max_output_tokens).toBe(300);
  });

  it("stream:true / 未传参保持历史默认 true（zed、测试直调方依赖）", () => {
    expect(openaiToOpenAIResponsesRequest("m", { messages: [] }, true, null).stream).toBe(true);
    expect(openaiToOpenAIResponsesRequest("m", { messages: [] }, undefined, null).stream).toBe(true);
  });

  it("已是 Responses 形状的 body 同样尊重 stream:false（Cursor CLI input[] 路径）", () => {
    const out = openaiToOpenAIResponsesRequest("m", { input: "hi", model: "m" }, false, null);
    expect(out.stream).toBe(false);
  });
});

describe("#192 响应侧：Responses 方言识别与聚合", () => {
  it("looksLikeResponsesSSE 认 event: 行与裸 data type 双形态", () => {
    expect(looksLikeResponsesSSE(OMNIAI_SSE)).toBe(true);
    const noEventLines = OMNIAI_SSE.split("\n").filter((l) => !l.startsWith("event:")).join("\n");
    expect(looksLikeResponsesSSE(noEventLines)).toBe(true);
    const chatSSE = 'data: {"id":"c","choices":[{"delta":{"content":"hi"}}]}\n\n';
    expect(looksLikeResponsesSSE(chatSSE)).toBe(false);
    expect(looksLikeResponsesSSE("")).toBe(false);
  });

  it("event: 行被网关剥掉时靠 payload type 仍能聚合出正文与 usage", async () => {
    const stripped = OMNIAI_SSE.split("\n").filter((l) => !l.startsWith("event:")).join("\n");
    const json = await convertResponsesSSETextToJson(stripped);
    expect(json.status).toBe("completed");
    const msg = json.output.find((o) => o.type === "message");
    expect(msg.content[0].text).toBe("收到");
    expect(json.usage.output_tokens).toBe(5);
  });

  it("parseSSEToOpenAIResponse 对 Responses SSE 仍返回空聚合（现状防线归属 forced-SSE 分支）", () => {
    // 该函数保持 chat-only：Responses 帧全部丢弃。它不再被派来处理
    // Responses 上游——handleForcedSSEToJson 的方言嗅探负责分流。
    const parsed = parseSSEToOpenAIResponse(OMNIAI_SSE, "gpt-6.2-sol");
    expect(parsed.choices[0].message.content).toBe("");
  });
});

describe("#192 forced-SSE handler：apiType=responses 节点的完整链路", () => {
  const ctx = (sse, sourceFormat = FORMATS.OPENAI) => ({
    providerResponse: new Response(sse, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    }),
    sourceFormat,
    targetFormat: FORMATS.OPENAI,
    provider: "openai-compatible-responses-node",
    model: "omniai/gpt-6.2-sol",
    body: { model: "omniai/gpt-6.2-sol", messages: [{ role: "user", content: "说一句你好" }] },
    stream: false,
    translatedBody: { model: "gpt-6.2-sol" },
    finalBody: { model: "gpt-6.2-sol" },
    requestStartTime: Date.now(),
    connectionId: "conn-192",
    apiKey: null,
    clientRawRequest: { endpoint: "/v1/chat/completions" },
    onRequestSuccess: null,
    onCompletedResponse: null,
    customToolNames: null,
    toolNameMap: null,
    trackDone: vi.fn(),
    appendLog: vi.fn(),
    reqTag: "test-192",
  });

  beforeEach(() => {
    // silence DB writes mocked above
  });

  it("chat 客户端收到聚合后的 chat.completion：正文、真实 usage、finish_reason stop", async () => {
    const result = await handleForcedSSEToJson(ctx(OMNIAI_SSE));
    expect(result.success).toBe(true);
    const json = await result.response.json();
    expect(json.object).toBe("chat.completion");
    expect(json.choices[0].message.content).toBe("收到");
    expect(json.choices[0].finish_reason).toBe("stop");
    expect(json.usage.prompt_tokens).toBe(4392);
    expect(json.usage.completion_tokens).toBe(5);
  });

  it("Responses 客户端同节点收到原生 response 对象", async () => {
    const result = await handleForcedSSEToJson(ctx(OMNIAI_SSE, FORMATS.OPENAI_RESPONSES));
    expect(result.success).toBe(true);
    const json = await result.response.json();
    expect(json.object).toBe("response");
    expect(json.status).toBe("completed");
    expect(json.output[0].content[0].text).toBe("收到");
  });

  it("completed-but-empty 轮次 → 502 明确错误，不记 0-token 假成功", async () => {
    const emptySSE = OMNIAI_SSE.replace(
      '{"type":"output_text","text":"收到"}',
      '{"type":"output_text","text":""}',
    );
    const appendLog = vi.fn();
    const c = ctx(emptySSE);
    c.appendLog = appendLog;
    const result = await handleForcedSSEToJson(c);
    expect(result.success).toBe(false);
    expect(result.status).toBe(502);
    const body = await result.response.json();
    expect(body.error.message).toMatch(/empty content/i);
    expect(appendLog).toHaveBeenCalledWith(expect.objectContaining({ status: "FAILED 502" }));
  });

  it("response.failed → 502 且带上游错误信息", async () => {
    const failedSSE = [
      'event: response.created',
      'data: {"type":"response.created","response":{"id":"resp_e","created_at":1764900000}}',
      '',
      'event: response.failed',
      'data: {"type":"response.failed","response":{"id":"resp_e","status":"failed","error":{"code":"server_error","message":"quota exceeded"}}}',
      '',
    ].join("\n");
    const result = await handleForcedSSEToJson(ctx(failedSSE));
    expect(result.status).toBe(502);
    const body = await result.response.json();
    expect(body.error.message).toBe("quota exceeded");
  });

  it("function_call 输出照常聚合成 tool_calls（不触发空门）", async () => {
    const toolSSE = OMNIAI_SSE.replace(
      '{"type":"output_text","text":"收到"}',
      '{"type":"output_text","text":""}',
    ).replace(
      '{"type":"message","role":"assistant","content":[{"type":"output_text","text":""}]}',
      '{"type":"function_call","call_id":"call_1","name":"shell","arguments":"{\\"cmd\\":\\"ls\\"}"}',
    );
    const result = await handleForcedSSEToJson(ctx(toolSSE));
    expect(result.success).toBe(true);
    const json = await result.response.json();
    expect(json.choices[0].message.tool_calls[0].function.name).toBe("shell");
    expect(json.choices[0].finish_reason).toBe("tool_calls");
  });
});
