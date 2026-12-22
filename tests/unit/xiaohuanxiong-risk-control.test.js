import { beforeEach, describe, expect, it, vi } from "vitest";

const dbMocks = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  updateProviderConnection: vi.fn(),
}));

vi.mock("@/lib/localDb", () => dbMocks);
vi.mock("@/lib/network/connectionProxy", () => ({
  pickProxyPoolId: vi.fn(),
  resolveConnectionProxyConfig: vi.fn(async () => ({})),
}));
vi.mock("@/shared/constants/providers.js", () => ({
  FREE_PROVIDERS: {},
  AI_PROVIDERS: {},
  resolveProviderId: (provider) => provider,
}));
vi.mock("@/sse/utils/logger.js", () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }));
vi.mock("../../src/sse/utils/logger.js", () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }));

import { checkFallbackError } from "../../open-sse/services/accountFallback.js";
import { XIAOHUANXIONG_RISK_COOLDOWN_MS, RISK_CONTROL_PROBE_GRACE_MS } from "../../open-sse/config/errorConfig.js";
import { markAccountUnavailable, clearAccountError } from "../../src/sse/services/auth.js";
import {
  classifyRiskProbeResponse,
  selectRiskControlProbeConnections,
  probeXiaohuanxiongRiskControl,
  processRiskControlProbe,
  runRiskControlRecoveryTick,
} from "../../src/sse/services/riskControlRecovery.js";

const RISK_TEXT = "[200109] 检测到异常调用或非官方客户端访问，账号已临时限制使用，限制将在几小时后自动解除，期间不支持提前恢复";
const NOW = new Date("2026-12-22T12:00:00.000Z");

beforeEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe("xiaohuanxiong risk-control rule", () => {
  it("matches 200109 for xiaohuanxiong as an account-wide risk lock", () => {
    for (const text of [RISK_TEXT, "200109", "检测到异常调用或非官方客户端访问"]) {
      expect(checkFallbackError(429, text, 3, "xiaohuanxiong")).toMatchObject({
        shouldFallback: true,
        cooldownMs: XIAOHUANXIONG_RISK_COOLDOWN_MS,
        accountScope: true,
        riskControl: true,
        channelScope: false,
      });
    }
  });

  it("does not apply the rule to other providers or without the 200109 signature", () => {
    const other = checkFallbackError(429, RISK_TEXT, 0, "some-other-provider");
    expect(other.accountScope).toBeFalsy();
    expect(other.riskControl).toBeFalsy();
    expect(other.cooldownMs).not.toBe(XIAOHUANXIONG_RISK_COOLDOWN_MS);

    const plain429 = checkFallbackError(429, "Too many requests", 0, "xiaohuanxiong");
    expect(plain429.accountScope).toBeFalsy();
    expect(plain429.riskControl).toBeFalsy();
  });
});

describe("markAccountUnavailable risk lock", () => {
  it("locks the whole account and schedules one recovery probe", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const conn = { id: "xhx-a", provider: "xiaohuanxiong", name: "xhx", backoffLevel: 0 };
    dbMocks.getProviderConnections.mockResolvedValue([conn]);
    dbMocks.updateProviderConnection.mockResolvedValue(conn);

    const result = await markAccountUnavailable("xhx-a", 429, RISK_TEXT, "xiaohuanxiong", "sn-minimax-m4");

    expect(result.shouldFallback).toBe(true);
    expect(result.cooldownMs).toBe(XIAOHUANXIONG_RISK_COOLDOWN_MS + RISK_CONTROL_PROBE_GRACE_MS);
    const patch = dbMocks.updateProviderConnection.mock.calls[0][1];
    expect(patch).toMatchObject({
      modelLock___all: new Date(NOW.getTime() + XIAOHUANXIONG_RISK_COOLDOWN_MS + RISK_CONTROL_PROBE_GRACE_MS).toISOString(),
      riskControlNextProbeAt: new Date(NOW.getTime() + XIAOHUANXIONG_RISK_COOLDOWN_MS).toISOString(),
      riskControlFlaggedAt: NOW.toISOString(),
      riskControlLastProbeAt: null,
      riskControlLastProbeError: null,
      testStatus: "unavailable",
      errorCode: 429,
      lastError: RISK_TEXT,
    });
    expect(patch).not.toHaveProperty("modelLock_sn-minimax-m4");
  });

  it("preserves the original flaggedAt when the same account is flagged again", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const conn = {
      id: "xhx-a",
      provider: "xiaohuanxiong",
      riskControlFlaggedAt: "2026-12-22T10:00:00.000Z",
    };
    dbMocks.getProviderConnections.mockResolvedValue([conn]);
    dbMocks.updateProviderConnection.mockResolvedValue(conn);

    await markAccountUnavailable("xhx-a", 429, RISK_TEXT, "xiaohuanxiong", "sn-minimax-m4");

    expect(dbMocks.updateProviderConnection.mock.calls[0][1].riskControlFlaggedAt).toBe("2026-12-22T10:00:00.000Z");
  });
});

describe("clearAccountError risk metadata cleanup", () => {
  it("clears risk markers once the account lock is cleared by a successful request", async () => {
    dbMocks.updateProviderConnection.mockResolvedValue(null);
    const credentials = {
      _connection: {
        id: "xhx-a",
        testStatus: "unavailable",
        lastError: RISK_TEXT,
        modelLock___all: new Date(Date.now() + 3600_000).toISOString(),
        riskControlNextProbeAt: new Date(Date.now() + 3600_000).toISOString(),
        riskControlFlaggedAt: new Date().toISOString(),
        riskControlLastProbeAt: new Date().toISOString(),
        riskControlLastProbeError: "HTTP 429: risk_control",
      },
    };

    await clearAccountError("xhx-a", credentials, "sn-minimax-m4");

    expect(dbMocks.updateProviderConnection).toHaveBeenCalledWith("xhx-a", expect.objectContaining({
      modelLock___all: null,
      testStatus: "active",
      lastError: null,
      riskControlNextProbeAt: null,
      riskControlFlaggedAt: null,
      riskControlLastProbeAt: null,
      riskControlLastProbeError: null,
    }));
  });
});

describe("risk probe selection and classification", () => {
  const base = {
    id: "xhx-a",
    provider: "xiaohuanxiong",
    isActive: true,
    accessToken: "token-a",
    riskControlFlaggedAt: "2026-12-22T10:00:00.000Z",
    riskControlNextProbeAt: "2026-12-22T10:30:00.000Z",
  };

  it("selects only due xiaohuanxiong connections with a risk marker", () => {
    const now = new Date("2026-12-22T10:30:00.000Z").getTime();
    expect(selectRiskControlProbeConnections([
      base,
      { ...base, id: "not-due", riskControlNextProbeAt: "2026-12-22T11:00:00.000Z" },
      { ...base, id: "other-provider", provider: "github" },
      { ...base, id: "inactive", isActive: false },
      { ...base, id: "no-token", accessToken: " " },
      { ...base, id: "healthy", riskControlNextProbeAt: null, riskControlFlaggedAt: null },
    ], now).map((c) => c.id)).toEqual(["xhx-a"]);
  });

  it("classifies responses without re-enabling on auth, rate-limit, server or risk replies", () => {
    expect(classifyRiskProbeResponse(200, "{}")).toEqual({ cleared: true, reason: "ok" });
    expect(classifyRiskProbeResponse(400, "bad request")).toEqual({ cleared: true, reason: "request_rejected" });
    expect(classifyRiskProbeResponse(401, "unauthorized")).toEqual({ cleared: false, reason: "auth" });
    expect(classifyRiskProbeResponse(403, "forbidden")).toEqual({ cleared: false, reason: "auth" });
    expect(classifyRiskProbeResponse(429, "too fast")).toEqual({ cleared: false, reason: "rate_limited" });
    expect(classifyRiskProbeResponse(429, RISK_TEXT)).toEqual({ cleared: false, reason: "risk_control" });
    expect(classifyRiskProbeResponse(200, JSON.stringify({ code: 200109, message: "风控" }))).toEqual({ cleared: false, reason: "risk_control" });
    expect(classifyRiskProbeResponse(500, "oops")).toEqual({ cleared: false, reason: "server_or_timeout" });
    expect(classifyRiskProbeResponse(408, "timeout")).toEqual({ cleared: false, reason: "server_or_timeout" });
  });

  it("sends one minimal fingerprint-styled chat request", async () => {
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 200 }));
    const result = await probeXiaohuanxiongRiskControl({ accessToken: "secret-token" }, { fetchImpl });

    expect(result).toMatchObject({ cleared: true, status: 200, reason: "ok" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, options] = fetchImpl.mock.calls[0];
    expect(url).toBe("https://xiaohuanxiong.com/api/web/llm/v2/chat/completions");
    expect(options.method).toBe("POST");
    expect(options.headers.Authorization).toBe("Bearer secret-token");
    expect(options.headers.Referer).toBe("https://office.xiaohuanxiong.com/home");
    expect(options.headers["User-Agent"]).toContain("Chrome/");
    const body = JSON.parse(options.body);
    expect(body).toMatchObject({ max_tokens: 8, stream: false, messages: [{ role: "user", content: "ping" }] });
    expect(body.model).toBeTruthy();
  });

  it("returns network failure without throwing", async () => {
    const fetchImpl = vi.fn(async () => { throw new Error("connect timeout"); });
    const result = await probeXiaohuanxiongRiskControl({ accessToken: "secret-token" }, { fetchImpl });
    expect(result).toMatchObject({ cleared: false, reason: "network_error", status: 0 });
  });
});

describe("risk probe state transitions", () => {
  it("clears the account lock and risk markers on success, keeping unrelated model locks", async () => {
    const connection = {
      id: "xhx-a",
      modelLock___all: "2026-12-22T12:35:00.000Z",
      modelLock_other: "2026-12-22T12:05:00.000Z",
      riskControlNextProbeAt: "2026-12-22T12:30:00.000Z",
      riskControlFlaggedAt: "2026-12-22T11:30:00.000Z",
      testStatus: "unavailable",
      lastError: RISK_TEXT,
    };
    const updateConnection = vi.fn(async () => null);

    const result = await processRiskControlProbe(connection, {
      probeConnection: async () => ({ cleared: true, status: 200, reason: "ok" }),
      updateConnection,
      nowMs: NOW.getTime(),
    });

    expect(result.action).toBe("cleared");
    expect(updateConnection).toHaveBeenCalledWith("xhx-a", expect.objectContaining({
      modelLock___all: null,
      riskControlNextProbeAt: null,
      riskControlFlaggedAt: null,
      riskControlLastProbeAt: null,
      riskControlLastProbeError: null,
      testStatus: "active",
      lastError: null,
      errorCode: null,
      backoffLevel: 0,
    }));
    const patch = updateConnection.mock.calls[0][1];
    expect(patch).not.toHaveProperty("modelLock_other");
  });

  it("extends the account lock and schedules the next probe on failure", async () => {
    const connection = {
      id: "xhx-a",
      riskControlNextProbeAt: "2026-12-22T12:30:00.000Z",
      riskControlFlaggedAt: "2026-12-22T11:30:00.000Z",
    };
    const updateConnection = vi.fn(async () => null);

    const result = await processRiskControlProbe(connection, {
      probeConnection: async () => ({ cleared: false, status: 429, reason: "risk_control", bodyText: RISK_TEXT }),
      updateConnection,
      nowMs: NOW.getTime(),
    });

    expect(result.action).toBe("still_locked");
    expect(updateConnection).toHaveBeenCalledWith("xhx-a", expect.objectContaining({
      modelLock___all: new Date(NOW.getTime() + XIAOHUANXIONG_RISK_COOLDOWN_MS + RISK_CONTROL_PROBE_GRACE_MS).toISOString(),
      riskControlNextProbeAt: new Date(NOW.getTime() + XIAOHUANXIONG_RISK_COOLDOWN_MS).toISOString(),
      riskControlFlaggedAt: "2026-12-22T11:30:00.000Z",
      riskControlLastProbeAt: NOW.toISOString(),
      testStatus: "unavailable",
    }));
    expect(updateConnection.mock.calls[0][1].riskControlLastProbeError).toContain("HTTP 429");
  });
});

describe("risk recovery scheduler tick", () => {
  it("probes due accounts once and leaves others untouched", async () => {
    const due = {
      id: "due",
      provider: "xiaohuanxiong",
      isActive: true,
      accessToken: "token-due",
      riskControlFlaggedAt: "2026-12-22T11:00:00.000Z",
      riskControlNextProbeAt: "2026-12-22T11:30:00.000Z",
    };
    const later = {
      ...due,
      id: "later",
      riskControlNextProbeAt: "2026-12-22T13:00:00.000Z",
    };
    const probeConnection = vi.fn(async (conn) => {
      expect(conn.id).toBe("due");
      return { cleared: true, status: 200, reason: "ok" };
    });
    const updateConnection = vi.fn(async () => null);

    const results = await runRiskControlRecoveryTick({
      loadConnections: async () => [due, later],
      probeConnection,
      updateConnection,
      nowMs: NOW.getTime(),
    });

    expect(probeConnection).toHaveBeenCalledTimes(1);
    expect(updateConnection).toHaveBeenCalledTimes(1);
    expect(results).toHaveLength(1);
    expect(results[0].action).toBe("cleared");
  });

  it("swallows a probe exception and keeps processing other due accounts", async () => {
    const a = {
      id: "a", provider: "xiaohuanxiong", isActive: true, accessToken: "ta",
      riskControlFlaggedAt: "2026-12-22T11:00:00.000Z", riskControlNextProbeAt: "2026-12-22T11:30:00.000Z",
    };
    const b = { ...a, id: "b", accessToken: "tb" };
    const updateConnection = vi.fn(async () => null);
    const probeConnection = vi.fn(async (conn) => {
      if (conn.id === "a") throw new Error("boom");
      return { cleared: true, status: 200, reason: "ok" };
    });

    const results = await runRiskControlRecoveryTick({
      loadConnections: async () => [a, b],
      probeConnection,
      updateConnection,
      nowMs: NOW.getTime(),
    });

    expect(results.map((r) => r.action)).toEqual(["error", "cleared"]);
    expect(updateConnection).toHaveBeenCalledTimes(1);
    expect(updateConnection.mock.calls[0][0]).toBe("b");
  });
});
