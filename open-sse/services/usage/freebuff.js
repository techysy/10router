/**
 * Freebuff usage — the session endpoint carries the account's allowance on
 * every state (read-only GET, no session is started):
 *   GET https://www.codebuff.com/api/v1/freebuff/session
 *     Authorization: Bearer <authToken>
 *   → { status: "none"|"active"|"ended"|"country_blocked"|"banned", accessTier,
 *       freebucks?: { balance, quotaExempt?, daily: {limit, spent, remaining, resetAt},
 *                     wallet: {balance} },
 *       rateLimitsByModel?: { [model]: {limit, recentCount, resetAt, pool?, poolLabel?} },
 *       // active only:
 *       model, expiresAt, remainingMs }
 * (common/src/types/freebuff-session.ts, CodebuffAI/freebuff 2026-12-01.)
 * Freebucks are the meter every account is on since 2026-09; older servers
 * only send the per-model session pools, shown as a fallback.
 */
import { proxyAwareFetch } from "../../utils/proxyFetch.js";
import { FREEBUFF_CONFIG } from "../../config/freebuff.js";

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
const iso = (v) => {
  const t = Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};

export function parseFreebuffUsage(body) {
  if (!body || typeof body !== "object") {
    return { message: "Freebuff connected. Usage response was not JSON." };
  }
  if (body.status === "banned") return { message: "Freebuff account is banned." };
  if (body.status === "country_blocked") {
    return { message: `Freebuff free mode is not available from this network/region (${body.countryCode || "unknown"}).` };
  }

  const quotas = {};
  const fb = body.freebucks && typeof body.freebucks === "object" ? body.freebucks : null;
  const daily = fb?.daily && typeof fb.daily === "object" ? fb.daily : null;
  const limit = num(daily?.limit);
  let exhausted = false;

  if (limit !== null && limit > 0) {
    const remaining = Math.max(0, num(daily.remaining) ?? limit - (num(daily.spent) || 0));
    quotas["Daily Freebucks"] = {
      total: limit,
      used: Math.max(0, limit - remaining),
      remaining,
      remainingPercentage: Math.round((remaining / limit) * 100),
      unit: "Freebucks",
      resetAt: iso(daily.resetAt),
      unlimited: false,
    };
    const wallet = num(fb.wallet?.balance) || 0;
    exhausted = remaining <= 0 && wallet <= 0 && !fb.quotaExempt;
  } else if (body.rateLimitsByModel && typeof body.rateLimitsByModel === "object") {
    // Pre-Freebucks servers: one row per pool (rows in a pool share counts).
    const pools = new Map();
    for (const [model, r] of Object.entries(body.rateLimitsByModel)) {
      if (!r || typeof r !== "object" || !(num(r.limit) > 0)) continue;
      const key = r.pool || r.poolLabel || model;
      if (!pools.has(key)) pools.set(key, { label: r.poolLabel || model, r });
    }
    for (const { label, r } of pools.values()) {
      const total = num(r.limit);
      const used = Math.min(total, Math.max(0, num(r.recentCount) || 0));
      quotas[`Sessions · ${label}`] = {
        total,
        used,
        remaining: total - used,
        remainingPercentage: Math.round(((total - used) / total) * 100),
        unit: "sessions",
        resetAt: iso(r.resetAt),
        unlimited: false,
      };
    }
  }

  const wallet = num(fb?.wallet?.balance);
  if (wallet !== null && wallet > 0) {
    quotas.Wallet = {
      total: wallet,
      used: 0,
      remaining: wallet,
      unit: "Freebucks",
      resetAt: null,
      unlimited: false,
      isCreditBalance: true,
      displayRemaining: true,
    };
  }

  if (body.status === "active" && num(body.remainingMs) !== null) {
    const leftMin = Math.max(0, Math.round(num(body.remainingMs) / 60000));
    quotas[`Session · ${body.model || "active"}`] = {
      total: 60,
      used: Math.max(0, 60 - leftMin),
      remaining: Math.min(60, leftMin),
      remainingPercentage: Math.round((Math.min(60, leftMin) / 60) * 100),
      unit: "min",
      resetAt: iso(body.expiresAt),
      unlimited: false,
    };
  }

  return {
    plan: body.accessTier ? `Free (${body.accessTier})` : "Free",
    quotas,
    isQuotaExceeded: exhausted,
    ...(Object.keys(quotas).length === 0
      ? { message: "Freebuff connected. The account reports no allowance details yet." }
      : {}),
  };
}

export async function getFreebuffUsage(accessToken, proxyOptions = null) {
  if (!accessToken) {
    return { message: "Freebuff usage unavailable: no access token" };
  }
  try {
    const response = await proxyAwareFetch(
      FREEBUFF_CONFIG.sessionUrl,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: "application/json",
          "User-Agent": FREEBUFF_CONFIG.controlUserAgent,
        },
      },
      proxyOptions,
    );
    if (response.status === 401) {
      return { message: "Freebuff token invalid or revoked (unauthorized). Sign in to the connection again." };
    }
    if (response.status === 404) {
      return { message: "Freebuff connected. Free mode is not available for this account (404)." };
    }
    const body = await response.json().catch(() => null);
    if (!response.ok && body?.status !== "banned" && body?.status !== "country_blocked") {
      return { message: `Freebuff connected. Usage fetch returned ${response.status}.` };
    }
    return parseFreebuffUsage(body);
  } catch (error) {
    return { message: `Freebuff connected. Unable to fetch usage: ${error.message}` };
  }
}
