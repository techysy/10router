// Risk-control recovery for Xiaohuanxiong accounts.
// A flagged account is parked account-wide (modelLock___all) and skipped by
// user traffic. This scheduler sends one tiny chat completion every cooldown
// window and only re-enables the account after a non-risk response.

import * as log from "../utils/logger.js";
import xiaohuanxiongProvider from "open-sse/providers/registry/xiaohuanxiong.js";
import { proxyAwareFetch } from "open-sse/utils/proxyFetch.js";
import {
  MODEL_LOCK_ALL,
  RISK_CONTROL_NEXT_PROBE_FIELD,
  RISK_CONTROL_FLAGGED_AT_FIELD,
  RISK_CONTROL_LAST_PROBE_AT_FIELD,
  RISK_CONTROL_LAST_PROBE_ERROR_FIELD,
  RISK_CONTROL_CLEAR_FIELDS,
} from "open-sse/services/accountFallback.js";
import {
  XIAOHUANXIONG_RISK_COOLDOWN_MS,
  RISK_CONTROL_PROBE_GRACE_MS,
} from "open-sse/config/errorConfig.js";

export const RISK_PROBE_TICK_MS = 60 * 1000;
const INITIAL_DELAY_MS = 15 * 1000;
const PROBE_TIMEOUT_MS = 20 * 1000;

const RISK_CONTROL_RE = /200109|异常调用或非官方客户端访问|账号已临时限制使用/;

let started = false;
let intervalHandle = null;
let initialTimeoutHandle = null;
let tickRunning = false;

function isTruthyEnv(value) {
  if (value == null || value === "") return false;
  const v = String(value).trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

function isNonServerRuntime() {
  if (typeof window !== "undefined") return true;
  const phase = process.env.NEXT_PHASE || "";
  if (phase === "phase-production-build" || phase === "phase-export" || phase === "phase-static") return true;
  if (process.env.NEXT_RUNTIME === "edge") return true;
  return false;
}

export function isRiskControlError(status, bodyText) {
  const text = typeof bodyText === "string" ? bodyText : "";
  if (RISK_CONTROL_RE.test(text)) return true;
  return false;
}

/**
 * Decide whether a probe response proves the account is out of risk control.
 * 2xx and ordinary 4xx (bad request, unsupported model) prove the account can be
 * called; auth/rate-limit/risk/server/network failures keep it parked.
 * @returns {{ cleared: boolean, reason: string }}
 */
export function classifyRiskProbeResponse(status, bodyText) {
  if (isRiskControlError(status, bodyText)) return { cleared: false, reason: "risk_control" };
  if (status >= 200 && status < 300) return { cleared: true, reason: "ok" };
  if (status === 401 || status === 403) return { cleared: false, reason: "auth" };
  if (status === 429) return { cleared: false, reason: "rate_limited" };
  if (status === 408 || status >= 500) return { cleared: false, reason: "server_or_timeout" };
  if (status >= 400 && status < 500) return { cleared: true, reason: "request_rejected" };
  return { cleared: false, reason: "unexpected_status" };
}

function defaultProbeModel() {
  const models = Array.isArray(xiaohuanxiongProvider?.models) ? xiaohuanxiongProvider.models : [];
  const preferred = models.find((m) => /flash-lite/i.test(m.id))
    || models.find((m) => /flash/i.test(m.id))
    || models[0];
  return preferred?.id || "sn-sensenova-6-8-flash-lite";
}

function summarizeProbeFailure(result) {
  if (!result) return "probe failed";
  const status = result.status ? `HTTP ${result.status}` : "";
  const reason = result.reason || "probe_failed";
  const detail = typeof result.bodyText === "string" && result.bodyText
    ? result.bodyText.replace(/\s+/g, " ").trim().slice(0, 200)
    : (result.error ? String(result.error).slice(0, 200) : "");
  return [status, reason, detail].filter(Boolean).join(": ");
}

/**
 * Connections whose risk-control lock is due for its single recovery probe.
 */
export function selectRiskControlProbeConnections(connections, nowMs = Date.now()) {
  if (!Array.isArray(connections) || connections.length === 0) return [];
  return connections.filter((conn) => {
    if (!conn || conn.isActive === false) return false;
    if (conn.provider !== "xiaohuanxiong") return false;
    if (typeof conn.accessToken !== "string" || !conn.accessToken.trim()) return false;
    if (!conn[RISK_CONTROL_NEXT_PROBE_FIELD] && !conn[RISK_CONTROL_FLAGGED_AT_FIELD]) return false;
    const next = conn[RISK_CONTROL_NEXT_PROBE_FIELD];
    if (!next) return true;
    const dueMs = new Date(next).getTime();
    return !Number.isFinite(dueMs) || dueMs <= nowMs;
  });
}

/**
 * Send one minimal chat completion to see whether risk control was lifted.
 */
export async function probeXiaohuanxiongRiskControl(connection, {
  fetchImpl = proxyAwareFetch,
  proxyOptions = null,
  timeoutMs = PROBE_TIMEOUT_MS,
  model = null,
} = {}) {
  const token = typeof connection?.accessToken === "string" ? connection.accessToken.trim() : "";
  if (!token) {
    return { cleared: false, reason: "missing_token", status: 0, error: "no access token" };
  }
  const url = xiaohuanxiongProvider.transport.baseUrl;
  const headers = {
    Accept: "application/json",
    "Content-Type": "application/json",
    ...(xiaohuanxiongProvider.transport.headers || {}),
    Authorization: `Bearer ${token}`,
  };
  const body = JSON.stringify({
    model: model || defaultProbeModel(),
    messages: [{ role: "user", content: "ping" }],
    max_tokens: 8,
    stream: false,
  });

  try {
    const res = await fetchImpl(url, {
      method: "POST",
      headers,
      body,
      signal: AbortSignal.timeout(timeoutMs),
    }, proxyOptions);
    const status = Number(res?.status) || 0;
    const bodyText = await res?.text?.().catch(() => "") || "";
    const verdict = classifyRiskProbeResponse(status, bodyText);
    return {
      ...verdict,
      status,
      bodyText: bodyText.slice(0, 500),
      error: verdict.cleared ? null : "risk control probe failed",
    };
  } catch (err) {
    return {
      cleared: false,
      reason: "network_error",
      status: 0,
      error: err?.message || String(err),
    };
  }
}

async function defaultLoadConnections() {
  const { getProviderConnections } = await import("../../lib/db/repos/connectionsRepo.js");
  return getProviderConnections({ provider: "xiaohuanxiong", isActive: true });
}

async function defaultUpdateConnection(id, patch) {
  const { updateProviderConnection } = await import("../../lib/db/repos/connectionsRepo.js");
  return updateProviderConnection(id, patch);
}

async function resolveProxyOptionsFor(connection) {
  try {
    const { resolveConnectionProxyConfig } = await import("../../lib/network/connectionProxy.js");
    const cfg = await resolveConnectionProxyConfig(connection?.providerSpecificData || {});
    return {
      connectionProxyEnabled: cfg.connectionProxyEnabled === true,
      connectionProxyUrl: cfg.connectionProxyUrl || "",
      connectionNoProxy: cfg.connectionNoProxy || "",
      vercelRelayUrl: cfg.vercelRelayUrl || "",
      strictProxy: cfg.strictProxy === true,
    };
  } catch {
    return null;
  }
}

/**
 * Apply one probe result to the connection: clear the risk lock on success or
 * extend it for another cooldown window on failure.
 */
export async function processRiskControlProbe(connection, {
  probeConnection = null,
  updateConnection = defaultUpdateConnection,
  nowMs = Date.now(),
  cooldownMs = XIAOHUANXIONG_RISK_COOLDOWN_MS,
} = {}) {
  const probe = probeConnection || ((conn) => probeXiaohuanxiongRiskControl(conn));
  const result = await probe(connection);
  const nowIso = new Date(nowMs).toISOString();

  if (result?.cleared) {
    await updateConnection(connection.id, {
      [MODEL_LOCK_ALL]: null,
      ...RISK_CONTROL_CLEAR_FIELDS,
      testStatus: "active",
      lastError: null,
      errorCode: null,
      lastErrorAt: null,
      backoffLevel: 0,
    });
    return { ...result, action: "cleared", connectionId: connection.id };
  }

  const probeAtMs = nowMs + cooldownMs;
  const lockCooldownMs = cooldownMs + RISK_CONTROL_PROBE_GRACE_MS;
  const failureText = summarizeProbeFailure(result);
  await updateConnection(connection.id, {
    [MODEL_LOCK_ALL]: new Date(nowMs + lockCooldownMs).toISOString(),
    testStatus: "unavailable",
    [RISK_CONTROL_NEXT_PROBE_FIELD]: new Date(probeAtMs).toISOString(),
    [RISK_CONTROL_FLAGGED_AT_FIELD]: connection[RISK_CONTROL_FLAGGED_AT_FIELD] || nowIso,
    [RISK_CONTROL_LAST_PROBE_AT_FIELD]: nowIso,
    [RISK_CONTROL_LAST_PROBE_ERROR_FIELD]: failureText,
  });
  return { ...result, action: "still_locked", connectionId: connection.id, nextProbeAt: new Date(probeAtMs).toISOString() };
}

/**
 * One scheduler tick. Fail-open at top level and per connection.
 */
export async function runRiskControlRecoveryTick({
  loadConnections = defaultLoadConnections,
  probeConnection = null,
  updateConnection = defaultUpdateConnection,
  nowMs = Date.now(),
  cooldownMs = XIAOHUANXIONG_RISK_COOLDOWN_MS,
} = {}) {
  if (tickRunning) return [];
  tickRunning = true;
  try {
    const connections = await loadConnections();
    const due = selectRiskControlProbeConnections(connections, nowMs);
    if (due.length === 0) return [];

    const results = [];
    for (const conn of due) {
      try {
        let probe = probeConnection;
        if (!probe) {
          const proxyOptions = await resolveProxyOptionsFor(conn);
          probe = (c) => probeXiaohuanxiongRiskControl(c, { proxyOptions });
        }
        const result = await processRiskControlProbe(conn, {
          probeConnection: probe,
          updateConnection,
          nowMs,
          cooldownMs,
        });
        results.push(result);
        if (result.action === "cleared") {
          log.info("RISK_RECOVERY", `Account recovered, risk lock cleared`, {
            id: conn.id,
            status: result.status,
          });
        } else {
          log.warn("RISK_RECOVERY", `Account still risk-controlled, next probe scheduled`, {
            id: conn.id,
            status: result.status,
            reason: result.reason,
            nextProbeAt: result.nextProbeAt,
          });
        }
      } catch (err) {
        log.warn("RISK_RECOVERY", "Probe failed (swallowed)", {
          id: conn?.id,
          error: err?.message ?? String(err),
        });
        results.push({ connectionId: conn?.id, action: "error", error: err?.message ?? String(err) });
      }
    }
    return results;
  } catch (err) {
    log.warn("RISK_RECOVERY", "Tick failed (swallowed)", {
      error: err?.message ?? String(err),
    });
    return [];
  } finally {
    tickRunning = false;
  }
}

export function startRiskControlRecovery({ intervalMs } = {}) {
  if (started) return false;
  if (isTruthyEnv(process.env.DISABLE_RISK_CONTROL_RECOVERY)) {
    log.info("RISK_RECOVERY", "Disabled via DISABLE_RISK_CONTROL_RECOVERY");
    return false;
  }
  if (isNonServerRuntime()) return false;

  started = true;
  const period = Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : RISK_PROBE_TICK_MS;
  const safeTick = () => {
    runRiskControlRecoveryTick().catch((err) => {
      log.warn("RISK_RECOVERY", "Unhandled tick rejection (swallowed)", {
        error: err?.message ?? String(err),
      });
    });
  };

  initialTimeoutHandle = setTimeout(safeTick, INITIAL_DELAY_MS);
  if (initialTimeoutHandle.unref) initialTimeoutHandle.unref();
  intervalHandle = setInterval(safeTick, period);
  if (intervalHandle.unref) intervalHandle.unref();

  log.info("RISK_RECOVERY", "Scheduler started", {
    intervalMs: period,
    initialDelayMs: INITIAL_DELAY_MS,
  });
  return true;
}

export function stopRiskControlRecovery() {
  if (initialTimeoutHandle) {
    clearTimeout(initialTimeoutHandle);
    initialTimeoutHandle = null;
  }
  if (intervalHandle) {
    clearInterval(intervalHandle);
    intervalHandle = null;
  }
  if (started) {
    started = false;
    log.info("RISK_RECOVERY", "Scheduler stopped");
  }
}
