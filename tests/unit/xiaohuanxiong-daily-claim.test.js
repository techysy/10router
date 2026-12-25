/**
 * 商汤小浣熊每日积分签到（2026-12-25 对齐官网 bundle 71697/86878 与 CD 1.9.0-test.13）：
 *   0. GET  /api/web/office/v3/setting_info（企业带 X-Org-Code 走 org/user/office/v1）
 *   1. POST /api/web/points/v2/daily-claim/prepare  -> {claim_token, points}
 *   2. POST /api/web/points/v2/daily-claim {claim_token,captcha_param} -> {status:"claimed",...}
 * 错误码（bundle 71697）：1000007=已领(prepare) / 1000201,1000206=验证码失败 /
 *   1000202=组件不可用 / 1000203,1000207=claim_token 过期 / 1000204=今日已领 / 1000205=处理中。
 * 全部 mock proxyAwareFetch 与 localDb，无网络。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const proxyFetchMock = vi.hoisted(() => vi.fn());
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: proxyFetchMock }));

const dbState = vi.hoisted(() => ({
  settings: {},
  connections: [],
  updateSettings: vi.fn(),
  updateProviderConnection: vi.fn(),
}));

vi.mock("../../src/lib/localDb.js", () => ({
  getSettings: async () => dbState.settings,
  updateSettings: async (patch) => {
    dbState.updateSettings(patch);
    Object.assign(dbState.settings, patch);
    return dbState.settings;
  },
  getProviderConnections: async () => dbState.connections,
  getProviderConnectionById: async (id) => dbState.connections.find((c) => c.id === id) || null,
  updateProviderConnection: async (id, patch) => {
    dbState.updateProviderConnection(id, patch);
    const hit = dbState.connections.find((c) => c.id === id);
    if (hit) Object.assign(hit, patch);
    return hit;
  },
}));

vi.mock("../../src/lib/network/connectionProxy.js", () => ({
  resolveConnectionProxyConfig: async () => ({
    connectionProxyEnabled: false,
    connectionProxyUrl: "",
    connectionNoProxy: "",
    vercelRelayUrl: "",
    strictProxy: false,
  }),
}));

import {
  claimXiaohuanxiongDaily,
  fetchXiaohuanxiongClaimQualification,
  XHX_SETTING_INFO_URL,
  XHX_SETTING_INFO_URL_ORG,
  XIAOHUANXIONG_CAPTCHA_CFG,
} from "../../open-sse/services/usage/xiaohuanxiong.js";
import {
  claimXiaohuanxiong,
  runXiaohuanxiongCheckinTick,
  syncXiaohuanxiongClaimState,
  _resetXiaohuanxiongCheckinState,
} from "../../src/sse/services/xiaohuanxiongCheckin.js";

const TOKEN = "hdr.payload.sig";
const NOW_MS = Date.parse("2026-12-25T04:00:00.000Z"); // 2026-12-25 12:00 +08:00
const TODAY_BJ = "2026-12-25";

const jsonResponse = (body, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

const html404Response = () => ({
  ok: false,
  status: 404,
  json: async () => {
    throw new SyntaxError("Unexpected token < in JSON");
  },
});

beforeEach(() => {
  proxyFetchMock.mockReset();
  _resetXiaohuanxiongCheckinState();
  dbState.settings = {};
  dbState.connections = [];
  dbState.updateSettings.mockClear();
  dbState.updateProviderConnection.mockClear();
});

describe("Xiaohuanxiong v2 daily claim", () => {
  it("captcha config matches the official front-end bundle constants", () => {
    expect(XIAOHUANXIONG_CAPTCHA_CFG).toEqual({ region: "cn", prefix: "hk1r5l", sceneId: "1pkmy0x3" });
  });

  it("uses the moved office/v3 setting_info endpoint (not retired auth/v1)", () => {
    expect(XHX_SETTING_INFO_URL).toBe("https://xiaohuanxiong.com/api/web/office/v3/setting_info");
    expect(XHX_SETTING_INFO_URL_ORG).toBe("https://xiaohuanxiong.com/api/web/org/user/office/v1/setting_info");
    expect(XHX_SETTING_INFO_URL).not.toMatch(/auth\/v1\/setting_info/);
  });

  it("setting_info fallback: HTML 404 tries org endpoint and never reports authExpired", async () => {
    const seen = [];
    proxyFetchMock.mockImplementation(async (url) => {
      seen.push(String(url));
      if (String(url).includes("office/v3/setting_info")) return html404Response();
      return jsonResponse({
        code: 0,
        data: {
          daily_point_claim: {
            enabled: true,
            status: "claimable",
            points: 300,
            business_date_timestamp: Date.parse("2026-12-24T16:00:00.000Z"),
          },
        },
      });
    });
    const q = await fetchXiaohuanxiongClaimQualification(TOKEN);
    expect(seen).toEqual([XHX_SETTING_INFO_URL, XHX_SETTING_INFO_URL_ORG]);
    expect(q).toEqual({
      enabled: true,
      status: "claimable",
      points: 300,
      businessDate: "2026-12-25",
    });
  });

  it("setting_info orgCode prioritizes org endpoint and forwards X-Org-Code", async () => {
    const seen = [];
    proxyFetchMock.mockImplementation(async (url, init) => {
      seen.push({ url: String(url), orgHeader: init.headers["X-Org-Code"] });
      return jsonResponse({
        code: 0,
        data: { daily_point_claim: { enabled: true, status: "claimed", points: 200 } },
      });
    });
    const q = await fetchXiaohuanxiongClaimQualification(TOKEN, { orgCode: "ORG-1" });
    expect(seen).toEqual([{ url: XHX_SETTING_INFO_URL_ORG, orgHeader: "ORG-1" }]);
    expect(q.status).toBe("claimed");
    expect(q.points).toBe(200);
  });

  it("setting_info claimed -> outcome=already with zero prepare/claim calls", async () => {
    proxyFetchMock.mockImplementation(async (url) => {
      if (String(url).includes("setting_info")) {
        return jsonResponse({
          code: 0,
          data: {
            daily_point_claim: {
              enabled: true,
              status: "claimed",
              points: 300,
              business_date_timestamp: Date.parse("2026-12-24T16:00:00.000Z"),
            },
          },
        });
      }
      throw new Error(`unexpected call: ${url}`);
    });
    const r = await claimXiaohuanxiongDaily(TOKEN, { nowMs: NOW_MS });
    expect(r.outcome).toBe("already");
    expect(r.claimState).toEqual({ status: "claimed", businessDate: "2026-12-25", points: 300 });
    expect(proxyFetchMock).toHaveBeenCalledTimes(1);
  });

  it("setting_info enabled=false -> outcome=no-activity without prepare/claim", async () => {
    proxyFetchMock.mockImplementation(async (url) => {
      if (String(url).includes("setting_info")) {
        return jsonResponse({ code: 0, data: { daily_point_claim: { enabled: false, status: "disabled" } } });
      }
      throw new Error(`unexpected call: ${url}`);
    });
    const r = await claimXiaohuanxiongDaily(TOKEN, { nowMs: NOW_MS });
    expect(r.outcome).toBe("no-activity");
    expect(proxyFetchMock).toHaveBeenCalledTimes(1);
  });

  it("no-CAPTCHA direct path: prepare then claim, Bearer headers on both", async () => {
    const calls = [];
    proxyFetchMock.mockImplementation(async (url, init) => {
      if (typeof url !== "string") return jsonResponse({});
      calls.push({ url, init });
      if (url.includes("setting_info")) {
        return jsonResponse({ code: 0, data: { daily_point_claim: { enabled: true, status: "claimable", points: 100 } } });
      }
      if (url.endsWith("/prepare")) return jsonResponse({ code: 0, data: { claim_token: "CT1", points: 100 } });
      return jsonResponse({ code: 0, data: { status: "claimed", granted_points: 100, available_points: 3100 } });
    });
    const r = await claimXiaohuanxiongDaily(TOKEN, { nowMs: NOW_MS });
    expect(r.outcome).toBe("claimed");
    expect(r.points).toBe(100);
    expect(r.balance).toBe(3100);
    expect(r.claimState).toEqual({ status: "claimed", businessDate: TODAY_BJ, points: 100 });
    expect(calls).toHaveLength(3);
    expect(calls[0].url).toBe(XHX_SETTING_INFO_URL);
    expect(calls[1].url).toBe("https://xiaohuanxiong.com/api/web/points/v2/daily-claim/prepare");
    expect(calls[2].url).toBe("https://xiaohuanxiong.com/api/web/points/v2/daily-claim");
    expect(JSON.parse(calls[2].init.body)).toEqual({ claim_token: "CT1", captcha_param: "" });
    for (const c of calls) expect(c.init.headers.Authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("1000007 already claimed -> outcome=already without a claim call", async () => {
    proxyFetchMock.mockImplementation(async (url) => {
      if (typeof url !== "string") return jsonResponse({});
      if (url.includes("setting_info")) return html404Response();
      if (url.endsWith("/prepare")) return jsonResponse({ code: 1000007, message: "今日已领取" });
      throw new Error("claim should not be called");
    });
    const r = await claimXiaohuanxiongDaily(TOKEN, { nowMs: NOW_MS });
    expect(r.outcome).toBe("already");
    expect(r.claimState).toEqual({ status: "claimed", businessDate: TODAY_BJ, points: null });
    expect(proxyFetchMock.mock.calls.some(([u]) => String(u).endsWith("/daily-claim"))).toBe(false);
  });

  it("1000204 alreadyClaimed -> outcome=already without claimToken (no repeat slider)", async () => {
    proxyFetchMock.mockImplementation(async (url) => {
      if (typeof url !== "string") return jsonResponse({});
      if (url.includes("setting_info")) {
        return jsonResponse({ code: 0, data: { daily_point_claim: { enabled: true, status: "claimable" } } });
      }
      if (url.endsWith("/prepare")) return jsonResponse({ code: 0, data: { claim_token: "CT2", points: 100 } });
      return jsonResponse({ code: 1000204, message: "今日已领取" });
    });
    const r = await claimXiaohuanxiongDaily(TOKEN, { nowMs: NOW_MS });
    expect(r.outcome).toBe("already");
    expect(r.claimToken).toBeUndefined();
    expect(r.claimState).toEqual({ status: "claimed", businessDate: TODAY_BJ, points: null });
  });

  it("1000202 captcha_unavailable -> terminates without claimToken and keeps claimable", async () => {
    proxyFetchMock.mockImplementation(async (url) => {
      if (url.includes("setting_info")) {
        return jsonResponse({ code: 0, data: { daily_point_claim: { enabled: true, status: "claimable", points: 300 } } });
      }
      if (url.endsWith("/prepare")) return jsonResponse({ code: 0, data: { claim_token: "CT-U", points: 300 } });
      return jsonResponse({ code: 1000202, message: "captcha_unavailable" });
    });
    const r = await claimXiaohuanxiongDaily(TOKEN, { nowMs: NOW_MS });
    expect(r.outcome).toBe("captcha_unavailable");
    expect(r.claimToken).toBeUndefined();
    expect(r.claimState).toEqual({ status: "claimable", businessDate: TODAY_BJ, points: 300 });
  });

  it("1000205 processing -> outcome=processing without claimToken or retry", async () => {
    proxyFetchMock.mockImplementation(async (url) => {
      if (url.includes("setting_info")) {
        return jsonResponse({ code: 0, data: { daily_point_claim: { enabled: true, status: "claimable" } } });
      }
      if (url.endsWith("/prepare")) return jsonResponse({ code: 0, data: { claim_token: "CT-P", points: 300 } });
      return jsonResponse({ code: 1000205, message: "processing" });
    });
    const r = await claimXiaohuanxiongDaily(TOKEN, { nowMs: NOW_MS });
    expect(r.outcome).toBe("processing");
    expect(r.claimToken).toBeUndefined();
  });

  it("slider retry reuses the same claimToken and sends captcha_param", async () => {
    let body;
    proxyFetchMock.mockImplementation(async (url, init) => {
      if (typeof url !== "string") return jsonResponse({});
      if (url.includes("setting_info")) throw new Error("no setting_info preflight on slider retry");
      if (url.endsWith("/prepare")) throw new Error("no re-prepare on retry");
      body = JSON.parse(init.body);
      return jsonResponse({ code: 0, data: { status: "claimed", granted_points: 100, available_points: 3200 } });
    });
    const r = await claimXiaohuanxiongDaily(TOKEN, { claimToken: "CT2", captchaParam: "CAP", nowMs: NOW_MS });
    expect(r.outcome).toBe("claimed");
    expect(body).toEqual({ claim_token: "CT2", captcha_param: "CAP" });
  });

  it("401 / code 200001 -> login expired, no outcome=claimed", async () => {
    proxyFetchMock.mockImplementation(async () => jsonResponse({ code: 200001, message: "authorization_empty_error" }, 401));
    const r = await claimXiaohuanxiongDaily(TOKEN, { nowMs: NOW_MS });
    expect(r.outcome).toBe("failed");
    expect(r.authExpired).toBe(true);
    expect(r.message).toMatch(/重新扫码/);
  });

  it("empty captcha_param rejected with 100000 request_body_error -> need_captcha (not failed)", async () => {
    proxyFetchMock.mockImplementation(async (url) => {
      if (typeof url !== "string") return jsonResponse({});
      if (url.includes("setting_info")) {
        return jsonResponse({ code: 0, data: { daily_point_claim: { enabled: true, status: "claimable", points: 100 } } });
      }
      if (url.endsWith("/prepare")) return jsonResponse({ code: 0, data: { claim_token: "CT4", points: 100 } });
      return jsonResponse({ code: 100000, message: "request_body_error", details: "request body empty or json invalid" }, 400);
    });
    const r = await claimXiaohuanxiongDaily(TOKEN, { nowMs: NOW_MS });
    expect(r.outcome).toBe("need_captcha");
    expect(r.claimToken).toBe("CT4");
    expect(r.claimState).toEqual({ status: "claimable", businessDate: TODAY_BJ, points: 100 });
  });

  it("1000201 captcha_invalid -> need_captcha (front-end slider retry)", async () => {
    proxyFetchMock.mockImplementation(async (url) => {
      if (typeof url !== "string") return jsonResponse({});
      if (url.includes("setting_info")) {
        return jsonResponse({ code: 0, data: { daily_point_claim: { enabled: true, status: "claimable" } } });
      }
      if (url.endsWith("/prepare")) return jsonResponse({ code: 0, data: { claim_token: "CT5", points: 100 } });
      return jsonResponse({ code: 1000201, message: "captcha_invalid" });
    });
    const r = await claimXiaohuanxiongDaily(TOKEN, { nowMs: NOW_MS });
    expect(r.outcome).toBe("need_captcha");
    expect(r.claimToken).toBe("CT5");
  });

  it("1000203 and 1000207 expired claim_token -> outcome=expired (front-end can retry clean)", async () => {
    for (const code of [1000203, 1000207]) {
      proxyFetchMock.mockReset();
      proxyFetchMock.mockImplementation(async (url) => {
        if (typeof url !== "string") return jsonResponse({});
        if (url.includes("setting_info")) return html404Response();
        if (url.endsWith("/prepare")) return jsonResponse({ code: 0, data: { claim_token: "CT3", points: 100 } });
        return jsonResponse({ code, message: "过期" });
      });
      const r = await claimXiaohuanxiongDaily(TOKEN, { nowMs: NOW_MS });
      expect(r.outcome).toBe("expired");
    }
  });
});

describe("Xiaohuanxiong checkin scheduler & claim state sync", () => {
  it("does not memoize need_captcha into xiaohuanxiongDailyDone and clears legacy poisoned entries", async () => {
    dbState.settings = {
      xiaohuanxiongDailyDone: { "xhx-1": TODAY_BJ }, // legacy poisoned entry (no corroborated claim)
    };
    dbState.connections = [
      { id: "xhx-1", provider: "xiaohuanxiong", name: "Acc 1", accessToken: TOKEN, providerSpecificData: {} },
    ];
    proxyFetchMock.mockImplementation(async (url) => {
      if (String(url).includes("setting_info")) {
        return jsonResponse({ code: 0, data: { daily_point_claim: { enabled: true, status: "claimable", points: 300 } } });
      }
      if (String(url).endsWith("/prepare")) return jsonResponse({ code: 0, data: { claim_token: "CT-1", points: 300 } });
      return jsonResponse({ code: 100000, message: "request_body_error" }, 400);
    });

    const results = await runXiaohuanxiongCheckinTick({ skipIfCheckedToday: true, nowMs: NOW_MS });
    expect(results).toHaveLength(1);
    expect(results[0].outcome).toBe("need_captcha");
    expect(dbState.settings.xiaohuanxiongDailyDone["xhx-1"]).toBeUndefined();
    expect(dbState.settings.checkinLastResults.xiaohuanxiong["xhx-1"].status).toBe("need_captcha");
    expect(dbState.connections[0].providerSpecificData.xiaohuanxiongClaimState.status).toBe("claimable");
  });

  it("fast-paths claimed accounts locally without hitting upstream", async () => {
    const conn = {
      id: "xhx-2",
      provider: "xiaohuanxiong",
      name: "Acc 2",
      accessToken: TOKEN,
      providerSpecificData: {
        xiaohuanxiongClaimState: { status: "claimed", businessDate: TODAY_BJ, points: 300 },
      },
    };
    const r = await claimXiaohuanxiong(conn, { nowMs: NOW_MS });
    expect(r.outcome).toBe("already");
    expect(proxyFetchMock).not.toHaveBeenCalled();
  });

  it("syncXiaohuanxiongClaimState updates claimState, doneMap and checkinLastResults when claimed on official site", async () => {
    dbState.connections = [
      { id: "xhx-3", provider: "xiaohuanxiong", name: "Acc 3", accessToken: TOKEN, providerSpecificData: {} },
    ];
    proxyFetchMock.mockImplementation(async (url) => {
      if (String(url).includes("setting_info")) {
        return jsonResponse({
          code: 0,
          data: {
            daily_point_claim: {
              enabled: true,
              status: "claimed",
              points: 300,
              business_date_timestamp: Date.parse("2026-12-24T16:00:00.000Z"),
            },
          },
        });
      }
      throw new Error(`unexpected call: ${url}`);
    });

    const state = await syncXiaohuanxiongClaimState(dbState.connections[0], { nowMs: NOW_MS });
    expect(state).toMatchObject({ status: "claimed", businessDate: TODAY_BJ, points: 300 });
    expect(dbState.settings.xiaohuanxiongDailyDone["xhx-3"]).toBe(TODAY_BJ);
    expect(dbState.settings.checkinLastResults.xiaohuanxiong["xhx-3"].status).toBe("already");
  });
});
