// Issue #176: a combo whose first member's upstream is transport-dead (accepts
// TCP, never returns response headers) took the full DELIVERY budget to hand off.
// Worst case measured by the reporter: 4 attempts × 60s connect timeout +
// 3 × 3s retry delays ≈ 249s for one seat — because the probe reused the delivery
// timeout, mapped the exception onto the 502 retry ladder, and remembered nothing
// across requests.
//
// These tests drive the REAL BaseExecutor against REAL sockets, not mocks of
// itself: a blackhole server that accepts and never answers is exactly the failure
// shape the issue describes.
import { describe, expect, it, beforeAll, afterAll, beforeEach, vi } from "vitest";
import http from "node:http";
import { BaseExecutor } from "../../open-sse/executors/base.js";
import { handleComboChat } from "../../open-sse/services/combo.js";
import {
  isTransportCooling,
  recordTransportFailure,
  recordTransportSuccess,
  resetAllBreakers,
  transportCoolingRemainingMs,
  TRANSPORT_TRIP_THRESHOLD,
} from "../../open-sse/services/comboTransportBreaker.js";
import { markTransportFault, isTransportFault, createErrorResult } from "../../open-sse/utils/error.js";
import { COMBO_PROBE_TIMEOUT_MS } from "../../open-sse/config/runtimeConfig.js";

let blackholePort = 0;
let healthyPort = 0;
let blackholeServer;
let healthyServer;
let blackholeConnections = 0;

beforeAll(async () => {
  // Accepts the socket, then never writes a byte.
  blackholeServer = http.createServer(() => { /* deliberately never responds */ });
  blackholeServer.on("connection", () => { blackholeConnections++; });
  healthyServer = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "pong" }, finish_reason: "stop" }] }));
  });
  await new Promise((r) => blackholeServer.listen(0, "127.0.0.1", r));
  await new Promise((r) => healthyServer.listen(0, "127.0.0.1", r));
  blackholePort = blackholeServer.address().port;
  healthyPort = healthyServer.address().port;
});

afterAll(() => {
  blackholeServer?.close();
  healthyServer?.close();
});

beforeEach(() => resetAllBreakers());

function makeExecutor(baseUrl) {
  const ex = new BaseExecutor("mock", {
    baseUrls: [`${baseUrl}/v1/chat/completions`],
    headers: {},
    retry: {},
    timeoutMs: 60000,
    format: "openai",
  });
  ex.buildUrl = () => `${baseUrl}/v1/chat/completions`;
  ex.transformRequest = (model, body) => body;
  ex.buildHeaders = () => ({ "content-type": "application/json" });
  return ex;
}

const body = { model: "x", messages: [{ role: "user", content: "ping" }] };

describe("combo probe budget (#176 cause 1+2): a dead member hands off in seconds", () => {
  it("un-throttled executor waits the full connect window and retries 3× (the 249s shape)", async () => {
    const ex = makeExecutor(`http://127.0.0.1:${blackholePort}`);
    ex.config.retry = {}; // DEFAULT_RETRY_CONFIG[502] = {attempts:3, delayMs:3000}
    const t0 = Date.now();
    await expect(ex.execute({
      model: "x", body, stream: false, credentials: { apiKey: "k" },
      timeoutMsOverride: 1000,   // short so the test stays fast; the ladder still multiplies it
    })).rejects.toBeTruthy();
    const elapsed = Date.now() - t0;
    // 4 attempts × 1s + 3 × 3s delay ≈ 13s — the ladder fired, which is the bug.
    expect(elapsed).toBeGreaterThanOrEqual(12000);
  }, 30000);

  it("probe path skips the transport retry ladder and uses the short budget", async () => {
    const ex = makeExecutor(`http://127.0.0.1:${blackholePort}`);
    const t0 = Date.now();
    const err = await ex.execute({
      model: "x", body, stream: false, credentials: { apiKey: "k" },
      timeoutMsOverride: 1000,
      noTransportRetry: true,
    }).catch((e) => e);
    const elapsed = Date.now() - t0;
    expect(err).toBeInstanceOf(Error);
    // One 1s window, no 3×3s ladder.
    expect(elapsed).toBeLessThan(3000);
  }, 20000);

  it("a healthy member still answers under probe options (override must not break the good path)", async () => {
    const ex = makeExecutor(`http://127.0.0.1:${healthyPort}`);
    const result = await ex.execute({
      model: "x", body, stream: false, credentials: { apiKey: "k" },
      timeoutMsOverride: 5000, noTransportRetry: true,
    });
    expect(result.response.status).toBe(200);
  });

  it("COMBO_PROBE_TIMEOUT_MS is shorter than the delivery window by design", () => {
    expect(COMBO_PROBE_TIMEOUT_MS).toBeLessThan(60000);
    expect(COMBO_PROBE_TIMEOUT_MS).toBeGreaterThanOrEqual(1000);
  });
});

describe("transport fault marker", () => {
  it("round-trips on a Response and stays invisible to JSON/enumeration", () => {
    const res = markTransportFault(new Response("{}"));
    expect(isTransportFault(res)).toBe(true);
    expect(Object.keys(res)).not.toContain("transport-fault");
    expect(JSON.stringify({ res })).not.toContain("transport");
  });

  it("is not set when the verdict is false, and tolerates junk", () => {
    expect(isTransportFault(markTransportFault(new Response("{}"), false))).toBe(false);
    expect(isTransportFault(null)).toBe(false);
    expect(isTransportFault(undefined)).toBe(false);
    expect(() => markTransportFault(null)).not.toThrow();
  });

  it("createErrorResult carries the flag only when asked", () => {
    expect(createErrorResult(502, "x", null, null, { transport: true }).transport).toBe(true);
    expect(createErrorResult(502, "x").transport).toBeUndefined();
  });
});

describe("member transport breaker (cause 3): remembers across requests", () => {
  it("trips only after the threshold of consecutive transport faults", () => {
    for (let i = 1; i < TRANSPORT_TRIP_THRESHOLD; i++) {
      expect(recordTransportFailure("c", "dead/x").cooldownMs).toBe(0);
      expect(isTransportCooling("c", "dead/x")).toBe(false);
    }
    const trip = recordTransportFailure("c", "dead/x");
    expect(trip.cooldownMs).toBeGreaterThan(0);
    expect(isTransportCooling("c", "dead/x")).toBe(true);
    expect(transportCoolingRemainingMs("c", "dead/x")).toBeGreaterThan(0);
  });

  it("a real answer resets the streak — one HTTP response is not a transport fault", () => {
    for (let i = 0; i < TRANSPORT_TRIP_THRESHOLD; i++) recordTransportFailure("c", "m");
    expect(isTransportCooling("c", "m")).toBe(true);
    recordTransportSuccess("c", "m");
    expect(isTransportCooling("c", "m")).toBe(false);
    expect(recordTransportFailure("c", "m").cooldownMs).toBe(0);
  });

  it("escalates the window on repeat trips and caps it", () => {
    // Default windows are 5min base / 1h cap — a Date-only fake clock lets six
    // full cooldowns elapse instantly. Trips must survive the window expiring
    // (that is the whole point of `trips`), so each next trip doubles.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const tripMs = [];
      for (let round = 0; round < 6; round++) {
        for (let i = 0; i < TRANSPORT_TRIP_THRESHOLD; i++) tripMs.push(recordTransportFailure("esc", "dead").cooldownMs);
        vi.advanceTimersByTime(24 * 60 * 60 * 1000); // far past any window
        expect(isTransportCooling("esc", "dead")).toBe(false); // elapsed → probeable again
      }
      const nonzero = tripMs.filter((ms) => ms > 0);
      expect(nonzero[0]).toBe(5 * 60 * 1000);        // first trip = base
      expect(nonzero[1]).toBe(10 * 60 * 1000);       // doubling
      expect(nonzero[nonzero.length - 1]).toBe(60 * 60 * 1000); // capped at 1h
      expect(nonzero.length).toBe(6);
    } finally {
      vi.useRealTimers();
    }
  });

  it("scopes state per (combo, member) — a cool member elsewhere is unaffected", () => {
    for (let i = 0; i < TRANSPORT_TRIP_THRESHOLD; i++) recordTransportFailure("comboA", "dead/x");
    expect(isTransportCooling("comboA", "dead/x")).toBe(true);
    expect(isTransportCooling("comboB", "dead/x")).toBe(false);
    expect(isTransportCooling("comboA", "live/y")).toBe(false);
  });

  it("without a combo name it is inert (no cross-request state to leak)", () => {
    expect(recordTransportFailure(null, "m").cooldownMs).toBe(0);
    expect(isTransportCooling(null, "m")).toBe(false);
  });
});

describe("combo seat loop integration", () => {
  // handleSingleModelChat hands the seat loop a Response (combo.js reads .ok /
  // .status / .headers / .clone()), so the fakes are real Responses too.
  const mkResult = (ok, transport = false) => {
    const res = new Response(
      ok
        ? JSON.stringify({ choices: [{ message: { content: "pong" }, finish_reason: "stop" }] })
        : JSON.stringify({ error: { message: ok ? "" : "upstream hung" } }),
      {
        status: ok ? 200 : 502,
        statusText: ok ? "OK" : "Bad Gateway",
        headers: { "content-type": "application/json" },
      },
    );
    return transport ? markTransportFault(res, true) : res;
  };

  it("defers a cooled member to the back instead of dropping it", async () => {
    for (let i = 0; i < TRANSPORT_TRIP_THRESHOLD; i++) recordTransportFailure("repro", "dead/x");
    expect(isTransportCooling("repro", "dead/x")).toBe(true);

    const tried = [];
    const handleSingleModel = async (_b, m) => {
      tried.push(m);
      return mkResult(true);
    };
    await handleComboChat({
      body: { messages: [{ role: "user", content: "ping" }] },
      models: ["dead/x", "live/y"],
      handleSingleModel,
      log: { info() {}, warn() {}, error() {} },
      comboName: "repro",
      comboStrategy: "fallback",
    });
    // live/y first; dead/x is NOT removed — it just moves to the back.
    expect(tried).toEqual(["live/y"]);
  });

  it("still runs the cooled member when everyone else fails (deferred, not dropped)", async () => {
    for (let i = 0; i < TRANSPORT_TRIP_THRESHOLD; i++) recordTransportFailure("repro2", "dead/x");
    const tried = [];
    const handleSingleModel = async (_b, m) => {
      tried.push(m);
      return m === "live/y" ? mkResult(false) : mkResult(true);
    };
    await handleComboChat({
      body: { messages: [{ role: "user", content: "ping" }] },
      models: ["dead/x", "live/y"],
      handleSingleModel,
      log: { info() {}, warn() {}, error() {} },
      comboName: "repro2",
      comboStrategy: "fallback",
    });
    expect(tried).toEqual(["live/y", "dead/x"]);
  });

  it("accumulates only transport faults; a real HTTP answer clears the streak", async () => {
    const handleSingleModel = async () => mkResult(false, true); // transport death
    const opts = {
      body: { messages: [{ role: "user", content: "ping" }] },
      models: ["dead/x"],
      handleSingleModel,
      log: { info() {}, warn() {}, error() {} },
      comboName: "acc",
      comboStrategy: "fallback",
    };
    await handleComboChat(opts);
    expect(isTransportCooling("acc", "dead/x")).toBe(false); // 1st fault: below threshold
    await handleComboChat(opts);
    expect(isTransportCooling("acc", "dead/x")).toBe(true);  // 2nd: trips

    // A seat that answered (even with an error status) is not transport-dead.
    resetAllBreakers();
    await handleComboChat({ ...opts, handleSingleModel: async () => mkResult(false, false) });
    await handleComboChat({ ...opts, handleSingleModel: async () => mkResult(false, false) });
    expect(isTransportCooling("acc", "dead/x")).toBe(false);
  });

  it("without a comboName the breaker stays out of the way entirely", async () => {
    const tried = [];
    await handleComboChat({
      body: { messages: [{ role: "user", content: "ping" }] },
      models: ["dead/x"],
      handleSingleModel: async (b, m) => { tried.push(m); return mkResult(false, true); },
      log: { info() {}, warn() {}, error() {} },
      comboName: null,
      comboStrategy: "fallback",
    });
    expect(tried).toEqual(["dead/x"]);
  });
});

describe("config-save invalidation", () => {
  it("resetComboRotation clears the breaker for that combo only", async () => {
    const { resetComboRotation } = await import("../../open-sse/services/combo.js");
    for (let i = 0; i < TRANSPORT_TRIP_THRESHOLD; i++) {
      recordTransportFailure("comboZ", "dead/x");
      recordTransportFailure("comboY", "dead/x");
    }
    expect(isTransportCooling("comboZ", "dead/x")).toBe(true);
    resetComboRotation("comboZ");
    expect(isTransportCooling("comboZ", "dead/x")).toBe(false);
    expect(isTransportCooling("comboY", "dead/x")).toBe(true);
  });

  it("a global settings reset clears everything", async () => {
    const { resetComboRotation } = await import("../../open-sse/services/combo.js");
    for (let i = 0; i < TRANSPORT_TRIP_THRESHOLD; i++) {
      recordTransportFailure("c1", "m");
      recordTransportFailure("c2", "m");
    }
    resetComboRotation();
    expect(isTransportCooling("c1", "m")).toBe(false);
    expect(isTransportCooling("c2", "m")).toBe(false);
  });
});

describe("half-open probe mutex (P1-6)", () => {
  // 构造组合座位需要的 Response；transport=true 时标记为 transport 故障。
  const mkResult = (ok, transport = false) => {
    // 成功与失败分别构造 200/502 响应体。
    const res = new Response(
      ok
        ? JSON.stringify({ choices: [{ message: { content: "pong" }, finish_reason: "stop" }] })
        : JSON.stringify({ error: { message: ok ? "" : "upstream hung" } }),
      {
        status: ok ? 200 : 502,
        statusText: ok ? "OK" : "Bad Gateway",
        headers: { "content-type": "application/json" },
      },
    );
    // 传输故障需要打上标记供 isTransportFault 识别。
    return transport ? markTransportFault(res, true) : res;
  };

  // 构造半开态：成员先熔断，再把 Date 推过 5 分钟基础冷却窗口。
  function tripAndExpire(comboName, member) {
    // 连续两次 transport 故障触发熔断阈值。
    for (let i = 0; i < TRANSPORT_TRIP_THRESHOLD; i++) recordTransportFailure(comboName, member);
    // 只伪造 Date，不影响 Promise 与手动控制流。
    vi.useFakeTimers({ toFake: ["Date"] });
    // 后移 6 分钟，让 isTransportCooling 判定窗口已过期。
    vi.setSystemTime(new Date(Date.now() + 6 * 60 * 1000));
  }

  // 每个用例结束后恢复真实时钟、熔断表与探测锁。
  async function cleanup() {
    // 恢复真实时间。
    vi.useRealTimers();
    // 清理轮换状态、熔断表与在途探测锁。
    const { resetComboRotation } = await import("../../open-sse/services/combo.js");
    resetComboRotation();
  }

  it("探测失败后并发请求跳过该成员，dead/x 全程只探测一次", async () => {
    tripAndExpire("probeFail", "dead/x");
    try {
      // 统计 dead/x 被上游调用的次数。
      let deadCalls = 0;
      // 控制第一个探测何时返回失败。
      let finishProbe;
      // 第一个探测的完成信号。
      const probeFinished = new Promise((resolve) => { finishProbe = resolve; });
      // 第一个探测已开始的信号。
      let markStarted;
      // 探测开始信号 Promise。
      const probeStarted = new Promise((resolve) => { markStarted = resolve; });
      // 模拟上游：首个 dead/x 请求卡住并最终 transport 故障，其余（含 live/y）成功。
      const handleSingleModel = async (_b, m) => {
        // 只拦截 dead/x。
        if (m === "dead/x") {
          // 计数。
          deadCalls++;
          // 通知测试探测已开始。
          markStarted();
          // 等待测试放行。
          await probeFinished;
          // 返回 transport 故障响应。
          return mkResult(false, true);
        }
        // 其他成员正常返回。
        return mkResult(true);
      };
      // 组合请求参数。
      const opts = {
        body: { messages: [{ role: "user", content: "ping" }] },
        models: ["dead/x", "live/y"],
        handleSingleModel,
        log: { info() {}, warn() {}, error() {} },
        comboName: "probeFail",
        comboStrategy: "fallback",
      };
      // 请求 A 先进入半开探测。
      const first = handleComboChat(opts);
      // 等待 A 真正进入 dead/x 的探测。
      await probeStarted;
      // 请求 B 并发到达，应等待 A 的探测结果。
      const second = handleComboChat(opts);
      // 让事件循环推进几个微任务，确认 B 没有发起第二个探测。
      await Promise.resolve();
      await Promise.resolve();
      // 同一时刻只允许一个探测在途。
      expect(deadCalls).toBe(1);
      // 放行 A 的探测并返回 transport 故障。
      finishProbe();
      // 等待两个请求都完成。
      const [r1, r2] = await Promise.all([first, second]);
      // 两个请求最终都由 live/y 成功交付。
      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
      // dead/x 全程只被探测一次。
      expect(deadCalls).toBe(1);
    } finally {
      await cleanup();
    }
  });

  it("探测成功后等待者复用结论并继续使用该成员", async () => {
    tripAndExpire("probeOk", "dead/x");
    try {
      // 统计 dead/x 被上游调用的次数。
      let deadCalls = 0;
      // 控制第一个探测何时返回成功。
      let finishProbe;
      // 第一个探测的完成信号。
      const probeFinished = new Promise((resolve) => { finishProbe = resolve; });
      // 第一个探测已开始的信号。
      let markStarted;
      // 探测开始信号 Promise。
      const probeStarted = new Promise((resolve) => { markStarted = resolve; });
      // 模拟上游：首个 dead/x 请求卡住但最终成功，其余立即成功。
      const handleSingleModel = async (_b, m) => {
        // 只拦截 dead/x。
        if (m === "dead/x") {
          // 计数。
          deadCalls++;
          // 只在第一次调用时阻塞，模拟唯一探测。
          if (deadCalls === 1) {
            // 通知测试探测已开始。
            markStarted();
            // 等待测试放行。
            await probeFinished;
          }
        }
        // 返回成功响应。
        return mkResult(true);
      };
      // 组合请求参数。
      const opts = {
        body: { messages: [{ role: "user", content: "ping" }] },
        models: ["dead/x"],
        handleSingleModel,
        log: { info() {}, warn() {}, error() {} },
        comboName: "probeOk",
        comboStrategy: "fallback",
      };
      // 请求 A 发起探测。
      const first = handleComboChat(opts);
      // 等待探测开始。
      await probeStarted;
      // 请求 B 并发到达并等待结果。
      const second = handleComboChat(opts);
      // 推进微任务，确认 B 处于等待。
      await Promise.resolve();
      await Promise.resolve();
      // 此时 dead/x 只被调用一次。
      expect(deadCalls).toBe(1);
      // 放行 A 的探测，返回成功。
      finishProbe();
      // 等待两个请求结束。
      const [r1, r2] = await Promise.all([first, second]);
      // 两个请求都成功。
      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
      // B 复用探测成功后也请求了 dead/x。
      expect(deadCalls).toBe(2);
    } finally {
      await cleanup();
    }
  });

  it("未熔断过的健康成员保持并发，不被探测锁串行化", async () => {
    try {
      // 统计成员被调用次数。
      let calls = 0;
      // 控制两个并发请求何时返回。
      let finish;
      // 放行信号。
      const gate = new Promise((resolve) => { finish = resolve; });
      // 模拟上游：所有调用都等待同一个门控，若串行则第二个永远不会开始。
      const handleSingleModel = async () => {
        // 计数。
        calls++;
        // 等待放行。
        await gate;
        // 返回成功。
        return mkResult(true);
      };
      // 组合请求参数。
      const opts = {
        body: { messages: [{ role: "user", content: "ping" }] },
        models: ["live/x"],
        handleSingleModel,
        log: { info() {}, warn() {}, error() {} },
        comboName: "probeHealthy",
        comboStrategy: "fallback",
      };
      // 同时发起两个请求。
      const first = handleComboChat(opts);
      const second = handleComboChat(opts);
      // 让出事件循环，确保两个请求都已进入 handleSingleModel。
      await new Promise((resolve) => setTimeout(resolve, 0));
      // 没有熔断记录的成员必须并发执行。
      expect(calls).toBe(2);
      // 放行两个请求。
      finish();
      // 等待完成。
      const [r1, r2] = await Promise.all([first, second]);
      // 两个请求都成功。
      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
    } finally {
      await cleanup();
    }
  });
});
