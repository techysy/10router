// TeleAI 开放平台的探活错误提示：
// 上游错误体不是 OpenAI 结构（{success:false,code,httpStatus,message}），旧实现
// 只按状态码给出 "HTTP 401"，用户看不到“Key 为空 / 未订阅”这类真正原因。
// 这里同时钉住两条探活路径：连接测试（testUtils）与面板“验证 Key”（validate 路由）。
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("@/lib/localDb", () => ({
  getProviderConnectionById: vi.fn(),
  updateProviderConnection: vi.fn(),
}));
vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: vi.fn(async () => ({})),
}));
vi.mock("@/lib/network/proxyTest", () => ({ testProxyUrl: vi.fn(async () => ({ ok: true })) }));
vi.mock("open-sse/services/usage.js", () => ({ getUsageForProvider: vi.fn() }));
vi.mock("open-sse/services/qoderModels.js", () => ({ resolveQoderModels: vi.fn() }));
vi.mock("@/lib/oauth/constants/oauth", () => ({
  GEMINI_CONFIG: {}, ANTIGRAVITY_CONFIG: {}, KIRO_CONFIG: {}, CLAUDE_CONFIG: {},
  CLINE_CONFIG: {}, KILOCODE_CONFIG: { apiBaseUrl: "https://x" }, KIMCHI_CONFIG: {}, CODEX_CONFIG: {},
}));
vi.mock("open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: vi.fn() }));

const { testApiKeyConnection } = await import("../../src/app/api/providers/[id]/test/testUtils.js");
const { POST: validate } = await import("../../src/app/api/providers/validate/route.js");

const KEY_EMPTY_BODY = JSON.stringify({
  success: false,
  code: "10011021",
  httpStatus: 401,
  message: "协议入口 API Key 不能为空",
});

function jsonRes(status, body = "") {
  return new Response(body, { status, headers: { "content-type": "application/json" } });
}

function conn(extra = {}) {
  return { provider: "teleai", apiKey: "sk-teleai", authType: "apikey", ...extra };
}

let fetchMock;
beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("连接测试（testApiKeyConnection）", () => {
  it("探 /v1/models 并用 Bearer 鉴权；成功即 valid", async () => {
    fetchMock.mockResolvedValue(jsonRes(200, '{"data":[]}'));
    const result = await testApiKeyConnection(conn());
    expect(result).toEqual({ valid: true, error: null });
    expect(fetchMock.mock.calls[0][0]).toBe("https://api-maas.teleai.com.cn/v1/models");
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe("Bearer sk-teleai");
  });

  it("401 时带上上游 message，而不是只有 HTTP 401", async () => {
    fetchMock.mockResolvedValue(jsonRes(401, KEY_EMPTY_BODY));
    const result = await testApiKeyConnection(conn());
    expect(result.valid).toBe(false);
    expect(result.error).toBe("Invalid API key: 协议入口 API Key 不能为空");
  });

  it("402 时提示额度/订阅，避免用户误以为 Key 失效", async () => {
    fetchMock.mockResolvedValue(jsonRes(402, '{"message":"insufficient balance"}'));
    const result = await testApiKeyConnection(conn());
    expect(result.valid).toBe(false);
    expect(result.error).toContain("quota exhausted");
  });
});

describe("面板验证 Key（POST /api/providers/validate）", () => {
  function req(body) {
    return { json: async () => body };
  }

  it("有效 Key 返回 valid=true", async () => {
    fetchMock.mockResolvedValue(jsonRes(200, '{"data":[]}'));
    const data = await (await validate(req({ provider: "teleai", apiKey: "sk-teleai" }))).json();
    expect(data).toEqual({ valid: true, error: null });
  });

  it("无效 Key 返回上游原文 + Invalid API key", async () => {
    fetchMock.mockResolvedValue(jsonRes(401, KEY_EMPTY_BODY));
    const data = await (await validate(req({ provider: "teleai", apiKey: "sk-bad" }))).json();
    expect(data.valid).toBe(false);
    expect(data.error).toBe("Invalid API key: 协议入口 API Key 不能为空");
  });

  it("网络失败仍报维护中（maintenance），不误判 Key 无效", async () => {
    fetchMock.mockRejectedValue(new TypeError("fetch failed"));
    const data = await (await validate(req({ provider: "teleai", apiKey: "sk-teleai" }))).json();
    expect(data.valid).toBe(false);
    expect(data.maintenance).toBe(true);
  });
});
