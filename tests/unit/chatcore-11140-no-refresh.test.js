// Guards the 401/403 token-refresh gate in chatCore:
//   - a 401 (auth expired) still runs refreshWithRetry(..., 3);
//   - a 403 carrying the CodeBuddy 11140 account-risk code (business block, the
//     access token is valid) skips refreshWithRetry entirely and falls straight
//     into the error path so the caller can move to the next account. Before the
//     fix every 11140 burned ~3.5s on 3 pointless refresh attempts and logged
//     "TOKEN_REFRESH All 3 retry attempts failed".
//   - a plain 403 (not 11140) still takes the refresh path.
import { beforeEach, describe, expect, it, vi } from "vitest";

const { executeMock, refreshCredentialsMock, refreshWithRetryMock, refreshFailedMock } = vi.hoisted(() => ({
  executeMock: vi.fn(),
  refreshCredentialsMock: vi.fn(),
  refreshWithRetryMock: vi.fn(),
  refreshFailedMock: vi.fn(),
}));

vi.mock("../../open-sse/executors/index.js", () => ({
  getExecutor: vi.fn(() => ({
    noAuth: false,
    execute: executeMock,
    refreshCredentials: refreshCredentialsMock,
  })),
}));

vi.mock("../../open-sse/services/tokenRefresh.js", () => ({
  refreshWithRetry: refreshWithRetryMock,
  notifyRefreshFailure: refreshFailedMock,
}));

vi.mock("../../open-sse/utils/requestLogger.js", () => ({
  createRequestLogger: vi.fn(async () => ({
    logClientRawRequest: vi.fn(),
    logRawRequest: vi.fn(),
    logTargetRequest: vi.fn(),
    logError: vi.fn(),
  })),
}));

vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(),
  appendRequestLog: vi.fn(() => Promise.resolve()),
  saveRequestDetail: vi.fn(() => Promise.resolve()),
}));

import { handleChatCore } from "../../open-sse/handlers/chatCore.js";

function makeOptions() {
  const body = { model: "deepseek-v4.1-flash", stream: false, messages: [{ role: "user", content: "hi" }] };
  return {
    body,
    modelInfo: { provider: "codebuddy-intl", model: "deepseek-v4.1-flash" },
    credentials: { apiKey: "cb-test-key", connectionId: "conn-11140" },
    clientRawRequest: { endpoint: "/v1/chat/completions", body, headers: { accept: "application/json" } },
    connectionId: "conn-11140",
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), line: vi.fn(), errorLine: vi.fn() },
  };
}

function upstream(status, body) {
  return {
    response: new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    }),
    url: "https://www.codebuddy.ai/v2/chat/completions",
    headers: {},
    transformedBody: {},
  };
}

describe("chatCore token refresh gate on 403 [11140]", () => {
  beforeEach(() => {
    executeMock.mockReset();
    refreshCredentialsMock.mockReset();
    refreshWithRetryMock.mockReset();
    refreshFailedMock.mockReset();
  });

  it("skips the refresh retry for 403 [11140] and returns the 403", async () => {
    executeMock.mockResolvedValue(upstream(403, { code: 11140, msg: "request illegal", requestid: "r-1" }));

    const res = await handleChatCore(makeOptions());

    expect(res.success).toBe(false);
    expect(res.status).toBe(403);
    // The point: no 3x refreshWithRetry, no refreshCredentials call at all.
    expect(refreshWithRetryMock).not.toHaveBeenCalled();
    expect(refreshCredentialsMock).not.toHaveBeenCalled();
    // Only the initial execute — no post-refresh retry.
    expect(executeMock).toHaveBeenCalledTimes(1);
    // Client-facing message keeps the upstream text and carries the account hint.
    expect(res.error).toContain("11140");
    expect(res.error).toContain("停用");
  });

  it("still refreshes and retries on a 401 (auth expiry)", async () => {
    executeMock
      .mockResolvedValueOnce(upstream(401, { code: 401, msg: "unauthorized" }))
      .mockResolvedValueOnce(upstream(200, { id: "ok" }));
    refreshWithRetryMock.mockResolvedValue({ accessToken: "new-token" });

    const res = await handleChatCore(makeOptions());

    expect(refreshWithRetryMock).toHaveBeenCalledTimes(1);
    expect(executeMock).toHaveBeenCalledTimes(2);
    expect(res.success).toBe(true);
  });

  it("still refreshes on a plain 403 without the 11140 code", async () => {
    executeMock.mockResolvedValue(upstream(403, { code: 403, msg: "forbidden" }));
    refreshWithRetryMock.mockResolvedValue(null);

    const res = await handleChatCore(makeOptions());

    expect(refreshWithRetryMock).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(403);
    expect(res.error).not.toContain("停用");
  });
});

describe("DEBUG_CB_REQUEST_SHAPE — opt-in redacted 11128 shape log", () => {
  const REAL_11128 = { code: 11128, msg: "Illegal API invocation from an unapproved channel" };

  beforeEach(() => {
    executeMock.mockReset();
    refreshCredentialsMock.mockReset();
    refreshWithRetryMock.mockReset();
    refreshFailedMock.mockReset();
    delete process.env.DEBUG_CB_REQUEST_SHAPE;
  });

  it("logs nothing for 11128 while the flag is off (default)", async () => {
    executeMock.mockResolvedValue(upstream(400, REAL_11128));
    const opts = makeOptions();
    await handleChatCore(opts);
    expect(opts.log.warn.mock.calls.some((c) => c[0] === "CB_SHAPE")).toBe(false);
  });

  it("logs one redacted CB_SHAPE line for 11128 when DEBUG_CB_REQUEST_SHAPE=1", async () => {
    process.env.DEBUG_CB_REQUEST_SHAPE = "1";
    executeMock.mockResolvedValue(upstream(400, REAL_11128));
    const opts = makeOptions();
    opts.body.messages = [{ role: "user", content: "SECRET_PROMPT_TEXT" }];
    await handleChatCore(opts);
    const shapeCalls = opts.log.warn.mock.calls.filter((c) => c[0] === "CB_SHAPE");
    expect(shapeCalls).toHaveLength(1);
    expect(shapeCalls[0][1]).toContain("provider=codebuddy-intl");
    expect(shapeCalls[0][1]).not.toContain("SECRET_PROMPT_TEXT");
    delete process.env.DEBUG_CB_REQUEST_SHAPE;
  });

  it("does not log CB_SHAPE for 403 [11140] even when the flag is on", async () => {
    process.env.DEBUG_CB_REQUEST_SHAPE = "1";
    executeMock.mockResolvedValue(upstream(403, { code: 11140, msg: "request illegal" }));
    const opts = makeOptions();
    await handleChatCore(opts);
    expect(opts.log.warn.mock.calls.some((c) => c[0] === "CB_SHAPE")).toBe(false);
    delete process.env.DEBUG_CB_REQUEST_SHAPE;
  });

  it("logs CB_SHAPE via the settings flag (debugCbRequestShape) with the env var off", async () => {
    executeMock.mockResolvedValue(upstream(400, REAL_11128));
    const opts = makeOptions();
    opts.debugCbRequestShape = true;
    await handleChatCore(opts);
    const shapeCalls = opts.log.warn.mock.calls.filter((c) => c[0] === "CB_SHAPE");
    expect(shapeCalls).toHaveLength(1);
    expect(shapeCalls[0][1]).toContain("provider=codebuddy-intl");
  });

  it("does not log CB_SHAPE when settings flag is false and env is off", async () => {
    executeMock.mockResolvedValue(upstream(400, REAL_11128));
    const opts = makeOptions();
    opts.debugCbRequestShape = false;
    await handleChatCore(opts);
    expect(opts.log.warn.mock.calls.some((c) => c[0] === "CB_SHAPE")).toBe(false);
  });
});
