// Loomy 2.0 auto daily check-in (每日手动签到积分).
//
// 协议对照 CreditDaddy src/loomyClient.js (commit 1e350979):
//   GET  https://loomy.xunfei.cn/api/workspace/auth/points-summary
//        → { permanent, daily, dailyCheckIn: { status, amount, businessDate, resetsAt } }
//   POST https://loomy.xunfei.cn/api/workspace/points/first-login    (幂等初始化)
//   POST https://loomy.xunfei.cn/api/workspace/points/daily-check-in { businessDate }
//
// 纪律：严格 status 门控（never blind-fire），只有 dailyCheckIn.status === "available"
// 才发 POST；claimed/already 记忆到 settings.loomyDailyDone（北京时间日界）。
// 风控与验证：
//   - FREE_REWARD_VERIFICATION_REQUIRED → 标 need_captcha（提示在 Loomy 客户端内手动领取）
//   - FREE_REWARD_REJECTED              → 标 failed（风控限制，不盲目重试）
//   - DAILY_CHECK_IN_DATE_CHANGED       → 刷新一次 points-summary 并用新日期重试一次
//
// Setting key: loomyCheckin（默认关），已禁用连接照常参与签到。

import * as log from "../utils/logger.js";
import { proxyAwareFetch } from "open-sse/utils/proxyFetch.js";
import { recordCheckinResults, beijingDayKey } from "./checkinStatus.js";

export const LOOMY_WORKSPACE_BASE = "https://loomy.xunfei.cn/api/workspace";
export const LOOMY_CLIENT_IDENTITY = "loomy-desktop/2.0.0";

const TICK_MS = 2 * 60 * 60 * 1000;
const TICK_JITTER_MS = 10 * 60 * 1000;

let started = false;
let timerHandle = null;
let doneMap = null;

function isNonServerRuntime() {
  if (typeof window !== "undefined") return true;
  const phase = process.env.NEXT_PHASE || "";
  if (phase === "phase-production-build" || phase === "phase-export" || phase === "phase-static") {
    return true;
  }
  if (process.env.NEXT_RUNTIME === "edge") return true;
  return false;
}

export function msUntilNextTick(nowMs = Date.now(), rand = Math.random) {
  const jitter = Math.floor(rand() * TICK_JITTER_MS);
  return Math.max(TICK_MS + jitter, 1000);
}

export function dayKey(nowMs = Date.now()) {
  return beijingDayKey(nowMs);
}

function accountLabel(conn) {
  const name = conn.name || conn.displayName || conn.email || `${String(conn.id || "?").slice(0, 8)}…`;
  return `Loomy: ${name}`;
}

export function isEligibleLoomyConnection(conn) {
  // 领积分是账号动作而非路由动作：用户手动禁用的连接（isActive === false）同样参与。
  if (!conn || conn.external) return false;
  if (conn.provider !== "loomy") return false;
  const token = conn.apiKey || conn.accessToken;
  return typeof token === "string" && token.trim().length > 0;
}

function workspaceHeaders(token, hasBody = false) {
  return {
    token: String(token).trim(),
    Accept: "application/json",
    "X-Loomy-Client": LOOMY_CLIENT_IDENTITY,
    ...(hasBody ? { "Content-Type": "application/json", Origin: "https://loomy.xunfei.cn" } : {}),
  };
}

async function workspaceCall(path, token, { method, body, fetchImpl = proxyAwareFetch, proxyOptions = null } = {}) {
  const hasBody = body !== undefined;
  const res = await fetchImpl(
    `${LOOMY_WORKSPACE_BASE}/${path}`,
    {
      method: method || (hasBody ? "POST" : "GET"),
      headers: workspaceHeaders(token, hasBody),
      ...(hasBody ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(12000),
    },
    proxyOptions,
  );
  const text = await res.text().catch(() => "");
  let payload = null;
  if (text) {
    try { payload = JSON.parse(text); } catch { payload = null; }
  }
  const code = typeof payload?.code === "string" ? payload.code : "";
  if (res.status === 401 || code === "UNAUTHENTICATED") {
    const err = new Error("Loomy session 已失效，请重新登录");
    err.auth = true;
    err.status = res.status;
    err.serverCode = code || "UNAUTHENTICATED";
    throw err;
  }
  if (!res.ok || payload?.success !== true) {
    const err = new Error(payload?.error || payload?.desc || payload?.message || `Loomy Workspace HTTP ${res.status}`);
    err.status = res.status;
    if (code) err.serverCode = code;
    throw err;
  }
  return payload.data;
}

/**
 * 为单个 Loomy 连接执行一次 2.0 每日签到（先查状态，绝不盲领）。
 */
export async function checkinOneLoomy(conn, deps = {}) {
  const fetchImpl = deps.fetchImpl || proxyAwareFetch;
  const proxyOptions = deps.proxyOptions ?? null;
  const token = String(conn?.apiKey || conn?.accessToken || "").trim();
  const base = {
    connectionId: conn?.id,
    account: conn?.name || conn?.displayName || conn?.id,
    provider: "loomy",
  };
  if (!token) {
    return { ...base, status: "failed", claimedAmount: 0, error: "缺少 Loomy session token" };
  }

  let summary;
  try {
    summary = await workspaceCall("auth/points-summary", token, { fetchImpl, proxyOptions });
    if (summary && summary.permanent == null && summary.daily == null && !summary.dailyCheckIn) {
      await workspaceCall("points/first-login", token, { method: "POST", body: {}, fetchImpl, proxyOptions }).catch(() => {});
      summary = await workspaceCall("auth/points-summary", token, { fetchImpl, proxyOptions });
    }
  } catch (err) {
    return { ...base, status: "failed", claimedAmount: 0, error: err?.message || String(err) };
  }

  const ci = summary?.dailyCheckIn;
  if (!ci || typeof ci !== "object") {
    return { ...base, status: "no-activity", claimedAmount: 0, message: "未返回每日签到状态" };
  }
  if (ci.status === "claimed") {
    return { ...base, status: "already", claimedAmount: 0, message: "今日已签到" };
  }
  if (ci.status === "inactive") {
    return { ...base, status: "no-activity", claimedAmount: 0, message: "今日签到活动未开启" };
  }
  if (ci.status !== "available") {
    return { ...base, status: "no-activity", claimedAmount: 0, message: `当前签到状态不可领取 (${ci.status})` };
  }

  let businessDate =
    typeof ci.businessDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(ci.businessDate)
      ? ci.businessDate
      : dayKey(deps.nowMs);

  const submit = (date) =>
    workspaceCall("points/daily-check-in", token, {
      method: "POST",
      body: { businessDate: date },
      fetchImpl,
      proxyOptions,
    });

  let result;
  try {
    result = await submit(businessDate);
  } catch (err) {
    if (err.serverCode === "DAILY_CHECK_IN_DATE_CHANGED") {
      try {
        const refreshed = await workspaceCall("auth/points-summary", token, { fetchImpl, proxyOptions });
        const rci = refreshed?.dailyCheckIn;
        if (rci?.status === "claimed") {
          return { ...base, status: "already", claimedAmount: 0, message: "今日已签到" };
        }
        if (rci?.status === "available" && typeof rci.businessDate === "string") {
          businessDate = rci.businessDate;
          result = await submit(businessDate);
        } else {
          return { ...base, status: "failed", claimedAmount: 0, error: err.message };
        }
      } catch (err2) {
        return { ...base, status: "failed", claimedAmount: 0, error: err2?.message || String(err2) };
      }
    } else if (err.serverCode === "FREE_REWARD_VERIFICATION_REQUIRED") {
      return {
        ...base,
        status: "need_captcha",
        claimedAmount: 0,
        message: "今日签到需要安全验证，请在 Loomy 客户端内手动领取",
      };
    } else if (err.serverCode === "FREE_REWARD_REJECTED") {
      return {
        ...base,
        status: "failed",
        claimedAmount: 0,
        error: err.message || "风控限制：当前账号暂不满足领取条件",
      };
    } else {
      return { ...base, status: "failed", claimedAmount: 0, error: err?.message || String(err) };
    }
  }

  const afterCi = result?.dailyCheckIn;
  if (afterCi?.status === "claimed") {
    const amount = Number.isFinite(Number(afterCi.amount)) ? Number(afterCi.amount) : (Number(ci.amount) || 5000);
    return {
      ...base,
      status: "checked-in",
      claimedAmount: amount,
      message: `签到成功 +${amount} 积分`,
    };
  }
  return { ...base, status: "failed", claimedAmount: 0, error: "签到结果暂未确认，请刷新积分" };
}

async function loadSettingsSafe() {
  try {
    const { getSettings } = await import("../../lib/localDb.js");
    return (await getSettings()) || {};
  } catch {
    return {};
  }
}

async function getDoneMap() {
  if (doneMap) return doneMap;
  const settings = await loadSettingsSafe();
  const raw = settings?.loomyDailyDone;
  doneMap = raw && typeof raw === "object" && !Array.isArray(raw) ? { ...raw } : {};
  return doneMap;
}

async function persistDoneMap(nowMs = Date.now()) {
  if (!doneMap) return;
  const today = dayKey(nowMs);
  const pruned = {};
  for (const [id, day] of Object.entries(doneMap)) {
    if (day === today) pruned[id] = day;
  }
  try {
    const { updateSettings } = await import("../../lib/localDb.js");
    await updateSettings({ loomyDailyDone: pruned });
    for (const k of Object.keys(doneMap)) delete doneMap[k];
    Object.assign(doneMap, pruned);
  } catch (err) {
    log.warn("LOOMY_CHECKIN", `Persist daily-done map failed: ${err?.message ?? String(err)}`);
  }
}

export async function runLoomyCheckinTick(deps = {}) {
  const { getProviderConnections } = await import("../../lib/localDb.js");
  const conns = await getProviderConnections();
  const eligible = conns.filter(isEligibleLoomyConnection);
  if (eligible.length === 0) {
    log.debug("LOOMY_CHECKIN", "Tick: no eligible Loomy connections");
    return [];
  }

  const memo = deps.doneMap || (await getDoneMap());
  const today = dayKey(deps.nowMs);
  const results = [];
  const recorded = {};

  for (const conn of eligible) {
    try {
      if (deps.skipIfCheckedToday && memo[conn.id] === today) {
        results.push({
          connectionId: conn.id,
          account: conn.name || conn.displayName || conn.id,
          provider: "loomy",
          status: "already",
          memoized: true,
        });
        continue;
      }

      const checkinFn = deps.checkinConnection || checkinOneLoomy;
      const outcome = await checkinFn(conn, deps);
      results.push(outcome);
      recorded[conn.id] = outcome;

      if (outcome.status === "checked-in" || outcome.status === "already") {
        memo[conn.id] = today;
        log.info("LOOMY_CHECKIN", `${accountLabel(conn)}：${outcome.message || outcome.status}`);
      } else if (outcome.status === "need_captcha") {
        log.info("LOOMY_CHECKIN", `${accountLabel(conn)}：${outcome.message}`);
      } else if (outcome.status === "no-activity") {
        log.debug("LOOMY_CHECKIN", `${accountLabel(conn)}：${outcome.message || "无活动"}`);
      } else {
        log.warn("LOOMY_CHECKIN", `${accountLabel(conn)} 签到失败：${outcome.error || outcome.status}`);
      }
    } catch (err) {
      const failure = {
        connectionId: conn.id,
        account: conn.name || conn.displayName || conn.id,
        provider: "loomy",
        status: "failed",
        error: err?.message || String(err),
      };
      results.push(failure);
      recorded[conn.id] = failure;
      log.warn("LOOMY_CHECKIN", `${accountLabel(conn)} 签到异常：${err?.message || err}`);
    }
  }

  await persistDoneMap(deps.nowMs);
  if (Object.keys(recorded).length > 0) {
    await (deps.recordResults || recordCheckinResults)("loomy", recorded, deps.nowMs);
  }
  return results;
}

async function safeTick(how) {
  try {
    const settings = await loadSettingsSafe();
    if (settings.loomyCheckin !== true) {
      log.debug("LOOMY_CHECKIN", `Scheduled ${how}: setting off, skipping`);
      return;
    }
    const done = await getDoneMap();
    await runLoomyCheckinTick({ skipIfCheckedToday: true, doneMap: done });
    await persistDoneMap();
  } catch (err) {
    log.warn("LOOMY_CHECKIN", `定时签到（${how}）失败：${err?.message ?? String(err)}`);
  }
}

function clearTimer() {
  if (timerHandle) {
    clearTimeout(timerHandle);
    timerHandle = null;
  }
}

function scheduleNext() {
  if (!started) return 0;
  const delayMs = msUntilNextTick();
  clearTimer();
  timerHandle = setTimeout(() => {
    safeTick("tick").finally(() => scheduleNext());
  }, delayMs);
  if (timerHandle && typeof timerHandle.unref === "function") {
    timerHandle.unref();
  }
  return delayMs;
}

export function startLoomyCheckin(opts = {}) {
  if (started) return false;
  if (isNonServerRuntime()) {
    log.debug("LOOMY_CHECKIN", "Skip start outside long-running server runtime");
    return false;
  }
  started = true;
  if (opts.skipBoot !== true) safeTick("boot");
  scheduleNext();
  log.info("LOOMY_CHECKIN", "Loomy 2.0 每日签到调度已启动（全天轮询）");
  return true;
}

export function stopLoomyCheckin() {
  clearTimer();
  if (started) {
    started = false;
    log.info("LOOMY_CHECKIN", "Scheduler stopped");
  }
}
