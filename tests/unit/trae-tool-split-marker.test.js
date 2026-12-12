// #214 —— Trae 流式工具调用：marker 被切碎到多段 delta 时仍要拼出 tool_calls。
//
// 缺陷：open-sse/executors/trae.js 在**每段 delta 之后**都调了
// toolRecover.flush()。flush() 的语义是「收尾」——把缓冲无条件吐成正文并复位
// inCall。每段就 flush 等于把刚 hold 住的 marker 前缀立刻冲掉，于是被切碎的
// <|FunctionCallBegin|> 永远拼不起来：
//   emitted = 0 / tool_calls = 0 / finish_reason = "stop" / marker 原样流给客户端。
//
// 既有测试没抓到，是因为它的 mock 把整个 marker 放在**同一段** delta 里
// （sseResponse([head, marker, " 已完成。"])）——单段里 marker 是完整的，
// feed() 当场就能解析出来。本文件的 mock 按真实上游那样把 marker 切碎。
import { describe, it, expect, vi, beforeEach } from "vitest";

const { proxyFetchMock } = vi.hoisted(() => ({ proxyFetchMock: vi.fn() }));
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: (...args) => proxyFetchMock(...args) }));

// mock SOLO SSE 流：plan_item 增量输出。thought 是**累计**文本，执行器按差分
// 取出每段 delta——所以这里把 marker 切成多段 parts，就等于让 marker 跨 delta。
function sseResponse(parts) {
  const events = [];
  let acc = "";
  for (const p of parts) {
    acc += p;
    events.push(`event: plan_item\ndata: ${JSON.stringify({ id: "pi1", thought: acc })}\n\n`);
  }
  events.push(`event: token_usage\ndata: ${JSON.stringify({ prompt_tokens: 100, completion_tokens: 50 })}\n\n`);
  events.push("event: done\ndata: {}\n\n");
  return new Response(events.join(""), { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

const TOOLS = [
  { type: "function", function: { name: "10R_Search", description: "搜索本机索引", parameters: { type: "object", properties: { q: { type: "string" } }, required: ["q"] } } },
];

// 收集客户端看到的流。
async function runStream(parts) {
  const { default: TraeExecutor } = await import("../../open-sse/executors/trae.js");
  const exec = new TraeExecutor("trae-cn");
  proxyFetchMock.mockImplementation(async (url) => {
    const u = String(url);
    if (u.includes("/events")) return sseResponse(parts);
    return new Response(JSON.stringify({ code: 0, data: { chat_session_id: "s1", message_id: "m1" } }), { status: 200 });
  });

  const { response } = await exec.execute({
    model: "glm-5.3-flashx",
    stream: true,
    credentials: { accessToken: "jwt", providerSpecificData: { site: "cn", userId: "u-1" } },
    signal: undefined,
    body: { messages: [{ role: "user", content: "搜新闻" }], tools: TOOLS },
  });
  const text = await response.text();
  const toolCalls = [];
  const contentParts = [];
  let finish = null;
  for (const line of text.split("\n")) {
    if (!line.startsWith("data: ") || line.includes("[DONE]")) continue;
    const j = JSON.parse(line.slice(6));
    const d = j.choices?.[0]?.delta || {};
    if (d.tool_calls) toolCalls.push(...d.tool_calls);
    if (d.content) contentParts.push(d.content);
    if (j.choices?.[0]?.finish_reason) finish = j.choices[0].finish_reason;
  }
  return { toolCalls, content: contentParts.join(""), finish };
}

describe("#214 —— marker 跨 delta 时仍拼出 tool_calls", () => {
  beforeEach(() => proxyFetchMock.mockReset());

  it("marker 被切成多段 delta：仍产出 tool_calls + finish_reason=tool_calls", async () => {
    const marker = '<|FunctionCallBegin|>[{"name":"10R_Search","parameters":{"q":"AI 新闻"}}]<|FunctionCallEnd|>';
    // 每 5 个字符切一段——真实上游就是这么切的。
    const chunks = marker.match(/.{1,5}/gs) || [];
    expect(chunks.length).toBeGreaterThan(5);

    const { toolCalls, content, finish } = await runStream(["让我搜索一下。", ...chunks, " 已完成。"]);

    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0].function.name).toBe("10R_Search");
    expect(JSON.parse(toolCalls[0].function.arguments)).toEqual({ q: "AI 新闻" });
    expect(finish).toBe("tool_calls");
    // marker 不得漏进正文。
    expect(content).not.toContain("FunctionCall");
    expect(content).toContain("让我搜索一下");
    expect(content).toContain("已完成");
  });

  it("marker 整块在一段 delta 里（既有 mock 的形状）：行为不变", async () => {
    const marker = '<|FunctionCallBegin|>[{"name":"10R_Search","parameters":{"q":"AI 新闻"}}]<|FunctionCallEnd|>';
    const { toolCalls, finish } = await runStream(["让我搜索一下。", marker, " 已完成。"]);

    expect(toolCalls).toHaveLength(1);
    expect(finish).toBe("tool_calls");
  });

  it("没有 marker 的纯文本：仍然只有正文，finish_reason=stop", async () => {
    const { toolCalls, content, finish } = await runStream(["今天天气不错。", " 我来回答。"]);
    expect(toolCalls).toHaveLength(0);
    expect(content).toContain("今天天气不错");
    expect(finish).toBe("stop");
  });
});
