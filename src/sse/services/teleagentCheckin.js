// TeleAgent（天翼 AI 星辰超级智能体消费端，agent.teleai.com.cn）手动每日签到。
//
// 协议来源（2026-12-17 核对）：
//   anbulang/opencode-teleagent-auth  → lib/portal.mjs, docs/PROTOCOL.md
//   goodtome/magpie-teleagent-login   → lib/portal.mjs, lib/login.mjs
//
// 门户与聊天是两个独立服务：
//   积分/签到：https://agent.teleai.com.cn/meter/super-agent/user/portal
//              鉴权 X-Token: operationToken + userId 头 + Cookie(operToken/operationToken)
//   聊天：    /superCowork/sapi（两步 HMAC，本模块不接）
//
//   GET /companyStore/v2/checkDayTask          当日状态
//   GET /companyStore/checkTask?type=daily_login 领取
//   POST /superCowork/sapi/cowork/auth/token-refresh 聊天 JWT 续期端点（magpie login.mjs）；
//        门户 token 与聊天 JWT 分离，但按要求先尝试该端点，失败提示重新导入。
//
// 幂等：先查后领、领完复查；同一连接并发点击走 in-flight 复用，只打一次 claim。

import { proxyAwareFetch } from "../../../open-sse/utils/proxyFetch.js";
import { resolveConnectionProxyConfig } from "../../lib/network/connectionProxy.js";
import { TELEAGENT_LOGIN_URL } from "../../../open-sse/config/teleagentConfig.js";
import {
  parseTeleagentCredential,
  readTeleagentCredential,
  buildTeleagentRequestCookie,
} from "./teleagentCredential.js";

export { parseTeleagentCredential };

export const TELEAGENT_PORTAL_BASE = "https://agent.teleai.com.cn/meter/super-agent/user/portal";
export const TELEAGENT_STATUS_PATH = "/companyStore/v2/checkDayTask";
export const TELEAGENT_CLAIM_PATH = "/companyStore/checkTask";
export const TELEAGENT_POINTS_PATH = "/points/detail";
export const TELEAGENT_USER_CENTER_PATH = "/companyStore/userCenter";

const DEFAULT_TIMEOUT_MS = 15000;
const AUTH_EXPIRED_CODES = new Set([401, 40101, 40108, 40109, 40112]);

// 同一连接的手动签到串行化：并发双击复用同一个 Promise，避免两条 status 都读到
// 「未签」后各打一次 claim。完成后释放，下一次点击重新走状态门控。
const inflight = new Map();

/** 归一化 checkDayTask 响应；兼容 data / 顶层与 snake_case / camelCase。 */
export function parseDailyStatus(payload) {
  const data = payload?.data ?? payload ?? {};
  const task = data.daily_task ?? data.dailyTask ?? {};
  return {
    visible: task.visible === true,
    claimedToday: task.claimed_today === true || task.claimedToday === true,
    claimable: Number(task.daily_claimable_points ?? task.dailyClaimablePoints ?? 0) || 0,
    totalDays: Number(task.total_claim_days ?? task.totalClaimDays ?? 0) || 0,
    totalPoints: Number(task.total_claimed_points ?? task.totalClaimedPoints ?? 0) || 0,
    buttonText: task.button_text ?? task.buttonText ?? null,
    brandTitle: data.brand_title ?? data.brandTitle ?? null,
  };
}

function isAuthExpired(code, message) {
  if (AUTH_EXPIRED_CODES.has(Number(code))) return true;
  return /未登录|登录.*(过期|失效)|token.*(过期|失效|invalid|expired)/i.test(String(message || ""));
}

async function portalRequest(cred, path, { query, timeoutMs = DEFAULT_TIMEOUT_MS, fetch: providedFetch } = {}) {
  const fetchFn = typeof providedFetch === "function" ? providedFetch : globalThis.fetch;
  const url = new URL(TELEAGENT_PORTAL_BASE + path);
  for (const [key, value] of Object.entries(query || {})) url.searchParams.set(key, String(value));

  const headers = {
    "X-Token": cred.portalToken,
    Accept: "application/json",
    "User-Agent": "Mozilla/5.0 TeleAgent",
    Referer: TELEAGENT_LOGIN_URL,
  };
  if (cred.portalUserId) headers.userId = cred.portalUserId;
  const cookieHeader = buildTeleagentRequestCookie(cred);
  if (cookieHeader) headers.Cookie = cookieHeader;

  let res;
  try {
    res = await fetchFn(url.toString(), {
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    return { ok: false, status: 0, json: null, error: error?.message || "Network error", authExpired: false };
  }

  const text = await res.text().catch(() => "");
  let json = null;
  try { json = JSON.parse(text); } catch { /* 登录页 HTML / 空响应 */ }

  if (res.status === 401 || res.status === 403) {
    return { ok: false, status: res.status, json, error: `HTTP ${res.status}`, authExpired: true };
  }
  if (!res.ok) {
    return { ok: false, status: res.status, json, error: `HTTP ${res.status}`, authExpired: false };
  }
  if (json === null) {
    return {
      ok: false,
      status: res.status,
      json: null,
      error: "响应不是 JSON（登录状态可能已失效）",
      authExpired: true,
    };
  }

  const code = json.code;
  if (code !== undefined && Number(code) !== 200) {
    const message = `${code} ${json.msg ?? json.message ?? ""}`.trim();
    return { ok: false, status: res.status, json, error: message, authExpired: isAuthExpired(code, message) };
  }
  return { ok: true, status: res.status, json, error: null, authExpired: false };
}

/** 归一化 /points/detail：当前积分余额 + 最近到期时间。 */
export function parsePointsDetail(payload) {
  // 兼容 data 包裹与顶层平铺两种返回形态。
  const data = payload?.data ?? payload ?? {};
  // pointsBalance 缺失或非法时返回 null，由调用方改用 userCenter 兜底。
  const balance = Number(data.pointsBalance);
  // 活跃积分分组：用于提取最早到期时间。
  const groups = Array.isArray(data.groups) ? data.groups : [];
  // 遍历所有活跃桶，挑出最早的 effectiveEnd。
  let soonestExpiry = null;
  for (const group of groups) {
    for (const item of group?.active ?? []) {
      const end = item?.effectiveEnd;
      if (typeof end === "string" && end && (soonestExpiry === null || end < soonestExpiry)) {
        soonestExpiry = end;
      }
    }
  }
  return {
    balance: Number.isFinite(balance) && balance >= 0 ? balance : null,
    expiresAt: soonestExpiry,
    userRole: data.userRole ?? null,
  };
}

/** 归一化 /companyStore/userCenter：套餐名 / 余额 / 并发上限 / 到期日。 */
export function parseUserCenter(payload) {
  const data = payload?.data ?? payload ?? {};
  const balance = data.current_points_balance != null ? Number(data.current_points_balance) : null;
  return {
    planName: data.plan_display_name ?? data.planName ?? null,
    balance: Number.isFinite(balance) && balance >= 0 ? balance : null,
    maxConcurrentTasks: data.max_concurrent_tasks ?? data.maxConcurrentTasks ?? null,
    endDate: data.end_date ?? data.endDate ?? null,
  };
}

/** 读取当日签到状态（只读）。 */
export async function fetchTeleagentDailyStatus(cred, deps = {}) {
  const res = await portalRequest(cred, TELEAGENT_STATUS_PATH, deps);
  if (!res.ok) return { ...res, status: null };
  return { ...res, status: parseDailyStatus(res.json) };
}

/** 读取当前积分余额与到期信息（只读）。 */
export async function fetchTeleagentPoints(cred, deps = {}) {
  const res = await portalRequest(cred, TELEAGENT_POINTS_PATH, deps);
  if (!res.ok) return { ...res, points: null };
  return { ...res, points: parsePointsDetail(res.json) };
}

/** 读取账号套餐与余额兜底信息（只读）。 */
export async function fetchTeleagentUserCenter(cred, deps = {}) {
  const res = await portalRequest(cred, TELEAGENT_USER_CENTER_PATH, deps);
  if (!res.ok) return { ...res, center: null };
  return { ...res, center: parseUserCenter(res.json) };
}

async function claimTeleagentDaily(cred, deps = {}) {
  return portalRequest(cred, TELEAGENT_CLAIM_PATH, { ...deps, query: { type: "daily_login" } });
}

const failed = (message, extra = {}) => ({
  status: "failed",
  claimed: false,
  points: 0,
  message,
  error: message,
  ...extra,
});

async function attemptCheckin(cred, fetchFn) {
  const before = await fetchTeleagentDailyStatus(cred, { fetch: fetchFn });
  if (!before.ok) {
    return { ...failed(`读取签到状态失败：${before.error}`), authExpired: before.authExpired };
  }
  if (before.status.claimedToday) {
    return { status: "already", claimed: false, points: 0, message: "今日已签到", authExpired: false };
  }
  if (!before.status.visible) {
    return { ...failed("当前没有签到活动"), authExpired: false };
  }

  const claim = await claimTeleagentDaily(cred, { fetch: fetchFn });
  if (!claim.ok) {
    if (/已领取|已签到|already/i.test(String(claim.error || ""))) {
      return { status: "already", claimed: false, points: 0, message: "今日已签到", authExpired: false };
    }
    return { ...failed(`签到失败：${claim.error}`), authExpired: claim.authExpired };
  }

  const after = await fetchTeleagentDailyStatus(cred, { fetch: fetchFn });
  if (after.ok && !after.status.claimedToday) {
    return { ...failed("领取接口返回成功，但复查仍显示未签到"), authExpired: false };
  }

  const gained = after.ok ? Math.max(0, after.status.totalPoints - before.status.totalPoints) : 0;
  const points = before.status.claimable || gained || 0;
  return {
    status: "checked-in",
    claimed: true,
    points,
    message: points > 0 ? `签到成功，+${points} 积分` : "签到成功",
    authExpired: false,
  };
}

async function runCheckin(connection, deps) {
  const base = {
    connectionId: connection?.id,
    account: connection?.name || connection?.email || connection?.id,
  };
  const credential = readTeleagentCredential(connection);
  if (!credential.portalToken) {
    return { ...base, ...failed("未导入 operationToken / Cookie —— 在供应商页粘贴门户凭据（与聊天 SSO JWT 分开）") };
  }

  let fetchFn = deps.fetch;
  if (typeof fetchFn !== "function") {
    try {
      const proxyOptions = await resolveConnectionProxyConfig(connection.providerSpecificData || {});
      fetchFn = (url, init) => proxyAwareFetch(url, init, proxyOptions);
    } catch {
      fetchFn = (url, init) => fetch(url, init);
    }
  }

  const outcome = await attemptCheckin(credential, fetchFn);
  if (!outcome.authExpired) return { ...base, ...outcome, authExpired: undefined };

  // 门户 token 过期只提示重新授权门户凭据；聊天 JWT 的续期由执行器单独负责，
  // 两者不互相清除（TA-REQ-003/008）。旧版「用 operationToken 调 token-refresh」
  // 已下线：那个端点刷的是聊天 JWT，拿门户 token 去调只会 401/风控。
  return {
    ...base,
    ...failed("门户登录凭据已过期（operationToken）。请在供应商页重新授权或重新导入门户 Cookie；聊天凭据不受影响。"),
    authExpired: true,
  };
}

/**
 * 单连接手动签到入口。并发调用同一 connection.id 复用 in-flight promise。
 * @returns {Promise<{connectionId:string, account:string, status:"already"|"checked-in"|"failed",
 *                    claimed:boolean, points:number, message:string, error?:string, refreshedCookie?:string}>}
 */
export function checkinTeleagentConnection(connection, deps = {}) {
  const key = connection?.id || "teleagent";
  if (inflight.has(key)) return inflight.get(key);
  const task = runCheckin(connection, deps).finally(() => inflight.delete(key));
  inflight.set(key, task);
  return task;
}
