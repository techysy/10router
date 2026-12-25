// 商汤小浣熊每日积分签到 — 手动按钮 + 自动调度器（与 quworkCheckin 同构）。
//
// 协议（2026-12-25 对齐官网 bundle 71697/86878 与 CreditDaddy 1.9.0-test.13）：
//   0. GET /api/web/office/v3/setting_info（企业走 org/user/office/v1）→ daily_point_claim
//      唯一可靠的「今日已领」判据；prepare 已领当天仍返 code 0，不再当探针。
//   1. POST /points/v2/daily-claim/prepare → claim_token
//   2. POST /points/v2/daily-claim {claim_token, captcha_param} → claimed
//      （1000204=今日已领 / 1000202=组件不可用 / 1000203,1000207=过期 / 1000205=处理中）
// captcha_param 来自阿里云滑块（服务端无法静默生成）。
//
// 当日闭环记忆 xiaohuanxiongDailyDone **只**记录已领（claimed / already）；
// need_captcha / captcha_unavailable 绝不记为已领，防止滑块未过当天再也补不上。
// Setting key: xiaohuanxiongCheckin（实验功能页开关，默认关）。

import * as log from "../utils/logger.js";
import { recordCheckinResults } from "./checkinStatus.js";

const TICK_MS = 2 * 60 * 60 * 1000;
const TICK_JITTER_MS = 10 * 60 * 1000;

let started = false;
let timerHandle = null;
let doneMap = null;

function isNonServerRuntime() {
  if (typeof window !== "undefined") return true;
  const phase = process.env.NEXT_PHASE || "";
  if (phase === "phase-production-build" || phase === "phase-export" || phase === "phase-static") return true;
  if (process.env.NEXT_RUNTIME === "edge") return true;
  return false;
}

/** 北京时间日界（与 10R 其它签到同口径）。 */
export function dayKey(nowMs = Date.now()) {
  return new Date(nowMs + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

export function isEligibleXiaohuanxiongConnection(conn) {
  // 领积分是账号动作而非路由动作：用户手动禁用的连接（isActive === false）同样参与。
  if (!conn || conn.external) return false;
  if (conn.provider !== "xiaohuanxiong") return false;
  return typeof conn.accessToken === "string" && Boolean(conn.accessToken.trim());
}

function label(conn) {
  return `小浣熊: ${conn.name || conn.displayName || String(conn.id || "?").slice(0, 8)}`;
}

async function proxyOptionsFor(conn) {
  const { resolveConnectionProxyConfig } = await import("../../lib/network/connectionProxy.js");
  const cfg = await resolveConnectionProxyConfig(conn.providerSpecificData);
  return {
    connectionProxyEnabled: cfg.connectionProxyEnabled === true,
    connectionProxyUrl: cfg.connectionProxyUrl || "",
    connectionNoProxy: cfg.connectionNoProxy || "",
    vercelRelayUrl: cfg.vercelRelayUrl || "",
    strictProxy: cfg.strictProxy === true,
  };
}

async function loadDoneMap() {
  if (doneMap) return doneMap;
  const { getSettings } = await import("../../lib/localDb.js");
  const settings = (await getSettings()) || {};
  const raw = settings.xiaohuanxiongDailyDone;
  doneMap = raw && typeof raw === "object" && !Array.isArray(raw) ? { ...raw } : {};
  return doneMap;
}

async function persistDoneMap(nowMs = Date.now()) {
  if (!doneMap) return;
  const today = dayKey(nowMs);
  const pruned = {};
  for (const [id, day] of Object.entries(doneMap)) if (day === today) pruned[id] = day;
  try {
    const { updateSettings } = await import("../../lib/localDb.js");
    await updateSettings({ xiaohuanxiongDailyDone: pruned });
    for (const k of Object.keys(doneMap)) delete doneMap[k];
    Object.assign(doneMap, pruned);
  } catch (err) {
    log.warn("XHX_CHECKIN", `persist daily-done failed: ${err?.message ?? String(err)}`);
  }
}

function orgCodeOf(conn) {
  const raw = conn?.providerSpecificData?.orgCode ?? conn?.providerSpecificData?.org_code ?? "";
  return typeof raw === "string" ? raw.trim() : "";
}

function isConfirmedOutcome(val) {
  const s = String(val || "").toLowerCase();
  return s === "claimed" || s === "checked-in" || s === "already";
}

/**
 * 小浣熊本地「今日已领」必须有佐证（1.9.0-test / 旧版曾把 need_captcha 写入
 * xiaohuanxiongDailyDone，单凭 doneMap 会把可领账号挡死整天）。
 */
function hasConfirmedClaimToday(conn, today, savedBucket) {
  const claimState = conn?.providerSpecificData?.xiaohuanxiongClaimState;
  if (claimState && claimState.businessDate === today && claimState.status === "claimed") return true;
  if (claimState && claimState.businessDate === today && claimState.status === "claimable") return false;
  const lastClaim = conn?.providerSpecificData?.xiaohuanxiongLastClaim;
  if (lastClaim && lastClaim.day === today && isConfirmedOutcome(lastClaim.outcome)) return true;
  const saved = savedBucket && typeof savedBucket[conn.id] === "object" ? savedBucket[conn.id] : null;
  if (saved && saved.day === today && isConfirmedOutcome(saved.status)) return true;
  return false;
}

/**
 * 同步上游 setting_info「今日已领」权威状态（供用量刷新等路径调用，fail-open）。
 * 读失败或会话失效时返回 null，绝不覆盖旧值。
 */
export async function syncXiaohuanxiongClaimState(conn, { proxyOptions = null, nowMs = Date.now() } = {}) {
  if (!isEligibleXiaohuanxiongConnection(conn)) return null;
  const { fetchXiaohuanxiongClaimQualification } = await import("open-sse/services/usage/xiaohuanxiong.js");
  const resolvedProxy = proxyOptions ?? (await proxyOptionsFor(conn));
  const qual = await fetchXiaohuanxiongClaimQualification(conn.accessToken, {
    proxyOptions: resolvedProxy,
    orgCode: orgCodeOf(conn),
  }).catch(() => null);
  if (!qual || qual.authExpired || !qual.status) return null;

  const today = dayKey(nowMs);
  const nowIso = new Date(nowMs).toISOString();
  const claimState = {
    status: qual.status,
    businessDate: qual.businessDate || today,
    points: qual.points ?? null,
    at: nowIso,
  };
  let prevLastClaim = null;
  try {
    const { getProviderConnectionById, updateProviderConnection } = await import("../../lib/localDb.js");
    const latest = (await getProviderConnectionById(conn.id)) || conn;
    prevLastClaim = latest.providerSpecificData?.xiaohuanxiongLastClaim || null;
    await updateProviderConnection(conn.id, {
      providerSpecificData: {
        ...(latest.providerSpecificData || {}),
        xiaohuanxiongClaimState: claimState,
      },
    });
  } catch { /* best-effort */ }

  if (qual.status === "claimed" && claimState.businessDate === today) {
    try {
      const done = await loadDoneMap();
      done[conn.id] = today;
      await persistDoneMap(nowMs);
    } catch { /* best-effort */ }
    const alreadyCheckedIn =
      prevLastClaim?.day === today &&
      (prevLastClaim.outcome === "claimed" || prevLastClaim.outcome === "checked-in");
    if (!alreadyCheckedIn) {
      await recordCheckinResults(
        "xiaohuanxiong",
        { [conn.id]: { day: today, status: "already", claimedAmount: 0, message: "今日积分已领取", at: nowIso } },
        nowMs
      );
    }
  }
  return claimState;
}

/**
 * 为单个连接领取今日积分（手动按钮 + 调度器共用）。
 * @param {{captchaParam?:string, claimToken?:string, nowMs?:number}} opts 前端滑块回调后传 captchaParam + claimToken 重试
 * @returns {{claimed:boolean, outcome:string, points:number, balance:number|null, message:string, claimToken?:string, claimState?:object}}
 */
export async function claimXiaohuanxiong(conn, { captchaParam = "", claimToken = null, nowMs = Date.now(), _recordResult = true } = {}) {
  if (!isEligibleXiaohuanxiongConnection(conn)) {
    return { claimed: false, outcome: "ineligible", points: 0, balance: null, message: "该连接没有可用的登录 token，请重新扫码登录" };
  }
  const today = dayKey(nowMs);
  const nowIso = new Date(nowMs).toISOString();

  // 本地快路径：仅首调且当天已确认 claimed 时零网络返回 already，避免连点重复打上游/弹滑块
  if (!captchaParam && !claimToken) {
    const cached = conn.providerSpecificData?.xiaohuanxiongClaimState;
    if (cached && cached.status === "claimed" && cached.businessDate === today) {
      return {
        claimed: false,
        outcome: "already",
        points: 0,
        balance: null,
        message: "今日积分已领取",
        claimState: { status: "claimed", businessDate: today, points: cached.points ?? null },
      };
    }
  }

  const { claimXiaohuanxiongDaily } = await import("open-sse/services/usage/xiaohuanxiong.js");
  const proxyOptions = await proxyOptionsFor(conn);
  let r;
  try {
    r = await claimXiaohuanxiongDaily(conn.accessToken, {
      captchaParam,
      claimToken,
      proxyOptions,
      orgCode: orgCodeOf(conn),
      nowMs,
    });
  } catch (e) {
    return { claimed: false, outcome: "failed", points: 0, balance: null, message: e?.message || String(e) };
  }
  // 回写最近一次领取痕迹 + 上游资格状态 + 最新余额（best-effort，不影响领取结果）
  try {
    const { getProviderConnectionById, updateProviderConnection } = await import("../../lib/localDb.js");
    const latest = (await getProviderConnectionById(conn.id)) || conn;
    await updateProviderConnection(conn.id, {
      providerSpecificData: {
        ...(latest.providerSpecificData || {}),
        xiaohuanxiongLastClaim: { day: today, outcome: r.outcome, message: r.message, at: nowIso },
        ...(r.claimState && typeof r.claimState === "object"
          ? { xiaohuanxiongClaimState: { ...r.claimState, at: nowIso } }
          : {}),
        ...(r.balance !== null && r.balance !== undefined
          ? { xiaohuanxiongPoints: r.balance, xiaohuanxiongPointsAt: nowIso }
          : {}),
      },
    });
  } catch { /* best-effort */ }

  if (_recordResult) {
    if (r.outcome === "claimed" || r.outcome === "already") {
      try {
        const done = await loadDoneMap();
        done[conn.id] = today;
        await persistDoneMap(nowMs);
      } catch { /* best-effort */ }
    }
    await recordCheckinResults(
      "xiaohuanxiong",
      {
        [conn.id]: {
          day: today,
          status: r.outcome,
          claimedAmount: r.outcome === "claimed" ? Number(r.points) || 0 : 0,
          message: r.message,
          at: nowIso,
        },
      },
      nowMs
    );
  }

  return {
    claimed: r.outcome === "claimed",
    outcome: r.outcome,
    points: r.points || 0,
    balance: r.balance ?? null,
    message: r.message,
    ...(r.claimToken ? { claimToken: r.claimToken } : {}),
    ...(r.claimState ? { claimState: r.claimState } : {}),
  };
}

/**
 * 自动调度轮：遍历可用连接，先经 setting_info 预检权威判已领；
 * 只把 claimed / already 记入 xiaohuanxiongDailyDone（need_captcha /
 * captcha_unavailable 绝不记为已领，避免滑块未过把当天挡死）。
 */
export async function runXiaohuanxiongCheckinTick({ skipIfCheckedToday = true, nowMs = Date.now() } = {}) {
  const { getProviderConnections, getSettings } = await import("../../lib/localDb.js");
  const conns = ((await getProviderConnections({ provider: "xiaohuanxiong" })) || []).filter(isEligibleXiaohuanxiongConnection);
  if (conns.length === 0) return [];
  const done = await loadDoneMap();
  const settings = (await getSettings().catch(() => ({}))) || {};
  const savedBucket = settings?.checkinLastResults?.xiaohuanxiong || null;
  const today = dayKey(nowMs);
  const results = [];
  const recorded = {};
  for (const conn of conns) {
    // 只有 doneMap 与佐证（claimState/lastClaim/checkinLastResults）同时确认今天已领才跳过，
    // 防止老版本误写入 doneMap 的 need_captcha 把当天真实可领状态挡死。
    if (skipIfCheckedToday && done[conn.id] === today && hasConfirmedClaimToday(conn, today, savedBucket)) continue;
    const r = await claimXiaohuanxiong(conn, { nowMs, _recordResult: false });
    results.push({ id: conn.id, label: label(conn), ...r });
    recorded[conn.id] = {
      status: r.outcome,
      claimedAmount: r.claimed ? Number(r.points) || 0 : 0,
      message: r.message,
    };
    // 仅真正已领（claimed / already）闭环记账；need_captcha / captcha_unavailable 绝不记为已领
    if (r.outcome === "claimed" || r.outcome === "already") {
      done[conn.id] = today;
      log.info("XHX_CHECKIN", `${label(conn)}：${r.message}`);
    } else {
      if (done[conn.id] === today) delete done[conn.id]; // 清理老版本误记的当日闭环
      log.warn("XHX_CHECKIN", `${label(conn)}：${r.message}`);
    }
  }
  await persistDoneMap(nowMs);
  if (Object.keys(recorded).length > 0) {
    await recordCheckinResults("xiaohuanxiong", recorded, nowMs);
  }
  return results;
}

async function safeTick(how) {
  try {
    const { getSettings } = await import("../../lib/localDb.js");
    if (((await getSettings()) || {}).xiaohuanxiongCheckin !== true) return;
    await runXiaohuanxiongCheckinTick({ skipIfCheckedToday: true });
  } catch (err) {
    log.warn("XHX_CHECKIN", `定时领取（${how}）失败：${err?.message ?? String(err)}`);
  }
}

function scheduleNext() {
  if (!started) return;
  if (timerHandle) clearTimeout(timerHandle);
  timerHandle = setTimeout(() => {
    safeTick("tick").finally(() => scheduleNext());
  }, TICK_MS + Math.floor(Math.random() * TICK_JITTER_MS));
  if (timerHandle && typeof timerHandle.unref === "function") timerHandle.unref();
}

export function startXiaohuanxiongCheckin() {
  if (started) return false;
  if (isNonServerRuntime()) return false;
  started = true;
  safeTick("boot");
  scheduleNext();
  return true;
}

export function stopXiaohuanxiongCheckin() {
  if (!started) return false;
  started = false;
  if (timerHandle) clearTimeout(timerHandle);
  timerHandle = null;
  return true;
}

/** 测试钩子：清空进程内状态。 */
export function _resetXiaohuanxiongCheckinState() {
  started = false;
  doneMap = null;
  if (timerHandle) clearTimeout(timerHandle);
  timerHandle = null;
}
