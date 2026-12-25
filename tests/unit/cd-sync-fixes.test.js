import { describe, it, expect } from "vitest";
import {
  parseZcodeCnBalanceResponse,
  getZcodeCnUsage,
} from "../../open-sse/services/usage/zcode-cn.js";
import {
  collectZcodePlanMeta,
  fetchZcodeCampaignPlans,
} from "../../open-sse/services/usage/zcodeCampaign.js";
import { getGlmUsage } from "../../open-sse/services/usage/glm.js";

function jsonResp(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("CD sync fixes (ZCode / GLM / campaign discovery)", () => {
  it("parses singular expire_at, available_units, name/plan_id fallback and supplements missing active plan entitlements", () => {
    const futureSec = Math.floor(Date.now() / 1000) + 86400;
    const pastSec = Math.floor(Date.now() / 1000) - 3600;
    const parsed = parseZcodeCnBalanceResponse({
      code: 0,
      data: {
        balances: [
          {
            plan_id: "start-plan",
            total_units: 1000,
            used_units: 200,
            available_units: 800,
            expire_at: futureSec,
            period: "one_time",
          },
          {
            show_name: "Expired Pack",
            total_units: 500,
            used_units: 0,
            remaining_units: 500,
            expire_at: pastSec,
            period: "one_time",
          },
        ],
        plans: [
          {
            plan_id: "own-plan",
            name: "ZCode Pro",
            status: "active",
            starts_at: pastSec,
            ends_at: futureSec,
            entitlements: [
              {
                entitlement_id: "pro-glm",
                show_name: "GLM-5.4 Pro",
                unit_type: "token",
                grant_units: 50000,
                period: "monthly",
                effective_at: pastSec,
              },
            ],
          },
        ],
      },
    });

    expect(parsed.quotas["start-plan"]).toBeDefined();
    expect(parsed.quotas["start-plan"].remaining).toBe(800);
    expect(parsed.quotas["start-plan"].resetAt).toBeTruthy();
    expect(parsed.quotas["Expired Pack"]).toBeUndefined();
    expect(parsed.quotas["GLM-5.4 Pro"]).toBeDefined();
    expect(parsed.quotas["GLM-5.4 Pro"].total).toBe(50000);
  });

  it("reuses persisted zcodeDeviceMid and falls back to BigModel quota/limit when balance is empty", async () => {
    const seen = [];
    const fetchImpl = async (url, init) => {
      seen.push({ url, mid: init?.headers?.["X-Device-Mid"] });
      if (url.includes("/zcode-plan/billing/balance")) {
        expect(url).toContain("app_version=3.14.3");
        return jsonResp({ code: 0, data: { balances: [], plans: [] } });
      }
      if (url.includes("open.bigmodel.cn/api/monitor/usage/quota/limit")) {
        return jsonResp({
          code: 200,
          data: {
            level: "pro",
            limits: [{ type: "TOKENS_LIMIT", usage: 100, currentValue: 20, remaining: 80 }],
          },
        });
      }
      if (url.includes("open.bigmodel.cn/api/biz/subscription/list")) {
        return jsonResp({ code: 200, data: [{ status: "VALID", productName: "Coding Pro" }] });
      }
      throw new Error(`unexpected ${url}`);
    };

    const res = await getZcodeCnUsage("jwt-1", null, { zcodeDeviceMid: "mid-fixed" }, { fetchImpl });
    expect(seen[0].mid).toBe("mid-fixed");
    expect(res.plan).toBe("Coding Pro");
    expect(res.quotas["提示次数"].remaining).toBe(80);
  });

  it("filters marketing grants to meter==='model_usage', prefers oauthAccessToken, and surfaces HTTP 429 errors", async () => {
    const meta = new Map();
    collectZcodePlanMeta(
      {
        zcode_plan: {
          plan_id: "wk-1",
          name: "Weekend Build",
          entitlements: [
            { meter: "model_usage", unit_type: "token", showName: "GLM-5.4", grant_units: 100000000, period: "one_time" },
            { meter: "other_feature", unit_type: "count", show_name: "Ignore Me", grant_units: 99, period: "one_time" },
          ],
        },
      },
      meta,
    );
    expect(meta.get("wk-1").grants).toEqual(["GLM-5.4 · 1亿 Token（一次性）"]);

    const touchAuth = [];
    const diag = await fetchZcodeCampaignPlans({
      token: "plan-jwt",
      oauthAccessToken: "oauth-tok",
      deviceMid: "mid-1",
      fetchImpl: async (url, init) => {
        if (url.includes("/event/report")) return jsonResp({ code: 0 });
        if (url.includes("/billing/preview")) return jsonResp({ code: 0, data: { plans: [] } });
        if (url.includes("/marketing/touch")) {
          touchAuth.push(init.headers.Authorization);
          return jsonResp({ code: 0, msg: "Too Many Requests" }, 429);
        }
        throw new Error(`unexpected ${url}`);
      },
    });
    expect(touchAuth[0]).toBe("Bearer oauth-tok");
    expect(diag.diagnostics.marketing.error).toMatch(/429/);
  });

  it("getGlmUsage falls back cleanly when no zcodeJwtToken is present", async () => {
    const res = await getGlmUsage("", "glm", null, {});
    expect(res.message).toMatch(/not available/i);
  });
});
