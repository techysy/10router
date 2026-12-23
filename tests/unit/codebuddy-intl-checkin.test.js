/**
 * CodeBuddy International (codebuddy.ai) auto daily check-in.
 *
 * The intl side runs the same billing-meter campaign as CN: a POST to
 * /v2/billing/meter/daily-checkin claims the day's free credits, and
 * /v2/billing/meter/checkin-activity-status answers "already signed in
 * today?" plus "is a campaign running at all?".
 *
 * Covers the pure realm/host resolution, connection eligibility, the
 * response→status mapping (incl. the intl-only 404 ⇒ no-activity case), and
 * a dep-injected tick that never touches the network or the DB.
 */

import { describe, it, expect, vi } from "vitest";

import {
  isEligibleCbIntlConnection,
  isCodeBuddyIntlRealm,
  intlHostOf,
  mapIntlCheckinStatus,
  runCodebuddyIntlCheckinTick,
} from "../../src/sse/services/codebuddyCheckin.js";
import codebuddyIntl from "../../src/lib/oauth/providers/codebuddy-intl.js";

// Build a fake unverified JWT whose payload carries the given claims.
function makeToken(claims) {
  const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
  return `${b64({ alg: "none", typ: "JWT" })}.${b64(claims)}.sig`;
}

// A connection whose access token is a CodeBuddy International realm token.
function intlConn(overrides = {}) {
  const token = makeToken({ iss: "https://www.codebuddy.ai/auth/realms/copilot", sub: "uid-1" });
  return {
    id: "cb-1",
    provider: "codebuddy-intl",
    authType: "oauth",
    isActive: true,
    accessToken: token,
    refreshToken: "rt-1",
    name: "<account>", // placeholder — never a real name in committed fixtures
    ...overrides,
  };
}

describe("isCodeBuddyIntlRealm", () => {
  it("accepts the .ai realms the intl site issues from", () => {
    expect(isCodeBuddyIntlRealm("https://www.codebuddy.ai/auth/realms/copilot")).toBe(true);
    expect(isCodeBuddyIntlRealm("https://www.workbuddy.ai/auth/realms/copilot")).toBe(true);
    expect(isCodeBuddyIntlRealm("https://workbuddy.cc/auth/realms/copilot")).toBe(true);
  });

  it("rejects the CN realms — the two sides run separate campaigns", () => {
    expect(isCodeBuddyIntlRealm("https://www.codebuddy.cn/auth/realms/copilot")).toBe(false);
    expect(isCodeBuddyIntlRealm("https://copilot.tencent.com/auth/realms/x")).toBe(false);
    expect(isCodeBuddyIntlRealm("https://www.workbuddy.cn/auth/realms/wb")).toBe(false);
  });

  it("rejects an empty issuer", () => {
    expect(isCodeBuddyIntlRealm("")).toBe(false);
    expect(isCodeBuddyIntlRealm(undefined)).toBe(false);
  });
});

describe("intlHostOf", () => {
  it("follows the token issuer — codebuddy.ai and workbuddy.ai both serve the routes", () => {
    expect(intlHostOf(makeToken({ iss: "https://www.codebuddy.ai/auth/realms/copilot" }))).toBe(
      "www.codebuddy.ai"
    );
    expect(intlHostOf(makeToken({ iss: "https://www.workbuddy.ai/auth/realms/copilot" }))).toBe(
      "www.workbuddy.ai"
    );
  });

  it("falls back to the canonical intl host for an unknown or opaque token", () => {
    expect(intlHostOf("not-a-jwt")).toBe("www.codebuddy.ai");
    expect(intlHostOf(makeToken({ iss: "https://www.codebuddy.cn/auth/realms/copilot" }))).toBe(
      "www.codebuddy.ai"
    );
  });

  // Same precedence as CreditDaddy's apiHost(): a domain recorded on the
  // account wins over the token issuer.
  it("prefers a domain recorded on the connection", () => {
    const token = makeToken({ iss: "https://www.codebuddy.ai/auth/realms/copilot" });
    expect(
      intlHostOf(token, { providerSpecificData: { domain: "www.workbuddy.ai" } })
    ).toBe("www.workbuddy.ai");
    // A recorded domain that is not an intl host is ignored, not trusted.
    expect(
      intlHostOf(token, { providerSpecificData: { domain: "www.codebuddy.cn" } })
    ).toBe("www.codebuddy.ai");
  });
});

describe("isEligibleCbIntlConnection", () => {
  it("is true for an active codebuddy-intl connection with an intl-issuer token", () => {
    expect(isEligibleCbIntlConnection(intlConn())).toBe(true);
  });

  it("accepts a workbuddy.ai-issued intl token", () => {
    const conn = intlConn({
      accessToken: makeToken({ iss: "https://www.workbuddy.ai/auth/realms/copilot", sub: "uid-2" }),
    });
    expect(isEligibleCbIntlConnection(conn)).toBe(true);
  });

  it("rejects non-codebuddy-intl providers", () => {
    expect(isEligibleCbIntlConnection(intlConn({ provider: "codebuddy-cn" }))).toBe(false);
  });

  it("accepts manually disabled connections (check-in is an account action, not routing)", () => {
    expect(isEligibleCbIntlConnection(intlConn({ isActive: false }))).toBe(true);
  });

  it("rejects a missing access token", () => {
    expect(isEligibleCbIntlConnection(intlConn({ accessToken: null }))).toBe(false);
  });

  it("rejects a CN-issued token on an intl row", () => {
    const conn = intlConn({
      accessToken: makeToken({ iss: "https://www.codebuddy.cn/auth/realms/copilot", sub: "uid-3" }),
    });
    expect(isEligibleCbIntlConnection(conn)).toBe(false);
  });

  // P2-11 parity: a needs-reauth account's check-in would 401, its refresh
  // would re-stamp the cooldown window and the account would never leave the
  // bench.
  it("rejects a needs-reauth account while its cooldown window is live", () => {
    const until = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    expect(
      isEligibleCbIntlConnection(intlConn({ testStatus: "needs-reauth", needsReauthUntil: until }))
    ).toBe(false);
  });

  it("accepts the account again once the window lapses (timed, not permanent)", () => {
    const until = new Date(Date.now() - 1000).toISOString();
    expect(
      isEligibleCbIntlConnection(intlConn({ testStatus: "needs-reauth", needsReauthUntil: until }))
    ).toBe(true);
  });
});

describe("mapIntlCheckinStatus", () => {
  it("maps a successful claim to checked-in", () => {
    expect(mapIntlCheckinStatus({ httpStatus: 200, code: 0 })).toBe("checked-in");
    expect(mapIntlCheckinStatus({ httpStatus: 200 })).toBe("checked-in");
  });

  it("maps HTTP 400 with code 10001 to already", () => {
    expect(mapIntlCheckinStatus({ httpStatus: 400, code: 10001 })).toBe("already");
    expect(mapIntlCheckinStatus({ httpStatus: 400, msg: "今天已签到" })).toBe("already");
  });

  // The gateway can also answer 2xx with a non-zero code when the day is
  // already claimed — same meaning, same handling as the 400 form.
  it("maps 200 with code 10001 to already", () => {
    expect(mapIntlCheckinStatus({ httpStatus: 200, code: 10001 })).toBe("already");
    expect(mapIntlCheckinStatus({ httpStatus: 200, code: 1234, msg: "already checked in" })).toBe(
      "already"
    );
  });

  // The intl gateway serves the route but answers 404 when no campaign is
  // running — that is "nothing to claim", not a failure.
  it("maps HTTP 404 to no-activity", () => {
    expect(mapIntlCheckinStatus({ httpStatus: 404 })).toBe("no-activity");
  });

  it("maps 401 and other errors to failed", () => {
    expect(mapIntlCheckinStatus({ httpStatus: 401 })).toBe("failed");
    expect(mapIntlCheckinStatus({ httpStatus: 500 })).toBe("failed");
    // 2xx carrying an unexpected code is not a confirmed claim.
    expect(mapIntlCheckinStatus({ httpStatus: 200, code: 9999 })).toBe("failed");
    expect(mapIntlCheckinStatus({})).toBe("failed");
  });
});

describe("CodeBuddy Intl OAuth — the site domain is kept", () => {
  // CreditDaddy keeps the domain the token response names (token.domain) and
  // uses it to pick the API host. 10Router used to drop it, leaving the
  // billing-meter host to be guessed from the token issuer alone.
  it("keeps the domain the token response names", () => {
    const mapped = codebuddyIntl.mapTokens({
      access_token: "at",
      refresh_token: "rt",
      expires_in: 3600,
      domain: "www.workbuddy.ai",
    });
    expect(mapped.providerSpecificData.domain).toBe("www.workbuddy.ai");
  });

  it("stores no domain when the response has none", () => {
    const mapped = codebuddyIntl.mapTokens({ access_token: "at", refresh_token: "rt" });
    expect(mapped.providerSpecificData.domain).toBeUndefined();
  });
});

describe("runCodebuddyIntlCheckinTick", () => {
  it("checks in only eligible connections and returns per-account statuses", async () => {
    const eligible = intlConn({ id: "cb-ok" });
    const otherProvider = intlConn({ id: "cb-cn", provider: "codebuddy-cn" });
    const inactive = intlConn({ id: "cb-off", isActive: false });

    const checkinConnection = vi.fn(async (conn) => {
      if (conn.id === "cb-ok") return { status: "checked-in" };
      return { status: "failed" };
    });
    const loadConnections = vi.fn(async () => [eligible, otherProvider, inactive]);

    const results = await runCodebuddyIntlCheckinTick({ loadConnections, checkinConnection });

    expect(loadConnections).toHaveBeenCalledTimes(1);
    expect(checkinConnection).toHaveBeenCalledTimes(2);
    expect(checkinConnection.mock.calls.map((c) => c[0].id)).toEqual(["cb-ok", "cb-off"]);
    expect(results).toEqual([
      { id: "cb-ok", name: "<account>", status: "checked-in" },
      { id: "cb-off", name: "<account>", status: "failed" },
    ]);
  });

  it("fail-open: a throwing connection is reported as failed, not propagated", async () => {
    const loadConnections = vi.fn(async () => [intlConn({ id: "cb-1" }), intlConn({ id: "cb-2" })]);
    const checkinConnection = vi.fn(async (conn) => {
      if (conn.id === "cb-1") throw new Error("network boom");
      return { status: "already" };
    });

    const results = await runCodebuddyIntlCheckinTick({ loadConnections, checkinConnection });

    expect(results).toHaveLength(2);
    const byId = Object.fromEntries(results.map((r) => [r.id, r.status]));
    expect(byId["cb-1"]).toBe("failed");
    expect(byId["cb-2"]).toBe("already");
  });

  it("fail-open: a load error yields an empty result array, never a throw", async () => {
    const loadConnections = vi.fn(async () => {
      throw new Error("db down");
    });
    const results = await runCodebuddyIntlCheckinTick({ loadConnections });
    expect(results).toEqual([]);
  });

  it("returns [] when there are no eligible connections", async () => {
    const loadConnections = vi.fn(async () => [intlConn({ provider: "codebuddy-cn" })]);
    const results = await runCodebuddyIntlCheckinTick({ loadConnections });
    expect(results).toEqual([]);
  });

  it("memo: an account confirmed done today is skipped entirely (no network)", async () => {
    const memo = {};
    memo["cb-done"] = new Date().toLocaleDateString("sv-SE"); // local YYYY-MM-DD
    const loadConnections = vi.fn(async () => [intlConn({ id: "cb-done" }), intlConn({ id: "cb-new" })]);
    const checkinConnection = vi.fn(async () => ({ status: "checked-in" }));

    const results = await runCodebuddyIntlCheckinTick({ loadConnections, checkinConnection, memo });

    expect(checkinConnection).toHaveBeenCalledTimes(1);
    expect(checkinConnection.mock.calls[0][0].id).toBe("cb-new");
    expect(results).toEqual([{ id: "cb-new", name: "<account>", status: "checked-in" }]);
  });

  it("memo: a checked-in/already/no-activity outcome ends the day's retries", async () => {
    const memo = {};
    const loadConnections = vi.fn(async () => [
      intlConn({ id: "cb-1" }),
      intlConn({ id: "cb-2" }),
      intlConn({ id: "cb-3" }),
    ]);
    const checkinConnection = vi.fn(async (conn) => {
      if (conn.id === "cb-1") return { status: "checked-in" };
      if (conn.id === "cb-2") return { status: "already" };
      return { status: "no-activity" };
    });

    await runCodebuddyIntlCheckinTick({ loadConnections, checkinConnection, memo });

    expect(memo["cb-1"]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(memo["cb-2"]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    // The campaign window can close (the intl one ran 2026-12-10 → 12-31) —
    // that is a resolved day, not a failure worth retrying every 2h.
    expect(memo["cb-3"]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("does not memo a failure — the next tick retries it", async () => {
    const memo = {};
    const loadConnections = vi.fn(async () => [intlConn({ id: "cb-1" })]);
    const checkinConnection = vi.fn(async () => ({ status: "failed", error: "http_500" }));

    await runCodebuddyIntlCheckinTick({ loadConnections, checkinConnection, memo });

    expect(memo["cb-1"]).toBeUndefined();
  });
});
