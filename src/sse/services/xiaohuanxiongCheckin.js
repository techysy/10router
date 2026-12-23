// 商汤小浣熊每日积分签到 — 手动按钮 + 自动调度器（与 quworkCheckin 同构）。
//
// 协议两步（2026-12 官网现行版 v2 端点，PR #169 当年「13 路径 404」漏判）：
//   POST /points/v2/daily-claim/prepare → claim_token
//   POST /points/v2/daily-claim {claim_token, captcha_param} → claimed
// captcha_param 来自阿里云滑块（服务端无法静默生成）。⚠️ 2026-12-15 对真账号打真接口实测：
// 服务端强制 captcha_param 非空——空串/缺字段一律 HTTP 400 + code 100000 request_body_error，
// 「不带验证码直领」这条路不存在。故调度轮的无感尝试会归类成 need_captcha：当日闭环记 memoize，
// 用户在连接卡点按钮弹滑块完成（同一份 claimXiaohuanxiongDaily，带 captchaParam + claimToken 重试）。
//
// 当日闭环（claimed / already / need_captcha）的账号 memoize 到设置项
// xiaohuanxiongDailyDone，当天不再触发；失败不记，下一轮再试。Setting key:
// xiaohuanxiongCheckin（实验功能页开关，默认关）。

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

/**
 * 为单个连接领取今日积分（手动按钮 + 调度器共用）。
 * @param {{captchaParam?:string, claimToken?:string}} opts 前端滑块回调后传 captchaParam + claimToken 重试
 * @returns {{claimed:boolean, outcome:string, points:number, balance:number|null, message:string, claimToken?:string}}
 */
export async function claimXiaohuanxiong(conn, { captchaParam = "", claimToken = null } = {}) {
  if (!isEligibleXiaohuanxiongConnection(conn)) {
    return { claimed: false, outcome: "ineligible", points: 0, balance: null, message: "该连接没有可用的登录 token，请重新扫码登录" };
  }
  const { claimXiaohuanxiongDaily } = await import("open-sse/services/usage/xiaohuanxiong.js");
  const proxyOptions = await proxyOptionsFor(conn);
  let r;
  try {
    r = await claimXiaohuanxiongDaily(conn.accessToken, { captchaParam, claimToken, proxyOptions });
  } catch (e) {
    return { claimed: false, outcome: "failed", points: 0, balance: null, message: e?.message || String(e) };
  }
  // 回写最近一次领取痕迹 + 最新余额（best-effort，不影响领取结果）
  try {
    const { getProviderConnectionById, updateProviderConnection } = await import("../../lib/localDb.js");
    const latest = (await getProviderConnectionById(conn.id)) || conn;
    await updateProviderConnection(conn.id, {
      providerSpecificData: {
        ...(latest.providerSpecificData || {}),
        xiaohuanxiongLastClaim: { day: dayKey(), outcome: r.outcome, message: r.message, at: new Date().toISOString() },
        ...(r.balance !== null && r.balance !== undefined ? { xiaohuanxiongPoints: r.balance, xiaohuanxiongPointsAt: new Date().toISOString() } : {}),
      },
    });
  } catch { /* best-effort */ }
  return {
    claimed: r.outcome === "claimed",
    outcome: r.outcome,
    points: r.points || 0,
    balance: r.balance ?? null,
    message: r.message,
    ...(r.claimToken ? { claimToken: r.claimToken } : {}),
  };
}

/**
 * 自动调度轮：遍历可用连接，走无验证码直领路径；需验证码的标「需手动」，不当轮反复撞。
 */
export async function runXiaohuanxiongCheckinTick({ skipIfCheckedToday = true, nowMs = Date.now() } = {}) {
  const { getProviderConnections } = await import("../../lib/localDb.js");
  const conns = ((await getProviderConnections({ provider: "xiaohuanxiong" })) || []).filter(isEligibleXiaohuanxiongConnection);
  if (conns.length === 0) return [];
  const done = await loadDoneMap();
  const today = dayKey(nowMs);
  const results = [];
  const recorded = {};
  for (const conn of conns) {
    if (skipIfCheckedToday && done[conn.id] === today) continue;
    const r = await claimXiaohuanxiong(conn);
    results.push({ id: conn.id, label: label(conn), ...r });
    recorded[conn.id] = {
      status: r.outcome,
      claimedAmount: r.claimed ? Number(r.points) || 0 : 0,
      message: r.message,
    };
    // claimed / already / need_captcha 当日闭环（need_captcha 避免每 2h 空撞验证码）
    if (r.outcome === "claimed" || r.outcome === "already" || r.outcome === "need_captcha") {
      done[conn.id] = today;
      log.info("XHX_CHECKIN", `${label(conn)}：${r.message}`);
    } else {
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
