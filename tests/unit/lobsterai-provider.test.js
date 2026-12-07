import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../open-sse/utils/proxyFetch.js", async (original) => ({
  ...await original(), proxyAwareFetch: vi.fn(),
}));

import { proxyAwareFetch } from "../../open-sse/utils/proxyFetch.js";
import { LOBSTERAI_CONFIG } from "../../open-sse/config/lobsterai.js";
import {
  buildLobsterAIHeaders,
  exchangeLobsterAICode,
  extractLobsterAIAuthCode,
  fetchLobsterAIQuota,
  lobsterJwtExpiresIn,
  parseLobsterAIModels,
  refreshLobsterAIToken,
} from "../../open-sse/shared/lobsterai/auth.js";
import { buildLobsterAIUsage, lobsterExpiryToIso } from "../../open-sse/services/usage/lobsterai.js";
import { LobsterAIExecutor, clearLobsterAIPresetCache } from "../../open-sse/executors/lobsterai.js";
import { getExecutor } from "../../open-sse/executors/index.js";
import { PROVIDERS } from "../../open-sse/config/providers.js";
import lobsterRegistry from "../../open-sse/providers/registry/lobsterai.js";
import lobsterai, { appendLobsterLoginParams, normalizeLobsterInviteCode, toLobsterLoopbackRedirect } from "../../src/lib/oauth/providers/lobsterai.js";
import { generateAuthData, getProvider } from "../../src/lib/oauth/providers/index.js";
import { LOBSTERAI_MODELS } from "../../open-sse/config/lobsterai.js";

const jwt = (claims) => `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;
const nowSec = () => Math.floor(Date.now() / 1000);
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

beforeEach(() => {
  vi.mocked(proxyAwareFetch).mockReset();
  clearLobsterAIPresetCache();
});
afterEach(() => vi.restoreAllMocks());

describe("LobsterAI OAuth provider (authorization code, loopback callback)", () => {
  it("is registered as an authorization_code provider", () => {
    expect(getProvider("lobsterai")).toBe(lobsterai);
    expect(lobsterai.flowType).toBe("authorization_code");
    expect(lobsterai.callbackPath).toBe("/auth/callback");
  });

  it("builds the portal login URL with params inside the hash route", () => {
    const url = lobsterai.buildAuthUrl(LOBSTERAI_CONFIG, "http://127.0.0.1:20128/auth/callback", "st8");
    expect(url.startsWith("https://lobsterai.youdao.com/portal#/login?")).toBe(true);
    const hashQuery = new URLSearchParams(new URL(url).hash.split("?")[1]);
    expect(hashQuery.get("source")).toBe("electron");
    expect(hashQuery.get("state")).toBe("st8");
    const redirect = new URL(hashQuery.get("redirect_uri"));
    // Portal guard: http + host 127.0.0.1 + /auth/callback + explicit port.
    expect(redirect.protocol).toBe("http:");
    expect(redirect.hostname).toBe("127.0.0.1");
    expect(redirect.pathname).toBe("/auth/callback");
    expect(redirect.port).toBe("20128");
    expect(redirect.searchParams.get("return_to")).toContain("electronLogin=success");
  });

  it("pre-fills a friend's invitation code on the portal login page", () => {
    const url = lobsterai.buildAuthUrl(LOBSTERAI_CONFIG, "http://127.0.0.1:20128/auth/callback", "st8", undefined, { invitationCode: " KXQ6Ut " });
    const hashQuery = new URLSearchParams(new URL(url).hash.split("?")[1]);
    expect(hashQuery.get("invitationCode")).toBe("KXQ6Ut");
    // The code is pre-filled on the portal and round-tripped in return_to;
    // no code is leaked into the callback's own query.
    const callback = new URL(hashQuery.get("redirect_uri"));
    expect(callback.searchParams.has("invitationCode")).toBe(false);
    expect(new URL(callback.searchParams.get("return_to")).hash).toContain("invitationCode=KXQ6Ut");
    expect(hashQuery.get("state")).toBe("st8");
  });

  it("drops a missing or malformed invitation code", () => {
    for (const meta of [undefined, {}, { invitationCode: "" }, { invitationCode: "abc" }, { invitationCode: "ABCDEFG" }, { invitationCode: "AB C1D" }, { invitationCode: 123456 }]) {
      const url = lobsterai.buildAuthUrl(LOBSTERAI_CONFIG, "http://127.0.0.1:20128/auth/callback", "st8", undefined, meta);
      expect(new URLSearchParams(new URL(url).hash.split("?")[1]).has("invitationCode")).toBe(false);
    }
    expect(normalizeLobsterInviteCode("a1B2c3")).toBe("a1B2c3");
    expect(normalizeLobsterInviteCode("a1B2c!")).toBe("");
  });

  it("routes /authorize meta (invitationCode) through generateAuthData", async () => {
    const data = await generateAuthData("lobsterai", "http://127.0.0.1:20128/auth/callback", { invitationCode: "KXQ6Ut" });
    const hashQuery = new URLSearchParams(new URL(data.authUrl).hash.split("?")[1]);
    expect(hashQuery.get("invitationCode")).toBe("KXQ6Ut");
    expect(hashQuery.get("state")).toBe(data.state);
  });

  it("static catalog carries both presets and the current free-tier ids", () => {
    const ids = LOBSTERAI_MODELS.map((m) => m.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ["yd-fast", "yd-ultra", "deepseek-flash", "kimi-k3", "MiniMax-M4", "qwen3.8-max", "glm-5.3"]) expect(ids).toContain(id);
    // Paid-plan-only rows now carry multipliers and lock/priority badges.
    for (const id of ["qwen4-max", "glm-5.4", "kimi-k3.1-pro-highspeed"]) expect(ids).toContain(id);
    expect(PROVIDERS.lobsterai?.models?.map?.((m) => m.id) ?? ids).toEqual(expect.arrayContaining(["yd-ultra"]));
  });

  it("forces any dashboard redirect onto the 127.0.0.1 loopback shape", () => {
    expect(toLobsterLoopbackRedirect("http://localhost:3000/callback")).toBe("http://127.0.0.1:3000/auth/callback");
    expect(toLobsterLoopbackRedirect("https://xr.example.com/callback")).toBe("http://127.0.0.1:20128/auth/callback");
    expect(appendLobsterLoginParams("https://a.example/p#/login?x=1", { y: "2" })).toBe("https://a.example/p#/login?x=1&y=2");
  });

  it("extracts the code from a pasted callback URL or a bare code", () => {
    expect(extractLobsterAIAuthCode("http://127.0.0.1:20128/auth/callback?return_to=https%3A%2F%2Fx&code=abc&state=s")).toBe("abc");
    expect(extractLobsterAIAuthCode("  rawcode ")).toBe("rawcode");
    expect(extractLobsterAIAuthCode("?code=q1&state=z")).toBe("q1");
  });

  it("exchanges the code and maps tokens without keeping the phone number", async () => {
    const access = jwt({ type: "access", exp: nowSec() + 30 * 86400 });
    vi.mocked(proxyAwareFetch).mockResolvedValueOnce(json({ code: 0, data: {
      accessToken: access, refreshToken: jwt({ type: "refresh" }),
      user: { yid: "y1", userId: 42, nickname: "龙虾用户", phone: "138****0000", accountMode: "personal" },
      quota: { planName: "免费" },
    } }));
    const data = await lobsterai.exchangeToken(LOBSTERAI_CONFIG, "http://127.0.0.1:1/auth/callback?code=c1&state=s");
    const [url, init] = vi.mocked(proxyAwareFetch).mock.calls[0];
    expect(url).toBe(LOBSTERAI_CONFIG.exchangeUrl);
    expect(JSON.parse(init.body)).toEqual({ authCode: "c1" });
    expect(init.headers[LOBSTERAI_CONFIG.versionHeader]).toBe(LOBSTERAI_CONFIG.clientVersion);
    const mapped = lobsterai.mapTokens(data);
    expect(mapped.accessToken).toBe(access);
    expect(mapped.displayName).toBe("龙虾用户");
    expect(mapped.expiresIn).toBeGreaterThan(29 * 86400);
    expect(mapped.providerSpecificData).toEqual({ userId: "42", yid: "y1", accountMode: "personal", planName: "免费" });
    expect(JSON.stringify(mapped)).not.toContain("138");
  });

  it("reports an invalid/expired code (40102) clearly", async () => {
    vi.mocked(proxyAwareFetch).mockResolvedValueOnce(json({ code: 40102, message: "无效或已过期的授权码", data: null }));
    await expect(exchangeLobsterAICode("bad")).rejects.toThrow(/invalid or expired/);
  });
});

describe("LobsterAI token refresh", () => {
  it("rotates both tokens", async () => {
    const access = jwt({ exp: nowSec() + 3600 });
    vi.mocked(proxyAwareFetch).mockResolvedValueOnce(json({ code: 0, data: { accessToken: access, refreshToken: "rt-2" } }));
    const out = await refreshLobsterAIToken("rt-1-rotate");
    expect(out).toMatchObject({ accessToken: access, refreshToken: "rt-2" });
    expect(out.expiresIn).toBeGreaterThan(3500);
    expect(JSON.parse(vi.mocked(proxyAwareFetch).mock.calls[0][1].body)).toEqual({ refreshToken: "rt-1-rotate" });
  });

  it("marks HTTP 401 / code 40100 as unrecoverable", async () => {
    vi.mocked(proxyAwareFetch).mockResolvedValueOnce(json({ code: 40100, message: "登录已过期" }, 401));
    expect(await refreshLobsterAIToken("rt-dead")).toEqual({ error: "unrecoverable_refresh_error", code: "40100" });
  });

  it("treats other failures as transient (null)", async () => {
    vi.mocked(proxyAwareFetch).mockResolvedValueOnce(json({ code: 50000 }, 500));
    expect(await refreshLobsterAIToken("rt-flaky")).toBeNull();
  });

  it("is wired into the executor and REFRESH_HANDLERS path", async () => {
    vi.mocked(proxyAwareFetch).mockResolvedValueOnce(json({ code: 0, data: { accessToken: "a2", refreshToken: "r2" } }));
    const ex = getExecutor("lobsterai");
    expect(ex).toBeInstanceOf(LobsterAIExecutor);
    const out = await ex.refreshCredentials({ refreshToken: "rt-exec" });
    expect(out.accessToken).toBe("a2");
  });
});

describe("LobsterAI quota, catalog and usage", () => {
  it("maps the HTTP-200 {code:-1} quota answer to a 401", async () => {
    vi.mocked(proxyAwareFetch).mockResolvedValueOnce(json({ code: -1, message: "未登录", data: null }));
    await expect(fetchLobsterAIQuota("bad")).rejects.toMatchObject({ status: 401 });
  });

  it("builds a free-credits row with its expiry", () => {
    const usage = buildLobsterAIUsage({
      planName: "免费", freeCreditsTotal: 300, freeCreditsUsed: 12.5, freeCreditsRemaining: 287.5,
      freeCreditsExpiresAt: "2026-12-18", hasPaidCredits: false,
    });
    expect(usage.plan).toBe("免费");
    expect(usage.quotas["免费积分"]).toMatchObject({ total: 300, used: 12.5, remaining: 287.5, unit: "credits", detailOnly: true });
    expect(usage.quotas["免费积分"].resetAt).toBe(lobsterExpiryToIso("2026-12-18"));
    expect(usage.quotas["积分余额"]).toMatchObject({ remaining: 287.5, isCreditBalance: true, summarizesDetail: true });
    expect(lobsterExpiryToIso("2026-12-18")).toBe("2026-12-18T15:59:59.000Z");
    expect(usage.isQuotaExceeded).toBe(false);
  });

  it("flags an exhausted or expired free pool", () => {
    expect(buildLobsterAIUsage({ freeCreditsTotal: 300, freeCreditsUsed: 300, freeCreditsRemaining: 0 }).isQuotaExceeded).toBe(true);
    expect(buildLobsterAIUsage({ freeCreditsTotal: 300, freeCreditsRemaining: 100, freeCreditsExpired: true }).quotas["免费积分"].remaining).toBe(0);
    expect(buildLobsterAIUsage({ monthlyCreditsLimit: 1000, monthlyCreditsUsed: 10 }).quotas["Monthly credits"].remaining).toBe(990);
  });

  it("keeps only accessible openai-format catalog rows", () => {
    const models = parseLobsterAIModels([
      { modelId: "glm-5.3-flash", modelName: "GLM-5.3-Flash", apiFormat: "openai", contextWindow: 1000000, accessible: true, supportsThinking: true },
      { modelId: "glm-5.4", modelName: "GLM-5.4", apiFormat: "openai", accessible: false },
      { modelId: "claude-x", apiFormat: "anthropic", accessible: true },
      { modelName: "no id" },
    ]);
    expect(models).toEqual([{ id: "glm-5.3-flash", name: "GLM-5.3-Flash", contextLength: 1000000, isReasoning: true }]);
  });

  it("keeps live multipliers without inventing a price for unlisted rows", () => {
    const models = parseLobsterAIModels([
      { modelId: "yd-fast", modelName: "Fast", accessible: true, creditCostFactor: 0.05 },
      { modelId: "glm-5.3-flashx", modelName: "FlashX", accessible: true, creditCostFactor: 0.15 },
      { modelId: "qwen4-max", modelName: "Qwen4-Max", accessible: true, creditCostFactor: 0 },
      { modelId: "glm-5.4", modelName: "GLM-5.4", accessible: true },
    ]);
    expect(models.find((m) => m.id === "yd-fast").rateMultiplier).toBe(0.05);
    expect(models.find((m) => m.id === "glm-5.3-flashx").rateMultiplier).toBe(0.15);
    expect(models.find((m) => m.id === "qwen4-max").rateMultiplier).toBeUndefined();
    expect(models.find((m) => m.id === "glm-5.4").rateMultiplier).toBeUndefined();
  });

  it("publishes the screenshot multipliers on static rows and the paid-tier flags", () => {
    const byId = Object.fromEntries(LOBSTERAI_MODELS.map((m) => [m.id, m]));
    for (const [id, n] of Object.entries({
      "yd-fast": 0.05, "yd-ultra": 0.71, "deepseek-flash": 0.05, "deepseek-v4-pro": 0.26,
      "qwen3.8-flash": 0.06, "glm-5.3-flashx": 0.15, "glm-5.3-flash": 0.06,
      "kimi-k3.1-pro": 0.88, "kimi-k2.8-preview": 0.73, "MiniMax-M4": 0.41,
      "MiniMax-M3.1-Flash": 0.11, "MiniMax-M3": 0.24,
      "doubao-seed-2-1-pro-260915": 0.68,
      "qwen4-max": 0.71, "glm-5.4": 1.08, "kimi-k3.1-pro-highspeed": 1.16,
    })) expect(byId[id]?.rateMultiplier, id).toBe(n);
    expect(byId["glm-5.3-flashx"].discountNote).toBe("限时6折");
    expect(byId["glm-5.4"]).toMatchObject({ subPriority: true, paidTier: true, discountNote: "限时85折" });
    expect(byId["qwen4-max"]).toMatchObject({ subPriority: true, paidTier: true });
    expect(byId["kimi-k3.1-pro-highspeed"]).toMatchObject({ subPriority: true, paidTier: true });
    for (const id of ["qwen3.8-omni-flash", "deepseek-v4-flash", "qwen3.8-max"]) {
      expect(byId[id].rateMultiplier, id).toBeUndefined();
    }
    const registry = lobsterRegistry.models.find((m) => m.id === "glm-5.4");
    expect(registry, "registry model").toBeDefined();
    expect(registry).toMatchObject({ rateMultiplier: 1.08, subPriority: true, paidTier: true });
  });

  it("reads JWT expiry", () => {
    expect(lobsterJwtExpiresIn(jwt({ exp: nowSec() + 100 }))).toBeGreaterThan(90);
    expect(lobsterJwtExpiresIn("not-a-jwt")).toBeUndefined();
  });
});

describe("LobsterAI executor", () => {
  it("registry forces streaming and carries the client identity headers", () => {
    expect(PROVIDERS.lobsterai.baseUrl).toBe(LOBSTERAI_CONFIG.chatUrl);
    expect(PROVIDERS.lobsterai.forceStream).toBe(true);
    const headers = new LobsterAIExecutor().buildHeaders({ accessToken: "tok" }, true);
    expect(headers.Authorization).toBe("Bearer tok");
    expect(headers[LOBSTERAI_CONFIG.capabilitiesHeader]).toContain("virtual-models-v1");
    expect(headers[LOBSTERAI_CONFIG.versionHeader]).toBe(LOBSTERAI_CONFIG.clientVersion);
    expect(headers["User-Agent"]).toContain("LobsterAI/");
    expect(buildLobsterAIHeaders("t").Authorization).toBe("Bearer t");
  });

  it("resolves a preset model before sending and tags the preset header", async () => {
    vi.mocked(proxyAwareFetch).mockImplementation(async (url, init) => {
      if (url === LOBSTERAI_CONFIG.presetResolveUrl("yd-fast")) {
        expect(JSON.parse(init.body).sessionId).toMatch(/^10r-/);
        return json({ code: 0, data: { modelId: "deepseek-flash", accessible: true } });
      }
      throw new Error(`unexpected ${url}`);
    });
    const ex = new LobsterAIExecutor();
    const seen = [];
    vi.spyOn(Object.getPrototypeOf(LobsterAIExecutor.prototype), "execute").mockImplementation(async (args) => {
      seen.push({ model: args.model, bodyModel: args.body.model, headers: ex.buildHeaders(args.credentials, true) });
      return { response: new Response("ok") };
    });
    const credentials = { accessToken: "tok", connectionId: "c1" };
    await ex.execute({ model: "yd-fast", body: { model: "yd-fast", messages: [] }, stream: true, credentials });
    await ex.execute({ model: "yd-fast", body: { model: "yd-fast", messages: [] }, stream: true, credentials });
    expect(vi.mocked(proxyAwareFetch)).toHaveBeenCalledTimes(1); // cached
    expect(seen[0]).toMatchObject({ model: "deepseek-flash", bodyModel: "deepseek-flash" });
    expect(seen[0].headers[LOBSTERAI_CONFIG.presetHeader]).toBe("balanced");
    expect(credentials.lobsterPreset).toBeUndefined();
  });

  it("passes concrete models through untouched", async () => {
    const ex = new LobsterAIExecutor();
    const spy = vi.spyOn(Object.getPrototypeOf(LobsterAIExecutor.prototype), "execute").mockResolvedValue({ response: new Response("ok") });
    await ex.execute({ model: "glm-5.3-flash", body: { model: "glm-5.3-flash" }, stream: true, credentials: { accessToken: "t" } });
    expect(spy.mock.calls[0][0].model).toBe("glm-5.3-flash");
    expect(vi.mocked(proxyAwareFetch)).not.toHaveBeenCalled();
  });
});
