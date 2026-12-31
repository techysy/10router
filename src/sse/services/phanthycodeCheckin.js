import { claimPhanthyDailyLogin, phanthyDeviceData } from "open-sse/shared/phanthycode/auth.js";
import { isNeedsReauthCooling } from "open-sse/services/accountFallback.js";
import { beijingDayKey, recordCheckinResults } from "./checkinStatus.js";
import * as log from "../utils/logger.js";

const TICK_MS = 2 * 60 * 60 * 1000;
const JITTER_MS = 10 * 60 * 1000;

export function isEligiblePhanthyCodeConnection(conn) {
  // Routing can be disabled independently of daily rewards.
  return conn?.provider === "phanthycode" && !conn.external && Boolean(conn.id) &&
    [conn.accessToken, conn.apiKey, conn.refreshToken].some((v) => typeof v === "string" && v.trim());
}

function loginResult(result) {
  const day = result.dayKey;
  if (result.outcome === "claimed" && result.credit > 0) {
    return { day, status: "checked-in", claimedAmount: result.credit, message: "签到成功 +" + result.credit + " 积分" };
  }
  if (result.outcome === "done") {
    return { day, status: "already", claimedAmount: 0, message: "今日已领取" };
  }
  // Never persist raw upstream messages, credentials or exception text.
  const messages = {
    inactive: "缺少设备凭证，请重新授权 PhanthyCode",
    signIn: "登录已失效，请重新授权 PhanthyCode",
    forbidden: "PhanthyCode 拒绝领取，请检查账号和设备授权（403）",
    insufficient: "PhanthyCode 账号不满足领取条件（402）",
  };
  const message = result.code === "grant_unconfirmed" ? "暂未确认积分到账，请稍后重试"
    : messages[result.outcome] || (result.status ? "领取失败（HTTP " + result.status + "）" : "签到请求失败，请稍后重试");
  return { day, status: "failed", claimedAmount: 0, message };
}

export async function recordPhanthyCodeLogin(id, result) {
  const row = loginResult(result);
  await recordCheckinResults("phanthycode", { [id]: row });
  return { connectionId: id, ...row };
}

async function claimForConnection(conn) {
  const device = phanthyDeviceData(conn);
  if (!device.phanthyInstallationId || !device.phanthyIdentitySecret) return { outcome: "inactive" };
  const { resolveConnectionProxyConfig } = await import("@/lib/network/connectionProxy.js");
  const proxyOptions = await resolveConnectionProxyConfig(conn.providerSpecificData);
  const result = conn.accessToken || conn.apiKey
    ? await claimPhanthyDailyLogin(conn, { proxyOptions })
    : { outcome: "signIn" };
  if (result.outcome !== "signIn" || !conn.refreshToken) return result;

  // Reuse the gateway's refresh lock and persistence for rotating OAuth tokens.
  const { checkAndRefreshToken } = await import("./tokenRefresh.js");
  const fresh = await checkAndRefreshToken("phanthycode", { ...conn, proxyOptions }, { force: true });
  if (!fresh.accessToken || fresh.accessToken === conn.accessToken) return result;
  return claimPhanthyDailyLogin(fresh, { proxyOptions });
}

export async function runPhanthyCodeCheckinTick({ skipIfCheckedToday = true } = {}) {
  const { getSettings, getProviderConnections } = await import("../../lib/localDb.js");
  const [settings, connections] = await Promise.all([getSettings(), getProviderConnections()]);
  const records = settings.checkinLastResults?.phanthycode || {};
  const results = [];
  for (const conn of connections) {
    if (!isEligiblePhanthyCodeConnection(conn) || isNeedsReauthCooling(conn)) continue;
    const saved = records[conn.id];
    if (skipIfCheckedToday && saved?.day === beijingDayKey() && ["checked-in", "already"].includes(saved.status)) {
      results.push({ connectionId: conn.id, status: "already", memoized: true });
      continue;
    }
    let result;
    try {
      result = await claimForConnection(conn);
    } catch {
      result = { outcome: "failed" };
    }
    results.push(await recordPhanthyCodeLogin(conn.id, result));
  }
  return results;
}

let timer = null;
let generation = 0;
let started = false;

async function scheduledTick(run) {
  try {
    const { getSettings } = await import("../../lib/localDb.js");
    const settings = await getSettings();
    if (run !== generation) return;
    if (settings.phanthycodeCheckin !== true) return stopPhanthyCodeCheckin();
    await runPhanthyCodeCheckinTick();
  } catch {
    log.warn("PHANTHYCODE_CHECKIN", "定时签到失败，等待下次重试");
  } finally {
    if (run === generation && started) {
      timer = setTimeout(() => scheduledTick(run), TICK_MS + Math.floor(Math.random() * JITTER_MS));
      timer.unref?.();
    }
  }
}

export function startPhanthyCodeCheckin() {
  if (started || typeof window !== "undefined" || process.env.NEXT_RUNTIME === "edge" ||
      ["phase-production-build", "phase-export", "phase-static"].includes(process.env.NEXT_PHASE)) return false;
  started = true;
  void scheduledTick(++generation);
  return true;
}

export function stopPhanthyCodeCheckin() {
  generation++;
  started = false;
  clearTimeout(timer);
  timer = null;
}
