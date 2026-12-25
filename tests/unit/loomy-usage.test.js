// Loomy 积分额度卡（issue #93）+ 402 计费冷却档位（issue #91 方案 B 缺口）。
//
// 卡面口径（照 #93 建议卡面）：永久积分 = balance 储值行（不过期）；
// 每日赠送积分 = dailyBalance/5000（生产响应不回上限，5000 来自客户端文案）。
// 三个实测坑全钉：生产域 loomyad（绝不打 ossptest）、100002→first-login→重试、
// 重试仍失败只报"积分暂不可查"（认证层可能仍活着，绝不误判登录过期）。
import { describe, it, expect, vi, beforeEach } from "vitest";

const proxyAwareFetch = vi.fn();

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch }));

const SESSION = "4f27cdd4b0-test-session";

const okRecords = (balance = 10500, dailyBalance = 4119, extra = {}) => ({
  ok: true, status: 200,
  json: async () => ({
    code: "000000", desc: "成功",
    data: { balance, dailyBalance, list: [], total: 0, ...extra },
  }),
  text: async () => "",
});

const codeResponse = (code, desc = "") => ({
  ok: true, status: 200,
  json: async () => ({ code, desc, data: null }),
  text: async () => "",
});

beforeEach(() => proxyAwareFetch.mockReset());

describe("getLoomyUsage — records V1 卡面", () => {
  it("prefers Loomy 2.0 workspace points-summary and does not fabricate used=5000 before check-in", async () => {
    proxyAwareFetch.mockResolvedValueOnce({
      ok: true, status: 200,
      json: async () => ({
        success: true,
        data: {
          permanent: 10500,
          daily: 0,
          dailyCheckIn: { status: "available", amount: 5000, businessDate: "2026-12-25" },
        },
      }),
      text: async () => "",
    });
    const { getLoomyUsage } = await import("../../open-sse/services/usage/loomy.js");
    const usage = await getLoomyUsage(SESSION, null);
    expect(String(proxyAwareFetch.mock.calls[0][0])).toBe("https://loomy.xunfei.cn/api/workspace/auth/points-summary");
    expect(proxyAwareFetch.mock.calls[0][1].headers["X-Loomy-Client"]).toBe("loomy-desktop/2.0.0");
    expect(usage.quotas["永久积分"]).toMatchObject({ total: 10500, isCreditBalance: true });
    expect(usage.quotas["每日赠送积分"]).toBeUndefined();
    expect(usage.quotas["每日签到"]).toMatchObject({ checkinToday: false, checkinAmount: 5000, detailOnly: true });
  });

  it("falls back to records with custom token header on loomyad (never ossptest) when workspace returns 404", async () => {
    proxyAwareFetch
      .mockResolvedValueOnce({ ok: false, status: 404, json: async () => null, text: async () => "" })
      .mockResolvedValueOnce(okRecords());
    const { getLoomyUsage } = await import("../../open-sse/services/usage/loomy.js");
    const usage = await getLoomyUsage(SESSION, null);

    expect(proxyAwareFetch).toHaveBeenCalledTimes(2);
    const [url, init] = proxyAwareFetch.mock.calls[1];
    expect(String(url)).toContain("https://loomyad.xunfei.cn/api/v1/points/records");
    expect(String(url)).not.toContain("ossptest");
    expect(init.headers.token).toBe(SESSION);

    expect(usage.plan).toBe("Loomy");
    // isCreditBalance → QuotaPackBar 储值行渲染（不掉进资源包池）；recurring → 每日滚动窗口
    expect(usage.quotas["永久积分"]).toMatchObject({ total: 10500, used: 0, unlimited: true, isCreditBalance: true });
    expect(usage.quotas["每日赠送积分"]).toMatchObject({ total: 5000, used: 5000 - 4119, recurring: true });
  });

  it("daily row uses the 5000文案上限 even when the response omits dailyLimitPoints", async () => {
    proxyAwareFetch.mockResolvedValue(okRecords(0, 0));
    const { getLoomyUsage } = await import("../../open-sse/services/usage/loomy.js");
    const usage = await getLoomyUsage(SESSION, null);
    // 全零：无永久行，每日行仍以 5000 为基数呈现（remaining 0 → 全部已用）
    expect(usage.quotas["永久积分"]).toBeUndefined();
    expect(usage.quotas["每日赠送积分"]).toMatchObject({ total: 5000, used: 5000 });
  });

  it("prefers server-reported dailyConsumedPoints over the limit-minus-remaining guess", async () => {
    proxyAwareFetch.mockResolvedValue(okRecords(10500, 3506, { dailyLimitPoints: 5000, dailyConsumedPoints: 1494 }));
    const { getLoomyUsage } = await import("../../open-sse/services/usage/loomy.js");
    const usage = await getLoomyUsage(SESSION, null);
    expect(usage.quotas["每日赠送积分"]).toMatchObject({ total: 5000, used: 1494 });
  });

  it("dailyConsumedPoints=0 is read as-is — no phantom used from limit-minus-remaining (CD#42)", async () => {
    proxyAwareFetch.mockResolvedValue(okRecords(100, 3000, { dailyLimitPoints: 5000, dailyConsumedPoints: 0 }));
    const { getLoomyUsage } = await import("../../open-sse/services/usage/loomy.js");
    const usage = await getLoomyUsage(SESSION, null);
    // 旧 || 链会把如实上报的 0 当缺失 → 倒推 5000-3000=2000 幻影已用
    expect(usage.quotas["每日赠送积分"]).toMatchObject({ total: 5000, used: 0 });
  });

  it("resolves legacy field aliases (permanentPoints/dailyPoints/dailyLimit)", async () => {
    proxyAwareFetch.mockResolvedValue({
      ok: true, status: 200,
      json: async () => ({
        code: "000000", desc: "成功",
        data: { permanentPoints: 100, dailyPoints: 40, dailyLimit: 500, list: [], total: 0 },
      }),
      text: async () => "",
    });
    const { getLoomyUsage } = await import("../../open-sse/services/usage/loomy.js");
    const usage = await getLoomyUsage(SESSION, null);
    expect(usage.quotas["永久积分"].total).toBe(100);
    expect(usage.quotas["每日赠送积分"]).toMatchObject({ total: 500, used: 460 });
  });

  it("empty records data reports no-points instead of fabricating a 5000 daily row", async () => {
    proxyAwareFetch.mockResolvedValue({
      ok: true, status: 200,
      json: async () => ({ code: "000000", desc: "成功", data: {} }),
      text: async () => "",
    });
    const { getLoomyUsage } = await import("../../open-sse/services/usage/loomy.js");
    const usage = await getLoomyUsage(SESSION, null);
    expect(usage.quotas).toBeUndefined();
    expect(usage.message).toContain("No points data returned");
  });

  it("100002 → POST first-login → retry records once (client protocol)", async () => {
    proxyAwareFetch
      .mockResolvedValueOnce({ ok: false, status: 404, json: async () => null, text: async () => "" }) // workspace 404
      .mockResolvedValueOnce(codeResponse("100002", "登录已失效"))                 // records #1
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ code: "000000", data: {} }), text: async () => "" }) // first-login
      .mockResolvedValueOnce(okRecords());                                        // records #2
    const { getLoomyUsage } = await import("../../open-sse/services/usage/loomy.js");
    const usage = await getLoomyUsage(SESSION, null);

    expect(proxyAwareFetch).toHaveBeenCalledTimes(4);
    const [, firstLoginInit] = proxyAwareFetch.mock.calls[2];
    expect(String(proxyAwareFetch.mock.calls[2][0])).toContain("/api/v1/points/first-login");
    expect(firstLoginInit.method).toBe("POST");
    expect(usage.quotas["永久积分"].total).toBe(10500);
  });

  it("100002 after retry reports points-unavailable WITHOUT claiming session expiry (认证层可能仍活着)", async () => {
    proxyAwareFetch.mockResolvedValue(codeResponse("100002", "登录已失效"));
    const { getLoomyUsage } = await import("../../open-sse/services/usage/loomy.js");
    const usage = await getLoomyUsage(SESSION, null);
    expect(usage.message).toContain("Loomy points unavailable");
    expect(usage.message).not.toMatch(/expired|re-?login/i); // 不误判登录过期
    expect(usage.quotas).toBeUndefined();
  });

  it("maps 401/403 to an auth message", async () => {
    proxyAwareFetch.mockResolvedValue({ ok: false, status: 401, json: async () => ({}), text: async () => "unauthorized" });
    const { getLoomyUsage } = await import("../../open-sse/services/usage/loomy.js");
    const usage = await getLoomyUsage(SESSION, null);
    expect(usage.message).toContain("session has expired");
  });

  it("no key → guidance message, no network", async () => {
    const { getLoomyUsage } = await import("../../open-sse/services/usage/loomy.js");
    const usage = await getLoomyUsage(null, null);
    expect(usage.message).toContain("Loomy session not available");
    expect(proxyAwareFetch).not.toHaveBeenCalled();
  });

  it("marks the daily grant as a same-day +08:00 expiry for the credit view", async () => {
    proxyAwareFetch.mockResolvedValue(okRecords(22000, 4996));
    const { getLoomyUsage } = await import("../../open-sse/services/usage/loomy.js");
    const usage = await getLoomyUsage(SESSION, null);
    const daily = usage.quotas["每日赠送积分"];
    expect(daily).toMatchObject({ recurring: true, total: 5000, used: 4, creditGrantExpiresToday: true });
    expect(daily.resetAt).toMatch(/T15:59:59\.000Z$/); // 23:59:59 +08:00 in UTC
  });

  it("surfaces Loomy 2.0 daily-check-in status as a detail-only row when upstream sends it", async () => {
    proxyAwareFetch.mockResolvedValue(okRecords(10500, 4119, {
      dailyCheckIn: { status: "claimed", amount: 5000, businessDate: "2026-12-08", resetsAt: "2026-12-09T00:00:00+08:00" },
    }));
    const { getLoomyUsage } = await import("../../open-sse/services/usage/loomy.js");
    const usage = await getLoomyUsage(SESSION, null);
    expect(usage.quotas["每日签到"]).toMatchObject({
      used: 0, total: 0, checkinToday: true, checkinAmount: 5000,
      checkinBusinessDate: "2026-12-08", detailOnly: true, summarizesDetail: true,
      isCreditBalance: false,
    });
  });

  it("does NOT invent an empty daily-grant row when only check-in status is present", async () => {
    proxyAwareFetch.mockResolvedValue({
      ok: true, status: 200,
      json: async () => ({
        code: "000000", desc: "成功",
        data: {
          dailyCheckIn: { status: "available", amount: 5000, businessDate: "2026-12-08", resetsAt: "2026-12-09T00:00:00+08:00" },
        },
      }),
      text: async () => "",
    });
    const { getLoomyUsage } = await import("../../open-sse/services/usage/loomy.js");
    const usage = await getLoomyUsage(SESSION, null);
    expect(usage.quotas["每日赠送积分"]).toBeUndefined();
    expect(usage.quotas["每日签到"]).toMatchObject({ checkinToday: false, detailOnly: true });
  });
});
