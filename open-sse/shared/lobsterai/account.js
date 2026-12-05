import { randomUUID } from "node:crypto";
import { LOBSTERAI_CONFIG } from "../../config/lobsterai.js";
import { proxyAwareFetch } from "../../utils/proxyFetch.js";
import { buildLobsterAIHeaders, LobsterAIError } from "./auth.js";

// LobsterAI account extras the desktop client / portal use:
//   - invitation programme  (portal ProfileView: /api/invitation/progress,
//     /api/invitation/reward-credits, POST /api/invitation/code)
//   - client activities     (desktop sidebar daily check-in:
//     src/main/libs/activity/activityClient.ts — slot → context → action)
// All answer {code, message, data}; a dead token is code 40100/-1.

const isAuthFailure = (status, code) =>
  status === 401 || LOBSTERAI_CONFIG.terminalAuthCodes.includes(Number(code));

async function call(path, accessToken, { method = "GET", body, proxyOptions = null } = {}) {
  let response;
  try {
    response = await proxyAwareFetch(`${LOBSTERAI_CONFIG.apiBase}${path}`, {
      method,
      headers: buildLobsterAIHeaders(accessToken, {
        "Cache-Control": "no-store",
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      }),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      redirect: "error",
      signal: AbortSignal.timeout(LOBSTERAI_CONFIG.requestTimeoutMs),
    }, proxyOptions);
  } catch (error) {
    throw new LobsterAIError(`LobsterAI server unreachable (${error?.cause?.code || error?.name || "network error"})`, 502, "NETWORK_ERROR");
  }
  const payload = await response.json().catch(() => null);
  if (isAuthFailure(response.status, payload?.code)) {
    throw new LobsterAIError("LobsterAI sign-in expired — sign in again", 401, String(payload?.code ?? 401));
  }
  if (!response.ok || Number(payload?.code) !== 0) {
    throw new LobsterAIError(
      `LobsterAI ${path.split("?")[0]} failed (${payload?.message || payload?.code || `HTTP ${response.status}`})`,
      response.ok ? 400 : 502,
      String(payload?.code ?? response.status),
    );
  }
  return payload.data;
}

// ── Invitation ──────────────────────────────────────────────────────────────

export function fetchLobsterAIInviteProgress(accessToken, proxyOptions = null) {
  return call(LOBSTERAI_CONFIG.invite.progressPath, accessToken, { proxyOptions });
}

export function fetchLobsterAIInviteCredits(accessToken, proxyOptions = null) {
  return call(LOBSTERAI_CONFIG.invite.rewardCreditsPath, accessToken, { proxyOptions });
}

/** POST /api/invitation/code — creates the personal code (idempotent: returns the existing one). */
export function createLobsterAIInviteCode(accessToken, proxyOptions = null) {
  return call(LOBSTERAI_CONFIG.invite.codePath, accessToken, { method: "POST", proxyOptions });
}

/**
 * The portal's "copy invitation" text: the code is entered on the desktop
 * client's login page; the link is the download page with keyfrom=invitation.
 * (The portal's /invite/:token route is the ENTERPRISE invitation, not this.)
 */
export function buildLobsterAIInviteShare(code) {
  if (!code) return null;
  const link = LOBSTERAI_CONFIG.invite.shareUrl;
  return {
    code,
    link,
    text: `邀请你免费体验LobsterAI 有道龙虾\n我的专属邀请码: ${code}\n立即下载: ${link}\n使用步骤:\n1、点击上方链接下载 LobsterAI\n2、安装打开应用,点击【登录】\n3、登录页面输入邀请码 ${code} 即可获得 300 积分新人礼包`,
  };
}

/** Normalized invite summary (progress + reward pool), optionally creating the code. */
export async function getLobsterAIInviteSummary(accessToken, { createCode = false, proxyOptions = null } = {}) {
  let progress = await fetchLobsterAIInviteProgress(accessToken, proxyOptions);
  if (createCode && !progress?.invitationCode) {
    await createLobsterAIInviteCode(accessToken, proxyOptions);
    progress = await fetchLobsterAIInviteProgress(accessToken, proxyOptions);
  }
  let credits = null;
  try {
    credits = await fetchLobsterAIInviteCredits(accessToken, proxyOptions);
  } catch (error) {
    if (error?.status === 401) throw error;
  }
  const p = progress || {};
  const stage2 = p.stage1Completed === true;
  const target = stage2 ? p.stage2Threshold : p.stage1Threshold;
  return {
    code: p.invitationCode || null,
    share: buildLobsterAIInviteShare(p.invitationCode),
    invitedCount: Number(p.invitedCount) || 0,
    currentStage: Number(p.currentStage) || 1,
    nextThreshold: Number(target) || null,
    nextReward: Number(stage2 ? p.stage2RewardCredits : p.stage1RewardCredits) || null,
    nextExtraReward: Number(stage2 ? p.stage2ExtraRewardCredits : p.stage1ExtraRewardCredits) || null,
    perInviteRewardCredits: Number(p.perInviteRewardCredits) || null,
    totalRewardCredits: Number(p.totalRewardCredits) || 0,
    stage1Completed: p.stage1Completed === true,
    stage2Completed: p.stage2Completed === true,
    rewardCredits: credits
      ? {
          total: Number(credits.totalCredits) || 0,
          used: Number(credits.usedCredits) || 0,
          remaining: Number(credits.remainingCredits) || 0,
        }
      : null,
  };
}

// ── Daily check-in (client activity) ────────────────────────────────────────

/** GET /api/client-activities/slot — the active sidebar activity (never hardcode its code). */
export async function resolveLobsterAICheckinActivity(accessToken, proxyOptions = null) {
  const a = LOBSTERAI_CONFIG.activity;
  const query = new URLSearchParams({
    placement: a.placement,
    clientVersion: LOBSTERAI_CONFIG.clientVersion,
    containerApiVersion: String(a.containerApiVersion),
    platform: a.platform,
  });
  const data = await call(`/api/client-activities/slot?${query}`, accessToken, { proxyOptions });
  const activity = data?.activity;
  if (!activity?.activityCode || activity.activityType !== a.activityType) return null;
  return { activityCode: activity.activityCode, configRevision: Number(activity.configRevision) || 1, title: activity.cardTitle || null };
}

export async function fetchLobsterAICheckinState(accessToken, activity, proxyOptions = null) {
  const query = new URLSearchParams({ configRevision: String(activity.configRevision) });
  const data = await call(
    `/api/client-activities/${encodeURIComponent(activity.activityCode)}/context?${query}`,
    accessToken,
    { proxyOptions },
  );
  const s = data?.state || {};
  return {
    claimedToday: s.claimedToday === true,
    claimedDays: Number(s.claimedDays) || 0,
    rewardCredits: Number(s.rewardCredits) || 0,
    claimedCredits: Number(s.claimedCredits) || 0,
    canCheckIn: Array.isArray(data?.actions) && data.actions.includes(LOBSTERAI_CONFIG.activity.actionId),
    lifecycleState: data?.lifecycleState || null,
  };
}

/**
 * State-gated daily check-in: slot → context → (claimedToday ? skip : check_in).
 * @returns {{status:"checked-in"|"already"|"unavailable", claimedAmount:number, claimedDays:number, message:string}}
 */
export async function lobsterAIDailyCheckin(accessToken, { proxyOptions = null, idempotencyKey = randomUUID() } = {}) {
  const activity = await resolveLobsterAICheckinActivity(accessToken, proxyOptions);
  if (!activity) {
    return { status: "unavailable", claimedAmount: 0, claimedDays: 0, message: "当前没有可用的每日签到活动" };
  }
  const before = await fetchLobsterAICheckinState(accessToken, activity, proxyOptions);
  if (before.claimedToday) {
    return { status: "already", claimedAmount: 0, claimedDays: before.claimedDays, message: `今日已签到（累计 ${before.claimedDays} 天）` };
  }
  if (!before.canCheckIn) {
    return { status: "unavailable", claimedAmount: 0, claimedDays: before.claimedDays, message: "签到活动当前不可签到" };
  }
  const result = await call(
    `/api/client-activities/${encodeURIComponent(activity.activityCode)}/actions/${LOBSTERAI_CONFIG.activity.actionId}`,
    accessToken,
    { method: "POST", body: { configRevision: activity.configRevision, idempotencyKey, payload: {} }, proxyOptions },
  );
  // DailyCheckInActionResponse: {replayed, result:{creditsGranted, claimedDays, expiresAt, periodKey}, context}
  const r = result?.result || {};
  const claimedDays = Number(r.claimedDays) || Number(result?.context?.state?.claimedDays) || before.claimedDays + 1;
  const amount = Number(r.creditsGranted ?? before.rewardCredits) || 0;
  const expiry = typeof r.expiresAt === "string" ? r.expiresAt : null;
  return {
    status: result?.replayed === true ? "already" : "checked-in",
    claimedAmount: result?.replayed === true ? 0 : amount,
    claimedDays,
    expiresAt: expiry,
    message: `签到成功 +${amount} 积分（累计 ${claimedDays} 天${expiry ? `，${expiry.slice(0, 10)} 到期` : ""}）`,
  };}

// ── One-time startup credit (login bonus modal) ─────────────────────────────

/**
 * GET /api/client-activities/slot?placement=desktop_startup_modal&containerApiVersion=3
 * for each desktop platform; returns the first available one-time-claim activity or null.
 */
export async function resolveLobsterAIStartupActivity(accessToken, proxyOptions = null) {
  const a = LOBSTERAI_CONFIG.startupActivity;
  for (const platform of a.platforms) {
    const query = new URLSearchParams({
      placement: a.placement,
      clientVersion: LOBSTERAI_CONFIG.clientVersion,
      containerApiVersion: String(a.containerApiVersion),
      platform,
    });
    const data = await call(`/api/client-activities/slot?${query}`, accessToken, { proxyOptions });
    const activity = data?.activity;
    if (data?.slotState && data.slotState !== "available") continue;
    if (!activity?.activityCode || activity.activityType !== a.activityType) continue;
    return {
      activityCode: activity.activityCode,
      configRevision: Number(activity.configRevision) || 1,
      title: activity.modalTitle || activity.cardTitle || null,
      platform,
    };
  }
  return null;
}

/**
 * State-gated one-time claim: slot → context (active, !claimed, claimable,
 * actions ∋ claim) → POST actions/claim. No-op when the slot is empty.
 * @returns {{status:"claimed"|"already"|"none"|"unavailable", creditsGranted:number,
 *            activityCode:string|null, expiresAt:string|null, message:string}}
 */
export async function lobsterAIStartupCreditClaim(accessToken, { proxyOptions = null, idempotencyKey = randomUUID() } = {}) {
  const a = LOBSTERAI_CONFIG.startupActivity;
  const activity = await resolveLobsterAIStartupActivity(accessToken, proxyOptions);
  if (!activity) {
    return { status: "none", creditsGranted: 0, activityCode: null, expiresAt: null, message: "当前没有登录送积分活动" };
  }
  const base = { activityCode: activity.activityCode, expiresAt: null };
  const query = new URLSearchParams({ configRevision: String(activity.configRevision) });
  const ctx = await call(
    `/api/client-activities/${encodeURIComponent(activity.activityCode)}/context?${query}`,
    accessToken,
    { proxyOptions },
  );
  const st = ctx?.state || {};
  const reward = Number(st.rewardCredits) || 0;
  if (st.claimed === true) {
    return { ...base, status: "already", creditsGranted: 0, expiresAt: st.expiresAt || null, message: "登录送积分已领取过" };
  }
  const canClaim = (ctx?.lifecycleState ? ctx.lifecycleState === "active" : true)
    && st.claimable !== false
    && Array.isArray(ctx?.actions) && ctx.actions.includes(a.actionId);
  if (!canClaim) {
    return { ...base, status: "unavailable", creditsGranted: 0, message: `登录送积分活动当前不可领取（${ctx?.lifecycleState || "no claim action"}）` };
  }
  let result;
  try {
    result = await call(
      `/api/client-activities/${encodeURIComponent(activity.activityCode)}/actions/${a.actionId}`,
      accessToken,
      { method: "POST", body: { configRevision: activity.configRevision, idempotencyKey, payload: {} }, proxyOptions },
    );
  } catch (error) {
    if (String(error?.code) === String(a.alreadyClaimedCode)) {
      return { ...base, status: "already", creditsGranted: 0, message: "登录送积分已领取过" };
    }
    if (String(error?.code) === String(a.notActiveCode)) {
      return { ...base, status: "unavailable", creditsGranted: 0, message: "登录送积分活动已结束或未开始" };
    }
    throw error;
  }
  // StartupCreditActionResponse: {replayed, result:{creditsGranted, expiresAt, periodKey}, context}
  const r = result?.result || {};
  if (result?.replayed === true) {
    return { ...base, status: "already", creditsGranted: 0, expiresAt: r.expiresAt || null, message: "登录送积分已领取过" };
  }
  const amount = Number(r.creditsGranted ?? reward) || 0;
  const expiry = typeof r.expiresAt === "string" ? r.expiresAt : null;
  return {
    ...base,
    status: "claimed",
    creditsGranted: amount,
    expiresAt: expiry,
    message: `领取登录送积分 +${amount}${expiry ? `（${expiry.slice(0, 10)} 到期）` : ""}`,
  };
}
