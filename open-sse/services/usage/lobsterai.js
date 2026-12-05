/**
 * LobsterAI usage — the account quota the desktop client shows:
 *   GET https://lobsterai-server.youdao.com/api/user/quota   (Authorization: Bearer <JWT>)
 *   → { code:0, data:{ planName, subscriptionStatus, hasPaidCredits,
 *        freeCreditsTotal, freeCreditsUsed, freeCreditsRemaining,
 *        freeCreditsExpiresAt:"2026-12-18", freeCreditsExpired, dailyCreditsUsed, … } }
 * Plus (best-effort, in parallel): GET /api/invitation/reward-credits (the
 * reward pool the daily check-in and invites credit into), the check-in
 * activity context (claimedToday / claimedDays) and invite progress.
 * Paid / team plans carry monthlyCreditsLimit+monthlyCreditsUsed or limit+used
 * instead (same precedence as the client's normalizeAuthQuota). A bad token
 * answers HTTP 200 {code:-1,"未登录"}.
 */
import { fetchLobsterAIQuota } from "../../shared/lobsterai/auth.js";
import {
  fetchLobsterAIInviteCredits,
  resolveLobsterAICheckinActivity,
  fetchLobsterAICheckinState,
  getLobsterAIInviteSummary,
} from "../../shared/lobsterai/account.js";

const num = (v) => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));

/** "2026-12-18" (Beijing date) → end of that day in UTC+8, ISO. */
export function lobsterExpiryToIso(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const m = raw.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return new Date(`${m[1]}-${m[2]}-${m[3]}T23:59:59+08:00`).toISOString();
  const t = Date.parse(raw);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

function row(total, used, remaining, resetAt = null) {
  const left = remaining !== null ? Math.max(0, remaining) : Math.max(0, total - (used || 0));
  return {
    total,
    used: used !== null ? Math.max(0, used) : Math.max(0, total - left),
    remaining: left,
    remainingPercentage: total > 0 ? Math.round((left / total) * 100) : 0,
    unit: "credits",
    resetAt,
    unlimited: false,
  };
}

const round2 = (v) => Math.round(v * 100) / 100;

/**
 * Daily check-in row. Shape matches dumate/lingxi: the card header renders
 * 「今日已签到 · 连续 N 天」 from checkinToday/streakDays; summarizesDetail
 * keeps the 0/0 status row out of the per-pack table.
 */
export function buildLobsterAICheckinRow(checkin) {
  if (!checkin) return null;
  return {
    used: 0,
    total: 0,
    checkinToday: checkin.claimedToday === true,
    streakDays: Number.isInteger(checkin.claimedDays) ? checkin.claimedDays : 0,
    isCreditBalance: false,
    detailOnly: true,
    summarizesDetail: true,
  };
}

/**
 * Invite progress row: invited / next-stage threshold, as a detail row.
 * The name carries the code so it is readable straight off the table.
 */
export function buildLobsterAIInviteRow(invite) {
  if (!invite || !(invite.nextThreshold > 0)) return null;
  const name = `邀请进度 · ${invite.code ? `邀请码 ${invite.code}` : "未生成邀请码"} · 第${invite.currentStage}阶段`;
  return {
    name,
    row: {
      used: Math.min(invite.invitedCount, invite.nextThreshold),
      total: invite.nextThreshold,
      remaining: Math.max(0, invite.nextThreshold - invite.invitedCount),
      resetAt: null,
      recurring: false,
      unit: "invites",
      detailOnly: true,
    },
  };
}

/**
 * @param q        GET /api/user/quota data
 * @param extras   { rewardCredits:{total,used,remaining}|null, checkin, invite }
 *   rewardCredits is GET /api/invitation/reward-credits — despite the path it
 *   is the account's whole reward pool: the daily check-in's 100 credits land
 *   there (verified live 2026-12-04: quota.freeCredits* unchanged, pool 0→100,
 *   quota.hasPaidCredits false→true), as do invite rewards.
 */
export function buildLobsterAIUsage(q, { rewardCredits = null, checkin = null, invite = null } = {}) {
  const quotas = {};
  const details = {};
  let plan = typeof q?.planName === "string" && q.planName ? q.planName : "LobsterAI";
  let freeLeft = null;
  let freeExpiry = null;

  if (num(q?.limit) !== null) {
    details["Team credits"] = row(num(q.limit), num(q.used), null);
  } else if (num(q?.freeCreditsTotal) !== null) {
    freeExpiry = lobsterExpiryToIso(q.freeCreditsExpiresAt);
    const free = row(num(q.freeCreditsTotal), num(q.freeCreditsUsed), num(q.freeCreditsRemaining), freeExpiry);
    if (q.freeCreditsExpired === true) free.remaining = 0;
    freeLeft = free.remaining;
    details["免费积分"] = { ...free, expiresAt: freeExpiry, recurring: false, detailOnly: true };
  } else if (num(q?.monthlyCreditsLimit) !== null) {
    details["Monthly credits"] = row(num(q.monthlyCreditsLimit), num(q.monthlyCreditsUsed), null);
  } else if (num(q?.dailyCreditsLimit) !== null) {
    details["Daily credits"] = row(num(q.dailyCreditsLimit), num(q.dailyCreditsUsed), null);
  } else if (num(q?.creditsLimit) !== null) {
    details.Credits = row(num(q.creditsLimit), num(q.creditsUsed), num(q.creditsRemaining));
  }

  const reward = rewardCredits && num(rewardCredits.total) !== null ? rewardCredits : null;
  const rewardLeft = reward ? Math.max(0, num(reward.remaining) ?? Math.max(0, reward.total - (reward.used || 0))) : 0;
  if (reward && reward.total > 0) {
    details["奖励积分（签到/邀请）"] = {
      ...row(reward.total, num(reward.used), rewardLeft),
      recurring: false,
      detailOnly: true,
    };
  }

  // Free plan: one combined 积分余额 row (free + reward pool) — that is the
  // number the desktop client spends from. Paid / team plans keep their own
  // window row in the body; the reward pool stays a detail row there.
  if (freeLeft !== null) {
    const balance = round2(freeLeft + rewardLeft);
    const total = round2((details["免费积分"]?.total || 0) + (reward?.total || 0));
    quotas["积分余额"] = {
      used: round2(Math.max(0, total - balance)),
      total: total || 0.000001,
      remaining: balance,
      isCreditBalance: true,
      displayRemaining: true,
      summarizesDetail: true,
      recurring: false,
      unit: "credits",
      ...(freeExpiry && freeLeft > 0 ? { resetAt: freeExpiry, expiringBatch: { remaining: round2(freeLeft), resetAt: freeExpiry } } : {}),
    };
    Object.assign(quotas, details);
  } else {
    Object.assign(quotas, details);
  }

  const checkinRow = buildLobsterAICheckinRow(checkin);
  if (checkinRow) quotas["每日签到"] = checkinRow;
  const inviteRow = buildLobsterAIInviteRow(invite);
  if (inviteRow) quotas[inviteRow.name] = inviteRow.row;

  const spendable = freeLeft !== null
    ? freeLeft + rewardLeft
    : Object.entries(quotas).filter(([, r]) => r.detailOnly !== true && r.isCreditBalance !== true).reduce((s, [, r]) => s + (r.remaining || 0), 0) + rewardLeft;
  const hasRows = freeLeft !== null || Object.keys(details).length > 0;
  const exhausted = hasRows && spendable <= 0 && q?.hasPaidCredits !== true;

  const parts = [];
  if (freeLeft !== null) parts.push(`积分余额 ${round2(freeLeft + rewardLeft)}（免费 ${round2(freeLeft)} + 奖励 ${round2(rewardLeft)}）`);
  if (checkin) parts.push(checkin.claimedToday ? `今日已签到（累计 ${checkin.claimedDays} 天）` : "今日未签到");
  if (invite) parts.push(`${invite.code ? `邀请码 ${invite.code}` : "未生成邀请码"} · 已邀请 ${invite.invitedCount}${invite.nextThreshold ? `/${invite.nextThreshold}` : ""} 人 · 累计邀请奖励 ${invite.totalRewardCredits} 积分`);

  return {
    plan,
    quotas,
    isQuotaExceeded: exhausted,
    lobsterai: {
      freeCreditsRemaining: freeLeft,
      rewardCredits: reward,
      checkin: checkin || null,
      invite: invite || null,
      summary: parts.join(" · "),
    },
    ...(!hasRows ? { message: "LobsterAI connected. The quota endpoint reported no credit allowance." } : {}),
  };
}

export async function getLobsterAIUsage(accessToken, proxyOptions = null) {
  if (!accessToken) return { message: "LobsterAI usage unavailable: no access token" };
  let quota;
  try {
    quota = await fetchLobsterAIQuota(accessToken, proxyOptions);
  } catch (error) {
    if (error?.status === 401) {
      return { message: "LobsterAI sign-in expired (unauthorized). Sign in to the connection again." };
    }
    return { message: `LobsterAI connected. Unable to fetch usage: ${error.message}` };
  }
  // Side panels are best-effort: a failure never hides the balance card.
  const [rewardCredits, checkin, invite] = await Promise.all([
    fetchLobsterAIInviteCredits(accessToken, proxyOptions)
      .then((c) => ({ total: Number(c?.totalCredits) || 0, used: Number(c?.usedCredits) || 0, remaining: Number(c?.remainingCredits) || 0 }))
      .catch(() => null),
    resolveLobsterAICheckinActivity(accessToken, proxyOptions)
      .then((a) => (a ? fetchLobsterAICheckinState(accessToken, a, proxyOptions) : null))
      .catch(() => null),
    getLobsterAIInviteSummary(accessToken, { proxyOptions }).catch(() => null),
  ]);
  return buildLobsterAIUsage(quota || {}, { rewardCredits, checkin, invite });
}
