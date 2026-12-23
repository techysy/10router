import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../open-sse/utils/proxyFetch.js", async (original) => ({
  ...await original(), proxyAwareFetch: vi.fn(),
}));
vi.mock("../../src/lib/localDb.js", () => ({
  getProviderConnections: vi.fn(),
  getProviderConnectionById: vi.fn(),
  updateProviderConnection: vi.fn(),
  getSettings: vi.fn(),
  updateSettings: vi.fn(),
}));
vi.mock("../../src/lib/network/connectionProxy.js", () => ({
  resolveConnectionProxyConfig: vi.fn(async () => ({})),
}));
vi.mock("../../src/sse/services/tokenRefresh.js", () => ({
  updateProviderCredentials: vi.fn(async () => {}),
}));

import { proxyAwareFetch } from "../../open-sse/utils/proxyFetch.js";
import * as localDb from "../../src/lib/localDb.js";
import { updateProviderCredentials } from "../../src/sse/services/tokenRefresh.js";
import { lobsterAIDailyCheckin, lobsterAIStartupCreditClaim, resolveLobsterAIStartupActivity } from "../../open-sse/shared/lobsterai/account.js";
import {
  buildLobsterAIUsage,
  buildLobsterAICheckinRow,
  buildLobsterAIInviteRow,
  getLobsterAIUsage,
} from "../../open-sse/services/usage/lobsterai.js";
import {
  claimLobsterAIDaily,
  isEligibleLobsterAIConnection,
  lobsteraiDayKey,
  runLobsterAICheckinTick,
} from "../../src/sse/services/lobsteraiCheckin.js";

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const ok = (data) => json({ code: 0, message: "ok", data });
const ACTIVITY = { activityCode: "daily-check-in-evergreen-prod-20260814", activityType: "daily_check_in", configRevision: 1, cardTitle: "每日积分礼" };
const PROGRESS = {
  invitationCode: null, invitedCount: 0, currentStage: 1,
  stage1Threshold: 3, stage1Completed: false, stage1RewardCredits: 1000, stage1ExtraRewardCredits: 100,
  stage2Threshold: 10, stage2Completed: false, stage2RewardCredits: 3000, stage2ExtraRewardCredits: 900,
  perInviteRewardCredits: 300, totalRewardCredits: 0,
};

/** Route-table fetch mock; records every call. */
function routeFetch(routes) {
  const calls = [];
  vi.mocked(proxyAwareFetch).mockImplementation(async (url, init) => {
    calls.push({ url: String(url), init });
    for (const [match, handler] of routes) {
      if (String(url).includes(match) && (!handler.method || handler.method === (init?.method || "GET"))) {
        return typeof handler.res === "function" ? handler.res(url, init) : handler.res;
      }
    }
    return json({ code: 404, message: "no route" }, 404);
  });
  return calls;
}

beforeEach(() => {
  vi.mocked(proxyAwareFetch).mockReset();
  for (const fn of Object.values(localDb)) fn.mockReset?.();
  vi.mocked(updateProviderCredentials).mockClear();
});
afterEach(() => vi.restoreAllMocks());

describe("lobsteraiDayKey", () => {
  it("cuts the day at Beijing midnight", () => {
    expect(lobsteraiDayKey(Date.parse("2026-12-03T15:59:59Z"))).toBe("2026-12-03");
    expect(lobsteraiDayKey(Date.parse("2026-12-03T16:00:00Z"))).toBe("2026-12-04");
  });
});

describe("LobsterAI usage panel rows", () => {
  const quota = {
    planName: "免费", freeCreditsTotal: 300, freeCreditsUsed: 0.0494, freeCreditsRemaining: 299.9506,
    freeCreditsExpiresAt: "2026-12-18", freeCreditsExpired: false, hasPaidCredits: true,
  };

  it("combines free + reward-pool credits into one 积分余额 row", () => {
    const u = buildLobsterAIUsage(quota, { rewardCredits: { total: 100, used: 0, remaining: 100 } });
    expect(u.quotas["积分余额"]).toMatchObject({ remaining: 399.95, total: 400, isCreditBalance: true, summarizesDetail: true, displayRemaining: true });
    expect(u.quotas["积分余额"].expiringBatch.remaining).toBe(299.95);
    expect(u.quotas["奖励积分（签到/邀请）"]).toMatchObject({ total: 100, remaining: 100, detailOnly: true });
    expect(u.quotas["免费积分"].detailOnly).toBe(true);
    expect(u.lobsterai.summary).toContain("积分余额 399.95");
  });

  it("omits an empty reward pool row but keeps the balance", () => {
    const u = buildLobsterAIUsage(quota, { rewardCredits: { total: 0, used: 0, remaining: 0 } });
    expect(u.quotas["奖励积分（签到/邀请）"]).toBeUndefined();
    expect(u.quotas["积分余额"].remaining).toBe(299.95);
  });

  it("reward credits keep an otherwise exhausted free pool alive", () => {
    const spent = { freeCreditsTotal: 300, freeCreditsUsed: 300, freeCreditsRemaining: 0, hasPaidCredits: false };
    expect(buildLobsterAIUsage(spent).isQuotaExceeded).toBe(true);
    expect(buildLobsterAIUsage(spent, { rewardCredits: { total: 100, used: 0, remaining: 100 } }).isQuotaExceeded).toBe(false);
  });

  it("emits a 每日签到 status row with the streak", () => {
    expect(buildLobsterAICheckinRow({ claimedToday: true, claimedDays: 4 })).toMatchObject({
      checkinToday: true, streakDays: 4, isCreditBalance: false, detailOnly: true, summarizesDetail: true, total: 0,
    });
    expect(buildLobsterAICheckinRow(null)).toBeNull();
    const u = buildLobsterAIUsage(quota, { checkin: { claimedToday: false, claimedDays: 0 } });
    expect(u.quotas["每日签到"].checkinToday).toBe(false);
    expect(u.lobsterai.summary).toContain("今日未签到");
  });

  it("emits invite progress as a detail row named with the code", () => {
    const r = buildLobsterAIInviteRow({ code: "AB12CD", invitedCount: 1, currentStage: 1, nextThreshold: 3 });
    expect(r.name).toBe("邀请进度 · 邀请码 AB12CD · 第1阶段");
    expect(r.row).toMatchObject({ used: 1, total: 3, remaining: 2, detailOnly: true, recurring: false });
    expect(buildLobsterAIInviteRow({ code: null, invitedCount: 0, currentStage: 1, nextThreshold: 0 })).toBeNull();
  });

  it("getLobsterAIUsage reads quota + reward pool + check-in + invite; side failures never hide the balance", async () => {
    routeFetch([
      ["/api/user/quota", { res: () => ok(quota) }],
      ["/api/invitation/reward-credits", { res: () => ok({ totalCredits: 100, usedCredits: 0, remainingCredits: 100 }) }],
      ["/api/invitation/progress", { res: () => ok(PROGRESS) }],
      ["/api/client-activities/slot", { res: () => json({ code: 500, message: "boom" }, 500) }],
    ]);
    const u = await getLobsterAIUsage("tok");
    expect(u.message).toBeUndefined();
    expect(u.quotas["积分余额"].remaining).toBe(399.95);
    expect(u.quotas["每日签到"]).toBeUndefined();
    expect(u.quotas["邀请进度 · 未生成邀请码 · 第1阶段"]).toMatchObject({ used: 0, total: 3 });
  });

  it("getLobsterAIUsage reports an expired sign-in", async () => {
    routeFetch([["/api/user/quota", { res: () => json({ code: -1, message: "未登录", data: null }) }]]);
    expect((await getLobsterAIUsage("bad")).message).toMatch(/expired/);
  });
});

describe("lobsterAIDailyCheckin (state-gated)", () => {
  it("skips the action when context says claimedToday", async () => {
    const calls = routeFetch([
      ["/api/client-activities/slot", { res: () => ok({ activity: ACTIVITY }) }],
      ["/context", { res: () => ok({ state: { claimedToday: true, claimedDays: 3, rewardCredits: 100 }, actions: [] }) }],
    ]);
    const r = await lobsterAIDailyCheckin("tok");
    expect(r).toMatchObject({ status: "already", claimedAmount: 0, claimedDays: 3 });
    expect(calls.some((c) => c.init?.method === "POST")).toBe(false);
  });

  it("posts check_in with configRevision + idempotencyKey and reads creditsGranted", async () => {
    const calls = routeFetch([
      ["/api/client-activities/slot", { res: () => ok({ activity: ACTIVITY }) }],
      ["/context", { res: () => ok({ state: { claimedToday: false, claimedDays: 0, rewardCredits: 100 }, actions: ["check_in"] }) }],
      ["/actions/check_in", { method: "POST", res: () => ok({ replayed: false, result: { creditsGranted: 100, claimedDays: 1, expiresAt: "2027-01-03T03:36:41Z" } }) }],
    ]);
    const r = await lobsterAIDailyCheckin("tok", { idempotencyKey: "k-1" });
    expect(r).toMatchObject({ status: "checked-in", claimedAmount: 100, claimedDays: 1 });
    const post = calls.find((c) => c.init?.method === "POST");
    expect(post.url).toContain(`/api/client-activities/${ACTIVITY.activityCode}/actions/check_in`);
    expect(JSON.parse(post.init.body)).toEqual({ configRevision: 1, idempotencyKey: "k-1", payload: {} });
    const slot = calls.find((c) => c.url.includes("/slot"));
    expect(slot.url).toContain("placement=desktop_sidebar");
  });

  it("reports unavailable when the slot carries no daily_check_in activity", async () => {
    routeFetch([["/api/client-activities/slot", { res: () => ok({ activity: null }) }]]);
    expect((await lobsterAIDailyCheckin("tok")).status).toBe("unavailable");
  });
});

describe("claimLobsterAIDaily", () => {
  const conn = () => ({ id: "c1", provider: "lobsterai", isActive: true, accessToken: "old-a", refreshToken: "old-r", providerSpecificData: {} });

  it("eligibility: lobsterai, not external, with a token (incl. manually disabled)", () => {
    expect(isEligibleLobsterAIConnection(conn())).toBe(true);
    expect(isEligibleLobsterAIConnection({ ...conn(), isActive: false })).toBe(true);
    expect(isEligibleLobsterAIConnection({ ...conn(), external: true })).toBe(false);
    expect(isEligibleLobsterAIConnection({ ...conn(), provider: "quwork" })).toBe(false);
    expect(isEligibleLobsterAIConnection({ ...conn(), accessToken: "", refreshToken: "" })).toBe(false);
  });

  it("refreshes the pair once on 401, persists both tokens, then checks in", async () => {
    const seen = [];
    routeFetch([
      ["/api/auth/refresh", { method: "POST", res: () => ok({ accessToken: "new-a", refreshToken: "new-r" }) }],
      ["/api/client-activities/slot", {
        res: (u, init) => {
          if (String(u).includes("desktop_startup_modal")) return ok({ slotState: "empty" });
          seen.push(init.headers.Authorization);
          return init.headers.Authorization === "Bearer old-a"
            ? json({ code: 40100, message: "登录已过期" }, 401)
            : ok({ activity: ACTIVITY });
        },
      }],
      ["/context", { res: () => ok({ state: { claimedToday: false, claimedDays: 6 }, actions: ["check_in"] }) }],
      ["/actions/check_in", { method: "POST", res: () => ok({ replayed: false, result: { creditsGranted: 100, claimedDays: 7 } }) }],
    ]);
    const persistTokens = vi.fn(async () => {});
    const persistResult = vi.fn(async () => {});
    const r = await claimLobsterAIDaily(conn(), { proxyOptions: null, persistTokens, persistResult });
    expect(r).toMatchObject({ claimed: true, outcome: "checked-in", creditsGranted: 100, claimedDays: 7 });
    expect(seen).toEqual(["Bearer old-a", "Bearer new-a"]);
    expect(persistTokens).toHaveBeenCalledTimes(1);
    expect(persistTokens.mock.calls[0][1]).toMatchObject({ accessToken: "new-a", refreshToken: "new-r" });
    expect(persistResult.mock.calls[0][1].lobsteraiLastCheckin).toMatchObject({ outcome: "checked-in", creditsGranted: 100 });
  });

  it("fails cleanly when the refresh token is dead too", async () => {
    routeFetch([
      ["/api/auth/refresh", { method: "POST", res: () => json({ code: 40100, message: "expired" }, 401) }],
      ["/api/client-activities/slot", { res: () => json({ code: 40100 }, 401) }],
    ]);
    // distinct refresh token: refreshLobsterAIToken dedups in-flight/recent refreshes per token
    const r = await claimLobsterAIDaily({ ...conn(), refreshToken: "dead-r" }, { proxyOptions: null, persistTokens: vi.fn(), persistResult: vi.fn() });
    expect(r).toMatchObject({ claimed: false, outcome: "failed" });
    expect(r.message).toMatch(/重新登录/);
  });
});

describe("LobsterAI one-time startup credit (login bonus modal)", () => {
  const STARTUP = {
    activityCode: "startup-credit-2026-12", activityType: "one_time_credit_reward", placement: "desktop_startup_modal",
    templateKey: "native_startup_credit_v1", configRevision: 3, modalTitle: "登录领积分",
  };
  const startupRoutes = ({ slot, context, claim }) => [
    ["desktop_sidebar", { res: () => ok({ slotState: "empty" }) }],
    ["desktop_startup_modal", { res: slot }],
    [`/${STARTUP.activityCode}/context`, { res: context }],
    [`/${STARTUP.activityCode}/actions/claim`, { method: "POST", res: claim }],
  ];

  it("asks the v3 startup slot for win32 then darwin and no-ops when both are empty", async () => {
    const calls = routeFetch(startupRoutes({ slot: () => ok({ slotState: "empty", serverTime: "x" }) }));
    const r = await lobsterAIStartupCreditClaim("tok");
    expect(r).toMatchObject({ status: "none", creditsGranted: 0 });
    const slotUrls = calls.map((c) => new URL(c.url));
    expect(slotUrls).toHaveLength(2);
    for (const [i, platform] of ["win32", "darwin"].entries()) {
      expect(slotUrls[i].pathname).toBe("/api/client-activities/slot");
      expect(slotUrls[i].searchParams.get("placement")).toBe("desktop_startup_modal");
      expect(slotUrls[i].searchParams.get("containerApiVersion")).toBe("3");
      expect(slotUrls[i].searchParams.get("platform")).toBe(platform);
    }
    expect(calls.some((c) => c.init?.method === "POST")).toBe(false);
  });

  it("ignores a slot carrying some other activity type", async () => {
    routeFetch(startupRoutes({ slot: () => ok({ slotState: "available", activity: ACTIVITY }) }));
    expect(await resolveLobsterAIStartupActivity("tok")).toBeNull();
  });

  it("falls through to darwin when only that platform has the activity", async () => {
    routeFetch(startupRoutes({
      slot: (u) => new URL(String(u)).searchParams.get("platform") === "darwin"
        ? ok({ slotState: "available", activity: STARTUP }) : ok({ slotState: "empty" }),
    }));
    expect(await resolveLobsterAIStartupActivity("tok")).toMatchObject({ activityCode: STARTUP.activityCode, configRevision: 3, platform: "darwin" });
  });

  it("claims an active, claimable one-time reward with the client's action body", async () => {
    const calls = routeFetch(startupRoutes({
      slot: () => ok({ slotState: "available", activity: STARTUP }),
      context: () => ok({ lifecycleState: "active", state: { claimed: false, claimable: true, rewardCredits: 1000 }, actions: ["claim"] }),
      claim: () => ok({ replayed: false, result: { creditsGranted: 1000, expiresAt: "2026-12-31T15:59:59Z" } }),
    }));
    const r = await lobsterAIStartupCreditClaim("tok", { idempotencyKey: "k1" });
    expect(r).toMatchObject({ status: "claimed", creditsGranted: 1000, activityCode: STARTUP.activityCode });
    expect(r.message).toContain("+1000");
    const post = calls.find((c) => c.init?.method === "POST");
    expect(new URL(post.url).pathname).toBe(`/api/client-activities/${STARTUP.activityCode}/actions/claim`);
    expect(JSON.parse(post.init.body)).toEqual({ configRevision: 3, idempotencyKey: "k1", payload: {} });
    // Only one slot lookup: win32 already had it.
    expect(calls.filter((c) => c.url.includes("/slot")).length).toBe(1);
  });

  it("never POSTs when already claimed, not claimable, or not active", async () => {
    for (const ctx of [
      { lifecycleState: "active", state: { claimed: true, claimable: false }, actions: [] },
      { lifecycleState: "active", state: { claimed: false, claimable: false }, actions: [] },
      { lifecycleState: "ended", state: { claimed: false, claimable: true }, actions: ["claim"] },
    ]) {
      const calls = routeFetch(startupRoutes({ slot: () => ok({ slotState: "available", activity: STARTUP }), context: () => ok(ctx) }));
      const r = await lobsterAIStartupCreditClaim("tok");
      expect(["already", "unavailable"]).toContain(r.status);
      expect(calls.some((c) => c.init?.method === "POST")).toBe(false);
    }
  });

  it("maps a replayed claim / AlreadyClaimed (51104) to already", async () => {
    const base = {
      slot: () => ok({ slotState: "available", activity: STARTUP }),
      context: () => ok({ lifecycleState: "active", state: { claimed: false, claimable: true }, actions: ["claim"] }),
    };
    routeFetch(startupRoutes({ ...base, claim: () => ok({ replayed: true, result: { creditsGranted: 1000 } }) }));
    expect(await lobsterAIStartupCreditClaim("tok")).toMatchObject({ status: "already", creditsGranted: 0 });
    routeFetch(startupRoutes({ ...base, claim: () => json({ code: 51104, message: "already claimed" }) }));
    expect(await lobsterAIStartupCreditClaim("tok")).toMatchObject({ status: "already", creditsGranted: 0 });
  });

  it("runs alongside the daily check-in and counts toward the header total", async () => {
    localDb.getProviderConnections.mockResolvedValue([{ id: "s", provider: "lobsterai", isActive: true, accessToken: "a" }]);
    localDb.getSettings.mockResolvedValue({ lobsteraiDailyDone: {} });
    localDb.getProviderConnectionById.mockResolvedValue(null);
    routeFetch([
      ["desktop_sidebar", { res: () => ok({ slotState: "available", activity: ACTIVITY }) }],
      ["desktop_startup_modal", { res: () => ok({ slotState: "available", activity: STARTUP }) }],
      [`/${ACTIVITY.activityCode}/context`, { res: () => ok({ state: { claimedToday: true, claimedDays: 3 }, actions: [] }) }],
      [`/${STARTUP.activityCode}/context`, { res: () => ok({ lifecycleState: "active", state: { claimed: false, claimable: true, rewardCredits: 500 }, actions: ["claim"] }) }],
      [`/${STARTUP.activityCode}/actions/claim`, { method: "POST", res: () => ok({ replayed: false, result: { creditsGranted: 500 } }) }],
    ]);
    const [r] = await runLobsterAICheckinTick({ skipIfCheckedToday: false });
    expect(r).toMatchObject({ status: "already", claimedAmount: 500 });
    expect(r.startupCredit).toMatchObject({ status: "claimed", creditsGranted: 500, activityCode: STARTUP.activityCode });
    expect(localDb.updateProviderConnection.mock.calls.at(-1)[1].providerSpecificData.lobsteraiStartupCredit)
      .toMatchObject({ status: "claimed", creditsGranted: 500 });
  });

  it("a startup-slot failure does not fail the daily check-in", async () => {
    const persistResult = vi.fn(async () => {});
    routeFetch([
      ["desktop_sidebar", { res: () => ok({ activity: ACTIVITY }) }],
      ["desktop_startup_modal", { res: () => json({ code: 500, message: "down" }, 500) }],
      ["/context", { res: () => ok({ state: { claimedToday: false, claimedDays: 0 }, actions: ["check_in"] }) }],
      ["/actions/check_in", { method: "POST", res: () => ok({ replayed: false, result: { creditsGranted: 100, claimedDays: 1 } }) }],
    ]);
    const r = await claimLobsterAIDaily({ id: "c2", provider: "lobsterai", isActive: true, accessToken: "a" }, { proxyOptions: null, persistTokens: vi.fn(), persistResult });
    expect(r).toMatchObject({ claimed: true, outcome: "checked-in", creditsGranted: 100 });
    expect(r.startupCredit.status).toBe("failed");
  });
});

describe("runLobsterAICheckinTick", () => {
  const TODAY_MS = Date.parse("2026-12-04T03:00:00Z"); // 2026-12-04 in UTC+8

  it("skips connections memoized today, records done ones, maps status for the header button", async () => {
    localDb.getProviderConnections.mockResolvedValue([
      { id: "done", provider: "lobsterai", isActive: true, accessToken: "a" },
      { id: "fresh", provider: "lobsterai", isActive: true, accessToken: "b" },
      { id: "off", provider: "lobsterai", isActive: false, accessToken: "c" },
    ]);
    localDb.getSettings.mockResolvedValue({ lobsteraiDailyDone: { done: "2026-12-04", stale: "2026-12-01" } });
    localDb.getProviderConnectionById.mockResolvedValue(null);
    routeFetch([
      ["/api/client-activities/slot", { res: () => ok({ activity: ACTIVITY }) }],
      ["/context", { res: () => ok({ state: { claimedToday: false, claimedDays: 0 }, actions: ["check_in"] }) }],
      ["/actions/check_in", { method: "POST", res: () => ok({ replayed: false, result: { creditsGranted: 100, claimedDays: 1 } }) }],
    ]);
    const results = await runLobsterAICheckinTick({ nowMs: TODAY_MS });
    expect(results.map((r) => r.id)).toEqual(["fresh", "off"]);
    expect(results[0]).toMatchObject({ status: "checked-in", claimedAmount: 100 });
    expect(results[1]).toMatchObject({ status: "checked-in", claimedAmount: 100 });
    const saved = localDb.updateSettings.mock.calls
      .map((c) => c[0]?.lobsteraiDailyDone)
      .filter(Boolean)
      .at(-1);
    expect(saved.done).toBe("2026-12-04");
    expect(saved.stale).toBeUndefined();
    expect(Object.keys(saved).sort()).toEqual(["done", "fresh", "off"]);
  });

  it("manual run (skipIfCheckedToday:false) re-checks memoized accounts; failures are not memoized", async () => {
    localDb.getProviderConnections.mockResolvedValue([{ id: "x", provider: "lobsterai", isActive: true, accessToken: "a" }]);
    localDb.getSettings.mockResolvedValue({ lobsteraiDailyDone: {} });
    routeFetch([["/api/client-activities/slot", { res: () => json({ code: 500, message: "down" }, 500) }]]);
    const results = await runLobsterAICheckinTick({ skipIfCheckedToday: false, nowMs: TODAY_MS });
    expect(results[0]).toMatchObject({ status: "failed", outcome: "failed" });
    expect(results[0].error).toContain("LobsterAI");
    const saved = localDb.updateSettings.mock.calls
      .map((c) => c[0]?.lobsteraiDailyDone)
      .filter(Boolean)
      .at(-1);
    expect(saved).toEqual({});
  });

  it("returns [] without touching settings when there are no connections", async () => {
    localDb.getProviderConnections.mockResolvedValue([]);
    expect(await runLobsterAICheckinTick()).toEqual([]);
    expect(localDb.updateSettings).not.toHaveBeenCalled();
  });
});
