// TeleAgent 门户签到 — 协议口径移植自 opencode-teleagent-auth 的 lib/portal.mjs
// 与 magpie-teleagent-login 的 lib/login.mjs：
//   GET  /companyStore/v2/checkDayTask           先查
//   GET  /companyStore/checkTask?type=daily_login 后领
//   POST /superCowork/sapi/cowork/auth/token-refresh 过期续期
// 覆盖：状态解析、已签幂等、领后复查、过期续期、并发双击只领一次。
import { describe, it, expect, vi, beforeEach } from "vitest";

const { proxyFetchMock } = vi.hoisted(() => ({ proxyFetchMock: vi.fn() }));
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: (...args) => proxyFetchMock(...args),
}));
vi.mock("../../src/lib/network/connectionProxy.js", () => ({
  resolveConnectionProxyConfig: vi.fn(async () => ({})),
}));

const STATUS_MARK = "/companyStore/v2/checkDayTask";
const CLAIM_MARK = "/companyStore/checkTask";
const REFRESH_MARK = "/superCowork/sapi/cowork/auth/token-refresh";

const PORTAL = (
  dailyTask = {},
  { code = 200, msg = "success" } = {},
) => new Response(JSON.stringify({
  code,
  msg,
  data: {
    daily_task: {
      visible: true,
      daily_claimable_points: 100,
      claimed_today: false,
      total_claim_days: 3,
      total_claimed_points: 300,
      button_text: "签到",
      ...dailyTask,
    },
  },
}), { status: 200, headers: { "Content-Type": "application/json" } });

const HTTP_JSON = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function conn(overrides = {}) {
  return {
    id: "ta-conn-1",
    provider: "teleagent",
    name: "TeleAgent 测试",
    apiKey: "operationToken=op-token; operToken=oper-token; userId=2092131099330392064",
    providerSpecificData: {},
    ...overrides,
  };
}

function scriptedFetch(handler) {
  const calls = [];
  const fn = async (url, init = {}) => {
    const call = { url: String(url), init };
    calls.push(call);
    return handler(call.url, init, calls);
  };
  fn.calls = calls;
  return fn;
}

describe("TeleAgent — 凭据解析", () => {
  it("完整 Cookie：operationToken / operToken / userId 都取到", async () => {
    const { parseTeleagentCredential } = await import("../../src/sse/services/teleagentCheckin.js");
    const cred = parseTeleagentCredential("operationToken=op; operToken=oper; userId=42");
    expect(cred.operationToken).toBe("op");
    expect(cred.operToken).toBe("oper");
    expect(cred.userId).toBe("42");
    expect(cred.cookieHeader).toBe("operToken=oper; operationToken=op");
  });

  it("裸 operationToken：userId 从 JWT claim 推导", async () => {
    const { parseTeleagentCredential } = await import("../../src/sse/services/teleagentCheckin.js");
    const payload = Buffer.from(JSON.stringify({ userId: "2092131099330392064" })).toString("base64url");
    const cred = parseTeleagentCredential(`header.${payload}.sig`);
    expect(cred.operationToken).toBe(`header.${payload}.sig`);
    expect(cred.userId).toBe("2092131099330392064");
    expect(cred.cookieHeader).toBe(`operationToken=header.${payload}.sig`);
  });

  it("空输入返回空凭据，不抛错", async () => {
    const { parseTeleagentCredential } = await import("../../src/sse/services/teleagentCheckin.js");
    expect(parseTeleagentCredential("")).toEqual({ operationToken: "", operToken: "", userId: "", cookieHeader: "" });
  });
});

describe("TeleAgent — 状态解析", () => {
  it("解析 daily_task 的可见性 / 可领积分 / 今日已签 / 累计", async () => {
    const { parseDailyStatus } = await import("../../src/sse/services/teleagentCheckin.js");
    const status = parseDailyStatus({
      data: {
        brand_title: "TeleAgent",
        daily_task: {
          visible: true,
          daily_claimable_points: 120,
          claimed_today: true,
          total_claim_days: 8,
          total_claimed_points: 880,
          button_text: "已签到",
        },
      },
    });
    expect(status).toMatchObject({
      visible: true,
      claimedToday: true,
      claimable: 120,
      totalDays: 8,
      totalPoints: 880,
      buttonText: "已签到",
      brandTitle: "TeleAgent",
    });
  });

  it("缺字段时安全降级（visible=false / 0）", async () => {
    const { parseDailyStatus } = await import("../../src/sse/services/teleagentCheckin.js");
    expect(parseDailyStatus({})).toMatchObject({ visible: false, claimedToday: false, claimable: 0, totalPoints: 0 });
    expect(parseDailyStatus(null)).toMatchObject({ visible: false, claimedToday: false });
  });
});

describe("TeleAgent — 签到流程", () => {
  beforeEach(() => {
    proxyFetchMock.mockReset();
  });

  it("今日已签 → already，绝不调用 checkTask", async () => {
    const { checkinTeleagentConnection } = await import("../../src/sse/services/teleagentCheckin.js");
    const fetchFn = scriptedFetch(() => PORTAL({ claimed_today: true }));
    const result = await checkinTeleagentConnection(conn({ id: "ta-already" }), { fetch: fetchFn });
    expect(result.status).toBe("already");
    expect(result.claimed).toBe(false);
    expect(fetchFn.calls.some((c) => c.url.includes(CLAIM_MARK))).toBe(false);
  });

  it("未签 → 领取 → 复查确认：返回成功与积分（先查后领顺序）", async () => {
    const { checkinTeleagentConnection } = await import("../../src/sse/services/teleagentCheckin.js");
    let claimed = false;
    const fetchFn = scriptedFetch((url) => {
      if (url.includes(STATUS_MARK)) {
        return PORTAL({ claimed_today: claimed, total_claimed_points: claimed ? 400 : 300 });
      }
      if (url.includes(CLAIM_MARK)) {
        claimed = true;
        return HTTP_JSON({ code: 200, msg: "success", data: {} });
      }
      throw new Error(`unexpected url ${url}`);
    });

    const result = await checkinTeleagentConnection(conn({ id: "ta-claim" }), { fetch: fetchFn });
    expect(result.status).toBe("checked-in");
    expect(result.claimed).toBe(true);
    expect(result.points).toBe(100);
    expect(result.message).toContain("+100");

    const urls = fetchFn.calls.map((c) => c.url);
    expect(urls[0]).toContain(STATUS_MARK);
    expect(urls[1]).toContain(CLAIM_MARK);
    expect(urls[1]).toContain("type=daily_login");
    expect(urls[2]).toContain(STATUS_MARK);
    // 门户头：X-Token + userId + Cookie
    expect(fetchFn.calls[0].init.headers["X-Token"]).toBe("op-token");
    expect(fetchFn.calls[0].init.headers.userId).toBe("2092131099330392064");
    expect(fetchFn.calls[0].init.headers.Cookie).toContain("operationToken=op-token");
  });

  it("领取成功但复查仍未签 → failed，不误报成功", async () => {
    const { checkinTeleagentConnection } = await import("../../src/sse/services/teleagentCheckin.js");
    const fetchFn = scriptedFetch((url) => {
      if (url.includes(STATUS_MARK)) return PORTAL({ claimed_today: false });
      return HTTP_JSON({ code: 200, msg: "success", data: {} });
    });
    const result = await checkinTeleagentConnection(conn({ id: "ta-recheck" }), { fetch: fetchFn });
    expect(result.status).toBe("failed");
    expect(result.claimed).toBe(false);
    expect(result.message).toContain("复查");
  });

  it("没有签到活动（visible=false）→ failed，不盲打 claim", async () => {
    const { checkinTeleagentConnection } = await import("../../src/sse/services/teleagentCheckin.js");
    const fetchFn = scriptedFetch(() => PORTAL({ visible: false }));
    const result = await checkinTeleagentConnection(conn({ id: "ta-inactive" }), { fetch: fetchFn });
    expect(result.status).toBe("failed");
    expect(result.message).toContain("没有签到活动");
    expect(fetchFn.calls.some((c) => c.url.includes(CLAIM_MARK))).toBe(false);
  });

  it("token 过期 → 先打 token-refresh，续期成功后用新 token 重试并返回新 Cookie", async () => {
    const { checkinTeleagentConnection } = await import("../../src/sse/services/teleagentCheckin.js");
    let refreshed = false;
    let claimed = false;
    const fetchFn = scriptedFetch((url, init) => {
      if (url.includes(REFRESH_MARK)) {
        expect(init.method).toBe("POST");
        expect(init.headers["X-Token"]).toBe("op-token");
        refreshed = true;
        return HTTP_JSON({ code: 200, data: { accessToken: "op-token-new" } });
      }
      if (url.includes(STATUS_MARK)) {
        if (!refreshed) return HTTP_JSON({ code: 401, msg: "未登录" });
        expect(init.headers["X-Token"]).toBe("op-token-new");
        return PORTAL({ claimed_today: claimed, total_claimed_points: claimed ? 400 : 300 });
      }
      if (url.includes(CLAIM_MARK)) {
        claimed = true;
        return HTTP_JSON({ code: 200, data: {} });
      }
      throw new Error(`unexpected url ${url}`);
    });

    const result = await checkinTeleagentConnection(conn({ id: "ta-refresh" }), { fetch: fetchFn });
    expect(result.status).toBe("checked-in");
    expect(result.points).toBe(100);
    expect(result.refreshedCookie).toContain("operationToken=op-token-new");
    expect(result.refreshedCookie).toContain("operToken=oper-token");
    expect(result.refreshedCookie).toContain("userId=2092131099330392064");
    expect(fetchFn.calls.filter((c) => c.url.includes(REFRESH_MARK)).length).toBe(1);
  });

  it("token 过期且续期失败 → failed，提示重新导入", async () => {
    const { checkinTeleagentConnection } = await import("../../src/sse/services/teleagentCheckin.js");
    const fetchFn = scriptedFetch((url) => {
      if (url.includes(REFRESH_MARK)) return HTTP_JSON({ code: 40111, msg: "expired" }, 401);
      return HTTP_JSON({ code: 401, msg: "未登录" });
    });
    const result = await checkinTeleagentConnection(conn({ id: "ta-refresh-fail" }), { fetch: fetchFn });
    expect(result.status).toBe("failed");
    expect(result.message).toContain("重新导入");
  });

  it("未导入凭据 → failed，指路 Cookie Value，不发请求", async () => {
    const { checkinTeleagentConnection } = await import("../../src/sse/services/teleagentCheckin.js");
    const fetchFn = scriptedFetch(() => PORTAL());
    const result = await checkinTeleagentConnection(conn({ id: "ta-empty", apiKey: "" }), { fetch: fetchFn });
    expect(result.status).toBe("failed");
    expect(result.message).toContain("operationToken");
    expect(fetchFn.calls.length).toBe(0);
  });

  it("并发双击复用 in-flight：只查一次状态、只领一次", async () => {
    const { checkinTeleagentConnection } = await import("../../src/sse/services/teleagentCheckin.js");
    let claimed = false;
    const fetchFn = scriptedFetch(async (url) => {
      if (url.includes(STATUS_MARK)) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return PORTAL({ claimed_today: claimed, total_claimed_points: claimed ? 400 : 300 });
      }
      claimed = true;
      return HTTP_JSON({ code: 200, data: {} });
    });

    const c = conn({ id: "ta-concurrent" });
    const [a, b] = await Promise.all([
      checkinTeleagentConnection(c, { fetch: fetchFn }),
      checkinTeleagentConnection(c, { fetch: fetchFn }),
    ]);
    expect(a).toBe(b);
    expect(fetchFn.calls.filter((x) => x.url.includes(STATUS_MARK)).length).toBe(2); // 领前 + 领后复查
    expect(fetchFn.calls.filter((x) => x.url.includes(CLAIM_MARK)).length).toBe(1);
  });
});
