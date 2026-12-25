import { describe, it, expect, vi, beforeEach } from "vitest";

const mockSettings = {};
const mockConns = [];

vi.mock("../../src/lib/localDb.js", () => ({
  getSettings: async () => mockSettings,
  updateSettings: async (patch) => Object.assign(mockSettings, patch),
  getProviderConnections: async () => mockConns,
}));

import {
  isEligibleLoomyConnection,
  checkinOneLoomy,
  runLoomyCheckinTick,
} from "../../src/sse/services/loomyCheckin.js";

function jsonResp(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("loomyCheckin (Loomy 2.0)", () => {
  beforeEach(() => {
    for (const k of Object.keys(mockSettings)) delete mockSettings[k];
    mockConns.length = 0;
  });

  it("includes manually disabled loomy connections and excludes external/empty rows", () => {
    expect(isEligibleLoomyConnection({ id: "l1", provider: "loomy", isActive: false, apiKey: "sess-1" })).toBe(true);
    expect(isEligibleLoomyConnection({ id: "l2", provider: "loomy", isActive: true, accessToken: "sess-2" })).toBe(true);
    expect(isEligibleLoomyConnection({ id: "l3", provider: "loomy", external: true, apiKey: "sess-3" })).toBe(false);
    expect(isEligibleLoomyConnection({ id: "l4", provider: "loomy", apiKey: "" })).toBe(false);
    expect(isEligibleLoomyConnection({ id: "l5", provider: "qoder", apiKey: "x" })).toBe(false);
  });

  it("checks points-summary first and claims when status is available", async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, method: init.method, headers: init.headers, body: init.body });
      if (url.endsWith("/auth/points-summary")) {
        return jsonResp({
          success: true,
          data: {
            permanent: 1000,
            daily: 0,
            dailyCheckIn: { status: "available", amount: 5000, businessDate: "2026-12-25" },
          },
        });
      }
      if (url.endsWith("/points/daily-check-in")) {
        return jsonResp({
          success: true,
          data: {
            dailyCheckIn: { status: "claimed", amount: 5000, businessDate: "2026-12-25" },
          },
        });
      }
      throw new Error(`unexpected ${url}`);
    };

    const res = await checkinOneLoomy({ id: "l1", name: "Loomy A", apiKey: "sess-1" }, { fetchImpl });
    expect(res.status).toBe("checked-in");
    expect(res.claimedAmount).toBe(5000);
    expect(calls).toHaveLength(2);
    expect(calls[0].headers["X-Loomy-Client"]).toBe("loomy-desktop/2.0.0");
    expect(JSON.parse(calls[1].body)).toEqual({ businessDate: "2026-12-25" });
  });

  it("never blind-claims when status is already claimed or inactive", async () => {
    const posts = [];
    const makeFetch = (status) => async (url, init) => {
      if (init.method === "POST") posts.push(url);
      return jsonResp({
        success: true,
        data: { permanent: 100, daily: 5000, dailyCheckIn: { status, amount: 5000 } },
      });
    };

    const claimed = await checkinOneLoomy({ id: "l1", apiKey: "s" }, { fetchImpl: makeFetch("claimed") });
    expect(claimed.status).toBe("already");
    const inactive = await checkinOneLoomy({ id: "l2", apiKey: "s" }, { fetchImpl: makeFetch("inactive") });
    expect(inactive.status).toBe("no-activity");
    expect(posts).toHaveLength(0);
  });

  it("retries once on DAILY_CHECK_IN_DATE_CHANGED and maps verification/risk errors", async () => {
    let summaryHits = 0;
    let claimHits = 0;
    const retryFetch = async (url, init) => {
      if (url.endsWith("/auth/points-summary")) {
        summaryHits += 1;
        return jsonResp({
          success: true,
          data: {
            dailyCheckIn: {
              status: "available",
              amount: 5000,
              businessDate: summaryHits === 1 ? "2026-12-24" : "2026-12-25",
            },
          },
        });
      }
      if (url.endsWith("/points/daily-check-in")) {
        claimHits += 1;
        if (claimHits === 1) {
          return jsonResp({ success: false, code: "DAILY_CHECK_IN_DATE_CHANGED", message: "date changed" }, 409);
        }
        return jsonResp({
          success: true,
          data: { dailyCheckIn: { status: "claimed", amount: 5000, businessDate: "2026-12-25" } },
        });
      }
      throw new Error(`unexpected ${url}`);
    };
    const retried = await checkinOneLoomy({ id: "l1", apiKey: "s" }, { fetchImpl: retryFetch });
    expect(retried.status).toBe("checked-in");
    expect(claimHits).toBe(2);

    const captchaFetch = async (url) => {
      if (url.endsWith("/auth/points-summary")) {
        return jsonResp({ success: true, data: { dailyCheckIn: { status: "available", businessDate: "2026-12-25" } } });
      }
      return jsonResp({ success: false, code: "FREE_REWARD_VERIFICATION_REQUIRED", message: "verify" }, 403);
    };
    const captchaRes = await checkinOneLoomy({ id: "l2", apiKey: "s" }, { fetchImpl: captchaFetch });
    expect(captchaRes.status).toBe("need_captcha");

    const riskFetch = async (url) => {
      if (url.endsWith("/auth/points-summary")) {
        return jsonResp({ success: true, data: { dailyCheckIn: { status: "available", businessDate: "2026-12-25" } } });
      }
      return jsonResp({ success: false, code: "FREE_REWARD_REJECTED", message: "risk" }, 403);
    };
    const riskRes = await checkinOneLoomy({ id: "l3", apiKey: "s" }, { fetchImpl: riskFetch });
    expect(riskRes.status).toBe("failed");
    expect(riskRes.error).toMatch(/risk/);
  });

  it("memoizes claimed connections and records results in runLoomyCheckinTick", async () => {
    mockConns.push({ id: "l1", provider: "loomy", isActive: false, apiKey: "s1" });
    const recordResults = vi.fn(async () => true);
    const doneMap = {};
    const nowMs = Date.parse("2026-12-25T06:00:00Z");

    const res = await runLoomyCheckinTick({
      nowMs,
      doneMap,
      skipIfCheckedToday: true,
      recordResults,
      checkinConnection: async (conn) => ({
        connectionId: conn.id,
        provider: "loomy",
        status: "checked-in",
        claimedAmount: 5000,
        message: "签到成功 +5000 积分",
      }),
    });

    expect(res).toHaveLength(1);
    expect(res[0].status).toBe("checked-in");
    expect(doneMap.l1).toBe("2026-12-25");
    expect(recordResults).toHaveBeenCalledTimes(1);
  });
});
