import { ERROR_RULES, BACKOFF_CONFIG, TRANSIENT_COOLDOWN_MS, CHANNEL_BLOCK_MS, CHANNEL_BLOCK_ESCALATE_WINDOW_MS, MAX_RATE_LIMIT_COOLDOWN_MS, MAX_QUOTA_COOLDOWN_MS, REALNAME_GATE_RE, REALNAME_HINT, REALNAME_HINT_GENERIC, ACCESS_POLICY_403_RE, ACCESS_POLICY_403_HINT, CODEBUDDY_ACCOUNT_BLOCK_CODE } from "../config/errorConfig.js";
import { extractResetDelayMs } from "../utils/quotaResetTime.js";

// 4xx statuses that DO describe the credential / the account's standing, so they
// keep their cooldown rules. Everything else in 400–499 describes the request
// itself (context overflow, malformed body, unsupported parameter) and must not
// evict a healthy connection — see the short-circuit in checkFallbackError.
// 404 is included: an unavailable model on this account is account-scoped here,
// matching the ERROR_RULES entry that already handled it before this list existed.
const ACCOUNT_SCOPED_4XX = new Set([401, 402, 403, 404, 429]);

// Non-account 4xx statuses that indicate THIS member cannot accept the request
// (format/content negotiation, payload size, unsupported media/entity), while
// another combo member very often can. Keep shouldFallback:false / cooldownMs:0
// at the account layer (healthy credential must never be evicted), and emit
// switchMember:true so combos continue down the fallback chain.
// Deliberately excludes bare 400/405/409 so malformed syntax stays fast-fail.
const MEMBER_INCOMPATIBLE_4XX = new Set([406, 413, 415, 422]);

// Upstream wordings for "this request does not fit this model's window" — a 413
// or an overflow-worded 400. The credential is healthy and another combo member
// with a larger window may still take the request, so checkFallbackError tags
// these with `switchMember` (move to the next combo member) while keeping the
// account-layer semantics untouched (no cooldown — see the branch below).
// Verified live wordings first: meoo "request entity too large" (413),
// codebuddy-cn "prompt is too long" (400), dumate "input token limit" (400),
// plus the two long-standing OpenAI/Anthropic spellings.
const CONTEXT_OVERFLOW_RE = /request entity too large|payload too large|prompt is too long|input token limit|maximum context length|context(?:_length)?_exceeded|上下文超限|上下文过长|提示词过长/i;

// Upstream wordings for "this member/model rejects this request shape or identity"
// (e.g. 406 model_not_supported, AutoClaw 2.x prompt gate, unsupported modality/param
// returned as 400). Deliberately narrow so generic "invalid request body" stays
// non-switching.
const MEMBER_INCOMPATIBLE_RE = /model[_\s-]*not[_\s-]*supported|not\s+supported\s+(?:for|by)\s+this\s+model|unsupported\s+model|does\s+not\s+support\s+(?:this|the)\s+(?:model|request|parameter|message|system|content|image|vision|audio|video|pdf|tool|function)|content[_\s-]*type[_\s-]*not[_\s-]*supported|media[_\s-]*type[_\s-]*not[_\s-]*supported|unsupported[_\s-]*media[_\s-]*type|不支持该模型|不支持此模型|模型不支持/i;

/**
 * Calculate exponential backoff cooldown for rate limits (429)
 * Level 1: 1s, Level 2: 2s, Level 3: 4s... → max 4 min
 * @param {number} backoffLevel - Current backoff level
 * @returns {number} Cooldown in milliseconds
 */
export function getQuotaCooldown(backoffLevel = 0) {
  const level = Math.max(0, backoffLevel - 1);
  const cooldown = BACKOFF_CONFIG.base * Math.pow(2, level);
  return Math.min(cooldown, BACKOFF_CONFIG.max);
}

/**
 * Parse an explicit "wait N seconds" hint out of an upstream error message.
 *
 * Some upstreams state the exact window in the body itself — xiaomi-mimo TPM:
 * `{"message":"用户 每人 触发 TPM 限流（上限 5000000），请约 23 秒后重试"}`.
 * Ignoring it and applying the generic exponential backoff (base 2s) makes us
 * re-hit the same limit: NAS log 2026-09-17 shows upstream asking for 23s
 * while the gateway retried at 2s/4s/8s/16s — four wasted 429s in a row.
 *
 * @param {string} text - upstream error text / message field
 * @returns {number|null} seconds, or null when no explicit hint is present
 */
export function extractRetrySeconds(text) {
  const s = typeof text === "string" ? text : "";
  if (!s) return null;
  // Chinese: "请约 23 秒后重试" / "23 秒后重试" / "23 秒钟后重试"
  let m = s.match(/(\d+)\s*秒(?:钟)?后(?:重试|再试|再尝试)?/);
  if (m) return parseInt(m[1], 10);
  // English: "retry after 23 seconds" / "retry in 23s" / "try again in 23 seconds"
  m = s.match(/(?:retry|try again|come back|wait)\s+(?:after|in)\s+(\d+)\s*(?:s|sec|secs|seconds?)\b/i);
  if (m) return parseInt(m[1], 10);
  return null;
}

// Google-style quota payloads (Antigravity / Gemini Code Assist 429
// RESOURCE_EXHAUSTED): "quotaResetDelay":"4h32m30.523936355s" (plus the
// proto "retryDelay":"16350.52s" and the human "Resets in 4h32m30s"). This is
// the account's REAL window reset — hours by design — not a per-minute cap,
// so it must not be flattened into the exponential-backoff guess.
const GOOGLE_DURATION_RE = /^(?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m)?(?:(\d+(?:\.\d+)?)s)?$/i;

/** Parse a Google duration string ("4h32m30.523936355s") into seconds. */
export function googleDurationToSeconds(str) {
  const m = GOOGLE_DURATION_RE.exec(String(str || "").trim());
  if (!m || (!m[1] && !m[2] && !m[3])) return null;
  return Math.round(parseFloat(m[1] || 0) * 3600 + parseFloat(m[2] || 0) * 60 + parseFloat(m[3] || 0));
}

/**
 * Extract the quota-window reset duration from an upstream error payload.
 *
 * @param {string} text
 * @param {{ now?: number }} [options] - `now` is for tests (defaults to Date.now()).
 * @returns {number|null} milliseconds until the quota resets, or null
 */
export function extractQuotaResetMs(text, options = {}) {
  const s = typeof text === "string" ? text : "";
  if (!s) return null;
  const delay = /"quotaResetDelay"\s*:\s*"([^"]+)"/.exec(s)
    || /"retryDelay"\s*:\s*"([^"]+)"/.exec(s)
    || /\bResets in\s+([0-9hms.]+)/i.exec(s);
  if (delay) {
    const sec = googleDurationToSeconds(delay[1].replace(/[.\s]+$/, ""));
    if (sec !== null && sec > 0) return sec * 1000;
  }
  // Absolute timestamp without a delay (rare shapes) — derive from now.
  const ts = /"quotaResetTimeStamp"\s*:\s*"([^"]+)"/.exec(s);
  if (ts) {
    const t = Date.parse(ts[1]);
    if (Number.isFinite(t)) {
      const ms = t - Date.now();
      if (ms > 0) return ms;
    }
  }
  // "…your usage will reset at 2026-12-22 23:36:08 UTC+8"（CodeBuddy INTL 转发
  // Google 模型）/ "…请于 2026-09-28 14:30:00 后重试"（CodeBuddy CN 6004）：
  // 上游直接给了重置墙钟，和 Google 的 quotaResetDelay 是同一类「真实窗口
  // 时钟」——同样不能被 30min 的普通限流提示帽截断（否则锁一到期就立刻再撞
  // 429，每 30 分钟一次的死循环）。UTC 裸写按 +00:00、UTC-5 按 -05:00。
  // 必须排在 delay 之后：带 quotaResetDelay 的 payload 仍以它为准。
  const clockMs = extractResetDelayMs(s, { now: options.now ?? Date.now() });
  if (clockMs !== null) return clockMs;
  return null;
}

/**
 * Cooldown for a `backoff: true` rule — exponential, but never shorter than an
 * explicit wait the upstream just told us about.
 * @param {string} errorText - message to scan for an explicit hint
 * @param {number} backoffLevel - current backoff level
 * @returns {number} cooldown ms (capped by MAX_RATE_LIMIT_COOLDOWN_MS)
 */
function backoffCooldown(errorText, backoffLevel) {
  // An explicit Google quota window (429 RESOURCE_EXHAUSTED with
  // quotaResetDelay/quotaResetTimeStamp) is the upstream's authoritative reset
  // clock — hours by design. Honor it beyond the generic 30min hint cap
  // (bounded by MAX_QUOTA_COOLDOWN_MS), else the backoff keeps burning requests
  // against an account that cannot recover for hours — and the client-facing
  // "reset after" shows a meaningless 1m instead of the real window.
  const quotaMs = extractQuotaResetMs(errorText);
  if (quotaMs !== null) return Math.min(quotaMs, MAX_QUOTA_COOLDOWN_MS);
  const newLevel = Math.min(backoffLevel + 1, BACKOFF_CONFIG.maxLevel);
  const backoffMs = getQuotaCooldown(newLevel);
  const hintSec = extractRetrySeconds(errorText);
  if (hintSec === null) return backoffMs;
  // max(): upstream hint wins when it is longer (it is authoritative), backoff
  // wins when it already escalated past it — either way we never retry too soon.
  return Math.min(Math.max(backoffMs, hintSec * 1000), MAX_RATE_LIMIT_COOLDOWN_MS);
}

/**
 * Whether an upstream error is an account-level business risk-control block
 * (not an auth expiry): the access token is fine, refreshing it is pointless
 * and the request should go straight to fallback/next account.
 *
 * Currently CodeBuddy 11140 (HTTP 403 `{"code":11140,"msg":"request illegal"}`):
 * the upstream flags one account across every model and request shape while
 * sibling accounts keep answering 200. A 401 is never treated as a business
 * block even if the body mentions the code — a genuine token expiry must still
 * get its refresh retry.
 *
 * @param {number} status - HTTP status code from upstream
 * @param {string} errorText - Error message text
 * @returns {boolean}
 */
export function isAccountRiskControlError(status, errorText) {
  if (status !== 403) return false;
  const s = typeof errorText === "string" ? errorText : errorText ? JSON.stringify(errorText) : "";
  return s.includes(CODEBUDDY_ACCOUNT_BLOCK_CODE);
}

/**
 * Whether an upstream error is the CodeBuddy 11128 channel-level security
 * policy rejection ("Illegal API invocation from an unapproved channel", or the
 * intl conversation-header gate wording). 11128 is an HTTP 400 business code;
 * 403 [11140] shares the "request illegal" wording and is NOT 11128.
 *
 * Used only by the opt-in DEBUG_CB_REQUEST_SHAPE diagnostic, never for
 * classification (ERROR_RULES remains the single source of truth).
 *
 * @param {number} status - HTTP status code from upstream
 * @param {string} errorText - Error message text
 * @returns {boolean}
 */
export function isCodeBuddy11128(status, errorText) {
  if (status !== 400) return false;
  const s = typeof errorText === "string" ? errorText : errorText ? JSON.stringify(errorText) : "";
  const lower = s.toLowerCase();
  if (!lower.includes("11128") && !lower.includes("unapproved channel") && !lower.includes("illegal api invocation")) {
    return false;
  }
  return !lower.includes("11140");
}

/**
 * Check if error should trigger account fallback (switch to next account)
 * Config-driven: matches ERROR_RULES top-to-bottom (text rules first, then status)
 * @param {number} status - HTTP status code
 * @param {string} errorText - Error message text
 * @param {number} backoffLevel - Current backoff level for exponential backoff
 * @param {string|null} provider - 已解析的 provider id；仅用于命中带
 *   `rule.provider` 限定的规则（缺省时这些规则一律跳过，不全局生效）
 * @returns {{ shouldFallback: boolean, cooldownMs: number, newBackoffLevel?: number, channelScope?: boolean, switchMember?: boolean }}
 *   `switchMember: true` means the failure is "this member cannot hold the request"
 *   (413, or an overflow-worded 4xx — see CONTEXT_OVERFLOW_RE): the account stays
 *   healthy (`shouldFallback` keeps its account-layer meaning, cooldown stays 0),
 *   but the COMBO loop may move on to the next member instead of ending the round.
 *   `channelScope: true` means the error describes the CHANNEL, not this account —
 *   the caller must NOT walk to sibling accounts (that burst is itself what the
 *   upstream policy reacts to); it should cool the whole provider down instead.
 *   `accountScope: true` means the failure blocks every model on the account.
 *   `riskControl: true` means an account risk-control lock: the account is parked
 *   for a long cooldown and the background probe owns the single recovery test.
 */
export function checkFallbackError(status, errorText, backoffLevel = 0, provider = null) {
  const lowerError = errorText
    ? (typeof errorText === "string" ? errorText : JSON.stringify(errorText)).toLowerCase()
    : "";

  for (const rule of ERROR_RULES) {
    if (rule.provider && rule.provider !== provider) continue;
    // Text-based rule: match substring in error message
    if (rule.text && lowerError && lowerError.includes(rule.text)) {
      if (rule.excludeText && lowerError.includes(rule.excludeText)) continue;
      const flags = { channelScope: !!rule.channelScope, accountScope: !!rule.accountScope, riskControl: !!rule.riskControl };
      const accountAction = flags.channelScope ? "channelBlock" : "cooldown";
      const comboAction = flags.channelScope ? "channelBlock" : "retry";
      if (rule.backoff) {
        const newLevel = Math.min(backoffLevel + 1, BACKOFF_CONFIG.maxLevel);
        return { shouldFallback: true, cooldownMs: backoffCooldown(lowerError, backoffLevel), newBackoffLevel: newLevel, ...flags, accountAction, comboAction };
      }
      return { shouldFallback: true, cooldownMs: rule.cooldownMs, ...flags, accountAction, comboAction };
    }

    // Status-based rule: match HTTP status code
    if (rule.status && rule.status === status) {
      const flags = { channelScope: !!rule.channelScope, accountScope: !!rule.accountScope, riskControl: !!rule.riskControl };
      const accountAction = flags.channelScope ? "channelBlock" : "cooldown";
      const comboAction = flags.channelScope ? "channelBlock" : "retry";
      if (rule.backoff) {
        const newLevel = Math.min(backoffLevel + 1, BACKOFF_CONFIG.maxLevel);
        // Respect an explicit "请约 N 秒后重试" in the body — plain exponential
        // backoff starting at 2s re-hits an upstream that asked for 23s.
        return { shouldFallback: true, cooldownMs: backoffCooldown(lowerError, backoffLevel), newBackoffLevel: newLevel, ...flags, accountAction, comboAction };
      }
      return { shouldFallback: true, cooldownMs: rule.cooldownMs, ...flags, accountAction, comboAction };
    }
  }

  // Volume / context overflow (issue #187) & member-incompatible 4xx
  // (406/413/415/422 or explicit model_not_supported / unsupported-modality
  // wording): this member of a combo cannot serve the request, while sibling
  // members can. Same request-scoped account semantics (no cooldown, healthy
  // credential stays in rotation), plus a switchMember hint for the combo loop.
  // Text rules above still win before this branch.
  if (status >= 400 && status < 500 && !ACCOUNT_SCOPED_4XX.has(status) &&
      (MEMBER_INCOMPATIBLE_4XX.has(status) || CONTEXT_OVERFLOW_RE.test(lowerError) || MEMBER_INCOMPATIBLE_RE.test(lowerError))) {
    return { shouldFallback: false, cooldownMs: 0, channelScope: false, switchMember: true, accountAction: "none", comboAction: "switchMember" };
  }

  // Request-scoped client errors that matched no rule above: a 400 caused by the
  // request itself (malformed body, unsupported parameter) says nothing about
  // the credential, so cooling the account down only removes a healthy
  // connection from rotation. Hand the upstream error back for this request.
  if (status >= 400 && status < 500 && !ACCOUNT_SCOPED_4XX.has(status)) {
    return { shouldFallback: false, cooldownMs: 0, channelScope: false, accountAction: "none", comboAction: "abort" };
  }

  // Default: transient cooldown for any unmatched error
  return { shouldFallback: true, cooldownMs: TRANSIENT_COOLDOWN_MS, channelScope: false, accountAction: "cooldown", comboAction: "retry" };
}

/**
 * Check if account is currently unavailable (cooldown not expired)
 */
export function isAccountUnavailable(unavailableUntil) {
  if (!unavailableUntil) return false;
  return new Date(unavailableUntil).getTime() > Date.now();
}

/**
 * Calculate unavailable until timestamp
 */
export function getUnavailableUntil(cooldownMs) {
  return new Date(Date.now() + cooldownMs).toISOString();
}

/**
 * Get the earliest rateLimitedUntil from a list of accounts
 * @param {Array} accounts - Array of account objects with rateLimitedUntil
 * @returns {string|null} Earliest rateLimitedUntil ISO string, or null
 */
export function getEarliestRateLimitedUntil(accounts) {
  let earliest = null;
  const now = Date.now();
  for (const acc of accounts) {
    if (!acc.rateLimitedUntil) continue;
    const until = new Date(acc.rateLimitedUntil).getTime();
    if (until <= now) continue;
    if (!earliest || until < earliest) earliest = until;
  }
  if (!earliest) return null;
  return new Date(earliest).toISOString();
}

/**
 * Format rateLimitedUntil to human-readable "reset after Xm Ys"
 * @param {string} rateLimitedUntil - ISO timestamp
 * @returns {string} e.g. "reset after 2m 30s"
 */
export function formatRetryAfter(rateLimitedUntil) {
  if (!rateLimitedUntil) return "";
  const diffMs = new Date(rateLimitedUntil).getTime() - Date.now();
  if (diffMs <= 0) return "reset after 0s";
  const totalSec = Math.ceil(diffMs / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const parts = [];
  if (h > 0) parts.push(`${h}h`);
  if (m > 0) parts.push(`${m}m`);
  if (s > 0 || parts.length === 0) parts.push(`${s}s`);
  return `reset after ${parts.join(" ")}`;
}

/** Prefix for model lock flat fields on connection record */
export const MODEL_LOCK_PREFIX = "modelLock_";

/** Special key used when no model is known (account-level lock) */
export const MODEL_LOCK_ALL = `${MODEL_LOCK_PREFIX}__all`;

/** Build the flat field key for a model lock */
export function getModelLockKey(model) {
  return model ? `${MODEL_LOCK_PREFIX}${model}` : MODEL_LOCK_ALL;
}

/**
 * The requested model is available only after BOTH its own lock and the
 * account-wide lock expire. Stale model fields are cleaned lazily and must
 * never hide a live account lock (for example GitHub's monthly quota lock
 * written for another model earlier in the day).
 */
export function getModelLockUntil(connection, model) {
  const now = Date.now();
  let until = 0;
  for (const key of [getModelLockKey(model), MODEL_LOCK_ALL]) {
    const expiry = connection?.[key];
    if (!expiry) continue;
    const time = new Date(expiry).getTime();
    if (Number.isFinite(time) && time > now) until = Math.max(until, time);
  }
  return until ? new Date(until).toISOString() : null;
}

/**
 * Check if a model lock on a connection is still active — either the model's
 * own field or the account-wide one.
 */
export function isModelLockActive(connection, model) {
  return getModelLockUntil(connection, model) !== null;
}

/**
 * Get earliest active model lock expiry across all modelLock_* fields.
 * Used for UI cooldown display.
 */
export function getEarliestModelLockUntil(connection) {
  if (!connection) return null;
  let earliest = null;
  const now = Date.now();
  for (const [key, val] of Object.entries(connection)) {
    if (!key.startsWith(MODEL_LOCK_PREFIX) || !val) continue;
    const t = new Date(val).getTime();
    if (t <= now) continue;
    if (!earliest || t < earliest) earliest = t;
  }
  return earliest ? new Date(earliest).toISOString() : null;
}

/**
 * Build update object to set a model lock on a connection.
 */
export function buildModelLockUpdate(model, cooldownMs) {
  const key = getModelLockKey(model);
  return { [key]: new Date(Date.now() + cooldownMs).toISOString() };
}

/**
 * Build update object to clear all model locks on a connection.
 */
export function buildClearModelLocksUpdate(connection) {
  const cleared = {};
  for (const key of Object.keys(connection)) {
    if (key.startsWith(MODEL_LOCK_PREFIX)) cleared[key] = null;
  }
  return cleared;
}

// ─── Risk-control recovery metadata ──────────────────────────────────────────
// Stored on the connection alongside the account-wide lock so the background
// recovery probe can tell when its next single check is due and keep diagnostics.
export const RISK_CONTROL_NEXT_PROBE_FIELD = "riskControlNextProbeAt";
export const RISK_CONTROL_FLAGGED_AT_FIELD = "riskControlFlaggedAt";
export const RISK_CONTROL_LAST_PROBE_AT_FIELD = "riskControlLastProbeAt";
export const RISK_CONTROL_LAST_PROBE_ERROR_FIELD = "riskControlLastProbeError";

export const RISK_CONTROL_CLEAR_FIELDS = {
  [RISK_CONTROL_NEXT_PROBE_FIELD]: null,
  [RISK_CONTROL_FLAGGED_AT_FIELD]: null,
  [RISK_CONTROL_LAST_PROBE_AT_FIELD]: null,
  [RISK_CONTROL_LAST_PROBE_ERROR_FIELD]: null,
};

/** Whether a connection is parked by the risk-control recovery scheduler. */
export function isRiskControlLocked(connection) {
  if (!connection) return false;
  return Boolean(
    connection[RISK_CONTROL_NEXT_PROBE_FIELD]
    || connection[RISK_CONTROL_FLAGGED_AT_FIELD]
  );
}

// ─── Needs re-auth (dead refresh token) ───────────────────────────────────────
//
// An unrecoverable refresh failure (invalid_grant / refresh_token_reused) is not
// a rate limit: the token family is revoked upstream and only a re-authorization
// fixes it. Two independent things are written, on purpose:
//
//   testStatus = "needs-reauth"   the STICKY mark the dashboard shows. Survives
//                                 successful requests (a live access token does
//                                 not revive a dead refresh token) and is cleared
//                                 only by a successful refresh, a re-auth, or a
//                                 credential test — i.e. anything that proves the
//                                 credentials work again.
//   needsReauthUntil              the COOLDOWN stamp. Selection skips the account
//                                 only while this is in the future AND the mark is
//                                 live, so a dead account is probed once per window
//                                 instead of every 2 minutes forever, while a
//                                 re-auth (which flips testStatus) takes effect
//                                 immediately instead of waiting out the timer.
//
// Deliberately NOT a modelLock_*: those mean "upstream is rate-limiting this
// account", get cleared on success, and would block freshly re-authorized
// credentials until the timer ran out.

/** testStatus value meaning "refresh token is dead, human must re-authorize" */
export const NEEDS_REAUTH_STATUS = "needs-reauth";

/** How long a needs-reauth account stays out of rotation before one retry probe. */
export const NEEDS_REAUTH_COOLDOWN_MS = 24 * 60 * 60 * 1000;

/**
 * Whether a connection is currently cooling down for re-authorization —
 * the selection-side filter. A live mark with a lapsed timer is NOT cooling:
 * that is the once-per-window retry probe.
 */
export function isNeedsReauthCooling(connection, nowMs = Date.now()) {
  if (!connection || connection.testStatus !== NEEDS_REAUTH_STATUS) return false;
  const until = Date.parse(connection.needsReauthUntil || "");
  return Number.isFinite(until) && until > nowMs;
}

/**
 * Build the update object that marks a connection as needing re-authorization.
 * Callers add lastError / errorCode / lastErrorAt to explain WHY.
 */
export function buildNeedsReauthUpdate(cooldownMs = NEEDS_REAUTH_COOLDOWN_MS) {
  return {
    testStatus: NEEDS_REAUTH_STATUS,
    needsReauthUntil: new Date(Date.now() + cooldownMs).toISOString(),
  };
}

/**
 * Channel-scope block: a provider-wide pause kept in `settings.channelBlocks`
 * rather than on any single connection, because the failure is a property of
 * the channel (egress fingerprint / request shape), not of one account.
 *
 * Shape: { until: ISO string, lastAt: ISO string, strikes: number }
 */

/**
 * Decide the next channel-block state for a provider that just answered with a
 * channel-scope error. Repeat offences inside CHANNEL_BLOCK_ESCALATE_WINDOW_MS
 * escalate to the long duration; otherwise the short one applies.
 * @param {object|null} prev - previous stored state (or null)
 * @param {number} nowMs - current epoch ms (injectable for tests)
 * @param {{short?: number, long?: number}} [durations] - per-class override of
 *   CHANNEL_BLOCK_MS (e.g. the #147 Google pseudo-429 family pauses longer than
 *   a request-shape blip); missing keys fall back to the defaults.
 * @returns {{ until: string, lastAt: string, strikes: number, durationMs: number, escalated: boolean }}
 */
export function buildChannelBlock(prev, nowMs = Date.now(), durations = null) {
  const prevLast = prev?.lastAt ? new Date(prev.lastAt).getTime() : 0;
  const withinWindow = prevLast > 0 && nowMs - prevLast <= CHANNEL_BLOCK_ESCALATE_WINDOW_MS;
  const escalated = withinWindow;
  const durationMs = escalated
    ? (durations?.long ?? CHANNEL_BLOCK_MS.long)
    : (durations?.short ?? CHANNEL_BLOCK_MS.short);
  return {
    until: new Date(nowMs + durationMs).toISOString(),
    lastAt: new Date(nowMs).toISOString(),
    strikes: (prev?.strikes || 0) + 1,
    durationMs,
    escalated,
  };
}

/**
 * Remaining ms of an active channel block (0 when none / expired).
 */
export function channelBlockRemainingMs(block, nowMs = Date.now()) {
  if (!block?.until) return 0;
  const until = new Date(block.until).getTime();
  if (!Number.isFinite(until)) return 0;
  return Math.max(0, until - nowMs);
}

/**
 * Friendly hint appended to channel-block responses. Clients (e.g. ZCode) wrap
 * our400 into a bare "Bad Request", and the raw upstream JSON alone does not
 * tell the user what to DO — so both the first-hit response and the
 * window-blocked response carry this explanation. Bilingual because the
 * upstream displayMsg already ships zh translations and our users read both.
 */
export const CHANNEL_SCOPE_HINT =
  "提示：当前请求触发上游渠道级安全风控（非账号问题）。" +
  "出路：1. 开启新对话重试（推荐）；2. 输入 /compact 压缩会话后重试；3. 稍等窗口结束后自动恢复。" +
  "（注意：切到其它渠道前请确认该渠道也有同名模型，否则会报 11102 模型不存在。）";

/** Append CHANNEL_SCOPE_HINT to a channel-block error message. */
export function withChannelScopeHint(message) {
  return `${message}\n\n${CHANNEL_SCOPE_HINT}`;
}

// ─── friendly 429 (rate-limit) translation ──────────────────────────────────
// Upstreams answer 429 with a raw JSON blob (xiaomi-mimo:
// {"error":{"code":"429","message":"Too Many Requests","param":"Request rate
// limited"}}) and10Router passes it through verbatim, so Claude-protocol
// clients render a wall of escaped JSON instead of a sentence.
//
// NOTE: the cooldown itself is NOT new — ERROR_RULES already carries
// { status: 429, backoff: true } (exponential backoff; NAS logs show 32s →
// 64s and the per-model lock). This helper only translates the TEXT and leaves
// the timing to the retry info the callers already append.
// `_` matters: xiaomi-mimo's TPM shape ships `type:"rate_limit_error"` /
// `code:"rate_limited"` (underscores, never a bare space) and carries no
// `"429"` — only the `[429]:` prefix formatProviderError adds. See both shapes
// in tests/unit/rate-limit-hint.test.js.
const RATE_LIMIT_RE = /too many requests|rate[_\s-]*limit|频率限制|quota.*exceeded|"429"|\[\s*429\s*\]/i;

// Where a 429 means "free/trial tier throttling" instead of an account fault.
// Worth spelling out: users blame the account (or the gateway) when the
// request budget is simply exhausted for this minute. Two shapes are seen on
// xiaomi-mimo: "Too Many Requests / Request rate limited" (per-request) and
// "用户 每人 触发 TPM 限流（上限 5000000）" (tokens-per-minute).
const RATE_LIMIT_PROVIDER_NOTE = {
  "xiaomi-mimo": "小米 MiMo 为体验/免费通道，每分钟请求数与 Token 数（TPM）均有硬限制，超出即拒绝。",
};

// Shapes seen in the wild (all mean "this account cannot pay for the request",
// never a network/service fault, so the caller must not retry-and-wait):
//   - 通用:      insufficient balance / 余额不足 / 欠费
//   - TokenRouter 空余额: "User's credit limit is insufficient, remaining credit
//     limit: $0.000000" + code insufficient_user_quota
//   - TokenRouter 礼包不可用: "This model cannot use part of your gift balance,
//     remaining eligible quota: $0.000000, required pre-deduction amount: $0.000002"
//   - 其它 reseller: "You exceeded your current quota" / "quota exceeded"
// 前两条实测都不含 "insufficient balance" 字面，旧正则一个都不命中，用户因此只
// 看到一段带 request id 的英文 JSON，不知道该去充值。
export const INSUFFICIENT_BALANCE_RE =
  /insufficient[_\s-]*balance|insufficient[_\s-]*user[_\s-]*quota|credit[_\s-]*limit\s+is\s+insufficient|gift\s+balance|remaining\s+(credit|eligible)\s+(limit|quota)|you\s+exceeded\s+your\s+current\s+quota|余额不足|额度不足|欠费/i;

export function isInsufficientBalanceText(message) {
  return INSUFFICIENT_BALANCE_RE.test(String(message || ""));
}

export function withInsufficientBalanceHint(message, provider) {
  if (!isInsufficientBalanceText(message)) return message;
  // 渠道专属出路：同一句"余额不足"在不同上游要做的事完全不同，笼统的
  // "请充值" 会让用户找错地方。未列出的 provider 走通用文案。
  const providerNote = INSUFFICIENT_BALANCE_PROVIDER_NOTE[provider] || "";
  return (
    `${message}\n\n` +
    `提示：账号额度或余额不足（insufficient balance），非网络或服务故障，重试不会恢复。`
    + `请充值、重新领取活动额度或切换至其他可用渠道/账号。`
    + providerNote
  );
}

/**
 * 各上游「余额不足」的专属说明。
 *
 * TokenRouter 有两种不同措辞，实测都归到同一根因：
 *   · `:free` 变体 → "User's credit limit is insufficient"（信用额度，不是礼包）
 *   · 普通 id     → "This model cannot use part of your gift balance"（礼包余额不可用）
 * 用户看到的是英文 JSON + request id，不会知道该去控制台充值，也不知道
 * `:free` 档同样吃额度（不是永久免费）。
 */
export const INSUFFICIENT_BALANCE_PROVIDER_NOTE = {
  tokenrouter:
    "\n· TokenRouter：模型卡显示的 *免费档（:free）* 仍需账号有可用额度，" +
    "余额耗尽后会以 403 insufficient_user_quota 拒绝；请到 https://www.tokenrouter.com/console 充值后重试，" +
    "或先切换到其他渠道。",
};

/** True when the message describes an upstream rate limit (429). */
export function isRateLimitText(message) {
  return RATE_LIMIT_RE.test(String(message || ""));
}

/**
 * Append a friendly rate-limit explanation to a message that IS a rate limit.
 * Non-rate-limit messages pass through untouched, so callers can apply it
 * unconditionally. The wording stays shape-agnostic — the upstream body we
 * append to already carries its own specifics (per-request vs TPM, wait time).
 * @param {string} message - upstream/client-facing message
 * @param {string} [provider] - adds a channel-specific note when known
 */
export function withRateLimitHint(message, provider) {
  if (!isRateLimitText(message)) return message;
  // Quota-window exhaustion (Google RESOURCE_EXHAUSTED / "Individual quota
  // reached") is a different beast from per-minute throttling: the account's
  // whole window is spent and the payload carries the exact reset clock. Say
  // so instead of the generic "稍候重试" — the user is otherwise told to retry
  // in vain for hours.
  const quotaMs = extractQuotaResetMs(message);
  if (quotaMs !== null || /Individual quota reached|QUOTA_EXHAUSTED|RESOURCE_EXHAUSTED/i.test(message)) {
    let resetAt = "";
    if (quotaMs !== null) {
      try {
        resetAt = new Date(Date.now() + quotaMs).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
      } catch { resetAt = ""; }
    }
    return (
      `${message}\n\n` +
      `提示：该账号的本阶段额度已用尽（非故障、非账号异常），系统已按上游重置时间自动冷却` +
      `${resetAt ? `，约 ${resetAt} 自动恢复` : ""}；期间请切换其他模型或渠道。`
    );
  }
  const note = RATE_LIMIT_PROVIDER_NOTE[provider] ? ` ${RATE_LIMIT_PROVIDER_NOTE[provider]}` : "";
  return (
    `${message}\n\n` +
    `提示：上游触发了限流（HTTP 429），非账号异常，已按上游提示自动冷却并稍后自动恢复；` +
    `期间可切换其他模型或渠道，或稍候重试。${note}`
  );
}

// ─── StepFun CN 实名（real-name）闸门 ──────────────────────────────────────
// 正则与文案的真相源在 config/errorConfig.js（ERROR_RULES 的 403 重分类与客户端
// 提示共用同一份），这里只做「给消息补出路说明」这一件事。

/** True when the message is an upstream real-name (实名) gate rejection. */
export function isRealnameGateText(message) {
  return REALNAME_GATE_RE.test(String(message || ""));
}

/**
 * Append an actionable real-name explanation to a message that IS a real-name
 * gate rejection. Non-matching messages pass through untouched, so callers can
 * apply it unconditionally — same contract as withRateLimitHint.
 * @param {string} message - upstream/client-facing message
 * @param {string} [provider] - adds a channel-specific note when known
 */
export function withRealnameHint(message, provider) {
  if (!isRealnameGateText(message)) return message;
  const note = REALNAME_HINT[provider] || REALNAME_HINT_GENERIC;
  return `${message}\n\n提示：${note}`;
}

/**
 * An "only programming clients" access-policy 403 (issue #180) is a configuration
 * state, not a quota or a fault: the raw message names no action the user can
 * take, and 403's quota-ish framing sends them topping up or waiting out a
 * countdown that never helps. Appending the go-and-do-this hint (configure
 * customHeaders with a CLI identity) covers every core at once — they all build
 * their client-facing string through formatProviderError. Non-matching messages
 * pass through byte-for-byte.
 */
export function withAccessPolicyHint(message) {
  if (!ACCESS_POLICY_403_RE.test(message)) return message;
  return `${message}\n\n提示：${ACCESS_POLICY_403_HINT}`;
}

// ─── CodeBuddy 11140 账号级风控提示 ─────────────────────────────────────────
// 403 [11140] request illegal 是上游按**账号**标记的整渠道拦截：该账号任意
// 模型/请求形态持续 403，sibling 账号照常 200。它既不是额度问题（不要充值），
// 也不是 token 过期（不要重登），且只有被标记的那一个号需要停用。文案只对
// 带 11140 码的 403 追加；其它消息逐字节透传。
export const ACCOUNT_BLOCK_11140_HINT =
  "该账号已被上游风控标记（403 [11140] request illegal）：此账号在当前渠道的调用会被持续拒绝，与请求形态、模型、token 有效性无关，也不是额度不足。" +
  "10Router 已只冷却该账号并自动换用同渠道其它健康账号；建议在后台停用或移除这个连接，其余账号不受影响。";

export function withAccountBlockHint(message, statusCode) {
  const s = typeof message === "string" ? message : "";
  if (!s.includes(CODEBUDDY_ACCOUNT_BLOCK_CODE)) return message;
  // Only a real 403 is a risk-control block; a 401 whose body happens to
  // mention the code is still an auth failure.
  if (statusCode !== undefined && statusCode !== 403) return message;
  return `${message}\n\n提示：${ACCOUNT_BLOCK_11140_HINT}`;
}

// ─── Google 免费层 0 配额模型 ──────────────────────────────────────────────
// upstream 429 body 带逐项配额明细（"* Quota exceeded for metric: ...
// generate_content_free_tier_requests, limit: 0, model: gemini-4-argon"）。
// limit 恒为 0 = 免费层不开放该模型，等重置也不会好；与「暂时超限」是两种
// 世界，提示要给出路（绑付费计费）而不是「稍候重试」。真相源在 ERROR_RULES
// 的 "limit: 0" 条目（cooldown 0 立即穿透，不锁账号）。

/** True when the message is a Google free-tier zero-quota rejection. */
export function isZeroQuotaText(message) {
  return /limit:\s*0\b/i.test(String(message || "")) && /free.?tier|quota/i.test(String(message || ""));
}

/**
 * Append a paid-billing pathway note to a message that IS a zero-quota
 * rejection. Non-matching messages pass through untouched — apply
 * unconditionally alongside withRateLimitHint.
 * @param {string} message - upstream/client-facing message
 */
export function withZeroQuotaHint(message) {
  if (!isZeroQuotaText(message)) return message;
  return (
    `${message}\n\n` +
    `提示：该模型的免费层配额为 0（limit: 0）——不是暂时超限，等多久都不会恢复；` +
    `出路是在 AI Studio 绑定付费计费（Billing）后调用，或改用免费层开放的模型。`
  );
}

/**
 * Filter available accounts (not in cooldown)
 */
export function filterAvailableAccounts(accounts, excludeId = null) {
  const now = Date.now();
  return accounts.filter(acc => {
    if (excludeId && acc.id === excludeId) return false;
    if (acc.rateLimitedUntil) {
      const until = new Date(acc.rateLimitedUntil).getTime();
      if (until > now) return false;
    }
    return true;
  });
}

/**
 * Reset account state when request succeeds
 * Clears cooldown and resets backoff level to 0
 * @param {object} account - Account object
 * @returns {object} Updated account with reset state
 */
export function resetAccountState(account) {
  if (!account) return account;
  return {
    ...account,
    rateLimitedUntil: null,
    backoffLevel: 0,
    lastError: null,
    status: "active"
  };
}

/**
 * Apply error state to account
 * @param {object} account - Account object
 * @param {number} status - HTTP status code
 * @param {string} errorText - Error message
 * @returns {object} Updated account with error state
 */
export function applyErrorState(account, status, errorText) {
  if (!account) return account;

  const backoffLevel = account.backoffLevel || 0;
  const { cooldownMs, newBackoffLevel } = checkFallbackError(status, errorText, backoffLevel);

  return {
    ...account,
    rateLimitedUntil: cooldownMs > 0 ? getUnavailableUntil(cooldownMs) : null,
    backoffLevel: newBackoffLevel ?? backoffLevel,
    lastError: { status, message: errorText, timestamp: new Date().toISOString() },
    status: "error"
  };
}
