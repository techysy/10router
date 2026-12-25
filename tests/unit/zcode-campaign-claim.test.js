import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  decodeZcodeUserIdFromJwt,
  fetchZcodeCampaignPlans,
  claimZcodeCampaignPlan,
} from "../../open-sse/services/usage/zcodeCampaign.js";
import { parseZcodeCnBalanceResponse } from "../../open-sse/services/usage/zcode-cn.js";
import {
  resolveZcodeCampaignToken,
  isEligibleZcodeCampaignConnection,
  claimZcodeCampaignForConnection,
  runZcodeCampaignTick,
  _resetZcodeCampaignState,
} from "../../src/sse/services/zcodeCampaignClaim.js";
import { CHECKIN_ITEMS } from "../../src/sse/services/checkinStatus.js";

const PLAN_JWT = "eyJhbGciOiJIUzI1NiJ9.eyJ1c2VyX2lkIjoiMzM4NDE3ODY1MTY5ODcwNDYifQ.sig";

function jsonResp(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("zcodeCampaign protocol helper", () => {
  it("decodes user_id from ZCode plan JWT when providerSpecificData.userId is absent", () => {
    expect(decodeZcodeUserIdFromJwt(PLAN_JWT)).toBe("33841786516987046");
    expect(decodeZcodeUserIdFromJwt("invalid")).toBeNull();
  });

  it("reports activation events then merges billing/preview and marketing/touch deduplicated by planId", async () => {
    const calls = [];
    const fetchImpl = vi.fn(async (url, init) => {
      calls.push({ url: String(url), method: init.method, headers: init.headers });
      if (String(url).includes("/event/report")) {
        return jsonResp({ code: 0, data: {} });
      }
      if (String(url).includes("/billing/preview")) {
        return jsonResp({
          code: 0,
          data: {
            server_time: 1798200000,
            plans: [
              {
                plan_id: "wk-1",
                name: "ZCODE WEEKEND BUILD",
                priority: 10,
                entitlements: [],
              },
            ],
          },
        });
      }
      if (String(url).includes("/marketing/touch")) {
        return jsonResp({
          code: 0,
          data: {
            deliveries: [
              {
                banner: {
                  buttons: [{ action: { type: "claim_zcode_plan", args: { plan_id: "wk-1" } } }],
                },
                zcode_plan: {
                  plan_id: "wk-1",
                  name: "ZCODE WEEKEND BUILD",
                  priority: 10,
                  entitlements: [{ meter: "model_usage", unit_type: "token", show_name: "GLM-5.4", grant_units: 100000000, period: "one_time" }],
                },
              },
              {
                banner: {
                  buttons: [{ action: { type: "claim_zcode_plan", args: { plan_id: "hidden-2" } } }],
                },
                zcode_plan: {
                  plan_id: "hidden-2",
                  name: "HIDDEN PACK",
                  priority: 5,
                  entitlements: [{ meter: "model_usage", unit_type: "token", show_name: "GLM-5.3", grant_units: 50000000, period: "one_time" }],
                },
              },
            ],
          },
        });
      }
      return jsonResp({ code: 404 }, 404);
    });

    const res = await fetchZcodeCampaignPlans({
      token: PLAN_JWT,
      deviceMid: "mid-fixed-1",
      fetchImpl,
      sleep: async () => {},
    });

    expect(calls.filter((c) => c.url.includes("/event/report"))).toHaveLength(2);
    expect(calls[0].headers["X-Device-Mid"]).toBe("mid-fixed-1");
    expect(res.activation.reported).toBe(true);
    expect(res.plans.map((p) => p.planId)).toEqual(["wk-1", "hidden-2"]);
    // Marketing metadata has richer grants, so it wins during deduplication
    expect(res.plans[0].grants).toEqual(["GLM-5.4 · 1亿 Token（一次性）"]);
  });

  it("never sends captcha headers on claim and attaches code/nextAt on errors", async () => {
    const fetchImpl = vi.fn(async (_url, init) => {
      expect(init.headers["X-Aliyun-Captcha-Verify-Param"]).toBeUndefined();
      return jsonResp({
        code: 1005,
        msg: "daily limit reached",
        data: { plan: { ends_at: 1798300000 } },
      });
    });

    await expect(
      claimZcodeCampaignPlan({ token: PLAN_JWT, planId: "wk-1", deviceMid: "mid-1", fetchImpl }),
    ).rejects.toMatchObject({
      code: 1005,
      nextAt: new Date(1798300000 * 1000).toISOString(),
    });
  });
});

describe("zcode-cn pending package display in balance parser", () => {
  it("appends pending entitlements alongside active balances and preserves plan metadata", () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const parsed = parseZcodeCnBalanceResponse({
      code: 0,
      data: {
        plans: [
          {
            plan_id: "wk-1",
            name: "ZCODE WEEKEND BUILD",
            status: "active",
            starts_at: nowSec - 60,
            ends_at: nowSec + 86400,
            entitlements: [
              {
                entitlement_id: "ent-pending",
                show_name: "GLM-5.4",
                unit_type: "token",
                grant_units: 100000000,
                period: "one_time",
                effective_at: nowSec + 3600,
              },
            ],
          },
          {
            plan_id: "expired-1",
            name: "OLD EXPIRED",
            status: "active",
            starts_at: nowSec - 7200,
            ends_at: nowSec - 60,
            entitlements: [
              {
                entitlement_id: "ent-exp",
                show_name: "OLD",
                unit_type: "token",
                grant_units: 1000000,
                period: "one_time",
                effective_at: nowSec - 3600,
              },
            ],
          },
        ],
        balances: [
          {
            show_name: "GLM-5.3-Flash",
            unit_type: "token",
            total_units: 300000000,
            used_units: 1000000,
            remaining_units: 299000000,
            expires_at: nowSec + 86400,
            period: "one_time",
          },
        ],
      },
    });

    expect(parsed.plan).toBe("ZCODE WEEKEND BUILD");
    expect(parsed.plans).toHaveLength(1);
    expect(parsed.plans[0]).toMatchObject({
      planId: "wk-1",
      name: "ZCODE WEEKEND BUILD",
      pendingTotal: 100000000,
    });
    expect(parsed.quotas["GLM-5.3-Flash"].remaining).toBe(299000000);
    expect(parsed.quotas["GLM-5.4 · 待生效"]).toMatchObject({
      total: 100000000,
      remaining: 0,
      pending: true,
      planName: "ZCODE WEEKEND BUILD",
    });
    expect(parsed.quotas["GLM-5.4 · 待生效"].effectiveAt).toBeTruthy();
    expect(parsed.quotas["OLD"]).toBeUndefined();
  });
});

describe("zcodeCampaignClaim scheduler and status rules", () => {
  beforeEach(() => {
    _resetZcodeCampaignState();
  });

  it("registers zcode-cn-campaign as standalone in CHECKIN_ITEMS", () => {
    const item = CHECKIN_ITEMS.find((i) => i.key === "zcode-cn-campaign");
    expect(item).toMatchObject({
      label: "ZCode campaign reward",
      settingKey: "zcodeCampaignClaim",
      doneKey: "zcodeCampaignDone",
      providers: ["zcode-cn", "glm"],
      slice: "standalone",
    });
  });

  it("includes international glm connections only when zcodeJwtToken is present and uses it as bearer", async () => {
    const glmWithJwt = {
      id: "glm-jwt",
      provider: "glm",
      accessToken: "apiKey.secretKey",
      providerSpecificData: { zcodeJwtToken: PLAN_JWT, zcodeDeviceMid: "mid-intl-1" },
    };
    const glmWithoutJwt = {
      id: "glm-key",
      provider: "glm",
      accessToken: "apiKey.secretKey",
      providerSpecificData: {},
    };
    const freeLine = {
      id: "zf-1",
      provider: "zcode-free",
      accessToken: "",
      providerSpecificData: { zcodeJwtToken: PLAN_JWT },
    };

    expect(isEligibleZcodeCampaignConnection(glmWithJwt)).toBe(true);
    expect(resolveZcodeCampaignToken(glmWithJwt)).toBe(PLAN_JWT);
    expect(isEligibleZcodeCampaignConnection(glmWithoutJwt)).toBe(false);
    expect(isEligibleZcodeCampaignConnection(freeLine)).toBe(false);

    const seenTokens = [];
    const res = await claimZcodeCampaignForConnection(glmWithJwt, {
      resolveProxy: async () => null,
      persistMeta: async () => {},
      fetchPlans: async ({ token }) => {
        seenTokens.push(token);
        return { plans: [{ planId: "wk-1", name: "ZCODE WEEKEND BUILD", grants: [] }] };
      },
      claimPlan: async ({ token }) => {
        seenTokens.push(token);
        return { planName: "ZCODE WEEKEND BUILD" };
      },
    });
    expect(res.status).toBe("checked-in");
    expect(seenTokens).toEqual([PLAN_JWT, PLAN_JWT]);
  });

  it("accepts disabled zcode-cn accounts and rejects zcode-free / external", () => {
    expect(
      isEligibleZcodeCampaignConnection({ id: "1", provider: "zcode-cn", accessToken: PLAN_JWT, isActive: false }),
    ).toBe(true);
    expect(isEligibleZcodeCampaignConnection({ id: "2", provider: "zcode-free", accessToken: "" })).toBe(false);
    expect(
      isEligibleZcodeCampaignConnection({ id: "3", provider: "zcode-cn", accessToken: PLAN_JWT, external: true }),
    ).toBe(false);
  });

  it("records claimed package name and pending ETA message on direct claim success", async () => {
    const nowMs = Date.parse("2026-12-25T13:00:00Z"); // 21:00 UTC+8
    const startsAt = new Date(nowMs + 2 * 3600 * 1000).toISOString();
    const persisted = [];
    const res = await claimZcodeCampaignForConnection(
      { id: "zc-1", provider: "zcode-cn", accessToken: PLAN_JWT, providerSpecificData: { zcodeDeviceMid: "mid-1" } },
      {
        nowMs,
        resolveProxy: async () => null,
        persistMeta: async (_c, patch) => persisted.push(patch),
        fetchPlans: async () => ({ plans: [{ planId: "wk-1", name: "ZCODE WEEKEND BUILD", grants: [] }] }),
        claimPlan: async () => ({ planName: "ZCODE WEEKEND BUILD", startsAt }),
      },
    );

    expect(res.status).toBe("checked-in");
    expect(res.message).toContain("ZCODE WEEKEND BUILD");
    expect(res.message).toContain("到账");
    expect(persisted[0].zcodeCampaignLastClaim.plans[0].name).toBe("ZCODE WEEKEND BUILD");
  });

  it("maps 1003 to already with package name", async () => {
    const res = await claimZcodeCampaignForConnection(
      { id: "zc-2", provider: "zcode-cn", accessToken: PLAN_JWT, providerSpecificData: { zcodeDeviceMid: "mid-2" } },
      {
        resolveProxy: async () => null,
        persistMeta: async () => {},
        fetchPlans: async () => ({ plans: [{ planId: "wk-1", name: "ZCODE WEEKEND BUILD" }] }),
        claimPlan: async () => {
          const e = new Error("already claimed");
          e.code = 1003;
          throw e;
        },
      },
    );
    expect(res.status).toBe("already");
    expect(res.message).toContain("ZCODE WEEKEND BUILD");
  });

  it("marks 3007 as need_captcha and applies exponential backoff on auto ticks", async () => {
    const nowMs = Date.parse("2026-12-25T13:00:00Z");
    const fetchPlans = vi.fn(async () => ({ plans: [{ planId: "wk-1", name: "ZCODE WEEKEND BUILD" }] }));
    const claimPlan = vi.fn(async () => {
      const e = new Error("need captcha");
      e.code = 3007;
      throw e;
    });

    const first = await claimZcodeCampaignForConnection(
      { id: "zc-cap", provider: "zcode-cn", accessToken: PLAN_JWT, providerSpecificData: { zcodeDeviceMid: "mid-3" } },
      { nowMs, resolveProxy: async () => null, persistMeta: async () => {}, fetchPlans, claimPlan },
    );
    expect(first.status).toBe("need_captcha");
    expect(first.message).toContain("退避 30 分钟");

    // Within 30m backoff window, auto tick must skip without hitting upstream again
    const second = await claimZcodeCampaignForConnection(
      { id: "zc-cap", provider: "zcode-cn", accessToken: PLAN_JWT, providerSpecificData: { zcodeDeviceMid: "mid-3" } },
      {
        nowMs: nowMs + 5 * 60_000,
        source: "auto",
        resolveProxy: async () => null,
        persistMeta: async () => {},
        fetchPlans,
        claimPlan,
      },
    );
    expect(second.skipped).toBe(true);
    expect(second.status).toBe("need_captcha");
    expect(fetchPlans).toHaveBeenCalledTimes(1);
    expect(claimPlan).toHaveBeenCalledTimes(1);
  });

  it("persists 1005 nextAt snooze and skips until nextAt", async () => {
    const nowMs = Date.parse("2026-12-25T13:00:00Z");
    const nextAt = new Date(nowMs + 4 * 3600 * 1000).toISOString();
    const persisted = [];
    await claimZcodeCampaignForConnection(
      { id: "zc-full", provider: "zcode-cn", accessToken: PLAN_JWT, providerSpecificData: { zcodeDeviceMid: "mid-4" } },
      {
        nowMs,
        resolveProxy: async () => null,
        persistMeta: async (_c, patch) => persisted.push(patch),
        fetchPlans: async () => ({ plans: [{ planId: "wk-1", name: "ZCODE WEEKEND BUILD" }] }),
        claimPlan: async () => {
          const e = new Error("quota full");
          e.code = 1005;
          e.nextAt = nextAt;
          throw e;
        },
      },
    );
    expect(persisted[0].zcodeCampaignNextAt).toBe(nextAt);

    const fetchPlans = vi.fn();
    const skipped = await claimZcodeCampaignForConnection(
      {
        id: "zc-full",
        provider: "zcode-cn",
        accessToken: PLAN_JWT,
        providerSpecificData: { zcodeDeviceMid: "mid-4", zcodeCampaignNextAt: nextAt },
      },
      { nowMs: nowMs + 60_000, source: "auto", fetchPlans, resolveProxy: async () => null },
    );
    expect(skipped.skipped).toBe(true);
    expect(fetchPlans).not.toHaveBeenCalled();
  });

  it("runs tick and writes sanitized results under zcode-cn-campaign", async () => {
    const recorded = [];
    const res = await runZcodeCampaignTick({
      loadConnections: async () => [
        { id: "zc-ok", name: "Z1", provider: "zcode-cn", accessToken: PLAN_JWT, providerSpecificData: { zcodeDeviceMid: "m" } },
        { id: "zf-skip", name: "Free", provider: "zcode-free", accessToken: "" },
      ],
      claimConnection: async () => ({
        status: "checked-in",
        outcome: "checked-in",
        claimedAmount: 0,
        message: "已领取：ZCODE WEEKEND BUILD",
      }),
      recordResults: async (key, payload) => recorded.push({ key, payload }),
    });
    expect(res).toHaveLength(1);
    expect(recorded).toEqual([
      {
        key: "zcode-cn-campaign",
        payload: {
          "zc-ok": {
            status: "checked-in",
            claimedAmount: 0,
            message: "已领取：ZCODE WEEKEND BUILD",
          },
        },
      },
    ]);
  });
});
