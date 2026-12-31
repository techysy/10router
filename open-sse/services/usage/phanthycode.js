/**
 * PhanthyCode usage — plan from GET /api/oauth/usage/summary
 * ({ plan: { name, expires_at } }), points wallet from
 * GET /api/oauth/rewards ({ wallet: { availablePoints, totalPoints,
 * nextExpiry, ... } }). The plan burns one monthly points pool, so the
 * quota map carries a single 积分 entry.
 *
 * When full credentials (access token + device keys in
 * providerSpecificData) are passed as the third argument, the daily-login
 * claim is triggered best-effort first so the wallet read reflects it;
 * claim failures never affect the usage result. A 401 surfaces as an
 * "expired" message so the usage route refreshes and retries once.
 */

import { PHANTHYCODE_CONFIG } from "../../config/phanthycode.js";
import { claimPhanthyDailyLogin, phanthyDataRequest, phanthyDeviceData } from "../../shared/phanthycode/auth.js";

const num = (value) => {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

function toIso(value) {
  if (typeof value !== "string" || !value) return null;
  const hasZone = /([zZ]|[+-]\d{2}:?\d{2})$/.test(value);
  // Zone-less timestamps are China wall time (activity days roll at UTC+8).
  const ms = Date.parse(hasZone ? value : `${value}+08:00`);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

export async function getPhanthyCodeUsage(accessToken, proxyOptions = null, credentials = null, onDailyLogin) {
  const token = accessToken || credentials?.accessToken || credentials?.apiKey || "";
  if (!token) return { message: "PhanthyCode usage unavailable: no access token" };
  const fetchImpl = proxyOptions?.fetchImpl || credentials?.fetchImpl;
  const creds = credentials && typeof credentials === "object"
    ? { ...credentials, accessToken: token }
    : { accessToken: token };

  const psd = phanthyDeviceData(credentials);
  if (psd?.phanthyInstallationId && psd?.phanthyIdentitySecret) {
    try {
      const result = await claimPhanthyDailyLogin(creds, { fetchImpl, proxyOptions });
      await onDailyLogin?.(result);
    } catch {
      // Best-effort: a failed claim must not hide the usage numbers.
    }
  }

  let summary;
  let rewards;
  try {
    [summary, rewards] = await Promise.all([
      phanthyDataRequest(creds, { path: PHANTHYCODE_CONFIG.usageSummaryPath, fetchImpl, proxyOptions }),
      phanthyDataRequest(creds, { path: `${PHANTHYCODE_CONFIG.rewardsPath}?type=daily_login`, fetchImpl, proxyOptions }),
    ]);
  } catch (error) {
    return { message: `PhanthyCode connected. Unable to fetch usage: ${error?.message || "network error"}` };
  }

  const wallet = rewards.status === 200 && rewards.body?.wallet && typeof rewards.body.wallet === "object"
    ? rewards.body.wallet
    : null;
  if (!wallet && (summary.status === 401 || rewards.status === 401)) {
    return { message: "PhanthyCode sign-in expired (401 unauthorized). Re-authorize the connection if refresh fails." };
  }

  const planName = summary.status === 200 ? String(summary.body?.plan?.name ?? "").trim() : "";
  const planExpiresAt = summary.status === 200 ? toIso(summary.body?.plan?.expires_at) : null;

  const quotas = {};
  let isQuotaExceeded = false;
  if (wallet) {
    const remaining = Math.max(0, num(wallet.availablePoints ?? wallet.available_points) ?? 0);
    const totalPoints = num(wallet.totalPoints ?? wallet.total_points);
    const total = totalPoints !== null && totalPoints > 0 ? totalPoints : remaining;
    const used = Math.max(0, total - remaining);
    isQuotaExceeded = remaining <= 0;
    quotas["积分"] = {
      total,
      used,
      remaining,
      remainingPercentage: total > 0 ? Math.round((remaining / total) * 100) : remaining > 0 ? 100 : 0,
      unit: "points",
      resetAt: toIso(wallet.nextExpiry ?? wallet.next_expiry) || planExpiresAt,
    };
  }

  return {
    plan: planName || undefined,
    ...(planExpiresAt ? { planExpiresAt } : {}),
    quotas,
    isQuotaExceeded,
    ...(Object.keys(quotas).length === 0
      ? { message: planName ? `PhanthyCode connected (${planName}). No points wallet reported.` : "PhanthyCode connected. Unable to fetch usage." }
      : {}),
  };
}
