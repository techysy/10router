import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// usage 测试走 proxyFetch mock（同 glm-oauth.test.js）；OAuth 流程 stub 全局 fetch
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: vi.fn(),
}));

import { proxyAwareFetch } from "../../open-sse/utils/proxyFetch.js";
import zcodeCnOauthProvider from "../../src/lib/oauth/providers/zcode-cn.js";
import { getProvider } from "../../src/lib/oauth/providers/index.js";
import { ZCODE_CN_OAUTH_CONFIG } from "../../src/lib/oauth/constants/oauth.js";
import { PROVIDERS, PROVIDER_OAUTH } from "../../open-sse/providers/index.js";
import { USAGE_SUPPORTED_PROVIDERS } from "../../src/shared/constants/providers.js";
import { getUsageForProvider } from "../../open-sse/services/usage.js";
import { DefaultExecutor } from "../../open-sse/executors/default.js";
import { getProviderQuotaCategory } from "../../open-sse/config/providerCategories.js";
import { ERROR_RULES } from "../../open-sse/config/errorConfig.js";

const PLAN_JWT = "eyJhbGciOiJIUzI1NiJ9.eyJ1c2VyX2lkIjoiMzM4NDE3ODY1MTY5ODcwNDYifQ.sig";

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("zcode-cn registry entry（ZCode 国内线）", () => {
  it("声明 oauth 单模式且开启配额查询", () => {
    expect(USAGE_SUPPORTED_PROVIDERS).toContain("zcode-cn");
    expect(PROVIDER_OAUTH["zcode-cn"]).toBeDefined();
  });

  it("直连 zcode-plan anthropic 端点（无 CreditDaddy 网关）", () => {
    expect(PROVIDERS["zcode-cn"].baseUrl).toBe(
      "https://zcode.z.ai/api/v1/zcode-plan/anthropic/v1/messages",
    );
    expect(PROVIDERS["zcode-cn"].format).toBe("claude");
  });

  it("transport 指纹：UA 含 ZCode/ 子串 + 不发版本头 + Bearer 鉴权", () => {
    const t = PROVIDERS["zcode-cn"];
    expect(t.headers["User-Agent"]).toContain("ZCode/");
    expect(t.headers["X-ZCode-App-Version"]).toBeUndefined();
    expect(t.auth).toEqual({ combined: true, header: "Authorization", scheme: "bearer" });
  });

  it("声明 ZCode CLI 轮询 OAuth 端点（provider zai_cn，无 refresh 授权）", () => {
    expect(PROVIDER_OAUTH["zcode-cn"].cliInitUrl).toBe("https://zcode.z.ai/api/v1/oauth/cli/init");
    expect(PROVIDER_OAUTH["zcode-cn"].cliPollUrl).toBe("https://zcode.z.ai/api/v1/oauth/cli/poll");
    expect(PROVIDER_OAUTH["zcode-cn"].providerId).toBe("zai_cn");
    expect(PROVIDER_OAUTH["zcode-cn"].refresh).toBeUndefined();
    expect(ZCODE_CN_OAUTH_CONFIG.providerId).toBe("zai_cn");
  });

  it("已接入通用 OAuth provider 注册表（device_code 流程）", () => {
    expect(getProvider("zcode-cn")).toBe(zcodeCnOauthProvider);
    expect(getProvider("zcode-cn").flowType).toBe("device_code");
  });

  it("模型面 = Start Plan 目录 + 订阅档 glm-5.4（能力走 canonical 行）", () => {
    const models = PROVIDER_MODELS_IDS();
    // glm-5.4：2026-11-30 实测上游 1005（存在、Start Plan 权益外）——订阅档
    // 用户可用，登记不挡调度；glm-5.4-flash 3006（上游不认）不编造。
    expect(models).toEqual(["glm-5.3", "glm-5.4", "glm-5.3-flash"]);
    // 2026-12-25 ZCODE WEEKEND BUILD 活动窗元数据（不伪造 rateMultiplier: 0）
    const glm54 = PROVIDER_MODELS["zcode-cn"].find((m) => m.id === "glm-5.4");
    expect(glm54.promoFreeUntil).toBe("2026-12-28T09:00:00+08:00");
    expect(glm54.promoFreeNote).toContain("ZCODE WEEKEND BUILD");
    expect(glm54.rateMultiplier).toBeUndefined();
  });

  it("调度归类 PACK_ASSET（逐包 token 池硬到期）", () => {
    expect(getProviderQuotaCategory("zcode-cn")).toBe("pack_asset");
  });
});

// PROVIDER_MODELS 动态 import 进测试（顶层 import 会拖入 registry 全家桶，
// 沿用 glm-oauth.test.js 的按需取法）
import { PROVIDER_MODELS } from "../../open-sse/providers/index.js";
function PROVIDER_MODELS_IDS() {
  return (PROVIDER_MODELS["zcode-cn"] || []).map((m) => m.id);
}

describe("zcode-cn OAuth 流程（ZCode CLI 轮询协议，zai_cn 分支）", () => {
  let calls;

  beforeEach(() => {
    calls = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url, init = {}) => {
        const entry = { url: String(url), method: init.method || "GET", init };
        calls.push(entry);
        const u = new URL(url);

        if (u.href === "https://zcode.z.ai/api/v1/oauth/cli/init") {
          return jsonResponse({
            code: 0,
            data: {
              authorize_url: "https://zchat.z.ai/api/oauth/authorize?x=1",
              flow_id: "flow-456",
              poll_interval_sec: 2,
              expires_at: Math.floor(Date.now() / 1000) + 300,
            },
          });
        }
        if (u.pathname.startsWith("/api/v1/oauth/cli/poll/")) {
          if (globalThis.__zcodeCnPollState === "pending") {
            return jsonResponse({ code: 0, data: { status: "pending" } });
          }
          if (globalThis.__zcodeCnPollState === "failed") {
            return jsonResponse({ code: 0, data: { status: "failed" } });
          }
          // zai_cn 线 ready 载荷（2026-11-29 真实登录实测）：只发 plan JWT，
          // zai_cn 键为空对象、无 oauth access/refresh 对。
          return jsonResponse({
            code: 0,
            data: {
              status: "ready",
              token: PLAN_JWT,
              user: { user_id: "u-9", name: "YangYu", email: "13800000000@phone.local" },
              zai: {},
              bigmodel: {},
            },
          });
        }
        return jsonResponse({ code: 500, msg: `unexpected ${url}` }, 500);
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    delete globalThis.__zcodeCnPollState;
  });

  it("init 返回服务端生成的 authorize URL + flow id（provider zai_cn）", async () => {
    const device = await zcodeCnOauthProvider.requestDeviceCode(zcodeCnOauthProvider.config);
    expect(device.device_code).toBe("flow-456");
    expect(device.verification_uri).toBe("https://zchat.z.ai/api/oauth/authorize?x=1");
    expect(device._zcodePollToken).toEqual(expect.any(String));
    expect(device.interval).toBe(2);
    expect(calls[0].init.headers.Authorization).toMatch(/^Bearer /);
    expect(JSON.parse(calls[0].init.body)).toEqual({ provider: "zai_cn" });
  });

  it("pending 轮询态映射为 authorization_pending", async () => {
    globalThis.__zcodeCnPollState = "pending";
    const result = await zcodeCnOauthProvider.pollToken(zcodeCnOauthProvider.config, "flow-456", null, {
      _zcodePollToken: "t",
    });
    expect(result).toEqual({ ok: true, data: { error: "authorization_pending" } });
  });

  it("failed 轮询态映射为 access_denied（用户取消）", async () => {
    globalThis.__zcodeCnPollState = "failed";
    const result = await zcodeCnOauthProvider.pollToken(zcodeCnOauthProvider.config, "flow-456", null, {
      _zcodePollToken: "t",
    });
    expect(result.data.error).toBe("access_denied");
  });

  it("ready 态直接取顶层 plan JWT（不走业务换 key 链）", async () => {
    const result = await zcodeCnOauthProvider.pollToken(zcodeCnOauthProvider.config, "flow-456", null, {
      _zcodePollToken: "t",
    });

    expect(result.ok).toBe(true);
    expect(result.data.access_token).toBe(PLAN_JWT);
    // 只有 poll 一个请求——没有 glm 国际线那条 business login / api_keys 换 key 链
    // （init 是 requestDeviceCode 发的，不在这个用例里）
    expect(calls).toHaveLength(1);
  });

  it("mapTokens 存档 plan JWT + 账号身份（无 refresh token）", () => {
    const tokens = zcodeCnOauthProvider.mapTokens({
      access_token: PLAN_JWT,
      _zcodeUser: { user_id: "u-9", name: "YangYu", email: "13800000000@phone.local" },
    });

    expect(tokens.accessToken).toBe(PLAN_JWT);
    expect(tokens.refreshToken).toBeNull();
    expect(tokens.email).toBe("13800000000@phone.local");
    expect(tokens.displayName).toBe("YangYu");
    expect(tokens.providerSpecificData).toMatchObject({
      authMethod: "cli_poll",
      username: "YangYu",
      userId: "u-9",
    });
  });

  it("缺失 poll token 时干净失败（需重开登录流程）", async () => {
    const result = await zcodeCnOauthProvider.pollToken(zcodeCnOauthProvider.config, "flow-456", null, {});
    expect(result.data.error).toBe("access_denied");
  });
});

describe("zcode-cn executor + usage（指纹与配额解析）", () => {
  it("plan JWT 以 Bearer 发送 + 指纹 UA（无版本头、无 x-api-key）", () => {
    const executor = new DefaultExecutor("zcode-cn");
    const creds = { accessToken: PLAN_JWT, refreshToken: null };

    const url = executor.buildUrl("glm-5.3-flash", true, 0, creds);
    expect(url).toBe("https://zcode.z.ai/api/v1/zcode-plan/anthropic/v1/messages");

    const headers = executor.buildHeaders(creds, true, url, "glm-5.3-flash", {});
    expect(headers["Authorization"]).toBe(`Bearer ${PLAN_JWT}`);
    expect(headers["x-api-key"]).toBeUndefined();
    expect(headers["User-Agent"]).toContain("ZCode/");
    // 指纹硬墙：任何带版本号的 ZCode 头都不发
    expect(headers["X-ZCode-App-Version"]).toBeUndefined();
    expect(headers["X-Platform"]).toBeUndefined();
  });

  it("从不调度 token 刷新（plan JWT 无 exp，被吊销就重登）", async () => {
    const executor = new DefaultExecutor("zcode-cn");
    const result = await executor.refreshCredentials(
      { accessToken: PLAN_JWT, refreshToken: null },
      console,
    );
    expect(result).toBeNull();
  });

  it("GLM-5.4 指纹：UA 升至 ZCode/4.2.1 且 transformRequest 幂等前置双段 system 前缀", () => {
    const executor = new DefaultExecutor("zcode-cn");
    expect(PROVIDERS["zcode-cn"].headers["User-Agent"]).toBe("ZCode/4.2.1");
    expect(PROVIDERS["zcode-cn"].headers["X-ZCode-App-Version"]).toBeUndefined();

    // 缺失 system
    const r1 = executor.transformRequest("glm-5.4", { model: "glm-5.4", messages: [{ role: "user", content: "hi" }] });
    expect(r1.system).toHaveLength(2);
    expect(r1.system[0].text).toBe("You are ZCode, an interactive agent");
    expect(r1.system[1].text).toContain("You are an agent working with the user toward their goals");
    expect(r1.system[1].text).toContain("# Harness");

    // 幂等：二次调用不重复前置
    const r1Again = executor.transformRequest("glm-5.4", r1);
    expect(r1Again.system).toHaveLength(2);

    // 保留调用方 string system
    const r2 = executor.transformRequest("glm-5.4", {
      model: "glm-5.4",
      system: "Always reply PONG.",
      messages: [{ role: "user", content: "ping" }],
    });
    expect(r2.system).toHaveLength(3);
    expect(r2.system[2]).toEqual({ type: "text", text: "Always reply PONG." });

    // 保留调用方 array system
    const r3 = executor.transformRequest("glm-5.4", {
      model: "glm-5.4",
      system: [{ type: "text", text: "Custom A" }],
      messages: [{ role: "user", content: "ping" }],
    });
    expect(r3.system).toHaveLength(3);
    expect(r3.system[2]).toEqual({ type: "text", text: "Custom A" });

    // 不影响其他供应商
    const other = new DefaultExecutor("glm");
    const rOther = other.transformRequest("glm-5.4", { model: "glm-5.4", system: "Keep me", messages: [] });
    expect(rOther.system).toBe("Keep me");
  });

  it("billing/balance 逐包行（原始 token 数 + 到期）", async () => {
    proxyAwareFetch.mockResolvedValueOnce(
      jsonResponse({
        code: 0,
        msg: "",
        data: {
          server_time: 1795890357,
          plans: [
            {
              user_plan_id: "upl_1",
              plan_id: "zcode-v3-start-plan-1127",
              name: "ZCODE WEEKEND BUILD",
              status: "active",
              starts_at: 1795781004,
              ends_at: 1796000400,
              entitlements: [
                {
                  entitlement_id: "ent-1",
                  show_name: "GLM-5.3-Flash",
                  unit_type: "token",
                  grant_units: 300000000,
                  period: "one_time",
                  effective_at: 1795791600,
                },
              ],
            },
          ],
          balances: [
            {
              bucket_id: "b1",
              show_name: "GLM-5.3-Flash",
              unit_type: "token",
              total_units: 300000000,
              used_units: 7132199,
              remaining_units: 292867801,
              expires_at: Math.floor(Date.now() / 1000) + 3 * 86400, // 活包必须锚「现在+N 天」——写死 epoch 一过到期日即被过期过滤吞行（11-30 实爆）
              period: "one_time",
            },
          ],
        },
      }),
    );

    const usage = await getUsageForProvider(
      { provider: "zcode-cn", accessToken: PLAN_JWT, apiKey: null, providerSpecificData: {} },
      null,
    );
    expect(usage.plan).toBe("ZCODE WEEKEND BUILD");
    expect(usage.quotas["GLM-5.3-Flash"]).toMatchObject({
      used: 7132199,
      total: 300000000,
      remaining: 292867801,
      unlimited: false,
    });
    expect(usage.quotas["GLM-5.3-Flash"].remainingPercentage).toBeCloseTo(97.62, 1);
    expect(usage.quotas["GLM-5.3-Flash"].resetAt).toBeTruthy();
    // 请求形状：Bearer plan JWT + 指纹 UA + X-Device-Mid（balance 端点 2026-11-30
    // 起必带，裸打 400/3001——上游不校验一致性，随机 UUID 即可）
    expect(proxyAwareFetch).toHaveBeenCalledWith(
      "https://zcode.z.ai/api/v1/zcode-plan/billing/balance?app_version=3.14.3",
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: `Bearer ${PLAN_JWT}`,
          "User-Agent": expect.stringContaining("ZCode/"),
          "X-Device-Mid": expect.stringMatching(
            /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
          ),
        }),
      }),
      null,
    );
  });

  it("balances 未落时从 entitlements 派生待生效行", async () => {
    proxyAwareFetch.mockResolvedValueOnce(
      jsonResponse({
        code: 0,
        data: {
          plans: [
            {
              name: "ZCODE WEEKEND BUILD",
              status: "active",
              starts_at: Math.floor(Date.now() / 1000) - 100,
              ends_at: Math.floor(Date.now() / 1000) + 86400,
              entitlements: [
                {
                  entitlement_id: "ent-1",
                  show_name: "GLM-5.3-Flash",
                  unit_type: "token",
                  grant_units: 300000000,
                  period: "one_time",
                  effective_at: Math.floor(Date.now() / 1000) + 3600,
                },
              ],
            },
          ],
          balances: [],
        },
      }),
    );

    const usage = await getUsageForProvider(
      { provider: "zcode-cn", accessToken: PLAN_JWT, apiKey: null, providerSpecificData: {} },
      null,
    );
    const row = usage.quotas["GLM-5.3-Flash · 待生效"];
    expect(row).toBeTruthy();
    expect(row.remaining).toBe(0);
    expect(row.total).toBe(300000000);
  });

  it("已过期 one_time 包被丢弃（服务端不清过期行）", async () => {
    proxyAwareFetch.mockResolvedValueOnce(
      jsonResponse({
        code: 0,
        data: {
          plans: [],
          balances: [
            {
              show_name: "OLD PACK",
              unit_type: "token",
              total_units: 100,
              used_units: 0,
              remaining_units: 300000000,
              expires_at: Math.floor(Date.now() / 1000) - 100,
              period: "one_time",
            },
          ],
        },
      }),
    );

    const usage = await getUsageForProvider(
      { provider: "zcode-cn", accessToken: PLAN_JWT, apiKey: null, providerSpecificData: {} },
      null,
    );
    // 全部过期 → 不给 quotas 键，message 指路（同 lingxi 全空口径）
    expect(usage.quotas ?? {}).toEqual({});
    expect(usage.message).toContain("没有生效中的额度包");
  });

  it("401 → 提示重新登录（plan JWT 被吊销无 refresh）", async () => {
    proxyAwareFetch.mockResolvedValueOnce(jsonResponse({ code: 401 }, 401));
    const usage = await getUsageForProvider(
      { provider: "zcode-cn", accessToken: PLAN_JWT, apiKey: null, providerSpecificData: {} },
      null,
    );
    expect(usage.message).toContain("重新 OAuth 登录");
  });
});

describe("zcode-cn 错误分类（上游错误形状 2026-11-29 实测）", () => {
  // 上游全部以 HTTP 400/405 + {"code":N,"msg":...} 出现，裸 400 不在
  // ACCOUNT_SCOPED_4XX——三条 text 规则必须显式存在，否则撞进「请求自身
  // 4xx 不冷却」兜底：1005 该冷却的号不冷却、3012 该锁渠道的号被逐个撞。
  const rulesFor = (text) =>
    ERROR_RULES.filter(
      (r) => r.text && text.toLowerCase().includes(r.text.toLowerCase()) && r.provider === "zcode-cn",
    );

  it("1005 exceed quota limit → 账号级欠费长冷却（同 402）", () => {
    const rules = rulesFor("exceed quota limit");
    expect(rules).toHaveLength(1);
    expect(rules[0].cooldownMs).toBeGreaterThan(0);
  });

  it("3006 model not allowed → 请求自身问题，立即穿透", () => {
    const rules = rulesFor("model not allowed");
    expect(rules).toHaveLength(1);
    expect(rules[0].cooldownMs).toBe(0);
  });

  it("3012 This client is not supported → 渠道级指纹锁", () => {
    const rules = rulesFor("This client is not supported. Please use the official ZCode client.");
    expect(rules).toHaveLength(1);
    expect(rules[0].channelScope).toBe(true);
  });
});
