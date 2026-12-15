/**
 * 商汤小浣熊每日积分签到（2026-12 官网现行版 v2 端点，PR #169 当年「13 路径全 404」漏判）：
 *   POST /api/web/points/v2/daily-claim/prepare  -> {claim_token, points}
 *   POST /api/web/points/v2/daily-claim {claim_token,captcha_param} -> {status:"claimed",...}
 * 错误码 1000007=已领 / 1000204=需滑块 / 1000207=claim_token 过期。
 * 全部 mock proxyAwareFetch，无网络。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const proxyFetchMock = vi.hoisted(() => vi.fn());
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: proxyFetchMock }));

import {
  claimXiaohuanxiongDaily,
  XIAOHUANXIONG_CAPTCHA_CFG,
} from "../../open-sse/services/usage/xiaohuanxiong.js";

const TOKEN = "hdr.payload.sig";
const jsonResponse = (body, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

beforeEach(() => proxyFetchMock.mockReset());

describe("Xiaohuanxiong v2 daily claim", () => {
  it("captcha config matches the official front-end bundle constants", () => {
    expect(XIAOHUANXIONG_CAPTCHA_CFG).toEqual({ region: "cn", prefix: "hk1r5l", sceneId: "1pkmy0x3" });
  });

  it("no-CAPTCHA direct path: prepare then claim, Bearer headers on both", async () => {
    const calls = [];
    proxyFetchMock.mockImplementation(async (url, init) => {
    if (typeof url !== "string") return jsonResponse({});
      if (typeof url !== "string") return jsonResponse({});   // 其它非相关调用：不路由、不崩
      calls.push({ url, init });
      if (url.endsWith("/prepare")) return jsonResponse({ code: 0, data: { claim_token: "CT1", points: 100 } });
      return jsonResponse({ code: 0, data: { status: "claimed", granted_points: 100, available_points: 3100 } });
    });
    const r = await claimXiaohuanxiongDaily(TOKEN);
    expect(r.outcome).toBe("claimed");
    expect(r.points).toBe(100);
    expect(r.balance).toBe(3100);
    expect(calls).toHaveLength(2);
    expect(calls[0].url).toBe("https://xiaohuanxiong.com/api/web/points/v2/daily-claim/prepare");
    expect(calls[1].url).toBe("https://xiaohuanxiong.com/api/web/points/v2/daily-claim");
    expect(JSON.parse(calls[1].init.body)).toEqual({ claim_token: "CT1", captcha_param: "" });
    for (const c of calls) expect(c.init.headers.Authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("1000007 already claimed -> outcome=already without a claim call", async () => {
    proxyFetchMock.mockImplementation(async (url) => {
    if (typeof url !== "string") return jsonResponse({});
      if (url.endsWith("/prepare")) return jsonResponse({ code: 1000007, message: "今日已领取" });
      throw new Error("claim should not be called");
    });
    const r = await claimXiaohuanxiongDaily(TOKEN);
    expect(r.outcome).toBe("already");
    expect(proxyFetchMock).toHaveBeenCalledTimes(1);
  });

  it("1000204 need_captcha -> returns claimToken for the front-end slider retry", async () => {
    proxyFetchMock.mockImplementation(async (url) => {
    if (typeof url !== "string") return jsonResponse({});
      if (url.endsWith("/prepare")) return jsonResponse({ code: 0, data: { claim_token: "CT2", points: 100 } });
      return jsonResponse({ code: 1000204, message: "需要人机验证" });
    });
    const r = await claimXiaohuanxiongDaily(TOKEN);
    expect(r.outcome).toBe("need_captcha");
    expect(r.claimToken).toBe("CT2");
  });

  it("slider retry reuses the same claimToken and sends captcha_param", async () => {
    let body;
    proxyFetchMock.mockImplementation(async (url, init) => {
    if (typeof url !== "string") return jsonResponse({});
      if (url.endsWith("/prepare")) throw new Error("no re-prepare on retry");
      body = JSON.parse(init.body);
      return jsonResponse({ code: 0, data: { status: "claimed", granted_points: 100, available_points: 3200 } });
    });
    const r = await claimXiaohuanxiongDaily(TOKEN, { claimToken: "CT2", captchaParam: "CAP" });
    expect(r.outcome).toBe("claimed");
    expect(body).toEqual({ claim_token: "CT2", captcha_param: "CAP" });
  });

  it("401 / code 200001 -> login expired, no outcome=claimed", async () => {
    proxyFetchMock.mockImplementation(async () => jsonResponse({ code: 200001, message: "authorization_empty_error" }, 401));
    const r = await claimXiaohuanxiongDaily(TOKEN);
    expect(r.outcome).toBe("failed");
    expect(r.message).toMatch(/重新扫码/);
  });

  // 2026-12-15 对真账号打真接口实测：服务端强制 captcha_param 非空——空串/缺字段/
  // null/对象一律 HTTP 400 + code 100000 request_body_error（把「验证码参数为空」也报成
  // 这句通用错）；只有非空串才过 body 校验（然后才是 1000201/1000204/1000206 业务错）。
  // ⇒ 不带验证码直领必归 need_captcha（前端弹滑块重试），不能落到 failed 让调度器空撞。
  it("empty captcha_param rejected with 100000 request_body_error -> need_captcha (not failed)", async () => {
    proxyFetchMock.mockImplementation(async (url) => {
    if (typeof url !== "string") return jsonResponse({});
      if (url.endsWith("/prepare")) return jsonResponse({ code: 0, data: { claim_token: "CT4", points: 100 } });
      return jsonResponse({ code: 100000, message: "request_body_error", details: "request body empty or json invalid" }, 400);
    });
    const r = await claimXiaohuanxiongDaily(TOKEN);
    expect(r.outcome).toBe("need_captcha");
    expect(r.claimToken).toBe("CT4");
  });

  it("1000201 captcha_invalid -> need_captcha (front-end slider retry)", async () => {
    proxyFetchMock.mockImplementation(async (url) => {
    if (typeof url !== "string") return jsonResponse({});
      if (url.endsWith("/prepare")) return jsonResponse({ code: 0, data: { claim_token: "CT5", points: 100 } });
      return jsonResponse({ code: 1000201, message: "captcha_invalid" });
    });
    const r = await claimXiaohuanxiongDaily(TOKEN);
    expect(r.outcome).toBe("need_captcha");
    expect(r.claimToken).toBe("CT5");
  });

  it("1000207 expired claim_token -> outcome=expired (front-end can retry clean)", async () => {
    proxyFetchMock.mockImplementation(async (url) => {
    if (typeof url !== "string") return jsonResponse({});
      if (url.endsWith("/prepare")) return jsonResponse({ code: 0, data: { claim_token: "CT3", points: 100 } });
      return jsonResponse({ code: 1000207, message: "过期" });
    });
    const r = await claimXiaohuanxiongDaily(TOKEN);
    expect(r.outcome).toBe("expired");
  });
});
