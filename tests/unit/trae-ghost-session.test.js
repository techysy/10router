// #212 —— Trae 幽灵会话治理（open-sse/executors/trae.js）。
//
// 上游的建会话拒绝（991210 / 991502）是**先落库再拒**：被拒的 POST 已经在
// 上游留了一个 status=1 的会话（僵尸），每次失败泄漏一个，并发/重试成倍放大，
// 最终把账号的并发额度占死。这三件事钉住：
//   1. query 超长（991210）是确定性拒绝 → 不换 host 重试（换站也超长，只多造
//      一个僵尸），并且对客户端报 400（内容问题，不是账号问题，不该冷却账号）。
//   2. 并发上限（991502）→ 报 429（账号当下满了，冷却一下换号是对的）。
//   3. 建成的会话没跑完 → 删掉（DELETE 是唯一能真正删掉 status=1 的方式；
//      POST /stop 对 status=1 回 991201，无效）。
import { describe, it, expect, vi, beforeEach } from "vitest";

const { proxyFetchMock } = vi.hoisted(() => ({ proxyFetchMock: vi.fn() }));
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: (...args) => proxyFetchMock(...args) }));

const BUSY_BODY = JSON.stringify({ code: 991210, error: { reason: "operation_in_progress" } });
const PARALLEL_BODY = JSON.stringify({ code: 991502, error: { reason: "solo_agent_parallel_limit" } });

async function runExecute({ createStatus = 409, createBody = BUSY_BODY, eventsBody = null }) {
  const { default: TraeExecutor } = await import("../../open-sse/executors/trae.js");
  const exec = new TraeExecutor("trae-cn");
  const calls = [];
  proxyFetchMock.mockImplementation(async (url, init) => {
    const u = String(url);
    calls.push({ url: u, method: init?.method || "GET" });
    if (u.includes("/events")) {
      return new Response(eventsBody || "event: done\ndata: {}\n\n", {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    }
    if ((init?.method || "GET") === "DELETE") {
      return new Response("", { status: 204 });
    }
    return new Response(createBody, { status: createStatus, headers: { "Content-Type": "application/json" } });
  });

  const { response } = await exec.execute({
    model: "glm-5.3-flashx",
    stream: false,
    credentials: { accessToken: "jwt", providerSpecificData: { site: "cn", userId: "u-1" } },
    signal: undefined,
    body: { messages: [{ role: "user", content: "hi" }] },
  });
  const text = await response.text();
  return { response, status: response.status, text, calls };
}

describe("#212 —— Trae 幽灵会话治理", () => {
  beforeEach(() => proxyFetchMock.mockReset());

  it("991210（query 超长）：不再换 host 重试 —— 换站也超长，只多造僵尸", async () => {
    const { calls, status } = await runExecute({ createStatus: 409, createBody: BUSY_BODY });

    // 只发了一次建会话（没有换站重试）。
    const creates = calls.filter((c) => c.method === "POST");
    expect(creates).toHaveLength(1);
    // 400 = 内容问题，不是账号问题——不该锁账号冷却。
    expect(status).toBe(400);
  });

  it("991210：回给客户端的错误说明是长度超限（不是笼统的 502）", async () => {
    const { text } = await runExecute({ createStatus: 409, createBody: BUSY_BODY });
    expect(text).toContain("query length limit");
    expect(text).toContain("991210");
  });

  it("991502（并发上限）：报 429 —— 账号当下满了，换号是对的", async () => {
    const { status, text, calls } = await runExecute({ createStatus: 409, createBody: PARALLEL_BODY });
    expect(status).toBe(429);
    expect(text).toContain("991502");
    // 991502 在建会话之前就拒，不产生僵尸，所以不重试。
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });

  it("建成的会话没跑完（上游 error 事件）：删掉会话，别让它占着并发额度", async () => {
    const { calls } = await runExecute({
      createStatus: 200,
      createBody: JSON.stringify({ code: 0, data: { chat_session_id: "sess-1", message_id: "m1" } }),
      eventsBody: "event: error\ndata: {\"code\":500,\"message\":\"boom\"}\n\n",
    });

    const deletes = calls.filter((c) => c.method === "DELETE");
    expect(deletes).toHaveLength(1);
    expect(deletes[0].url).toContain("/chat_sessions/sess-1");
  });

  it("正常跑完的会话不删（那是用户自己在 Trae 网页端能看到的会话历史）", async () => {
    const { calls } = await runExecute({
      createStatus: 200,
      createBody: JSON.stringify({ code: 0, data: { chat_session_id: "sess-2", message_id: "m2" } }),
      eventsBody: "event: done\ndata: {}\n\n",
    });

    expect(calls.filter((c) => c.method === "DELETE")).toHaveLength(0);
  });

  it("同账号的建会话串行 —— 并发建会话撞车会在上游落库僵尸", async () => {
    const { default: TraeExecutor } = await import("../../open-sse/executors/trae.js");
    const exec = new TraeExecutor("trae-cn");
    let inFlight = 0;
    let maxInFlight = 0;
    proxyFetchMock.mockImplementation(async (url, init) => {
      if ((init?.method || "GET") === "DELETE") return new Response("", { status: 204 });
      // 只统计建会话（POST）——事件流是建会话之后才发的，不该算进并发度。
      if ((init?.method || "GET") === "POST") {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 20));
        inFlight--;
      }
      return new Response(JSON.stringify({ code: 0, data: { chat_session_id: "s", message_id: "m" } }), { status: 200 });
    });

    const creds = { accessToken: "jwt", providerSpecificData: { site: "cn", userId: "u-same" } };
    await Promise.all([1, 2, 3].map(() => exec.execute({
      model: "glm-5.3-flashx",
      stream: false,
      credentials: creds,
      signal: undefined,
      body: { messages: [{ role: "user", content: "hi" }] },
    })));

    expect(maxInFlight).toBe(1);
  });

  it("不同账号之间不互相阻塞（一个慢账号不能拖住另一个）", async () => {
    const { default: TraeExecutor } = await import("../../open-sse/executors/trae.js");
    const exec = new TraeExecutor("trae-cn");
    let inFlight = 0;
    let maxInFlight = 0;
    proxyFetchMock.mockImplementation(async (url, init) => {
      if ((init?.method || "GET") === "DELETE") return new Response("", { status: 204 });
      if ((init?.method || "GET") === "POST") {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 20));
        inFlight--;
      }
      return new Response(JSON.stringify({ code: 0, data: { chat_session_id: "s", message_id: "m" } }), { status: 200 });
    });

    await Promise.all([
      exec.execute({ model: "glm-5.3-flashx", stream: false, credentials: { accessToken: "jwt", providerSpecificData: { site: "cn", userId: "u-a" } }, signal: undefined, body: { messages: [{ role: "user", content: "hi" }] } }),
      exec.execute({ model: "glm-5.3-flashx", stream: false, credentials: { accessToken: "jwt", providerSpecificData: { site: "cn", userId: "u-b" } }, signal: undefined, body: { messages: [{ role: "user", content: "hi" }] } }),
    ]);

    expect(maxInFlight).toBe(2);
  });
});
