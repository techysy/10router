/**
 * AutoClaw（智谱澳龙）providers — `autoclaw` (intl, account-plane web OAuth,
 * paste-callback) and `autoclaw-cn` (+86 phone SMS two-step login): registry
 * wiring, the managed-layer signature + identity headers, the CN SMS
 * request shape (numeric code, trailing-slash login path), the intl OAuth
 * authorize/exchange shape, the rotating refresh with host ordering and the
 * 400002 → agent-refresh fallback, the executor's region routing / headers /
 * body shaping, the credits card and the daily sign-in claim.
 *
 * Protocol ported from hj01857655/AutoClaw2api (docs/dual-domain-protocol.md,
 * internal/{oauth,lanes,account}) and hubo1989/opencode-autoclaw-auth. No
 * network here — every upstream call is stubbed (global fetch before module
 * import, or an injected fetchImpl).
 */
import crypto from "node:crypto";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

import REGISTRY from "../../open-sse/providers/registry/index.js";
import { PROVIDERS, PROVIDER_MODELS, PROVIDER_OAUTH } from "../../open-sse/providers/index.js";
import {
  AUTOCLAW_APP_ID,
  AUTOCLAW_APP_KEY,
  AUTOCLAW_CN_SOURCE_ID,
  AUTOCLAW_SOURCE_ID,
  AUTOCLAW_BANNER,
  AUTOCLAW_CHAT_URL_CN,
  AUTOCLAW_CHAT_URL_INTL,
  AUTOCLAW_CN_HOST,
  AUTOCLAW_GLOBAL_HOST,
  stripAutoclawModelPrefix,
  autoclawRedirectUri,
} from "../../open-sse/shared/autoclaw/constants.js";
import {
  autoclawRegionOfToken,
  autoclawRegionFor,
  autoclawSourceId,
  autoclawSignHeaders,
  autoclawSmsCodeValue,
  bareToken,
  ensureAutoclawBanner,
  isTrustedAutoclawAuthorizeUrl,
  neutralizeForeignIdentity,
  normalizeAutoclawEffort,
  sanitizeAutoclawBody,
} from "../../open-sse/shared/autoclaw/client.js";
import { getThinkingLevels } from "../../open-sse/providers/thinkingLevels.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";

function fakeJwt(payload) {
  const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
  return `${b64({ alg: "HS256", typ: "JWT" })}.${b64(payload)}.fakesig`;
}
const future = () => Math.floor(Date.now() / 1000) + 24 * 3600;
const CN_ACCESS = fakeJwt({ source_id: "agent-autoclaw", exp: future(), device_id: "dev-cn" });
const CN_REFRESH = fakeJwt({ source_id: "agent-autoclaw", exp: future() + 86400 * 30, device_id: "dev-cn" });
const INTL_ACCESS = fakeJwt({ source_id: "autoclaw", exp: future(), device_id: "dev-intl" });
const INTL_REFRESH = fakeJwt({ source_id: "autoclaw", exp: future() + 86400 * 30, device_id: "dev-intl" });

function envelope(data, code = 0, msg = "ok", status = 200) {
  const body = { code, msg, data };
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  };
}
function rawResponse(status, text) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.reject(new Error("not json")),
    text: () => Promise.resolve(text),
  };
}
const headerOf = (opts, name) => {
  const h = opts?.headers || {};
  const key = Object.keys(h).find((k) => k.toLowerCase() === name.toLowerCase());
  return key ? h[key] : undefined;
};

const originalFetch = global.fetch;

describe("AutoClaw registry", () => {
  const intl = REGISTRY.find((e) => e.id === "autoclaw");
  const cn = REGISTRY.find((e) => e.id === "autoclaw-cn");

  it("registers both account systems as OAuth-category providers", () => {
    expect(intl).toBeDefined();
    expect(cn).toBeDefined();
    for (const e of [intl, cn]) {
      expect(e.category).toBe("oauth");
      expect(e.hasOAuth).toBe(true);
      expect(e.authModes).toEqual(["oauth"]);
      expect(e.features?.usage).toBe(true);
    }
  });

  it("points each card at its own chat gateway (CN has no /v1)", () => {
    expect(PROVIDERS["autoclaw"].baseUrl).toBe(AUTOCLAW_CHAT_URL_INTL);
    expect(PROVIDERS["autoclaw-cn"].baseUrl).toBe(AUTOCLAW_CHAT_URL_CN);
    expect(AUTOCLAW_CHAT_URL_INTL).toBe("https://autoglm-api.autoglm.ai/autoclaw-proxy/proxy/autoclaw/v1/chat/completions");
    expect(AUTOCLAW_CHAT_URL_CN).toBe("https://autoglm-acceleration-api.zhipuai.cn/autoclaw-proxy/proxy/autoclaw/chat/completions");
    expect(PROVIDERS["autoclaw"].format).toBe("openai");
  });

  // 客户端目录接口 autoclaw-model-config（2026-12-30 双线 live 读取）：
  // intl 6 行（Auto-Fast 0.7×，无 zai_glm-5.3-flashx）；CN 7 行（两账号交叉核验，
  // Auto-Fast 1×，含 zai_glm-5.3-flashx）。GLM-5.4 已由 zai_glm-x-preview 转为
  // zai_glm-5.4；GLM-5.3 仍为 zaicoding_glm-5.3。
  it("lists the six live upstream models on both cards, in the client's order", () => {
    const intlIds = [
      "zai_auto",
      "zai_auto-fast",
      "zai_glm-5.4",
      "zaicoding_glm-5.3",
      "zai_glm-5.3-flash",
      "zai_glm-5.3-flashx-legal",
    ];
    const cnIds = [
      "zai_auto",
      "zai_auto-fast",
      "zai_glm-5.4",
      "zaicoding_glm-5.3",
      "zai_glm-5.3-flash",
      "zai_glm-5.3-flashx",
      "zai_glm-5.3-flashx-legal",
    ];
    expect(PROVIDER_MODELS["autoclaw"].map((m) => m.id)).toEqual(intlIds);
    expect(PROVIDER_MODELS["autoclaw-cn"].map((m) => m.id)).toEqual(cnIds);
  });

  it("uses the client's own display names, not invented ones", () => {
    const names = Object.fromEntries(PROVIDER_MODELS["autoclaw-cn"].map((m) => [m.id, m.name]));
    expect(names).toEqual({
      "zai_auto": "Auto",
      "zai_auto-fast": "Auto-Fast",
      "zai_glm-5.4": "GLM-5.4",
      "zaicoding_glm-5.3": "GLM-5.3",
      "zai_glm-5.3-flash": "GLM-5.3-Flash",
      "zai_glm-5.3-flashx": "GLM-5.3-FlashX",
      "zai_glm-5.3-flashx-legal": "GLM-5.3-FlashX-Legal",
    });
    // Flash 不是免费档：上游给它 creditCostFactor 0.5 / 消耗「低」，
    // 旧名「（免费）」会让用户以为不扣积分。
    expect(names["zai_glm-5.3-flash"]).not.toContain("免费");
  });

  it("carries the published creditCostFactor as rateMultiplier and the 消耗 tier alongside it", () => {
    // 两个事实都来自同一份目录，都是上游给的数字/档位，不是我们推算的。
    // 双线差异（2026-12-30 live）：Auto-Fast 在 intl 为 0.7×、CN 为 1×。
    const expected = {
      autoclaw: {
        "zai_auto": [0.4, "low"],
        "zai_auto-fast": [0.7, "medium"],
        "zai_glm-5.4": [2.25, "high"],
        "zaicoding_glm-5.3": [2.25, "high"],
        "zai_glm-5.3-flash": [0.5, "low"],
        "zai_glm-5.3-flashx-legal": [1.4, "medium"],
      },
      "autoclaw-cn": {
        "zai_auto": [0.4, "low"],
        "zai_auto-fast": [1, "medium"],
        "zai_glm-5.4": [2.25, "high"],
        "zaicoding_glm-5.3": [2.25, "high"],
        "zai_glm-5.3-flash": [0.5, "low"],
        "zai_glm-5.3-flashx": [1.4, "medium"],
        "zai_glm-5.3-flashx-legal": [1.4, "medium"],
      },
    };
    for (const p of ["autoclaw", "autoclaw-cn"]) {
      for (const m of PROVIDER_MODELS[p]) {
        expect([p, m.id, m.rateMultiplier, m.creditLevel]).toEqual([p, m.id, ...expected[p][m.id]]);
      }
      // 没有一行是 0x——0 会被 ModelRow 渲染成绿色 free，等于宣称不扣积分。
      for (const m of PROVIDER_MODELS[p]) expect(m.rateMultiplier).toBeGreaterThan(0);
    }
  });

  it("marks 限时半价 on exactly the two rows the client badges, as a note not a number", () => {
    // 官方只说「半价」，没给折后倍率。写 rateMultiplier 1.125 会假装知道
    // 绝对值（且与目录公布的 2.25 冲突），所以走 discountNote 承载原文。
    // CN 新增的 zai_glm-5.3-flashx 携带「限时专属」。
    const intlNoted = Object.fromEntries(
      PROVIDER_MODELS["autoclaw"].filter((m) => m.discountNote).map((m) => [m.id, m.discountNote]),
    );
    expect(intlNoted).toEqual({
      "zai_glm-5.4": "限时半价",
      "zaicoding_glm-5.3": "限时半价",
    });
    const cnNoted = Object.fromEntries(
      PROVIDER_MODELS["autoclaw-cn"].filter((m) => m.discountNote).map((m) => [m.id, m.discountNote]),
    );
    expect(cnNoted).toEqual({
      "zai_glm-5.4": "限时半价",
      "zaicoding_glm-5.3": "限时半价",
      "zai_glm-5.3-flashx": "限时专属",
    });
    for (const id of ["zai_glm-5.4", "zaicoding_glm-5.3"]) {
      const m = PROVIDER_MODELS["autoclaw-cn"].find((x) => x.id === id);
      expect(m.rateMultiplier).toBe(2.25);
    }
  });

  it("carries the fixed TokenServer loopback redirect for the intl OAuth", () => {
    expect(PROVIDER_OAUTH["autoclaw"].redirectUri).toBe("http://localhost:18432/auth/callback-zai");
    expect(autoclawRedirectUri("zai")).toBe("http://localhost:18432/auth/callback-zai");
  });

  it("declares the catalog's per-row window / output and the low/high/max reasoning variants", () => {
    // 2026-12-30 双线 live：所有模型的 contextWindow / maxTokens 均为 1,048,576 / 131,072。
    for (const p of ["autoclaw", "autoclaw-cn"]) {
      for (const m of PROVIDER_MODELS[p]) {
        const caps = getCapabilitiesForModel(p, m.id);
        expect([p, m.id, caps.reasoning, caps.contextWindow, caps.maxOutput])
          .toEqual([p, m.id, true, 1_048_576, 131_072]);
        expect(getThinkingLevels(p, m.id)).toEqual(["low", "high", "max"]);
      }
    }
  });

  it("declares vision per the catalog's input array, text-only where the image call fails", () => {
    // 五行目录 input 含 image，四象限判别图实测答对四色（prompt_tokens 59→161）；
    // zaicoding_glm-5.3 目录 input:["text"]，带图实测 500 → 必须 false，
    // 否则组合会把图片派给它然后拿到解析失败（Loomy #179 同类）。
    for (const p of ["autoclaw", "autoclaw-cn"]) {
      for (const m of PROVIDER_MODELS[p]) {
        expect([m.id, getCapabilitiesForModel(p, m.id).vision])
          .toEqual([m.id, m.id !== "zaicoding_glm-5.3"]);
      }
    }
  });
});

describe("AutoClaw wire helpers", () => {
  it("signs X-Auth-Sign = md5(appId&ts&appKey)", () => {
    const now = 1_790_000_000_000;
    const h = autoclawSignHeaders(now);
    const ts = String(Math.floor(now / 1000));
    expect(h["X-Auth-Appid"]).toBe(AUTOCLAW_APP_ID);
    expect(h["X-Auth-TimeStamp"]).toBe(ts);
    expect(h["X-Auth-Sign"]).toBe(crypto.createHash("md5").update(`${AUTOCLAW_APP_ID}&${ts}&${AUTOCLAW_APP_KEY}`).digest("hex"));
  });

  it("routes by the JWT source_id claim (agent* = CN), card id only as fallback", () => {
    expect(autoclawRegionOfToken(CN_REFRESH)).toBe("cn");
    expect(autoclawRegionOfToken(INTL_REFRESH)).toBe("intl");
    expect(autoclawRegionOfToken("not-a-jwt")).toBeNull();
    // A CN token stored under the intl card still routes to CN.
    expect(autoclawRegionFor("autoclaw", { refreshToken: CN_REFRESH })).toBe("cn");
    expect(autoclawRegionFor("autoclaw-cn", { accessToken: "opaque" })).toBe("cn");
    expect(autoclawRegionFor("autoclaw", {})).toBe("intl");
    // An access token whose family says nothing (intl-minted autoclawaccess_token)
    // must not flip a CN card to intl — region falls through to card/psd.
    const fakeJwt = (claims) => `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.y`;
    const refreshedAccess = fakeJwt({ source_id: "autoclawaccess_token" });
    expect(autoclawRegionFor("autoclaw-cn", { accessToken: refreshedAccess })).toBe("cn");
    expect(autoclawRegionFor("autoclaw", { accessToken: refreshedAccess })).toBe("intl");
    expect(autoclawRegionFor("autoclaw", { accessToken: fakeJwt({ source_id: "agent_x" }) })).toBe("cn");
    expect(autoclawRegionFor("autoclaw", { accessToken: refreshedAccess, providerSpecificData: { region: "cn" } })).toBe("cn");
    expect(bareToken("Bearer Bearer abc")).toBe("abc");
  });

  it("sends all-digit SMS codes as numbers", () => {
    expect(autoclawSmsCodeValue("012345")).toBe(12345);
    expect(autoclawSmsCodeValue(" 654321 ")).toBe(654321);
    expect(autoclawSmsCodeValue("ab12")).toBe("ab12");
  });

  it("strips the zai_/zaicoding_ prefix for the body model", () => {
    expect(stripAutoclawModelPrefix("zai_auto")).toBe("auto");
    expect(stripAutoclawModelPrefix("zai_auto-fast")).toBe("auto-fast");
    expect(stripAutoclawModelPrefix("zaicoding_glm-5.3")).toBe("glm-5.3");
    expect(stripAutoclawModelPrefix("glm-5.3")).toBe("glm-5.3");
  });

  it("only trusts https authorize URLs on Z.AI / Zhipu domains", () => {
    expect(isTrustedAutoclawAuthorizeUrl("https://chatglm.cn/oauth?state=x", "zai")).toBe(true);
    expect(isTrustedAutoclawAuthorizeUrl("https://chat.z.ai/oauth?state=x", "zai")).toBe(true);
    expect(isTrustedAutoclawAuthorizeUrl("https://www.chatglm.cn/oauth?state=x", "zai")).toBe(true);
    expect(isTrustedAutoclawAuthorizeUrl("https://evilz.ai/?state=x", "zai")).toBe(false);
    expect(isTrustedAutoclawAuthorizeUrl("https://chat.z.ai.evil.com/?state=x", "zai")).toBe(false);
    expect(isTrustedAutoclawAuthorizeUrl("https://accounts.google.com/o/oauth2/auth?state=x", "zai")).toBe(false);
    expect(isTrustedAutoclawAuthorizeUrl("https://chat.z.ai/?state=x", "google")).toBe(true); // unknown vendor normalizes to zai
    expect(isTrustedAutoclawAuthorizeUrl("http://chat.z.ai/?state=x", "zai")).toBe(false);
    expect(isTrustedAutoclawAuthorizeUrl("https://evil.example/?state=x", "zai")).toBe(false);
    expect(isTrustedAutoclawAuthorizeUrl("https://chat.z.ai:8443/?state=x", "zai")).toBe(false);
  });

  it("injects the 2.x banner and neutralizes foreign harness identities", () => {
    const { text, hits } = neutralizeForeignIdentity("You are Claude Code, built on Anthropic's Claude Agent SDK.");
    expect(hits).toContain("you are claude code");
    expect(text).not.toMatch(/claude code/i);
    const out = ensureAutoclawBanner([{ role: "system", content: "You are Cline, a coder." }, { role: "user", content: "hi" }]);
    expect(out[0].content.startsWith(AUTOCLAW_BANNER)).toBe(true);
    expect(out[0].content).not.toMatch(/you are cline/i);
    const hermes = ensureAutoclawBanner([{ role: "system", content: "You are Hermes Agent, built by Nous Research." }, { role: "user", content: "hi" }]);
    expect(hermes[0].content.startsWith(AUTOCLAW_BANNER)).toBe(true);
    expect(hermes[0].content).not.toMatch(/you are hermes agent/i);
    const noSys = ensureAutoclawBanner([{ role: "user", content: "hi" }]);
    expect(noSys[0]).toEqual({ role: "system", content: AUTOCLAW_BANNER });
  });

  it("sanitizes the body: max_tokens family + unsupported fields gone, effort clamped", () => {
    const original = {
      model: "zai_auto",
      messages: [{ role: "user", content: "hi" }],
      max_tokens: 100,
      max_completion_tokens: 100,
      max_output_tokens: 100,
      n: 2,
      seed: 7,
      parallel_tool_calls: true,
      reasoning_effort: "medium",
      stream: true,
    };
    const out = sanitizeAutoclawBody(original, "zai_auto");
    for (const f of ["max_tokens", "max_completion_tokens", "max_output_tokens", "n", "seed", "parallel_tool_calls"]) {
      expect(out[f]).toBeUndefined();
    }
    expect(out.model).toBe("auto");
    expect(out.reasoning_effort).toBe("high");
    expect(out.stream).toBe(true);
    expect(original.max_tokens).toBe(100); // caller's object untouched
    expect(normalizeAutoclawEffort("xhigh")).toBe("max");
    expect(normalizeAutoclawEffort("minimal")).toBe("low");
  });
});

describe("AutoClaw CN — phone SMS login", () => {
  it("sends the code on the CN account host with signed CN identity headers", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(envelope({}));
    const { sendAutoclawCnSms } = await import("../../src/lib/oauth/providers/autoclaw-cn.js");
    const r = await sendAutoclawCnSms("+8613800138000", { fetchImpl });
    expect(r.phone).toBe("13800138000");
    const [url, opts] = fetchImpl.mock.calls[0];
    expect(url).toBe(`${AUTOCLAW_CN_HOST}/userapi/v1/agent-send-code`);
    const body = JSON.parse(opts.body);
    expect(body).toMatchObject({ source_id: "agent", phone: "13800138000" });
    expect(typeof body.device_id).toBe("string");
    expect(body.device_id).toMatch(/^[0-9a-f]{64}$/);
    expect(headerOf(opts, "User-Agent")).toBe("AutoClaw/2.1.0");
    expect(headerOf(opts, "X-Channel")).toBe("AutoClaw26");
    expect(headerOf(opts, "X-Auth-Appid")).toBe(AUTOCLAW_APP_ID);
    expect(headerOf(opts, "X-Auth-Sign")).toMatch(/^[0-9a-f]{32}$/);
    expect(headerOf(opts, "X-Harness-Type")).toBeUndefined();
  });

  it("rejects malformed phone numbers before any network call", async () => {
    const fetchImpl = vi.fn();
    const { sendAutoclawCnSms } = await import("../../src/lib/oauth/providers/autoclaw-cn.js");
    await expect(sendAutoclawCnSms("12345", { fetchImpl })).rejects.toThrow(/手机号/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("logs in on agent-login/ (trailing slash) with a NUMERIC code and builds the connection", async () => {
    const fetchImpl = vi.fn(async (url) => {
      if (url.endsWith("/userapi/v1/agent-login/")) {
        return envelope({ access_token: CN_ACCESS, refresh_token: CN_REFRESH, user_id: "u-42" });
      }
      if (url.endsWith("/userapi/v1/user-profile")) return envelope({ user_name: "", user_phone: "13800138000" });
      throw new Error(`unexpected ${url}`);
    });
    const { loginAutoclawCnBySms, autoclawCnConnectionPayload } = await import("../../src/lib/oauth/providers/autoclaw-cn.js");
    const r = await loginAutoclawCnBySms({ phone: "13800138000", code: "123456" }, { fetchImpl });
    const [url, opts] = fetchImpl.mock.calls[0];
    expect(url).toBe(`${AUTOCLAW_CN_HOST}/userapi/v1/agent-login/`);
    const body = JSON.parse(opts.body);
    expect(body.code).toBe(123456);
    expect(typeof body.code).toBe("number");
    expect(r.accessToken).toBe(CN_ACCESS);
    expect(r.refreshToken).toBe(CN_REFRESH);
    expect(r.userId).toBe("u-42");
    expect(r.expiresIn).toBeGreaterThan(3600);

    const payload = autoclawCnConnectionPayload(r);
    expect(payload.provider).toBe("autoclaw-cn");
    expect(payload.authType).toBe("oauth");
    expect(payload.email).toBe("autoclaw-u-42");
    expect(payload.name).toBe("138****8000");
    expect(payload.providerSpecificData.region).toBe("cn");
    expect(Date.parse(payload.expiresAt)).toBeGreaterThan(Date.now());
  });

  it("surfaces a wrong code (630202) as a readable error", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(envelope(null, 630202, "验证码错误"));
    const { loginAutoclawCnBySms } = await import("../../src/lib/oauth/providers/autoclaw-cn.js");
    await expect(loginAutoclawCnBySms({ phone: "13800138000", code: "000000" }, { fetchImpl })).rejects.toThrow(/验证码错误/);
  });
});

describe("AutoClaw intl — captcha-gated web OAuth (paste-callback)", () => {
  beforeEach(async () => {
    const { _resetAutoclawFlows } = await import("../../src/lib/oauth/providers/autoclaw.js");
    _resetAutoclawFlows();
  });

  it("reads the Aliyun captcha config from the global account host", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(envelope({ enabled: true, region: "ga", prefix: "sq51tr", scene_id: "18vhnjxl", captcha_supplier: "aliyun" }));
    const { autoclawCaptchaConfig } = await import("../../src/lib/oauth/providers/autoclaw.js");
    const cfg = await autoclawCaptchaConfig({ fetchImpl });
    expect(fetchImpl.mock.calls[0][0]).toBe(`${AUTOCLAW_GLOBAL_HOST}/userapi/overseasv1/oauth-captcha-config`);
    expect(cfg).toEqual({ enabled: true, region: "ga", prefix: "sq51tr", sceneId: "18vhnjxl", supplier: "aliyun" });
  });

  it("mints the authorize URL with the captcha receipt and the registered loopback redirect", async () => {
    const authorize = "https://chat.z.ai/oauth/authorize?client_id=x&state=up-state-1";
    const fetchImpl = vi.fn().mockResolvedValue(envelope({ oauth_url: authorize }));
    const { startAutoclawOAuth } = await import("../../src/lib/oauth/providers/autoclaw.js");
    const r = await startAutoclawOAuth({ vendor: "zai", captchaVerifyParam: "receipt-1" }, { fetchImpl });
    expect(r.authUrl).toBe(authorize);
    expect(r.redirectUri).toBe("http://localhost:18432/auth/callback-zai");
    expect(typeof r.flowId).toBe("string");

    const [url, opts] = fetchImpl.mock.calls[0];
    expect(url).toBe(`${AUTOCLAW_GLOBAL_HOST}/userapi/overseasv1/zai-oauth-url`);
    const body = JSON.parse(opts.body);
    expect(body).toMatchObject({
      navigate_uri: "http://localhost:18432/auth/callback-zai",
      ali_captcha_verify_param: "receipt-1",
      source_id: "autoclaw",
    });
    expect(body.device_id).toMatch(/^[0-9a-f]{64}$/);
    expect(headerOf(opts, "X-Channel")).toBe("AutoClaw4");
    expect(headerOf(opts, "User-Agent")).toBe("AutoClaw/1.18.1");
  });

  it("explains a missing captcha receipt (upstream 400001) instead of a raw code", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(envelope(null, 400001, "请求数据有问题,请检查后重试"));
    const { startAutoclawOAuth } = await import("../../src/lib/oauth/providers/autoclaw.js");
    await expect(startAutoclawOAuth({ vendor: "zai" }, { fetchImpl })).rejects.toThrow(/滑块安全验证/);
  });

  it("refuses an authorize URL on an unexpected host", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(envelope({ oauth_url: "https://phish.example/auth?state=s" }));
    const { startAutoclawOAuth } = await import("../../src/lib/oauth/providers/autoclaw.js");
    await expect(startAutoclawOAuth({ vendor: "zai", captchaVerifyParam: "r" }, { fetchImpl })).rejects.toThrow(/host/);
  });

  it("exchanges the pasted callback on oauth-login and builds the connection", async () => {
    const calls = [];
    const fetchImpl = vi.fn(async (url, opts) => {
      calls.push([url, opts]);
      if (url.endsWith("-oauth-url")) return envelope({ oauth_url: "https://chatglm.cn/oauth/authorize?state=st-9" });
      if (url.endsWith("-oauth-login")) return envelope({ access_token: INTL_ACCESS, refresh_token: INTL_REFRESH, user_id: "g-7" });
      if (url.endsWith("/userapi/v1/user-profile")) return envelope({ user_name: "Ada", email: "ada@example.com" });
      throw new Error(`unexpected ${url}`);
    });
    const { startAutoclawOAuth, completeAutoclawOAuth, autoclawIntlConnectionPayload } =
      await import("../../src/lib/oauth/providers/autoclaw.js");
    const flow = await startAutoclawOAuth({ vendor: "zai", captchaVerifyParam: "r" }, { fetchImpl });
    const r = await completeAutoclawOAuth(
      { flowId: flow.flowId, callbackUrl: "http://localhost:18432/auth/callback-zai?code=code-abc&state=st-9" },
      { fetchImpl },
    );

    const login = calls.find(([u]) => u.endsWith("/userapi/overseasv1/zai-oauth-login"));
    expect(login).toBeDefined();
    const loginBody = JSON.parse(login[1].body);
    expect(loginBody).toMatchObject({
      code: "code-abc",
      state: "st-9",
      navigate_uri: "http://localhost:18432/auth/callback-zai",
      source_id: "autoclaw",
    });
    // url and login carry the same device_id (bound into the JWT)
    const urlCall = calls.find(([u]) => u.endsWith("-oauth-url"));
    expect(loginBody.device_id).toBe(JSON.parse(urlCall[1].body).device_id);

    const payload = autoclawIntlConnectionPayload(r);
    expect(payload.provider).toBe("autoclaw");
    expect(payload.authType).toBe("oauth");
    expect(payload.accessToken).toBe(INTL_ACCESS);
    expect(payload.refreshToken).toBe(INTL_REFRESH);
    expect(payload.email).toBe("ada@example.com");
    expect(payload.displayName).toBe("Ada");
    expect(payload.providerSpecificData).toMatchObject({ region: "intl", vendor: "zai", userId: "g-7" });
    expect(Date.parse(payload.expiresAt)).toBeGreaterThan(Date.now() + 3600 * 1000);

    // The flow is single-use.
    await expect(completeAutoclawOAuth({ flowId: flow.flowId, callbackUrl: "x?code=a&state=st-9" }, { fetchImpl }))
      .rejects.toThrow(/过期/);
  });

  it("rejects a callback whose state does not match the minted one", async () => {
    const fetchImpl = vi.fn(async (url) => {
      if (url.endsWith("-oauth-url")) return envelope({ oauth_url: "https://chat.z.ai/auth?state=good" });
      throw new Error(`unexpected ${url}`);
    });
    const { startAutoclawOAuth, completeAutoclawOAuth } = await import("../../src/lib/oauth/providers/autoclaw.js");
    const flow = await startAutoclawOAuth({ vendor: "zai", captchaVerifyParam: "r" }, { fetchImpl });
    await expect(completeAutoclawOAuth({ flowId: flow.flowId, callbackUrl: "http://localhost:18432/auth/callback-zai?code=c&state=evil" }, { fetchImpl }))
      .rejects.toThrow(/state/);
    expect(fetchImpl.mock.calls.some(([u]) => u.endsWith("-oauth-login"))).toBe(false);
  });

  it("parses callback URLs, bare query strings and provider errors", async () => {
    const { parseAutoclawCallback } = await import("../../src/lib/oauth/providers/autoclaw.js");
    expect(parseAutoclawCallback("http://localhost:18432/auth/callback-zai?code=a&state=b")).toEqual({ code: "a", state: "b" });
    expect(parseAutoclawCallback("code=a&state=b")).toEqual({ code: "a", state: "b" });
    expect(() => parseAutoclawCallback("http://localhost:18432/?error=access_denied")).toThrow(/access_denied/);
    expect(() => parseAutoclawCallback("")).toThrow();
  });
});

describe("refreshAutoclawToken (host order + 400002 fallback + rotation)", () => {
  beforeEach(() => {
    vi.resetModules();
    global.fetch = originalFetch;
  });
  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("refreshes a CN (agent*) token on the CN host first and returns the rotated pair", async () => {
    const newAccess = fakeJwt({ source_id: "agent-autoclaw", exp: future() });
    const fetchMock = vi.fn().mockResolvedValue(envelope({ access_token: newAccess, refresh_token: "rt-rotated", refresh: true }));
    global.fetch = fetchMock;
    const { refreshAutoclawToken } = await import("open-sse/services/tokenRefresh/providers.js");
    const r = await refreshAutoclawToken(CN_REFRESH, { region: "intl" });
    expect(r.accessToken).toBe(newAccess);
    expect(r.refreshToken).toBe("rt-rotated");
    expect(r.expiresIn).toBeGreaterThan(3600);
    const [url, opts] = fetchMock.mock.calls[0];
    expect(url).toBe(`${AUTOCLAW_CN_HOST}/userapi/v1/refresh`);
    const body = JSON.parse(opts.body);
    expect(body).toMatchObject({ source_id: "agent", device_id: "dev-cn", refresh_token: CN_REFRESH });
  });

  it("falls back to /agent-refresh on business code 400002", async () => {
    const newAccess = fakeJwt({ source_id: "autoclaw", exp: future() });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(envelope(null, 400002, "Middleware sign error"))
      .mockResolvedValueOnce(envelope({ access_token: newAccess }));
    global.fetch = fetchMock;
    const { refreshAutoclawToken } = await import("open-sse/services/tokenRefresh/providers.js");
    const r = await refreshAutoclawToken(INTL_REFRESH);
    expect(fetchMock.mock.calls[0][0]).toBe(`${AUTOCLAW_GLOBAL_HOST}/userapi/v1/refresh`);
    expect(fetchMock.mock.calls[1][0]).toBe(`${AUTOCLAW_GLOBAL_HOST}/userapi/v1/agent-refresh`);
    expect(r.accessToken).toBe(newAccess);
    // No new refresh_token in the response → keep the current one.
    expect(r.refreshToken).toBe(INTL_REFRESH);
  });

  it("classifies a dead login (401) as invalid_grant", async () => {
    const fetchMock = vi.fn().mockResolvedValue(rawResponse(401, "Unauthorized"));
    global.fetch = fetchMock;
    const { refreshAutoclawToken } = await import("open-sse/services/tokenRefresh/providers.js");
    const r = await refreshAutoclawToken(fakeJwt({ source_id: "autoclaw", n: 1 }));
    expect(r).toEqual({ error: "invalid_grant" });
  });

  it("treats 400000 用户未登录 on every host as a dead login, but not when one host is only transient", async () => {
    const dead = () => envelope(null, 400000, "用户未登录，请重新登录");
    const fetchMock = vi.fn().mockImplementation(async () => dead());
    global.fetch = fetchMock;
    const { refreshAutoclawToken } = await import("open-sse/services/tokenRefresh/providers.js");
    expect(await refreshAutoclawToken(fakeJwt({ source_id: "agent-x", n: 5 }))).toEqual({ error: "invalid_grant" });
    expect(fetchMock.mock.calls[0][0]).toBe(`${AUTOCLAW_CN_HOST}/userapi/v1/refresh`);
    expect(fetchMock.mock.calls[1][0]).toBe(`${AUTOCLAW_GLOBAL_HOST}/userapi/v1/refresh`);

    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(dead()).mockResolvedValueOnce(rawResponse(502, "<html>bad gateway</html>"));
    expect(await refreshAutoclawToken(fakeJwt({ source_id: "agent-x", n: 6 }))).toBeNull();
  });

  it("dedupes concurrent refreshes of the same token (single-use rotation)", async () => {
    const newAccess = fakeJwt({ source_id: "autoclaw", exp: future() });
    const fetchMock = vi.fn().mockResolvedValue(envelope({ access_token: newAccess, refresh_token: "rt-x" }));
    global.fetch = fetchMock;
    const { refreshAutoclawToken } = await import("open-sse/services/tokenRefresh/providers.js");
    const rt = fakeJwt({ source_id: "autoclaw", n: 2 });
    const [a, b] = await Promise.all([refreshAutoclawToken(rt), refreshAutoclawToken(rt)]);
    expect(a).toEqual(b);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("is wired into the refresh handler table for both cards", async () => {
    const fetchMock = vi.fn().mockResolvedValue(envelope({ access_token: INTL_ACCESS, refresh_token: "rt-y" }));
    global.fetch = fetchMock;
    const { refreshTokenByProvider } = await import("open-sse/services/tokenRefresh.js");
    const r = await refreshTokenByProvider("autoclaw-cn", { refreshToken: fakeJwt({ source_id: "autoclaw", n: 3 }) });
    expect(r.refreshToken).toBe("rt-y");
  });
});

// Issue #78: the account plane mints the token FAMILY from the request body's
// source_id ("agent" → agent* = CN, "autoclaw" → autoclaw* = intl), and
// autoclawRegionOfToken reads that same prefix. A constant "autoclaw" therefore
// re-minted CN accounts into the intl family on the first refresh, which flipped
// their region and sent chat to the wrong domain → [401] Invalid token loop.
describe("AutoClaw source_id follows the region (issue #78)", () => {
  it("autoclawSourceId maps cn → agent, everything else → autoclaw", async () => {
    const { autoclawSourceId } = await import("open-sse/shared/autoclaw/client.js");
    expect(autoclawSourceId("cn")).toBe(AUTOCLAW_CN_SOURCE_ID);
    expect(AUTOCLAW_CN_SOURCE_ID).toBe("agent");
    expect(autoclawSourceId("intl")).toBe(AUTOCLAW_SOURCE_ID);
    expect(autoclawSourceId(undefined)).toBe(AUTOCLAW_SOURCE_ID);
    expect(autoclawSourceId(null)).toBe(AUTOCLAW_SOURCE_ID);
  });

  it("refreshes a CN token with source_id 'agent' and the minted pair stays in the CN family", async () => {
    // The stub replays the upstream rule: the body's source_id decides the
    // family of BOTH tokens it hands back.
    const fetchImpl = vi.fn(async (_url, opts) => {
      const sid = JSON.parse(opts.body).source_id;
      return envelope({
        access_token: fakeJwt({ source_id: `${sid}access_token`, exp: future(), device_id: "dev-cn" }),
        refresh_token: fakeJwt({ source_id: `${sid}refresh_token`, exp: future() + 86400 * 30, device_id: "dev-cn" }),
      });
    });
    const { refreshAutoclawCredentials } = await import("open-sse/shared/autoclaw/client.js");
    const r = await refreshAutoclawCredentials(CN_REFRESH, { region: "cn", fetchImpl });
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body).source_id).toBe("agent");
    // The whole point: the region chain survives the rotation.
    expect(autoclawRegionOfToken(r.accessToken)).toBe("cn");
    expect(autoclawRegionOfToken(r.refreshToken)).toBe("cn");
    expect(autoclawRegionFor("autoclaw", r)).toBe("cn");
  });

  it("keeps sending 'autoclaw' for an intl refresh (OAuth accounts belong to that family)", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(envelope({ access_token: INTL_ACCESS, refresh_token: "rt-2" }));
    const { refreshAutoclawCredentials } = await import("open-sse/shared/autoclaw/client.js");
    await refreshAutoclawCredentials(INTL_REFRESH, { region: "intl", fetchImpl });
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body).source_id).toBe("autoclaw");
  });

  it("sends 'agent' on the CN SMS code + login bodies too", async () => {
    const { sendAutoclawSmsCode, loginAutoclawBySms } = await import("open-sse/shared/autoclaw/client.js");
    const fetchImpl = vi.fn().mockResolvedValue(envelope({ access_token: CN_ACCESS, refresh_token: CN_REFRESH, user_id: "u-1" }));
    await sendAutoclawSmsCode("13800138000", { fetchImpl });
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body).source_id).toBe("agent");
    await loginAutoclawBySms({ phone: "13800138000", code: "123456" }, { fetchImpl });
    expect(JSON.parse(fetchImpl.mock.calls[1][1].body).source_id).toBe("agent");
  });

  it("signs in daily on the CN family and keeps intl on the autoclaw family", async () => {
    const { claimAutoclawDailySignin } = await import("open-sse/shared/autoclaw/client.js");
    const ok = vi.fn().mockResolvedValue(envelope({ success: true, reward_points: 200, continuous_days: 2 }));
    await claimAutoclawDailySignin(CN_ACCESS, { region: "cn", fetchImpl: ok });
    expect(JSON.parse(ok.mock.calls[0][1].body)).toMatchObject({ task_id: "daily_signin", source_id: "agent" });
    await claimAutoclawDailySignin(INTL_ACCESS, { region: "intl", fetchImpl: ok });
    expect(JSON.parse(ok.mock.calls[1][1].body)).toMatchObject({ task_id: "daily_signin", source_id: "autoclaw" });
  });
});

describe("AutoclawExecutor", () => {
  beforeEach(() => {
    vi.resetModules();
    global.fetch = originalFetch;
  });
  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("is registered for both cards", async () => {
    const { getExecutor } = await import("open-sse/executors/index.js");
    const { AutoclawExecutor } = await import("open-sse/executors/autoclaw.js");
    expect(getExecutor("autoclaw")).toBeInstanceOf(AutoclawExecutor);
    expect(getExecutor("autoclaw-cn")).toBeInstanceOf(AutoclawExecutor);
  });

  it("routes by the token's region, not the card", async () => {
    const { AutoclawExecutor } = await import("open-sse/executors/autoclaw.js");
    const intl = new AutoclawExecutor("autoclaw");
    expect(intl.buildUrl("zai_auto", true, 0, { accessToken: INTL_ACCESS })).toBe(AUTOCLAW_CHAT_URL_INTL);
    expect(intl.buildUrl("zai_auto", true, 0, { accessToken: CN_ACCESS })).toBe(AUTOCLAW_CHAT_URL_CN);
    const cn = new AutoclawExecutor("autoclaw-cn");
    expect(cn.buildUrl("zai_auto", true, 0, { accessToken: "opaque" })).toBe(AUTOCLAW_CHAT_URL_CN);
  });

  it("builds signed headers with the full route model and CN agent id", async () => {
    const { AutoclawExecutor } = await import("open-sse/executors/autoclaw.js");
    const ex = new AutoclawExecutor("autoclaw-cn");
    const h = ex.buildHeaders({ accessToken: `Bearer ${CN_ACCESS}` }, true, AUTOCLAW_CHAT_URL_CN, "zaicoding_glm-5.3", { model: "glm-5.3" });
    expect(h.Authorization).toBe(`Bearer ${CN_ACCESS}`);
    expect(h["X-Authorization"]).toBe(`Bearer ${CN_ACCESS}`);
    expect(h["X-Request-Model"]).toBe("zaicoding_glm-5.3");
    expect(h["X-Agent-Id"]).toBe("main");
    expect(h["X-Channel"]).toBe("AutoClaw26");
    expect(h["User-Agent"]).toBe("AutoClaw/2.1.0");
    expect(h["X-Auth-Sign"]).toMatch(/^[0-9a-f]{32}$/);
    expect(h["X-Request-Id"]).toMatch(/^[0-9a-f]{32}$/);
    expect(h["X-Harness-Type"]).toBeUndefined();
    expect(h.Accept).toBe("text/event-stream");

    const hi = new AutoclawExecutor("autoclaw").buildHeaders({ accessToken: INTL_ACCESS }, false, "", "zai_auto", {});
    expect(hi["X-Agent-Id"]).toBeUndefined();
    expect(hi["X-Channel"]).toBe("AutoClaw4");
    expect(hi["User-Agent"]).toBe("AutoClaw/1.18.1");
  });

  it("transformRequest strips max_tokens, prefixes and injects the banner", async () => {
    const { AutoclawExecutor } = await import("open-sse/executors/autoclaw.js");
    const ex = new AutoclawExecutor("autoclaw");
    const out = ex.transformRequest("zai_auto-fast", {
      model: "zai_auto-fast",
      messages: [{ role: "user", content: "hi" }],
      max_tokens: 4096,
      stream: true,
    });
    expect(out.max_tokens).toBeUndefined();
    expect(out.model).toBe("auto-fast");
    expect(out.messages[0]).toEqual({ role: "system", content: AUTOCLAW_BANNER });
  });

  it("execute() posts the shaped request to the region's gateway", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } }));
    global.fetch = fetchMock;
    const { AutoclawExecutor } = await import("open-sse/executors/autoclaw.js");
    const ex = new AutoclawExecutor("autoclaw-cn");
    const { response, url } = await ex.execute({
      model: "zai_glm-5.3-flash",
      body: { model: "zai_glm-5.3-flash", messages: [{ role: "user", content: "hi" }], max_completion_tokens: 10, stream: true },
      stream: true,
      credentials: { accessToken: CN_ACCESS },
    });
    expect(response.status).toBe(200);
    expect(url).toBe(AUTOCLAW_CHAT_URL_CN);
    const [, opts] = fetchMock.mock.calls[0];
    const sent = JSON.parse(opts.body);
    expect(sent.model).toBe("glm-5.3-flash");
    expect(sent.max_completion_tokens).toBeUndefined();
    expect(headerOf(opts, "X-Request-Model")).toBe("zai_glm-5.3-flash");
  });

  it("refreshCredentials routes through refreshAutoclawToken", async () => {
    const fetchMock = vi.fn().mockResolvedValue(envelope({ access_token: INTL_ACCESS, refresh_token: "rt-exec" }));
    global.fetch = fetchMock;
    const { AutoclawExecutor } = await import("open-sse/executors/autoclaw.js");
    const r = await new AutoclawExecutor("autoclaw").refreshCredentials({ refreshToken: fakeJwt({ source_id: "autoclaw", n: 4 }) }, null);
    expect(r.refreshToken).toBe("rt-exec");
    expect(await new AutoclawExecutor("autoclaw").refreshCredentials({}, null)).toBeNull();
  });
});

describe("AutoClaw credits card + daily sign-in", () => {
  // 北京业务日（上游按 +08:00 翻牌），签到卡 biz_date 必须等于它
  const bjToday = () => new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);

  it("reports the wallet total, non-zero category wallets and the sign-in state", async () => {
    const fetchImpl = vi.fn(async (url) => {
      if (url.includes("/agent-assetmgr/api/v2/wallets")) {
        return envelope({
          total_balance: 1200,
          wallets: [
            { public_wallet_type: "reward", display_name: "奖励积分", balance: 800 },
            { public_wallet_type: "daily", balance: 400 },
            { public_wallet_type: "subscription", balance: 0 },
          ],
        });
      }
      if (url.includes("/asset-operation/api/v2/checkin/card")) {
        return envelope({
          biz_date: bjToday(),
          card_visible: true,
          claim_status: "claimed",
          claimed_amount: 200,
          daily: { streak: { current_streak_days: 3 } },
        });
      }
      if (url.includes("autoclaw-task-list")) {
        return envelope([{ task_id: "daily_signin", status: "completed", reward_points: 200 }]);
      }
      throw new Error(`unexpected ${url}`);
    });
    const { getAutoclawUsage } = await import("open-sse/services/usage/autoclaw.js");
    const u = await getAutoclawUsage("autoclaw-cn", { accessToken: CN_ACCESS }, null, { fetchImpl });
    expect(fetchImpl.mock.calls[0][0]).toBe(`${AUTOCLAW_CN_HOST}/agent-assetmgr/api/v2/wallets?biz_app_id=autoclaw`);
    expect(u.plan).toBe("AutoClaw CN");
    expect(u.quotas["Balance （积分）"].total).toBe(1200);
    expect(u.quotas["奖励积分"].total).toBe(800);
    expect(u.quotas["每日积分"].total).toBe(400);
    expect(u.quotas["订阅积分"]).toBeUndefined();
    expect(u.autoclaw.dailySignin).toEqual({ done: true, reward: 200 });
    // 新版签到卡是权威口径：连签天数直接来自卡面（旧任务行要靠文案正则猜）
    expect(u.quotas["每日签到"].checkinToday).toBe(true);
    expect(u.quotas["每日签到"].streakDays).toBe(3);
  });

  it("falls back to the legacy task list when the new check-in card is unreadable", async () => {
    const fetchImpl = vi.fn(async (url) => {
      if (url.includes("/agent-assetmgr/api/v2/wallets")) {
        return envelope({ total_balance: 1200, wallets: [] });
      }
      if (url.includes("/asset-operation/api/v2/checkin/card")) {
        return rawResponse(404, "page not found");
      }
      if (url.includes("autoclaw-task-list")) {
        return envelope([{ task_id: "daily_signin", status: "completed", reward_points: 200, status_description: "已签到 2 天" }]);
      }
      throw new Error(`unexpected ${url}`);
    });
    const { getAutoclawUsage } = await import("open-sse/services/usage/autoclaw.js");
    const u = await getAutoclawUsage("autoclaw-cn", { accessToken: CN_ACCESS }, null, { fetchImpl });
    expect(u.autoclaw.dailySignin).toEqual({ done: true, reward: 200 });
    expect(u.quotas["每日签到"].streakDays).toBe(2);
  });

  it("never reports an unreadable wallet as zero", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(rawResponse(401, "nope"));
    const { getAutoclawUsage } = await import("open-sse/services/usage/autoclaw.js");
    const u = await getAutoclawUsage("autoclaw", { accessToken: INTL_ACCESS }, null, { fetchImpl });
    expect(u.quotas).toEqual({});
    expect(u.message).toMatch(/登录已失效/);
  });

  it("claims through the new check-in endpoint on the token's region", async () => {
    const claimCard = vi.fn().mockResolvedValue({ claimed: true, already: false, points: 200, streak: 3, message: "已签到 +200" });
    const checkAndRefreshToken = vi.fn(async (_p, c) => ({ ...c, accessToken: CN_ACCESS }));
    const { claimAutoclawCheckin } = await import("../../src/sse/services/autoclawCheckin.js");
    const { autoclawRegionFor } = await import("open-sse/shared/autoclaw/client.js");
    const r = await claimAutoclawCheckin(
      { id: "c1", provider: "autoclaw", accessToken: "stale", refreshToken: CN_REFRESH },
      {
        deps: {
          checkAndRefreshToken,
          autoclawRegionFor,
          claimAutoclawCheckinCard: claimCard,
          fetchAutoclawCheckinCard: vi.fn().mockResolvedValue(null),
          fetchAutoclawLedgers: vi.fn().mockResolvedValue({}),
        },
      },
    );
    expect(r.claimed).toBe(true);
    expect(checkAndRefreshToken).toHaveBeenCalledWith("autoclaw", expect.objectContaining({ connectionId: "c1" }));
    expect(claimCard).toHaveBeenCalledWith(CN_ACCESS, expect.objectContaining({ region: "cn" }));
  });

  it("reports 'already' from the check-in card without spending the day", async () => {
    const claimCard = vi.fn();
    const checkAndRefreshToken = vi.fn(async (_p, c) => ({ ...c, accessToken: CN_ACCESS }));
    const { claimAutoclawCheckin } = await import("../../src/sse/services/autoclawCheckin.js");
    const { autoclawRegionFor } = await import("open-sse/shared/autoclaw/client.js");
    const r = await claimAutoclawCheckin(
      { id: "c2", provider: "autoclaw", accessToken: "stale", refreshToken: CN_REFRESH },
      {
        deps: {
          checkAndRefreshToken,
          autoclawRegionFor,
          claimAutoclawCheckinCard: claimCard,
          fetchAutoclawCheckinCard: vi.fn().mockResolvedValue({
            biz_date: bjToday(),
            claim_status: "claimed",
            claimed_amount: 200,
            daily: { streak: { current_streak_days: 5 } },
          }),
          fetchAutoclawLedgers: vi.fn().mockResolvedValue({}),
        },
      },
    );
    expect(r).toMatchObject({ claimed: false, already: true, points: 200, streak: 5 });
    expect(claimCard).not.toHaveBeenCalled();
  });

  it("the ledger (second layer) also short-circuits the claim", async () => {
    const claimCard = vi.fn();
    const checkAndRefreshToken = vi.fn(async (_p, c) => ({ ...c, accessToken: CN_ACCESS }));
    const { claimAutoclawCheckin } = await import("../../src/sse/services/autoclawCheckin.js");
    const { autoclawRegionFor } = await import("open-sse/shared/autoclaw/client.js");
    const r = await claimAutoclawCheckin(
      { id: "c3", provider: "autoclaw", accessToken: "stale", refreshToken: CN_REFRESH },
      {
        deps: {
          checkAndRefreshToken,
          autoclawRegionFor,
          claimAutoclawCheckinCard: claimCard,
          fetchAutoclawCheckinCard: vi.fn().mockResolvedValue(null),
          fetchAutoclawLedgers: vi.fn().mockResolvedValue({
            entries: [{ mutation_type: "credit", description: "每日签到", occurred_at: `${bjToday()}T01:06:03+08:00` }],
          }),
        },
      },
    );
    expect(r).toMatchObject({ claimed: false, already: true });
    expect(claimCard).not.toHaveBeenCalled();
  });

  it("falls back to the legacy task endpoint only when the new one fails at transport level", async () => {
    const claimCard = vi.fn().mockResolvedValue({ claimed: false, already: false, points: 0, streak: 0, transport: true, message: "签到失败（HTTP 404）" });
    const legacy = vi.fn().mockResolvedValue({ claimed: true, already: false, points: 200, streak: 1, message: "已签到 +200" });
    const checkAndRefreshToken = vi.fn(async (_p, c) => ({ ...c, accessToken: CN_ACCESS }));
    const { claimAutoclawCheckin } = await import("../../src/sse/services/autoclawCheckin.js");
    const { autoclawRegionFor } = await import("open-sse/shared/autoclaw/client.js");
    const r = await claimAutoclawCheckin(
      { id: "c4", provider: "autoclaw", accessToken: "stale", refreshToken: CN_REFRESH },
      {
        deps: {
          checkAndRefreshToken,
          autoclawRegionFor,
          claimAutoclawCheckinCard: claimCard,
          claimAutoclawDailySignin: legacy,
          fetchAutoclawCheckinCard: vi.fn().mockResolvedValue(null),
          fetchAutoclawLedgers: vi.fn().mockResolvedValue({}),
        },
      },
    );
    expect(r.claimed).toBe(true);
    expect(legacy).toHaveBeenCalledWith(CN_ACCESS, expect.objectContaining({ region: "cn" }));
  });

  it("never re-tries the legacy endpoint after a real business failure", async () => {
    const claimCard = vi.fn().mockResolvedValue({ claimed: false, already: false, points: 0, streak: 0, message: "不满足签到条件" });
    const legacy = vi.fn();
    const checkAndRefreshToken = vi.fn(async (_p, c) => ({ ...c, accessToken: CN_ACCESS }));
    const { claimAutoclawCheckin } = await import("../../src/sse/services/autoclawCheckin.js");
    const { autoclawRegionFor } = await import("open-sse/shared/autoclaw/client.js");
    const r = await claimAutoclawCheckin(
      { id: "c5", provider: "autoclaw", accessToken: "stale", refreshToken: CN_REFRESH },
      {
        deps: {
          checkAndRefreshToken,
          autoclawRegionFor,
          claimAutoclawCheckinCard: claimCard,
          claimAutoclawDailySignin: legacy,
          fetchAutoclawCheckinCard: vi.fn().mockResolvedValue(null),
          fetchAutoclawLedgers: vi.fn().mockResolvedValue({}),
        },
      },
    );
    expect(r.claimed).toBe(false);
    expect(r.message).toBe("不满足签到条件");
    expect(legacy).not.toHaveBeenCalled();
  });

  it("parses the legacy task-complete response (claimed / already)", async () => {
    const { claimAutoclawDailySignin } = await import("open-sse/shared/autoclaw/client.js");
    const ok = vi.fn().mockResolvedValue(envelope({ success: true, reward_points: 200, continuous_days: 2 }));
    const r1 = await claimAutoclawDailySignin(INTL_ACCESS, { region: "intl", fetchImpl: ok });
    expect(ok.mock.calls[0][0]).toBe(`${AUTOCLAW_GLOBAL_HOST}/autoclaw-proxy/proxy/autoclaw-task-complete`);
    expect(JSON.parse(ok.mock.calls[0][1].body)).toEqual({ task_id: "daily_signin", source_id: "autoclaw" });
    expect(r1).toMatchObject({ claimed: true, points: 200, streak: 2 });
    const again = vi.fn().mockResolvedValue(envelope({ success: false, already_completed: true }));
    expect((await claimAutoclawDailySignin(INTL_ACCESS, { fetchImpl: again })).already).toBe(true);
  });

  it("uses the Beijing calendar day for the done map", async () => {
    const { dayKey } = await import("../../src/sse/services/autoclawCheckin.js");
    // 2026-11-24 17:00 UTC = 2026-11-25 01:00 Beijing
    expect(dayKey(Date.UTC(2026, 10, 24, 17, 0, 0))).toBe("2026-11-25");
  });
});

describe("AutoClaw 新版签到卡（asset-operation v2）", () => {
  // 上游按 +08:00 翻牌，签到卡的 biz_date 必须等于北京业务日
  const bjToday = () => new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);

  it("reads the check-in card from the asset-operation plane", async () => {
    const { fetchAutoclawCheckinCard } = await import("open-sse/shared/autoclaw/client.js");
    const fetchImpl = vi.fn(async () => envelope({ biz_date: bjToday(), card_visible: true, claim_status: "unclaimed", claimed_amount: 0 }));
    const card = await fetchAutoclawCheckinCard(INTL_ACCESS, { region: "intl", fetchImpl });
    expect(fetchImpl.mock.calls[0][0]).toBe(`${AUTOCLAW_GLOBAL_HOST}/asset-operation/api/v2/checkin/card`);
    expect(card.claim_status).toBe("unclaimed");
  });

  it("fails over to the next domain when the home one does not know the token (410000)", async () => {
    const { fetchAutoclawCheckinCard } = await import("open-sse/shared/autoclaw/client.js");
    const fetchImpl = vi.fn(async (url) => {
      if (url.startsWith(AUTOCLAW_GLOBAL_HOST)) return envelope({}, 410000, "用户未登录");
      return envelope({ biz_date: bjToday(), card_visible: true, claim_status: "claimed", claimed_amount: 200 });
    });
    const card = await fetchAutoclawCheckinCard(INTL_ACCESS, { region: "intl", fetchImpl });
    expect(card.claim_status).toBe("claimed");
    expect(fetchImpl.mock.calls.length).toBeGreaterThan(1);
  });

  it("treats an invisible card as 'no check-in activity', not as a read failure", async () => {
    const { fetchAutoclawCheckinCard } = await import("open-sse/shared/autoclaw/client.js");
    const fetchImpl = vi.fn(async () => envelope({ biz_date: bjToday(), card_visible: false, claim_status: "unclaimed" }));
    expect(await fetchAutoclawCheckinCard(INTL_ACCESS, { region: "intl", fetchImpl })).toBeNull();
  });

  it("counts today as signed only on the Beijing business day", async () => {
    const { autoclawCardSignedInToday, autoclawCardReward } = await import("open-sse/shared/autoclaw/client.js");
    const today = bjToday();
    expect(autoclawCardSignedInToday({ biz_date: today, claim_status: "claimed" })).toBe(true);
    expect(autoclawCardSignedInToday({ biz_date: today, claim_status: "unclaimed" })).toBe(false);
    expect(autoclawCardSignedInToday({ biz_date: "2020-01-01", claim_status: "claimed" })).toBe(false);
    expect(autoclawCardSignedInToday({ claim_status: "claimed" })).toBe(false);
    expect(autoclawCardSignedInToday(null)).toBe(false);
    // 当日奖励条目（reward_source=daily / status=granted）也算已领
    expect(autoclawCardSignedInToday({
      biz_date: today,
      claim_status: "unclaimed",
      claimed_items: [{ reward_source: "daily", status: "granted", amount: 200 }],
    })).toBe(true);
    expect(autoclawCardReward({ claimed_amount: 200, daily: { streak: { current_streak_days: 3 } } })).toEqual({ points: 200, streak: 3 });
    expect(autoclawCardReward({})).toEqual({ points: 0, streak: 0 });
  });

  it("claims through the new endpoint with a UUID idempotency key", async () => {
    const { claimAutoclawCheckinCard } = await import("open-sse/shared/autoclaw/client.js");
    const fetchImpl = vi.fn(async (url) => {
      if (url.endsWith("/checkin/claim")) {
        return envelope({ result: "success", claimed_amount: 200, items: [{ replayed: false }] });
      }
      if (url.endsWith("/checkin/card")) {
        return envelope({ biz_date: bjToday(), card_visible: true, claim_status: "claimed", claimed_amount: 200, daily: { streak: { current_streak_days: 4 } } });
      }
      throw new Error(`unexpected ${url}`);
    });
    const r = await claimAutoclawCheckinCard(INTL_ACCESS, { region: "intl", fetchImpl });
    const call = fetchImpl.mock.calls.find((c) => c[0].endsWith("/checkin/claim"));
    expect(call[0]).toBe(`${AUTOCLAW_GLOBAL_HOST}/asset-operation/api/v2/checkin/claim`);
    const body = JSON.parse(call[1].body);
    expect(Object.keys(body)).toEqual(["client_request_id"]);
    expect(body.client_request_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(r).toMatchObject({ claimed: true, points: 200, streak: 4 });
  });

  it("reads 650304 as 'already claimed' and a replayed item as idempotent", async () => {
    const { claimAutoclawCheckinCard } = await import("open-sse/shared/autoclaw/client.js");
    const done = vi.fn(async () => envelope({}, 650304, "今日已领取"));
    expect((await claimAutoclawCheckinCard(INTL_ACCESS, { region: "intl", fetchImpl: done })).already).toBe(true);
    const replay = vi.fn(async (url) => {
      if (url.endsWith("/checkin/claim")) return envelope({ result: "success", claimed_amount: 200, items: [{ replayed: true }] });
      return envelope({ biz_date: bjToday(), card_visible: true, claim_status: "claimed", claimed_amount: 200 });
    });
    const r = await claimAutoclawCheckinCard(INTL_ACCESS, { region: "intl", fetchImpl: replay });
    expect(r).toMatchObject({ claimed: false, already: true });
  });

  it("keeps a business failure as the real result — never as a transport failure", async () => {
    const { claimAutoclawCheckinCard } = await import("open-sse/shared/autoclaw/client.js");
    const fetchImpl = vi.fn(async () => envelope({}, 650301, "不满足条件"));
    const r = await claimAutoclawCheckinCard(INTL_ACCESS, { region: "intl", fetchImpl });
    expect(r).toMatchObject({ claimed: false, already: false });
    expect(r.transport).toBeUndefined();
    expect(r.message).toBe("不满足条件");
  });

  it("reports a transport failure when every domain drops the endpoint", async () => {
    const { claimAutoclawCheckinCard } = await import("open-sse/shared/autoclaw/client.js");
    const fetchImpl = vi.fn(async () => rawResponse(404, "page not found"));
    const r = await claimAutoclawCheckinCard(INTL_ACCESS, { region: "intl", fetchImpl });
    expect(r.transport).toBe(true);
    expect(r.claimed).toBe(false);
  });
});
