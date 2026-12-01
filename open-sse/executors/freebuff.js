import crypto from "crypto";
import { DefaultExecutor } from "./default.js";
import { proxyAwareFetch } from "../utils/proxyFetch.js";
import {
  FREEBUFF_CONFIG,
  FREEBUFF_CLI_MARKER,
  freebuffAgentIdForModel,
} from "../config/freebuff.js";

// The gate only checks this phrase (freebuff2api docs/04: shorter or reworded
// variants are refused), so a system prompt that already carries it is left alone.
const MARKER_PHRASE = "You are Buffy, the strategic coding assistant";

// One free session per account at a time, locked to one model for an hour.
// Cached per connection in memory; a restart simply re-admits (admission
// returns the account's live session when the model matches).
const sessions = new Map();
const acquiring = new Map();

function stateKey(credentials) {
  if (credentials?.connectionId) return `c:${credentials.connectionId}`;
  return `t:${crypto.createHash("sha256").update(String(credentials?.accessToken || "")).digest("hex").slice(0, 24)}`;
}

/** Test hook: forget every cached session. */
export function resetFreebuffSessions() {
  sessions.clear();
  acquiring.clear();
}

/** Test/inspection hook. */
export function getFreebuffSession(credentials) {
  return sessions.get(stateKey(credentials)) || null;
}

class FreebuffError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export function freebuffErrorResponse(status, code, message, extra = {}) {
  const { retryAfterSec, ...rest } = extra;
  const headers = { "Content-Type": "application/json" };
  if (Number.isFinite(retryAfterSec) && retryAfterSec > 0) headers["Retry-After"] = String(Math.ceil(retryAfterSec));
  return new Response(
    JSON.stringify({ error: { message, code, type: "freebuff_error" }, ...rest }),
    { status, headers },
  );
}

function controlHeaders(token, extra = {}) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
    "User-Agent": FREEBUFF_CONFIG.controlUserAgent,
    ...extra,
  };
}

async function readJson(res) {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

const sleep = (ms, signal) =>
  new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener?.("abort", () => { clearTimeout(t); resolve(); }, { once: true });
  });

function isoPlus(ms) {
  return new Date(Date.now() + Math.max(0, ms)).toISOString();
}

/** "Resets in 5h3m0s" — the wording accountFallback.extractQuotaResetMs reads. */
function resetsInText(resetAt) {
  const ms = Date.parse(resetAt) - Date.now();
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const sec = Math.ceil(ms / 1000);
  return `Resets in ${Math.floor(sec / 3600)}h${Math.floor((sec % 3600) / 60)}m${sec % 60}s`;
}

/**
 * Map a non-active admission answer to a FreebuffError the account layer
 * understands: quota → 429 "quota exceeded" + quotaResetTimeStamp (the
 * account is cooled down until the reset), region/ban → 403, model problems
 * → 409 (request-scoped, no account cooldown), waiting room → 503 "capacity".
 */
export function admissionFailure(status, body) {
  const s = body?.status;
  if (s === "rate_limited" || s === "spend_limited") {
    const resetAt = body.resetAt || (Number(body.retryAfterMs) > 0 ? isoPlus(Number(body.retryAfterMs)) : null);
    const why = s === "spend_limited" && body.verificationRequired
      ? "Freebuff requires account verification before a new session"
      : "Freebuff free allowance used up for today (quota exceeded)";
    const resetsIn = resetAt ? resetsInText(resetAt) : "";
    return new FreebuffError(429, s, `${why}${resetsIn ? `. ${resetsIn} (${resetAt})` : ""}${body.message ? ` — ${body.message}` : ""}`, {
      ...(resetAt ? { quotaResetTimeStamp: resetAt } : {}),
      retryAfterSec: Number(body.retryAfterMs) / 1000,
    });
  }
  if (s === "ip_capped") {
    const sec = Math.ceil((Number(body.retryAfterMs) || 60_000) / 1000);
    return new FreebuffError(429, s, `Freebuff rate limit: too many accounts hold a free session on this IP; retry in ${sec} seconds`, { retryAfterSec: sec });
  }
  if (s === "country_blocked") {
    return new FreebuffError(403, s, `Freebuff free mode is not available from this network/region (${body.countryCode || "unknown"}${body.countryBlockReason ? `, ${body.countryBlockReason}` : ""})`);
  }
  if (s === "banned") return new FreebuffError(403, s, "Freebuff account is banned");
  if (s === "model_locked") {
    return new FreebuffError(409, s, `Freebuff session is locked to ${body.currentModel || "another model"} (requested ${body.requestedModel || "?"}); end that session or use its model`);
  }
  if (s === "model_unavailable") {
    return new FreebuffError(409, s, `Freebuff model ${body.requestedModel || ""} is not available right now${body.availableHours ? ` (${body.availableHours})` : ""}`);
  }
  if (s === "premium_slot_taken" || s === "purchase_in_use" || s === "purchase_capacity" || s === "purchase_claim_released") {
    return new FreebuffError(409, s, `Freebuff refused a new session (${s})`);
  }
  if (s === "queued") {
    const wait = Number(body.estimatedWaitMs) > 0 ? Math.ceil(Number(body.estimatedWaitMs) / 1000) : 30;
    return new FreebuffError(503, s, `Freebuff waiting room at capacity: position ${body.position ?? "?"}/${body.queueDepth ?? "?"}, retry in ${wait} seconds`, { retryAfterSec: wait });
  }
  if (status === 401) return new FreebuffError(401, "unauthorized", "Freebuff token invalid or revoked; sign in to the connection again");
  const msg = body?.message || body?.error || s || `HTTP ${status}`;
  return new FreebuffError(status >= 400 ? status : 502, s || body?.error || "session_error", `Freebuff session admission failed: ${msg}`);
}

/**
 * FreebuffExecutor — www.codebuff.com/api/v1/chat/completions (OpenAI shape)
 * behind Freebuff's free-mode gates: an admitted one-hour session for the
 * model, a started agent run, codebuff_metadata on every request and the
 * Buffy marker in the system prompt. Sessions are admitted, renewed and
 * switched transparently; refusals become statuses the account layer acts on.
 */
export class FreebuffExecutor extends DefaultExecutor {
  constructor() {
    super("freebuff");
  }

  async admit(token, model, proxyOptions, signal, log) {
    const post = (url, withWallet) =>
      proxyAwareFetch(url, {
        method: "POST",
        headers: controlHeaders(token, {
          "x-freebuff-model": model,
          ...(withWallet ? { "x-freebuff-wallet-spend-limit": "session" } : {}),
        }),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(FREEBUFF_CONFIG.requestTimeoutMs)]) : AbortSignal.timeout(FREEBUFF_CONFIG.requestTimeoutMs),
      }, proxyOptions);
    let res = await post(FREEBUFF_CONFIG.admissionUrl, true);
    if (res.status === 404 || res.status === 405) {
      log?.info?.("FREEBUFF", `admission route ${res.status}; using legacy session POST`);
      res = await post(FREEBUFF_CONFIG.sessionUrl, false);
    }
    return { status: res.status, body: await readJson(res), retryAfter: res.headers?.get?.("retry-after") };
  }

  async pollQueue(token, instanceId, proxyOptions, signal) {
    const deadline = Date.now() + FREEBUFF_CONFIG.queueWaitMs;
    let last = null;
    while (Date.now() < deadline && !signal?.aborted) {
      await sleep(FREEBUFF_CONFIG.queuePollMs, signal);
      const res = await proxyAwareFetch(FREEBUFF_CONFIG.sessionUrl, {
        method: "GET",
        headers: controlHeaders(token, { "x-freebuff-instance-id": instanceId }),
        signal: AbortSignal.timeout(FREEBUFF_CONFIG.requestTimeoutMs),
      }, proxyOptions);
      last = { status: res.status, body: await readJson(res) };
      if (last.body?.status !== "queued") return last;
    }
    return last || { status: 503, body: { status: "queued" } };
  }

  async endSession(token, instanceId, proxyOptions) {
    try {
      const res = await proxyAwareFetch(FREEBUFF_CONFIG.sessionUrl, {
        method: "DELETE",
        headers: controlHeaders(token, instanceId ? { "x-freebuff-instance-id": instanceId } : {}),
        signal: AbortSignal.timeout(FREEBUFF_CONFIG.requestTimeoutMs),
      }, proxyOptions);
      return res.ok || res.status === 404;
    } catch {
      return false;
    }
  }

  async startRun(token, model, proxyOptions) {
    const res = await proxyAwareFetch(FREEBUFF_CONFIG.agentRunsUrl, {
      method: "POST",
      headers: controlHeaders(token, { "Content-Type": "application/json" }),
      body: JSON.stringify({ action: "START", agentId: freebuffAgentIdForModel(model), ancestorRunIds: [] }),
      signal: AbortSignal.timeout(FREEBUFF_CONFIG.requestTimeoutMs),
    }, proxyOptions);
    const body = await readJson(res);
    if (!res.ok || !body?.runId) {
      if (res.status === 401) throw new FreebuffError(401, "unauthorized", "Freebuff token invalid or revoked; sign in to the connection again");
      throw new FreebuffError(res.status >= 400 ? res.status : 502, "agent_run_failed", `Freebuff agent run START failed: ${body?.message || body?.error || `HTTP ${res.status}`}`);
    }
    return body.runId;
  }

  /** Admitted session for `model` with a started run; renews/switches as needed. */
  async acquire(credentials, model, { proxyOptions, signal, log, force = false } = {}) {
    const key = stateKey(credentials);
    const now = Date.now();
    const cur = sessions.get(key);
    // Renew ahead of expiry, but only once per session: when admission hands
    // back the same instance (the hour is not over yet) keep using it to the end.
    const renewAt = cur?.renewTried ? cur.expiresAtMs : cur?.expiresAtMs - FREEBUFF_CONFIG.sessionRenewLeadMs;
    if (!force && cur?.instanceId && cur.runId && cur.requestedModel === model && renewAt > now) {
      return cur;
    }
    if (acquiring.has(key)) return acquiring.get(key);
    const p = this.#acquire(key, credentials.accessToken, model, { proxyOptions, signal, log })
      .finally(() => acquiring.delete(key));
    acquiring.set(key, p);
    return p;
  }

  async #acquire(key, token, model, { proxyOptions, signal, log }) {
    const prev = sessions.get(key);
    sessions.delete(key);
    let switched = false;
    for (;;) {
      let { status, body } = await this.admit(token, model, proxyOptions, signal, log);
      if (body?.status === "queued" && body.instanceId) {
        log?.info?.("FREEBUFF", `waiting room position ${body.position ?? "?"}/${body.queueDepth ?? "?"}`);
        ({ status, body } = await this.pollQueue(token, body.instanceId, proxyOptions, signal));
      }
      if (body?.status === "active" && body.instanceId) {
        const actualModel = body.model || model;
        if (actualModel !== model) log?.info?.("FREEBUFF", `session admitted on ${actualModel} (requested ${model})`);
        const expiresAtMs = Date.parse(body.expiresAt) ||
          (Number(body.remainingMs) > 0 ? Date.now() + Number(body.remainingMs) : Date.now() + 55 * 60_000);
        const same = prev?.instanceId === body.instanceId && prev?.model === actualModel && prev?.runId;
        const runId = same ? prev.runId : await this.startRun(token, actualModel, proxyOptions);
        const state = {
          instanceId: body.instanceId,
          requestedModel: model,
          model: actualModel,
          expiresAtMs,
          runId,
          renewTried: Boolean(same),
          clientId: same ? prev.clientId : crypto.randomBytes(8).toString("base64url").toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 11) || "10router",
          accessTier: body.accessTier || null,
        };
        sessions.set(key, state);
        return state;
      }
      if (body?.status === "model_locked" && FREEBUFF_CONFIG.autoSwitchModel && !switched) {
        switched = true;
        log?.info?.("FREEBUFF", `session locked to ${body.currentModel}; ending it to switch to ${model}`);
        if (await this.endSession(token, null, proxyOptions)) continue;
      }
      throw admissionFailure(status, body || {});
    }
  }

  async execute(args) {
    const { credentials, model, log, proxyOptions = null, signal } = args;
    const send = async (force) => {
      let state;
      try {
        state = await this.acquire(credentials, model, { proxyOptions, signal, log, force });
      } catch (err) {
        if (!(err instanceof FreebuffError)) throw err;
        log?.warn?.("FREEBUFF", err.message);
        return { response: freebuffErrorResponse(err.status, err.code, err.message, err.extra), url: FREEBUFF_CONFIG.admissionUrl, headers: {}, transformedBody: args.body };
      }
      return super.execute({ ...args, credentials: { ...credentials, freebuffSession: state } });
    };

    const result = await send(false);
    const res = result?.response;
    if (!res || res.ok || !result.url || result.url !== FREEBUFF_CONFIG.chatUrl) return result;
    if (res.status === 401) {
      sessions.delete(stateKey(credentials));
      return result;
    }
    // Session or run no longer valid (expired early, ended elsewhere, run
    // swept): re-admit / restart the run once.
    let text = "";
    try { text = await res.clone().text(); } catch { /* unreadable */ }
    if ([400, 403, 404, 409, 410].includes(res.status) && /session|run ?id|runid|run not found|superseded|instance/i.test(text) && !/free_mode_cli_required/i.test(text)) {
      log?.info?.("FREEBUFF", `chat ${res.status} (${text.slice(0, 120)}); renewing session and retrying once`);
      sessions.delete(stateKey(credentials));
      return send(true);
    }
    return result;
  }

  buildUrl() {
    return FREEBUFF_CONFIG.chatUrl;
  }

  // Our own quota refusals carry the reset instant: hand it to the account
  // layer so the connection stays cooled down until the allowance refills.
  parseError(response, bodyText) {
    let resetsAtMs;
    try {
      const stamp = JSON.parse(bodyText)?.quotaResetTimeStamp;
      const t = Date.parse(stamp);
      if (Number.isFinite(t) && t > Date.now()) resetsAtMs = t;
    } catch {
      // not JSON
    }
    return { status: response.status, message: bodyText || `HTTP ${response.status}`, ...(resetsAtMs ? { resetsAtMs } : {}) };
  }

  transformRequest(model, body, stream, credentials) {
    const out = { ...super.transformRequest(model, body, stream, credentials) };
    const state = credentials?.freebuffSession;
    if (state?.model) out.model = state.model;
    out.messages = injectFreebuffMarker(out.messages);
    out.codebuff_metadata = {
      ...(out.codebuff_metadata && typeof out.codebuff_metadata === "object" ? out.codebuff_metadata : {}),
      ...(state ? {
        run_id: state.runId,
        client_id: state.clientId,
        freebuff_instance_id: state.instanceId,
      } : {}),
      cost_mode: "free",
    };
    return out;
  }

  buildHeaders(credentials, stream = true, url, model, transformedBody) {
    const headers = super.buildHeaders(credentials, stream, url, model, transformedBody);
    headers["User-Agent"] = FREEBUFF_CONFIG.chatUserAgent;
    return headers;
  }

  async refreshCredentials() {
    return null;
  }
}

/**
 * Make sure a system message carries the gate phrase, touching the client's
 * prompt as little as possible: already present → unchanged; first message is
 * a system/developer prompt → marker prepended to it; otherwise one short
 * system message is inserted at the front. developer → system (the gate and
 * the upstream only read system).
 */
export function injectFreebuffMarker(messages) {
  const list = Array.isArray(messages) ? messages.map((m) => (m?.role === "developer" ? { ...m, role: "system" } : m)) : [];
  const textOf = (c) => (typeof c === "string" ? c : Array.isArray(c) ? c.map((p) => (typeof p?.text === "string" ? p.text : "")).join("\n") : "");
  if (list.some((m) => m?.role === "system" && textOf(m.content).includes(MARKER_PHRASE))) return list;
  const first = list[0];
  if (first?.role === "system") {
    const content = typeof first.content === "string"
      ? `${FREEBUFF_CLI_MARKER}\n\n${first.content}`
      : Array.isArray(first.content)
        ? [{ type: "text", text: FREEBUFF_CLI_MARKER }, ...first.content]
        : FREEBUFF_CLI_MARKER;
    return [{ ...first, content }, ...list.slice(1)];
  }
  return [{ role: "system", content: FREEBUFF_CLI_MARKER }, ...list];
}

export default FreebuffExecutor;
