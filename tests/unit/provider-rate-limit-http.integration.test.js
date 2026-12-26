// 通过本机真实 HTTP 上游验证供应商级冷却，不访问任何外部供应商。
import http from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// 用量写入和请求详情属于持久化旁路，测试中隔离，避免触碰真实数据库。
vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(),
  saveRequestUsage: vi.fn(async () => {}),
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
}));

// 请求日志同样只验证主链路，不在测试数据目录写入正文。
vi.mock("../../open-sse/utils/requestLogger.js", () => ({
  createRequestLogger: async () => ({
    logClientRawRequest: vi.fn(),
    logRawRequest: vi.fn(),
    logTargetRequest: vi.fn(),
    logProviderResponse: vi.fn(),
    logConvertedResponse: vi.fn(),
    logError: vi.fn(),
  }),
}));

// 引入真实组合执行器、真实聊天核心和真实运行时策略。
import { handleChatCore } from "../../open-sse/handlers/chatCore.js";
import { handleComboChat } from "../../open-sse/services/combo.js";
import { optimizeCandidates } from "../../src/sse/services/optimizerRuntime.js";
import {
  buildRateLimitCoolingResponse,
  clearProviderRateLimit,
  listProviderRateLimits,
} from "../../open-sse/services/modelRateLimitCooldown.js";

// 两个虚拟供应商使用兼容 OpenAI 的默认执行器，但地址指向本机。
const P_PROVIDER = "openai-compatible-p";
const Q_PROVIDER = "openai-compatible-q";
const COMBO_NAME = "provider-http-cooldown-test";

// 静默常规日志，保留测试末尾的实际请求证据输出。
const log = {
  // 调试和常规信息保持静默。
  debug() {},
  info() {},
  // 非成功响应时输出警告，便于定位真实转换错误。
  warn(...args) { console.warn("[HTTP-TEST-WARN]", ...args); },
  // 错误日志同样保留。
  error(...args) { console.error("[HTTP-TEST-ERROR]", ...args); },
};

// 保存本机 HTTP 服务和动态端口。
let server = null;
let baseUrls = {};

// 保存每次上游实际收到的请求，而不是模拟 handleSingleModel 的调用记录。
const upstreamRequests = [];

// p 只在第一次请求返回 429，之后保持健康。
let pFailNext = true;

// q 可按需制造一次 429，其余请求返回成功。
let qFailNext = false;

// 构造 OpenAI Chat Completions 成功响应。
function successBody(model) {
  return {
    id: `chatcmpl-${model}`,
    object: "chat.completion",
    choices: [{ index: 0, message: { role: "assistant", content: `ok:${model}` }, finish_reason: "stop" }],
  };
}

// 启动前初始化两个故障开关。
beforeEach(() => {
  pFailNext = true;
  qFailNext = false;
  clearProviderRateLimit();
});

// 启动本机 HTTP 上游，/p 和 /q 分别代表两个供应商。
beforeAll(async () => {
  server = http.createServer(async (req, res) => {
    // 读取完整请求体，确认实际上游模型和请求路径。
    let rawBody = "";
    for await (const chunk of req) rawBody += chunk;
    const body = JSON.parse(rawBody || "{}");

    // 根据路径区分供应商，并记录真实网络请求。
    const provider = req.url.startsWith("/p/") ? P_PROVIDER : Q_PROVIDER;
    upstreamRequests.push({ provider, upstreamModel: body.model, at: Date.now() });

    // p 第一次请求返回 3 秒冷却，便于随后真实等待自动到期。
    if (provider === P_PROVIDER && pFailNext) {
      pFailNext = false;
      res.writeHead(429, { "content-type": "application/json", "retry-after": "3" });
      res.end(JSON.stringify({ error: { message: "virtual p rate limited" } }));
      return;
    }

    // q 只在显式打开开关时返回一次较长冷却。
    if (provider === Q_PROVIDER && qFailNext) {
      qFailNext = false;
      res.writeHead(429, { "content-type": "application/json", "retry-after": "60" });
      res.end(JSON.stringify({ error: { message: "virtual q rate limited" } }));
      return;
    }

    // 其他请求全部返回标准成功响应。
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(successBody(body.model || "unknown")));
  });

  // 监听本机随机端口，避免与开发服务冲突。
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const origin = `http://127.0.0.1:${address.port}`;
  baseUrls = {
    [P_PROVIDER]: `${origin}/p/v1`,
    [Q_PROVIDER]: `${origin}/q/v1`,
  };
});

// 测试结束关闭本机服务。
afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

// 调用真实 chatCore，让默认执行器通过 proxyAwareFetch 访问本机 HTTP 上游。
function handleSingleModel(body, modelStr) {
  const separator = modelStr.indexOf("/");
  const provider = modelStr.slice(0, separator);
  const model = modelStr.slice(separator + 1);
  return handleChatCore({
    body: { ...body, model: modelStr },
    modelInfo: { provider, model },
    credentials: {
      apiKey: "offline-test-key",
      providerSpecificData: { baseUrl: baseUrls[provider] },
    },
    log,
    connectionId: `offline-${provider}`,
    clientRawRequest: {
      endpoint: "/v1/chat/completions",
      body,
      headers: { accept: "application/json" },
    },
    rtkEnabled: false,
    headroomEnabled: false,
    cavemanEnabled: false,
    ponytailEnabled: false,
  }).then((result) => result.response);
}

// 按真实聊天入口的顺序执行：先优化候选，再决定快速失败或进入组合。
async function runCombo(models) {
  const settings = {
    // 候选过滤受优化器总开关约束；关闭时只记录冷却、不裁剪候选。
    // 本用例验证真实的跨模型跳过与全冷却快速失败，因此显式开启优化器。
    enabled: true,
    rules: [],
    comboNames: [COMBO_NAME],
    applyToCombos: true,
    applyToAdapters: true,
    rateLimitCooldownEnabled: true,
    rateLimitRespectRetryAfter: true,
    // 基础退避取 1 秒：C7-3 规定 requestedMs = max(explicit+250, backoff)，
    // 这里让 p 的 3 秒 Retry-After（3250ms）成为长边，q 的 60 秒仍然压制退避。
    rateLimitBaseSeconds: 1,
    rateLimitMaxSeconds: 3600,
    rateLimitBackoffMultiplier: 2,
    rateLimitAllowAllCoolingFallback: false,
  };

  // 使用当前真实时间检查内存冷却表。
  const optimized = optimizeCandidates(models, {
    kind: "combo",
    comboName: COMBO_NAME,
    settings,
  });

  // 与 src/sse/handlers/chat.js 相同，全冷却时不进入 router/fusion/fallback。
  if (optimized.rateLimitAllCooling) {
    return { optimized, response: buildRateLimitCoolingResponse(optimized.rateLimit) };
  }

  // 执行真实组合 fallback 循环；成员内部会再次检查冷却。
  const response = await handleComboChat({
    body: { stream: false, messages: [{ role: "user", content: "ping" }] },
    models: optimized.models,
    handleSingleModel,
    log,
    comboName: COMBO_NAME,
    comboStrategy: "fallback",
    comboStickyLimit: 0,
    autoSwitch: false,
    modelRateLimitPolicy: optimized.rateLimitPolicy,
  });
  return { optimized, response };
}

// 统计某个供应商实际收到的 HTTP 请求次数。
function count(provider) {
  return upstreamRequests.filter((request) => request.provider === provider).length;
}

// 等待指定毫秒，用于真实熬过 p 的三秒冷却。
function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

describe("provider rate-limit real HTTP behavior", () => {
  it("跨模型跳过、跨供应商接管、全冷却零请求、到期恢复和手动解除均有效", async () => {
    // 三个候选中 p/a 和 p/b 同供应商，q/b 属于其他供应商。
    const candidates = [`${P_PROVIDER}/a`, `${P_PROVIDER}/b`, `${Q_PROVIDER}/b`];

    // 第一轮：p/a 真实收到 429，当前轮 p/b 必须被拦截，q/b 实际接管。
    const first = await runCombo(candidates);
    // 失败时输出真实响应体，避免只看到被组合层包装后的 500。
    if (first.response.status !== 200) console.error("[FIRST-ERROR-BODY]", await first.response.clone().text());
    expect(first.response.status).toBe(200);
    expect(count(P_PROVIDER)).toBe(1);
    expect(count(Q_PROVIDER)).toBe(1);

    // 第二轮：p/a 和 p/b 都在冷却，只能再次请求 q/b。
    const second = await runCombo(candidates);
    expect(second.response.status).toBe(200);
    expect(count(P_PROVIDER)).toBe(1);
    expect(count(Q_PROVIDER)).toBe(2);

    // q 制造一次真实 429，使两个供应商都进入冷却。
    qFailNext = true;
    const qLimited = await runCombo(candidates);
    // P1-7: 全部成员失败统一返回可重试的 503 + combo_unavailable，
    // 不再把最后的 429 透传给客户端；真实冷却仍由随后的快速失败路径验证。
    expect(qLimited.response.status).toBe(503);
    expect(Number(qLimited.response.headers.get("retry-after"))).toBeGreaterThan(0);
    const qLimitedBody = await qLimited.response.clone().json();
    expect(qLimitedBody.error.code).toBe("combo_unavailable");
    expect(count(P_PROVIDER)).toBe(1);
    expect(count(Q_PROVIDER)).toBe(3);

    // 记录全冷却前的请求总数，随后验证快速失败期间没有任何上游请求。
    const beforeBlocked = upstreamRequests.length;
    const blocked = await runCombo(candidates);
    expect(blocked.optimized.models).toEqual([]);
    expect(blocked.optimized.rateLimitAllCooling).toBe(true);
    expect(blocked.response.status).toBe(429);
    expect(Number(blocked.response.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(upstreamRequests).toHaveLength(beforeBlocked);

    // 等待 p 的三秒加 250ms 边界余量自然到期；q 的 60 秒仍应处于冷却。
    // 多等 750ms 只是给真实 HTTP 调度留余量，不改判定口径。
    await sleep(4000);
    const recoveredP = await runCombo(candidates);
    expect(recoveredP.response.status).toBe(200);
    expect(count(P_PROVIDER)).toBe(2);
    expect(count(Q_PROVIDER)).toBe(3);

    // 检查 p 的恢复统计，成功后连续次数清零且保留累计限流次数。
    const rowsAfterRecovery = listProviderRateLimits();
    const pRow = rowsAfterRecovery.find((row) => row.provider === P_PROVIDER);
    expect(pRow.active).toBe(false);
    expect(pRow.consecutive).toBe(0);
    expect(pRow.total).toBe(1);
    expect(pRow.lastRecoveryMs).toBeGreaterThan(3000);

    // 手动解除 q 后，只请求 q/b 应立即恢复，不需要等待 60 秒。
    clearProviderRateLimit(Q_PROVIDER);
    const recoveredQ = await runCombo([`${Q_PROVIDER}/b`]);
    expect(recoveredQ.response.status).toBe(200);
    expect(count(Q_PROVIDER)).toBe(4);

    // 输出可核对的真实 HTTP 证据。
    console.log("[PROVIDER-HTTP-EVIDENCE]", JSON.stringify({
      totalUpstreamRequests: upstreamRequests.length,
      pRequests: count(P_PROVIDER),
      qRequests: count(Q_PROVIDER),
      requests: upstreamRequests.map((request) => ({ provider: request.provider, model: request.upstreamModel })),
      finalStatuses: [first.response.status, second.response.status, qLimited.response.status, blocked.response.status, recoveredP.response.status, recoveredQ.response.status],
    }));
  }, 30000);
});
