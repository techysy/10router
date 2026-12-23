// LobsterAI（有道龙虾）每日积分礼 — 自动签到调度器（与 quworkCheckin 同构）。
//
// 状态门控：slot → context（state.claimedToday）→ 未签才 POST actions/check_in，
// 绝不盲打（见 open-sse/shared/lobsterai/account.js lobsterAIDailyCheckin）。
// 同一轮顺带检查一次性「登录送积分」启动弹窗（placement=desktop_startup_modal，
// containerApiVersion=3，win32/darwin 各查一次）：有 active 且可领取的
// one_time_credit_reward 活动才 POST actions/claim，否则 no-op。
// 当日闭环（checked-in / already）的连接 memoize 到设置项 lobsteraiDailyDone，
// 当天不再重复；失败 / unavailable 不记，下一轮再试。Scheduler ticks every
// ~2h (+ jitter). Setting key: lobsteraiCheckin（实验功能页开关，默认关闭）。
//
// 网络：连接的通用代理配置（resolveConnectionProxyConfig），未配置时走全局
// fetch。access token 失效（401 / code 40100）时用 lobsterai 刷新器续期一次
// 再重试——刷新会轮换 access + refresh 两枚 JWT，必须整对回写。
import * as log from "../utils/logger.js";
import { recordCheckinResults } from "./checkinStatus.js";

const TICK_MS = 2 * 60 * 60 * 1000;
const TICK_JITTER_MS = 10 * 60 * 1000;

let started = false;
let timerHandle = null;

function isNonServerRuntime() {
  if (typeof window !== "undefined") return true;
  const phase = process.env.NEXT_PHASE || "";
  if (phase === "phase-production-build" || phase === "phase-export" || phase === "phase-static") return true;
  if (process.env.NEXT_RUNTIME === "edge") return true;
  return false;
}

/** LobsterAI 活动的 periodKey 按北京时间（UTC+8）切日。 */
export function lobsteraiDayKey(nowMs = Date.now()) {
  return new Date(nowMs + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

export function isEligibleLobsterAIConnection(conn) {
  // 签到是账号动作而非路由动作：用户手动禁用的连接（isActive === false）同样参与。
  if (!conn || conn.external) return false;
  if (conn.provider !== "lobsterai") return false;
  return Boolean(String(conn.accessToken || "").trim() || String(conn.refreshToken || "").trim());
}

function label(conn) {
  return `LobsterAI: ${conn.name || conn.displayName || conn.email || String(conn.id || "?").slice(0, 8)}`;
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

async function defaultPersistTokens(conn, refreshed) {
  const { updateProviderCredentials } = await import("./tokenRefresh.js");
  await updateProviderCredentials(conn.id, refreshed);
}

async function defaultPersistResult(conn, patch) {
  const { getProviderConnectionById, updateProviderConnection } = await import("../../lib/localDb.js");
  const latest = (await getProviderConnectionById(conn.id)) || conn;
  await updateProviderConnection(conn.id, {
    providerSpecificData: { ...(latest.providerSpecificData || {}), ...patch },
  });
}

/**
 * Run `fn(token)`; on a 401 refresh the pair once (rotating both JWTs) and retry.
 * Exported for the invite route (same renewal semantics).
 */
export async function withLobsterAIToken(conn, fn, { proxyOptions = null, persistTokens = defaultPersistTokens } = {}) {
  let token = conn.accessToken;
  try {
    if (!token) throw Object.assign(new Error("no access token"), { status: 401 });
    return await fn(token);
  } catch (e) {
    if (e?.status !== 401) throw e;
    const { refreshLobsterAIToken } = await import("open-sse/shared/lobsterai/auth.js");
    const refreshed = await refreshLobsterAIToken(conn.refreshToken, log, proxyOptions);
    if (!refreshed?.accessToken) {
      throw new Error("LobsterAI 登录已失效且续期失败，请重新登录该连接");
    }
    await persistTokens(conn, refreshed);
    conn.accessToken = refreshed.accessToken;
    conn.refreshToken = refreshed.refreshToken || conn.refreshToken;
    token = refreshed.accessToken;
    return fn(token);
  }
}

/**
 * Check in today for one connection (manual card button + scheduler).
 * `deps` lets tests / one-off scripts swap the DB writes and proxy lookup.
 * @returns {{claimed:boolean, outcome:"checked-in"|"already"|"unavailable"|"failed"|"ineligible",
 *            creditsGranted:number, claimedDays:number, expiresAt:string|null, message:string}}
 */
export async function claimLobsterAIDaily(conn, deps = {}) {
  if (!isEligibleLobsterAIConnection(conn)) {
    return { claimed: false, outcome: "ineligible", creditsGranted: 0, claimedDays: 0, expiresAt: null, message: "该连接没有可用的 LobsterAI 登录凭据" };
  }
  const { lobsterAIDailyCheckin, lobsterAIStartupCreditClaim } = await import("open-sse/shared/lobsterai/account.js");
  const proxyOptions = deps.proxyOptions !== undefined ? deps.proxyOptions : await proxyOptionsFor(conn);
  const persistTokens = deps.persistTokens || defaultPersistTokens;
  const persistResult = deps.persistResult || defaultPersistResult;
  // Daily check-in and the one-time startup "login bonus" run on the same
  // token; each failure stays its own (a 401 still triggers the shared refresh).
  let pair;
  try {
    pair = await withLobsterAIToken(conn, async (token) => {
      let daily = null;
      let dailyError = null;
      try {
        daily = await lobsterAIDailyCheckin(token, { proxyOptions });
      } catch (e) {
        if (e?.status === 401) throw e;
        dailyError = e;
      }
      let startup;
      try {
        startup = await lobsterAIStartupCreditClaim(token, { proxyOptions });
      } catch (e) {
        if (e?.status === 401) throw e;
        startup = { status: "failed", creditsGranted: 0, activityCode: null, expiresAt: null, message: e?.message || String(e) };
      }
      return { daily, dailyError, startup };
    }, { proxyOptions, persistTokens });
  } catch (e) {
    return { claimed: false, outcome: "failed", creditsGranted: 0, claimedDays: 0, expiresAt: null, message: e?.message || String(e), startupCredit: null };
  }
  const { daily: r, dailyError, startup } = pair;
  const startupCredit = {
    status: startup.status,
    creditsGranted: startup.creditsGranted || 0,
    activityCode: startup.activityCode || null,
    expiresAt: startup.expiresAt || null,
    message: startup.message,
  };
  const startupNote = startup.status === "claimed" || startup.status === "failed" ? startup.message : "";
  const outcome = dailyError ? "failed" : r.status;
  const dailyMessage = dailyError ? (dailyError?.message || String(dailyError)) : r.message;
  const result = {
    claimed: outcome === "checked-in",
    outcome,
    creditsGranted: dailyError ? 0 : r.claimedAmount || 0,
    claimedDays: dailyError ? 0 : r.claimedDays || 0,
    expiresAt: dailyError ? null : r.expiresAt || null,
    message: [dailyMessage, startupNote].filter(Boolean).join("；"),
    startupCredit,
  };
  try {
    await persistResult(conn, {
      lobsteraiLastCheckin: {
        day: lobsteraiDayKey(),
        outcome,
        creditsGranted: result.creditsGranted,
        claimedDays: result.claimedDays,
        message: result.message,
        at: new Date().toISOString(),
      },
      ...(startup.status === "claimed" || startup.status === "already"
        ? {
            lobsteraiStartupCredit: {
              activityCode: startupCredit.activityCode,
              status: startup.status,
              creditsGranted: startupCredit.creditsGranted,
              expiresAt: startupCredit.expiresAt,
              at: new Date().toISOString(),
            },
          }
        : {}),
    });
  } catch { /* best-effort */ }
  return result;
}

export async function runLobsterAICheckinTick({ skipIfCheckedToday = true, nowMs = Date.now() } = {}) {
  const { getProviderConnections, getSettings, updateSettings } = await import("../../lib/localDb.js");
  const conns = ((await getProviderConnections({ provider: "lobsterai" })) || []).filter(isEligibleLobsterAIConnection);
  if (conns.length === 0) return [];
  const settings = (await getSettings()) || {};
  const today = lobsteraiDayKey(nowMs);
  const raw = settings.lobsteraiDailyDone && typeof settings.lobsteraiDailyDone === "object" ? settings.lobsteraiDailyDone : {};
  const done = Object.fromEntries(Object.entries(raw).filter(([, d]) => d === today));
  const results = [];
  const recorded = {};
  for (const conn of conns) {
    if (skipIfCheckedToday && done[conn.id] === today) continue;
    const r = await claimLobsterAIDaily(conn);
    // status / claimedAmount / error: the provider page's shared "Claim
    // Credits" header button (handleQoderCheckin) reads this shape.
    const status = r.outcome === "checked-in" || r.outcome === "already" ? r.outcome
      : r.outcome === "unavailable" ? "no-activity" : "failed";
    const totalClaimed = r.creditsGranted + (r.startupCredit?.status === "claimed" ? r.startupCredit.creditsGranted : 0);
    results.push({
      id: conn.id,
      label: label(conn),
      ...r,
      status,
      // Header button total includes a one-time startup bonus claimed this run.
      claimedAmount: totalClaimed,
      ...(status === "failed" ? { error: `${label(conn)}: ${r.message}` } : {}),
    });
    recorded[conn.id] = {
      status: r.outcome,
      claimedAmount: totalClaimed,
      message: r.message,
    };
    if (r.outcome === "checked-in" || r.outcome === "already") {
      done[conn.id] = today;
      log.info("LOBSTERAI_CHECKIN", `${label(conn)}：${r.message}`);
    } else {
      log.warn("LOBSTERAI_CHECKIN", `${label(conn)}：${r.message}`);
    }
  }
  try {
    await updateSettings({ lobsteraiDailyDone: done });
  } catch (e) {
    log.warn("LOBSTERAI_CHECKIN", `persist daily-done failed: ${e?.message || e}`);
  }
  if (Object.keys(recorded).length > 0) {
    await recordCheckinResults("lobsterai", recorded, nowMs);
  }
  return results;
}

async function safeTick(how) {
  try {
    const { getSettings } = await import("../../lib/localDb.js");
    if (((await getSettings()) || {}).lobsteraiCheckin !== true) return;
    await runLobsterAICheckinTick({ skipIfCheckedToday: true });
  } catch (err) {
    log.warn("LOBSTERAI_CHECKIN", `定时签到（${how}）失败：${err?.message ?? String(err)}`);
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

/** Start the scheduler: immediate boot pass, then every ~2h. */
export function startLobsterAICheckin() {
  if (started) return false;
  if (isNonServerRuntime()) return false;
  started = true;
  safeTick("boot");
  scheduleNext();
  return true;
}

export function stopLobsterAICheckin() {
  if (!started) return false;
  started = false;
  if (timerHandle) clearTimeout(timerHandle);
  timerHandle = null;
  return true;
}
