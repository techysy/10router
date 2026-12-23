/**
 * CodeBuddy CN auto daily check-in.
 *
 * Covers the pure response→status mapping, connection eligibility, the random
 * daily-slot delay, and a dep-injected tick that never touches the network or
 * DB (proxyAwareFetch / connections repo are stubbed out).
 */

import { describe, it, expect, vi } from "vitest";

import {
  isEligibleCbcnConnection,
  mapDailyCheckinStatus,
  msUntilNextTick,
  runCodebuddyCheckinTick,
  runCodebuddyCompensationTick,
  claimCompensationOne,
} from "../../src/sse/services/codebuddyCheckin.js";

// Build a fake unverified JWT whose payload carries the given claims.
function makeToken(claims) {
  const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
  return `${b64({ alg: "none", typ: "JWT" })}.${b64(claims)}.sig`;
}

// A connection whose access token is a CodeBuddy CN realm (Keycloak) token.
function cnConn(overrides = {}) {
  const token = makeToken({ iss: "https://www.codebuddy.cn/realms/codebuddy", sub: "uid-1" });
  return {
    id: "cb-1",
    provider: "codebuddy-cn",
    authType: "oauth",
    isActive: true,
    accessToken: token,
    refreshToken: "rt-1",
    name: "<account>", // placeholder — never a real name in committed fixtures
    ...overrides,
  };
}

describe("mapDailyCheckinStatus", () => {
  it("maps HTTP 2xx to checked-in", () => {
    expect(mapDailyCheckinStatus({ httpStatus: 200, code: 0, msg: "" })).toBe("checked-in");
    expect(mapDailyCheckinStatus({ httpStatus: 201, code: 0 })).toBe("checked-in");
  });

  it("maps HTTP 400 with code 10001 to already", () => {
    expect(mapDailyCheckinStatus({ httpStatus: 400, code: 10001 })).toBe("already");
    expect(mapDailyCheckinStatus({ httpStatus: 400, code: "10001" })).toBe("already");
  });

  it("maps HTTP 400 with an idempotent '已签到' message to already", () => {
    expect(mapDailyCheckinStatus({ httpStatus: 400, msg: "今天已签到，请明天再来" })).toBe("already");
    expect(mapDailyCheckinStatus({ httpStatus: 400, msg: "already checked in today" })).toBe("already");
  });

  it("maps HTTP 400 with any other code/message to failed", () => {
    expect(mapDailyCheckinStatus({ httpStatus: 400, code: 1234, msg: "bad request" })).toBe("failed");
    expect(mapDailyCheckinStatus({ httpStatus: 400, msg: "some other error" })).toBe("failed");
  });

  it("maps 401 and 5xx and unknown to failed", () => {
    expect(mapDailyCheckinStatus({ httpStatus: 401, msg: "unauthorized" })).toBe("failed");
    expect(mapDailyCheckinStatus({ httpStatus: 500 })).toBe("failed");
    expect(mapDailyCheckinStatus({})).toBe("failed");
  });
});

describe("isEligibleCbcnConnection", () => {
  it("is true for an active codebuddy-cn connection with a cn-issuer token", () => {
    expect(isEligibleCbcnConnection(cnConn())).toBe(true);
  });

  it("accepts the copilot.tencent.com realm", () => {
    const conn = cnConn({
      accessToken: makeToken({ iss: "https://copilot.tencent.com/realms/xyz", sub: "uid-2" }),
    });
    expect(isEligibleCbcnConnection(conn)).toBe(true);
  });

  it("rejects non-codebuddy-cn providers", () => {
    expect(isEligibleCbcnConnection(cnConn({ provider: "codebuddy-intl" }))).toBe(false);
  });

  it("accepts manually disabled connections (check-in is an account action, not routing)", () => {
    expect(isEligibleCbcnConnection(cnConn({ isActive: false }))).toBe(true);
  });

  it("rejects a missing access token", () => {
    expect(isEligibleCbcnConnection(cnConn({ accessToken: null }))).toBe(false);
  });

  it("rejects a non-CodeBuddy issuer (workbuddy.cn realm)", () => {
    const conn = cnConn({
      accessToken: makeToken({ iss: "https://www.workbuddy.cn/realms/wb", sub: "uid-3" }),
    });
    expect(isEligibleCbcnConnection(conn)).toBe(false);
  });

  it("rejects a token without an issuer", () => {
    expect(isEligibleCbcnConnection(cnConn({ accessToken: "not-a-jwt" }))).toBe(false);
  });

  // P2-11: a needs-reauth account's check-in would 401, its refresh would get
  // invalid_grant and re-stamp the 24h window — the account would never leave
  // the bench. Skip inside the window; probe again after it lapses.
  it("rejects a needs-reauth account while its cooldown window is live", () => {
    const until = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    expect(isEligibleCbcnConnection(cnConn({ testStatus: "needs-reauth", needsReauthUntil: until }))).toBe(false);
  });

  it("accepts the account again once the window lapses (timed, not permanent)", () => {
    const until = new Date(Date.now() - 1000).toISOString();
    expect(isEligibleCbcnConnection(cnConn({ testStatus: "needs-reauth", needsReauthUntil: until }))).toBe(true);
  });
});

describe("msUntilNextTick", () => {
  it("returns a positive delay bounded to one ~2h cadence plus jitter", () => {
    const now = Date.parse("2026-09-12T10:00:00.000Z");
    const delay = msUntilNextTick(now, () => 0);
    expect(delay).toBeGreaterThan(0);
    expect(delay).toBeLessThanOrEqual(2.2 * 60 * 60 * 1000);
  });

  it("is injectable and deterministic via rand=0.5", () => {
    const now = Date.parse("2026-09-12T00:10:00.000Z");
    const delay = msUntilNextTick(now, () => 0.5);
    expect(delay).toBeGreaterThan(0);
  });
});

describe("runCodebuddyCheckinTick", () => {
  it("checks in only eligible connections and returns per-account statuses", async () => {
    const eligible = cnConn({ id: "cb-ok" });
    const otherProvider = cnConn({ id: "cb-intl", provider: "codebuddy-intl" });
    const inactive = cnConn({ id: "cb-off", isActive: false });

    const checkinConnection = vi.fn(async (conn) => {
      if (conn.id === "cb-ok") return { status: "checked-in" };
      return { status: "failed" };
    });
    const loadConnections = vi.fn(async () => [eligible, otherProvider, inactive]);

    const results = await runCodebuddyCheckinTick({ loadConnections, checkinConnection });

    expect(loadConnections).toHaveBeenCalledTimes(1);
    // Both active and manually disabled codebuddy-cn connections are checked in;
    // the other provider is skipped.
    expect(checkinConnection).toHaveBeenCalledTimes(2);
    expect(checkinConnection.mock.calls.map((c) => c[0].id)).toEqual(["cb-ok", "cb-off"]);
    expect(results).toEqual([
      { id: "cb-ok", name: "<account>", status: "checked-in" },
      { id: "cb-off", name: "<account>", status: "failed" },
    ]);
  });

  it("fail-open: a throwing connection is reported as failed, not propagated", async () => {
    const loadConnections = vi.fn(async () => [cnConn({ id: "cb-1" }), cnConn({ id: "cb-2" })]);
    const checkinConnection = vi.fn(async (conn) => {
      if (conn.id === "cb-1") throw new Error("network boom");
      return { status: "already" };
    });

    const results = await runCodebuddyCheckinTick({ loadConnections, checkinConnection });

    expect(results).toHaveLength(2);
    const byId = Object.fromEntries(results.map((r) => [r.id, r.status]));
    expect(byId["cb-1"]).toBe("failed");
    expect(byId["cb-2"]).toBe("already");
  });

  it("fail-open: a load error yields an empty result array, never a throw", async () => {
    const loadConnections = vi.fn(async () => {
      throw new Error("db down");
    });
    const results = await runCodebuddyCheckinTick({ loadConnections });
    expect(results).toEqual([]);
  });

  it("returns [] when there are no eligible connections", async () => {
    const loadConnections = vi.fn(async () => [cnConn({ provider: "codebuddy-intl" })]);
    const results = await runCodebuddyCheckinTick({ loadConnections });
    expect(results).toEqual([]);
  });

  it("memo: an account confirmed done today is skipped entirely (no network)", async () => {
    const memo = {};
    memo["cb-done"] = new Date().toLocaleDateString("sv-SE"); // local YYYY-MM-DD
    const loadConnections = vi.fn(async () => [cnConn({ id: "cb-done" }), cnConn({ id: "cb-new" })]);
    const checkinConnection = vi.fn(async () => ({ status: "checked-in" }));

    const results = await runCodebuddyCheckinTick({ loadConnections, checkinConnection, memo });

    expect(checkinConnection).toHaveBeenCalledTimes(1);
    expect(checkinConnection.mock.calls[0][0].id).toBe("cb-new");
    expect(results).toEqual([{ id: "cb-new", name: "<account>", status: "checked-in" }]);
  });

  it("memo: a checked-in/already outcome is recorded for the rest of the day", async () => {
    const memo = {};
    const loadConnections = vi.fn(async () => [cnConn({ id: "cb-1" })]);
    const checkinConnection = vi.fn(async () => ({ status: "already" }));

    await runCodebuddyCheckinTick({ loadConnections, checkinConnection, memo });

    expect(memo["cb-1"]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});

describe("runCodebuddyCompensationTick", () => {
  it("claims compensation and gift for eligible accounts and skips with memo", async () => {
    const memo = {};
    memo["cb-done"] = new Date().toLocaleDateString("sv-SE");
    const loadConnections = vi.fn(async () => [
      cnConn({ id: "cb-done" }),
      cnConn({ id: "cb-active" }),
      cnConn({ id: "cb-none" }),
    ]);

    const claimConnection = vi.fn(async (conn) => {
      if (conn.id === "cb-active") {
        return {
          status: "claimed",
          claimedAmount: 500,
          details: [{ type: "compensation", amount: 500, endTime: "2026-10-22 23:59:59" }],
        };
      }
      return { status: "no-activity", claimedAmount: 0 };
    });

    const results = await runCodebuddyCompensationTick({ loadConnections, claimConnection, memo });

    expect(loadConnections).toHaveBeenCalledTimes(1);
    expect(claimConnection).toHaveBeenCalledTimes(2);
    expect(results).toEqual([
      {
        id: "cb-active",
        name: "<account>",
        status: "claimed",
        claimedAmount: 500,
        details: [{ type: "compensation", amount: 500, endTime: "2026-10-22 23:59:59" }],
      },
      {
        id: "cb-none",
        name: "<account>",
        status: "no-activity",
        claimedAmount: 0,
      },
    ]);
    expect(memo["cb-active"]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(memo["cb-none"]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("fail-open: individual throwing connection is reported as failed", async () => {
    const loadConnections = vi.fn(async () => [cnConn({ id: "cb-err" })]);
    const claimConnection = vi.fn(async () => {
      throw new Error("timeout");
    });

    const results = await runCodebuddyCompensationTick({ loadConnections, claimConnection });
    expect(results).toEqual([
      { id: "cb-err", name: "<account>", status: "failed", error: "timeout" },
    ]);
  });
});

