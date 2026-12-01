// Freebuff provider (device-code login + free-mode session protocol), all
// upstream calls mocked. Covers:
//  - the CLI device-code login (code → poll 401 pending → user token),
//  - FreebuffExecutor: admission → agent run → chat with the Buffy marker and
//    codebuff_metadata; session reuse; legacy session route; waiting room;
//    409 model_locked auto-switch; quota refusal → 429 + reset clock the
//    account layer honours; chat-side session loss → re-admit and retry once,
//  - the usage parser (Freebucks pool / legacy session pools / active session).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: fetchMock }));

import {
  FreebuffExecutor,
  injectFreebuffMarker,
  resetFreebuffSessions,
  getFreebuffSession,
  admissionFailure,
} from "../../open-sse/executors/freebuff.js";
import { FREEBUFF_CONFIG, FREEBUFF_CLI_MARKER, freebuffAgentIdForModel } from "../../open-sse/config/freebuff.js";
import { parseFreebuffUsage } from "../../open-sse/services/usage/freebuff.js";
import { checkFallbackError, extractQuotaResetMs } from "../../open-sse/services/accountFallback.js";
import freebuffOAuth, { packFreebuffDeviceCode, unpackFreebuffDeviceCode } from "../../src/lib/oauth/providers/freebuff.js";
import { getExecutor } from "../../open-sse/executors/index.js";

const json = (status, body, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
const sse = () => new Response("data: {\"choices\":[{\"delta\":{\"content\":\"PONG\"}}]}\n\ndata: [DONE]\n\n", {
  status: 200,
  headers: { "Content-Type": "text/event-stream" },
});

const MODEL = "deepseek/deepseek-v4-flash";
const creds = (id = "conn-1") => ({ connectionId: id, accessToken: "tok-secret" });
const later = (ms) => new Date(Date.now() + ms).toISOString();
const active = (model = MODEL, instanceId = "inst-1") => ({
  status: "active", accessTier: "limited", instanceId, model,
  admittedAt: new Date().toISOString(), expiresAt: later(3600_000), remainingMs: 3600_000,
});

/** Route mocked upstream calls by method + url; records every call. */
function route(handlers) {
  fetchMock.mockImplementation(async (url, opts = {}) => {
    const method = opts.method || "GET";
    const key = `${method} ${url}`;
    const h = handlers[key];
    if (!h) throw new Error(`unexpected ${key}`);
    return typeof h === "function" ? h(opts) : h.shift()(opts);
  });
}
const calls = (method, url) => fetchMock.mock.calls.filter(([u, o]) => u === url && (o?.method || "GET") === method);

const chatArgs = (model = MODEL, extra = {}) => ({
  model,
  body: { model, stream: true, messages: [{ role: "user", content: "Reply with exactly: PONG" }] },
  stream: true,
  credentials: creds(),
  log: null,
  ...extra,
});

beforeEach(() => {
  fetchMock.mockReset();
  resetFreebuffSessions();
});

describe("Freebuff device-code login", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("starts with a CLI fingerprint and carries the poll params in device_code", async () => {
    const f = vi.fn(async (url, opts) => {
      expect(url).toBe(FREEBUFF_CONFIG.loginCodeUrl);
      const sent = JSON.parse(opts.body);
      expect(sent.fingerprintId).toMatch(/^codebuff-cli-/);
      return json(200, {
        fingerprintId: sent.fingerprintId,
        fingerprintHash: "h".repeat(64),
        loginUrl: "https://freebuff.com/login?auth_code=abc",
        expiresAt: Date.now() + 3600_000,
        expiresInMs: 3600_000,
      });
    });
    vi.stubGlobal("fetch", f);
    const d = await freebuffOAuth.requestDeviceCode(FREEBUFF_CONFIG);
    expect(d.verification_uri_complete).toBe("https://freebuff.com/login?auth_code=abc");
    expect(d.user_code).toBeUndefined();
    expect(d.expires_in).toBeGreaterThan(3500);
    const p = unpackFreebuffDeviceCode(d.device_code);
    expect(p.fingerprintId).toMatch(/^codebuff-cli-/);
    expect(p.fingerprintHash).toBe("h".repeat(64));
  });

  it("keeps polling through 401, then maps the user token", async () => {
    const code = packFreebuffDeviceCode({ fingerprintId: "codebuff-cli-x", fingerprintHash: "hh", expiresAt: Date.now() + 60_000 });
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(json(401, { error: "Authentication failed" }))
      .mockResolvedValueOnce(json(200, { user: { id: "u1", name: "Neo", email: "n@x.io", authToken: "AT", fingerprintId: "codebuff-cli-x" } })));
    const r1 = await freebuffOAuth.pollToken(FREEBUFF_CONFIG, code);
    expect(r1).toEqual({ ok: true, data: { error: "authorization_pending" } });
    const r2 = await freebuffOAuth.pollToken(FREEBUFF_CONFIG, code);
    expect(r2.ok).toBe(true);
    expect(r2.data.access_token).toBe("AT");
    const t = freebuffOAuth.mapTokens(r2.data);
    expect(t).toMatchObject({ accessToken: "AT", email: "n@x.io", expiresIn: undefined, providerSpecificData: { userId: "u1", fingerprintId: "codebuff-cli-x" } });
    const statusUrl = new URL(fetch.mock.calls[0][0]);
    expect(statusUrl.searchParams.get("fingerprintHash")).toBe("hh");
  });

  it("stops on an expired link without calling upstream", async () => {
    const f = vi.fn();
    vi.stubGlobal("fetch", f);
    const code = packFreebuffDeviceCode({ fingerprintId: "a", fingerprintHash: "b", expiresAt: Date.now() - 1 });
    const r = await freebuffOAuth.pollToken(FREEBUFF_CONFIG, code);
    expect(r.ok).toBe(false);
    expect(r.data.error).toBe("expired_token");
    expect(f).not.toHaveBeenCalled();
  });
});

describe("injectFreebuffMarker", () => {
  it("inserts a system message when there is none", () => {
    const out = injectFreebuffMarker([{ role: "user", content: "hi" }]);
    expect(out[0]).toEqual({ role: "system", content: FREEBUFF_CLI_MARKER });
    expect(out[1]).toEqual({ role: "user", content: "hi" });
  });
  it("prepends to an existing system prompt (string and parts), developer → system", () => {
    expect(injectFreebuffMarker([{ role: "developer", content: "Be terse." }])[0])
      .toEqual({ role: "system", content: `${FREEBUFF_CLI_MARKER}\n\nBe terse.` });
    const parts = injectFreebuffMarker([{ role: "system", content: [{ type: "text", text: "X" }] }])[0].content;
    expect(parts[0].text).toBe(FREEBUFF_CLI_MARKER);
    expect(parts[1].text).toBe("X");
  });
  it("leaves a prompt that already carries the phrase untouched", () => {
    const msgs = [{ role: "system", content: "You are Buffy, the strategic coding assistant. Custom." }, { role: "user", content: "q" }];
    expect(injectFreebuffMarker(msgs)).toEqual(msgs);
  });
});

describe("FreebuffExecutor", () => {
  it("is registered and maps models to their free root agent", () => {
    expect(getExecutor("freebuff")).toBeInstanceOf(FreebuffExecutor);
    expect(freebuffAgentIdForModel(MODEL)).toBe("base2-free-deepseek-flash");
    expect(freebuffAgentIdForModel("upstage/solar-mini4")).toBe("base2-free-solar-mini4");
  });

  it("admits a session, starts a run and sends a gated chat; reuses both next time", async () => {
    route({
      [`POST ${FREEBUFF_CONFIG.admissionUrl}`]: () => json(200, active()),
      [`POST ${FREEBUFF_CONFIG.agentRunsUrl}`]: () => json(200, { runId: "run-1" }),
      [`POST ${FREEBUFF_CONFIG.chatUrl}`]: () => sse(),
    });
    const ex = new FreebuffExecutor();
    const out = await ex.execute(chatArgs());
    expect(out.response.status).toBe(200);

    const [adm] = calls("POST", FREEBUFF_CONFIG.admissionUrl);
    expect(adm[1].headers["x-freebuff-model"]).toBe(MODEL);
    expect(adm[1].headers["x-freebuff-wallet-spend-limit"]).toBe("session");
    expect(adm[1].headers.Authorization).toBe("Bearer tok-secret");
    expect(adm[1].headers["User-Agent"]).toBe(FREEBUFF_CONFIG.controlUserAgent);

    const run = JSON.parse(calls("POST", FREEBUFF_CONFIG.agentRunsUrl)[0][1].body);
    expect(run).toEqual({ action: "START", agentId: "base2-free-deepseek-flash", ancestorRunIds: [] });

    const [chat] = calls("POST", FREEBUFF_CONFIG.chatUrl);
    const sent = JSON.parse(chat[1].body);
    expect(sent.model).toBe(MODEL);
    expect(sent.messages[0]).toEqual({ role: "system", content: FREEBUFF_CLI_MARKER });
    expect(sent.codebuff_metadata).toMatchObject({ run_id: "run-1", freebuff_instance_id: "inst-1", cost_mode: "free" });
    expect(typeof sent.codebuff_metadata.client_id).toBe("string");
    expect(chat[1].headers["User-Agent"]).toBe(FREEBUFF_CONFIG.chatUserAgent);
    expect(chat[1].headers.Authorization).toBe("Bearer tok-secret");

    await ex.execute(chatArgs());
    expect(calls("POST", FREEBUFF_CONFIG.admissionUrl)).toHaveLength(1);
    expect(calls("POST", FREEBUFF_CONFIG.agentRunsUrl)).toHaveLength(1);
    expect(calls("POST", FREEBUFF_CONFIG.chatUrl)).toHaveLength(2);
  });

  it("re-admits a session that is about to expire", async () => {
    let n = 0;
    route({
      [`POST ${FREEBUFF_CONFIG.admissionUrl}`]: () => json(200, { ...active(MODEL, `inst-${++n}`), expiresAt: later(n === 1 ? 10_000 : 3600_000) }),
      [`POST ${FREEBUFF_CONFIG.agentRunsUrl}`]: () => json(200, { runId: `run-${n}` }),
      [`POST ${FREEBUFF_CONFIG.chatUrl}`]: () => sse(),
    });
    const ex = new FreebuffExecutor();
    await ex.execute(chatArgs());
    await ex.execute(chatArgs());
    expect(calls("POST", FREEBUFF_CONFIG.admissionUrl)).toHaveLength(2);
    expect(getFreebuffSession(creds()).instanceId).toBe("inst-2");
  });

  it("keeps a renewed-but-unchanged session to its end without new runs", async () => {
    const exp = later(20_000);
    route({
      [`POST ${FREEBUFF_CONFIG.admissionUrl}`]: () => json(200, { ...active(), expiresAt: exp }),
      [`POST ${FREEBUFF_CONFIG.agentRunsUrl}`]: () => json(200, { runId: "run-1" }),
      [`POST ${FREEBUFF_CONFIG.chatUrl}`]: () => sse(),
    });
    const ex = new FreebuffExecutor();
    await ex.execute(chatArgs());
    await ex.execute(chatArgs());
    await ex.execute(chatArgs());
    expect(calls("POST", FREEBUFF_CONFIG.admissionUrl)).toHaveLength(2);
    expect(calls("POST", FREEBUFF_CONFIG.agentRunsUrl)).toHaveLength(1);
    expect(getFreebuffSession(creds()).renewTried).toBe(true);
  });

  it("falls back to the legacy session route when /admission is missing", async () => {
    route({
      [`POST ${FREEBUFF_CONFIG.admissionUrl}`]: () => json(404, { error: "not_found" }),
      [`POST ${FREEBUFF_CONFIG.sessionUrl}`]: () => json(200, active()),
      [`POST ${FREEBUFF_CONFIG.agentRunsUrl}`]: () => json(200, { runId: "run-1" }),
      [`POST ${FREEBUFF_CONFIG.chatUrl}`]: () => sse(),
    });
    const out = await new FreebuffExecutor().execute(chatArgs());
    expect(out.response.status).toBe(200);
    expect(calls("POST", FREEBUFF_CONFIG.sessionUrl)[0][1].headers["x-freebuff-wallet-spend-limit"]).toBeUndefined();
  });

  it("waits in the waiting room until admitted", async () => {
    vi.useFakeTimers();
    try {
      route({
        [`POST ${FREEBUFF_CONFIG.admissionUrl}`]: () => json(200, { status: "queued", instanceId: "q-1", position: 2, queueDepth: 5 }),
        [`GET ${FREEBUFF_CONFIG.sessionUrl}`]: [() => json(200, { status: "queued", instanceId: "q-1", position: 1 }), () => json(200, active(MODEL, "q-1"))],
        [`POST ${FREEBUFF_CONFIG.agentRunsUrl}`]: () => json(200, { runId: "run-q" }),
        [`POST ${FREEBUFF_CONFIG.chatUrl}`]: () => sse(),
      });
      const p = new FreebuffExecutor().execute(chatArgs());
      await vi.advanceTimersByTimeAsync(10_000);
      const out = await p;
      expect(out.response.status).toBe(200);
      const polls = calls("GET", FREEBUFF_CONFIG.sessionUrl);
      expect(polls).toHaveLength(2);
      expect(polls[0][1].headers["x-freebuff-instance-id"]).toBe("q-1");
    } finally {
      vi.useRealTimers();
    }
  });

  it("switches models on 409 model_locked by ending the live session once", async () => {
    route({
      [`POST ${FREEBUFF_CONFIG.admissionUrl}`]: [
        () => json(409, { status: "model_locked", currentModel: "mimo/mimo-v2.5", requestedModel: MODEL }),
        () => json(200, active()),
      ],
      [`DELETE ${FREEBUFF_CONFIG.sessionUrl}`]: () => json(200, { status: "ended" }),
      [`POST ${FREEBUFF_CONFIG.agentRunsUrl}`]: () => json(200, { runId: "run-1" }),
      [`POST ${FREEBUFF_CONFIG.chatUrl}`]: () => sse(),
    });
    const out = await new FreebuffExecutor().execute(chatArgs());
    expect(out.response.status).toBe(200);
    expect(calls("DELETE", FREEBUFF_CONFIG.sessionUrl)).toHaveLength(1);
  });

  it("reports a second model_locked as a readable 409 without looping", async () => {
    route({
      [`POST ${FREEBUFF_CONFIG.admissionUrl}`]: () => json(409, { status: "model_locked", currentModel: "mimo/mimo-v2.5", requestedModel: MODEL }),
      [`DELETE ${FREEBUFF_CONFIG.sessionUrl}`]: () => json(200, {}),
    });
    const out = await new FreebuffExecutor().execute(chatArgs());
    expect(out.response.status).toBe(409);
    const j = await out.response.json();
    expect(j.error.code).toBe("model_locked");
    expect(j.error.message).toContain("mimo/mimo-v2.5");
    expect(calls("POST", FREEBUFF_CONFIG.admissionUrl)).toHaveLength(2);
    expect(checkFallbackError(409, j.error.message).cooldownMs).toBe(0);
  });

  it("turns an exhausted allowance into a 429 that cools the account until the reset", async () => {
    const resetAt = later(5 * 3600_000);
    route({
      [`POST ${FREEBUFF_CONFIG.admissionUrl}`]: () => json(429, {
        status: "rate_limited", model: MODEL, limit: 5, recentCount: 5, period: "pacific_day",
        resetTimeZone: "America/Los_Angeles", resetAt, windowHours: 24, retryAfterMs: 5 * 3600_000,
      }),
    });
    const ex = new FreebuffExecutor();
    const out = await ex.execute(chatArgs());
    expect(out.response.status).toBe(429);
    const text = await out.response.clone().text();
    const parsed = ex.parseError(out.response, text);
    expect(Math.abs(parsed.resetsAtMs - Date.parse(resetAt))).toBeLessThan(1000);
    const msg = JSON.parse(text).error.message;
    expect(msg).toMatch(/quota exceeded/);
    expect(extractQuotaResetMs(msg)).toBeGreaterThan(4.9 * 3600_000);
    const fb = checkFallbackError(429, msg);
    expect(fb.shouldFallback).toBe(true);
    expect(fb.cooldownMs).toBeGreaterThan(4.9 * 3600_000);
    expect(calls("POST", FREEBUFF_CONFIG.chatUrl)).toHaveLength(0);
  });

  it("maps region blocks and bans to 403", () => {
    expect(admissionFailure(403, { status: "country_blocked", countryCode: "CN" }).status).toBe(403);
    expect(admissionFailure(403, { status: "banned" }).status).toBe(403);
    expect(admissionFailure(401, { error: "unauthorized" }).status).toBe(401);
  });

  it("re-admits and retries once when the chat says the session is gone", async () => {
    let n = 0;
    route({
      [`POST ${FREEBUFF_CONFIG.admissionUrl}`]: () => json(200, active(MODEL, `inst-${++n}`)),
      [`POST ${FREEBUFF_CONFIG.agentRunsUrl}`]: () => json(200, { runId: `run-${n}` }),
      [`POST ${FREEBUFF_CONFIG.chatUrl}`]: [
        () => json(409, { error: "freebuff_session_expired", message: "Your free session has ended" }),
        () => sse(),
      ],
    });
    const out = await new FreebuffExecutor().execute(chatArgs());
    expect(out.response.status).toBe(200);
    expect(calls("POST", FREEBUFF_CONFIG.admissionUrl)).toHaveLength(2);
    const second = JSON.parse(calls("POST", FREEBUFF_CONFIG.chatUrl)[1][1].body);
    expect(second.codebuff_metadata.freebuff_instance_id).toBe("inst-2");
  });

  it("does not retry a CLI-gate 403 and passes it through", async () => {
    route({
      [`POST ${FREEBUFF_CONFIG.admissionUrl}`]: () => json(200, active()),
      [`POST ${FREEBUFF_CONFIG.agentRunsUrl}`]: () => json(200, { runId: "run-1" }),
      [`POST ${FREEBUFF_CONFIG.chatUrl}`]: () => json(403, { error: "free_mode_cli_required", message: "Free mode session only via CLI" }),
    });
    const out = await new FreebuffExecutor().execute(chatArgs());
    expect(out.response.status).toBe(403);
    expect(calls("POST", FREEBUFF_CONFIG.chatUrl)).toHaveLength(1);
  });

  it("uses the model the server admitted when it coerces the pick", async () => {
    route({
      [`POST ${FREEBUFF_CONFIG.admissionUrl}`]: () => json(200, active("deepseek/deepseek-v4-flash")),
      [`POST ${FREEBUFF_CONFIG.agentRunsUrl}`]: () => json(200, { runId: "run-1" }),
      [`POST ${FREEBUFF_CONFIG.chatUrl}`]: () => sse(),
    });
    await new FreebuffExecutor().execute(chatArgs("openai/gpt-6-luna"));
    expect(JSON.parse(calls("POST", FREEBUFF_CONFIG.agentRunsUrl)[0][1].body).agentId).toBe("base2-free-deepseek-flash");
    expect(JSON.parse(calls("POST", FREEBUFF_CONFIG.chatUrl)[0][1].body).model).toBe("deepseek/deepseek-v4-flash");
  });
});

describe("parseFreebuffUsage", () => {
  it("reads the daily Freebucks pool, wallet and active session", () => {
    const u = parseFreebuffUsage({
      ...active(),
      remainingMs: 30 * 60_000,
      freebucks: { balance: 40, daily: { limit: 100, spent: 70, remaining: 30, resetAt: "2026-12-02T08:00:00.000Z" }, wallet: { balance: 10, monthlyBonus: 0 } },
    });
    expect(u.plan).toBe("Free (limited)");
    expect(u.quotas["Daily Freebucks"]).toMatchObject({ total: 100, used: 70, remaining: 30, resetAt: "2026-12-02T08:00:00.000Z" });
    expect(u.quotas.Wallet).toMatchObject({ remaining: 10, isCreditBalance: true });
    expect(u.quotas[`Session · ${MODEL}`]).toMatchObject({ remaining: 30, unit: "min" });
    expect(u.isQuotaExceeded).toBe(false);
  });

  it("flags an empty pool with no wallet as exceeded", () => {
    const u = parseFreebuffUsage({ status: "none", freebucks: { balance: 0, daily: { limit: 50, spent: 50, remaining: 0, resetAt: later(1000) }, wallet: { balance: 0 } } });
    expect(u.isQuotaExceeded).toBe(true);
  });

  it("falls back to per-pool session counts on older servers", () => {
    const u = parseFreebuffUsage({
      status: "none",
      rateLimitsByModel: {
        a: { model: "a", pool: "p1", poolLabel: "Premium", limit: 5, recentCount: 2, resetAt: later(1000) },
        b: { model: "b", pool: "p1", poolLabel: "Premium", limit: 5, recentCount: 2, resetAt: later(1000) },
      },
    });
    expect(Object.keys(u.quotas)).toEqual(["Sessions · Premium"]);
    expect(u.quotas["Sessions · Premium"]).toMatchObject({ total: 5, used: 2, remaining: 3 });
  });

  it("explains a region block", () => {
    expect(parseFreebuffUsage({ status: "country_blocked", countryCode: "XX" }).message).toMatch(/not available/);
  });
});
