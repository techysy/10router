// TeleAI 开放平台（星辰 MaaS）宿主侧接线契约：
// 引擎 registry 里没有 teleai（open-sse 边界闸门），所以 chat 必须靠宿主注入
// runtimeTransport 才能发到 api-maas。纯函数单测抓不到“忘了调用”，这里同时
// 断言 getProviderCredentials 真的把 transport 挂上了，以及 executor 拼出的
// URL/鉴权头符合官方约定（Bearer，且不额外拼 /chat/completions）。
import { describe, it, expect, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  updateProviderConnection: vi.fn(),
  getSettings: vi.fn(),
  getProxyPools: vi.fn(),
  validateApiKey: vi.fn(),
  resolveConnectionProxyConfig: vi.fn(),
  pickProxyPoolId: vi.fn(),
  getUsageForProvider: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: mocks.getProviderConnections,
  updateProviderConnection: mocks.updateProviderConnection,
  getSettings: mocks.getSettings,
  getProxyPools: mocks.getProxyPools,
  validateApiKey: mocks.validateApiKey,
}));
vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: mocks.resolveConnectionProxyConfig,
  pickProxyPoolId: mocks.pickProxyPoolId,
}));
vi.mock("@/shared/constants/providers.js", () => ({ FREE_PROVIDERS: {}, resolveProviderId: (p) => p }));
vi.mock("open-sse/services/usage.js", () => ({ getUsageForProvider: mocks.getUsageForProvider }));
vi.mock("../../src/sse/services/antigravityQuota.js", () => ({
  getAntigravityQuotaCache: vi.fn(), getAntigravityModelQuota: vi.fn(), getAntigravityModelFamily: vi.fn(),
}));
vi.mock("../../src/sse/services/tokenRefresh.js", () => ({ NEEDS_REAUTH_MESSAGE: "reauth" }));
vi.mock("../../src/sse/services/backgroundTokenRefresh.js", () => ({ SENSITIVE_PROVIDERS: new Set() }));

import { getProviderCredentials } from "../../src/sse/services/auth.js";
import {
  TELEAI_DEFAULT_BASE_URL,
  teleaiChatTransport,
  describeTeleaiProbeError,
} from "../../src/sse/services/teleaiRuntime.js";
import { DefaultExecutor } from "open-sse/executors/default.js";
import { PROVIDERS } from "open-sse/config/providers.js";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.resolveConnectionProxyConfig.mockResolvedValue({});
  mocks.getProxyPools.mockResolvedValue([]);
  mocks.updateProviderConnection.mockResolvedValue(undefined);
  mocks.getUsageForProvider.mockResolvedValue({ quotas: {} });
  mocks.getSettings.mockResolvedValue({});
});

describe("TeleAI 运行时 transport", () => {
  it("默认指向官方 /v1/chat/completions，Bearer 鉴权", () => {
    expect(teleaiChatTransport({ providerSpecificData: {} })).toEqual({
      baseUrl: `${TELEAI_DEFAULT_BASE_URL}/chat/completions`,
      format: "openai",
      auth: { combined: true, header: "Authorization", scheme: "bearer" },
    });
    expect(TELEAI_DEFAULT_BASE_URL).toBe("https://api-maas.teleai.com.cn/v1");
  });

  it("允许 https 的 baseUrl 覆盖（私有网关/反代），去掉尾部斜杠", () => {
    const rt = teleaiChatTransport({ providerSpecificData: { baseUrl: "https://gw.example.com/teleai/v1/" } });
    expect(rt.baseUrl).toBe("https://gw.example.com/teleai/v1/chat/completions");
  });

  it("非 https 或空白的 baseUrl 回落官方地址，避免把 key 明文发到 http", () => {
    expect(teleaiChatTransport({ providerSpecificData: { baseUrl: "http://gw.example.com/v1" } }).baseUrl)
      .toBe(`${TELEAI_DEFAULT_BASE_URL}/chat/completions`);
    expect(teleaiChatTransport({ providerSpecificData: { baseUrl: "   " } }).baseUrl)
      .toBe(`${TELEAI_DEFAULT_BASE_URL}/chat/completions`);
    expect(teleaiChatTransport(null).baseUrl).toBe(`${TELEAI_DEFAULT_BASE_URL}/chat/completions`);
  });
});

describe("getProviderCredentials 接线", () => {
  it("teleai 连接拿到 runtimeTransport，apiKey 原样保留（上游只要 Bearer）", async () => {
    mocks.getProviderConnections.mockResolvedValue([{
      id: "teleai-1", provider: "teleai", apiKey: "sk-teleai", priority: 1, isActive: true,
      providerSpecificData: {},
    }]);
    const res = await getProviderCredentials("teleai");
    expect(res.apiKey).toBe("sk-teleai");
    expect(res.runtimeTransport).toEqual({
      baseUrl: `${TELEAI_DEFAULT_BASE_URL}/chat/completions`,
      format: "openai",
      auth: { combined: true, header: "Authorization", scheme: "bearer" },
    });
  });

  it("teleagent（门户 cookie）不注入 chat transport，避免把 cookie 当 Bearer 发出去", async () => {
    mocks.getProviderConnections.mockResolvedValue([{
      id: "teleagent-1", provider: "teleagent", apiKey: "operationToken=abc", priority: 1, isActive: true,
      providerSpecificData: {},
    }]);
    const res = await getProviderCredentials("teleagent");
    expect(res.runtimeTransport).toBeUndefined();
  });

  it("其他供应商不受影响（loomy 之外不出现 teleai transport）", async () => {
    mocks.getProviderConnections.mockResolvedValue([{
      id: "openai-1", provider: "openai", apiKey: "sk-openai", priority: 1, isActive: true,
      providerSpecificData: {},
    }]);
    const res = await getProviderCredentials("openai");
    expect(res.runtimeTransport).toBeUndefined();
  });
});

describe("DefaultExecutor 消费 runtimeTransport", () => {
  it("引擎 registry 里确实没有 teleai（所以必须走宿主注入）", () => {
    expect(PROVIDERS.teleai).toBeUndefined();
  });

  it("拼出完整端点，且不再追加 /chat/completions 或 /responses", () => {
    const exec = new DefaultExecutor("teleai");
    const credentials = { apiKey: "sk-teleai", runtimeTransport: teleaiChatTransport({}) };
    expect(exec.buildUrl("Xing4.1-Preview", true, 0, credentials))
      .toBe(`${TELEAI_DEFAULT_BASE_URL}/chat/completions`);
  });

  it("鉴权头是 Bearer <API Key>，模型名大小写原样透传", () => {
    const exec = new DefaultExecutor("teleai");
    const credentials = { apiKey: "sk-teleai", runtimeTransport: teleaiChatTransport({}) };
    const url = exec.buildUrl("Xing4.1-Preview", true, 0, credentials);
    const headers = exec.buildHeaders(credentials, true, url, "Xing4.1-Preview", { messages: [] });
    expect(headers.Authorization).toBe("Bearer sk-teleai");
    expect(headers["x-api-key"]).toBeUndefined();
  });
});

describe("探活错误映射（非 OpenAI 错误体）", () => {
  it("401 带上上游 message，而不是只给 HTTP 401", () => {
    const body = JSON.stringify({ success: false, code: "10011021", httpStatus: 401, message: "协议入口 API Key 不能为空" });
    expect(describeTeleaiProbeError(401, body)).toBe("Invalid API key: 协议入口 API Key 不能为空");
  });

  it("402 明确提示额度/订阅问题", () => {
    expect(describeTeleaiProbeError(402, "")).toContain("quota exhausted");
  });

  it("其他状态保留状态码并尽量附上游说明；非 JSON 体不抛错", () => {
    expect(describeTeleaiProbeError(500, JSON.stringify({ message: "upstream boom" }))).toBe("HTTP 500: upstream boom");
    expect(describeTeleaiProbeError(502, "<html>bad gateway</html>")).toBe("HTTP 502");
    expect(describeTeleaiProbeError(403, "not json")).toBe("Invalid API key");
  });
});
