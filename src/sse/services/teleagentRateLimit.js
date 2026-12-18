// TeleAgent 本地风控（TA-REQ-011）。
//
// 目的不是「更宽松地重试」，而是把已知会触发上游封号的行为挡在本机：
//   - 每连接并发 ≤ 2
//   - 每分钟 ≤ 20 次
//   - 两次请求间隔 ≥ 200ms
//   - 连续 3 次 401 熔断 10 分钟
// 超限返回 429（code=TELEAGENT_LOCAL_RATE_LIMIT，local=true），绝不调用
// markAccountUnavailable、绝不换号。

import { TELEAGENT_LIMITS } from "open-sse/config/teleagentConfig.js";

const state = new Map();

function bucket(connectionId) {
  let value = state.get(connectionId);
  if (!value) {
    value = {
      inflight: 0,
      starts: [],
      lastStart: 0,
      authFailures: 0,
      trippedAt: 0,
    };
    state.set(connectionId, value);
  }
  return value;
}

function breakerActive(psd, now) {
  const raw = psd?.teleagentAuthFailedAt;
  const ts = raw ? Date.parse(raw) : NaN;
  return Number.isFinite(ts) && now - ts < TELEAGENT_LIMITS.BREAKER_401_COOLDOWN_MS;
}

/**
 * 尝试占用一个并发槽。
 * @returns {{ok:true, release:Function}|{ok:false, status:number, reason:string, retryAfterMs:number, message:string}}
 */
export function acquireTeleagentSlot(connectionId, psd = null) {
  const now = Date.now();
  const entry = bucket(connectionId);

  if (breakerActive(psd, now) || (entry.trippedAt && now - entry.trippedAt < TELEAGENT_LIMITS.BREAKER_401_COOLDOWN_MS)) {
    return {
      ok: false,
      status: 401,
      reason: "auth_breaker",
      retryAfterMs: TELEAGENT_LIMITS.BREAKER_401_COOLDOWN_MS,
      message:
        "TeleAgent 连续返回 401，已本地熔断 10 分钟以防止触发上游风控。请重新授权后再试；这不是上游限流。",
    };
  }

  if (entry.inflight >= TELEAGENT_LIMITS.MAX_CONCURRENT_PER_CONNECTION) {
    return {
      ok: false,
      status: 429,
      reason: "concurrency",
      retryAfterMs: 1000,
      message:
        `本地限流：该 TeleAgent 连接并发已达 ${TELEAGENT_LIMITS.MAX_CONCURRENT_PER_CONNECTION}，请稍后重试。` +
        "这是 10Router 本地保护，不是上游返回的 429。",
    };
  }

  entry.starts = entry.starts.filter((ts) => now - ts < 60_000);
  if (entry.starts.length >= TELEAGENT_LIMITS.MAX_PER_MINUTE_PER_CONNECTION) {
    const retryAfterMs = Math.max(1000, entry.starts[0] + 60_000 - now);
    return {
      ok: false,
      status: 429,
      reason: "per_minute",
      retryAfterMs,
      message:
        `本地限流：该 TeleAgent 连接每分钟最多 ${TELEAGENT_LIMITS.MAX_PER_MINUTE_PER_CONNECTION} 次，请稍后重试。` +
        "这是 10Router 本地保护，不是上游返回的 429。",
    };
  }

  if (entry.lastStart && now - entry.lastStart < TELEAGENT_LIMITS.MIN_INTERVAL_MS) {
    return {
      ok: false,
      status: 429,
      reason: "min_interval",
      retryAfterMs: TELEAGENT_LIMITS.MIN_INTERVAL_MS - (now - entry.lastStart),
      message: `本地限流：TeleAgent 请求间隔不得小于 ${TELEAGENT_LIMITS.MIN_INTERVAL_MS}ms，请稍后重试。`,
    };
  }

  entry.inflight += 1;
  entry.starts.push(now);
  entry.lastStart = now;
  let released = false;
  return {
    ok: true,
    release() {
      if (released) return;
      released = true;
      entry.inflight = Math.max(0, entry.inflight - 1);
    },
  };
}

export function recordTeleagentAuthFailure(connectionId) {
  const entry = bucket(connectionId);
  entry.authFailures += 1;
  if (entry.authFailures >= TELEAGENT_LIMITS.BREAKER_401_THRESHOLD) {
    entry.trippedAt = Date.now();
    return { tripped: true, count: entry.authFailures };
  }
  return { tripped: false, count: entry.authFailures };
}

export function recordTeleagentAuthSuccess(connectionId) {
  const entry = bucket(connectionId);
  entry.authFailures = 0;
  entry.trippedAt = 0;
}

export const __test__ = {
  state,
  reset() {
    state.clear();
  },
  bucket,
};
