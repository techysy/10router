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

import crypto from "crypto";
import { proxyAwareFetch } from "../../../open-sse/utils/proxyFetch.js";
import { resolveConnectionProxyConfig } from "../../lib/network/connectionProxy.js";

export const TELEAGENT_PORTAL_BASE = "https://agent.teleai.com.cn/meter/super-agent/user/portal";
export const TELEAGENT_STATUS_PATH = "/companyStore/v2/checkDayTask";
export const TELEAGENT_CLAIM_PATH = "/companyStore/checkTask";
export const TELEAGENT_TOKEN_REFRESH_URL = "https://agent.teleai.com.cn/superCowork/sapi/cowork/auth/token-refresh";

const DEFAULT_TIMEOUT_MS = 15000;
const APP_VERSION = "3.0.1";
const AUTH_EXPIRED_CODES = new Set([401, 40101, 40108, 40109, 40112]);

// 同一连接的手动签到串行化：并发双击复用同一个 Promise，避免两条 status 都读到
// 「未签」后各打一次 claim。完成后释放，下一次点击重新走状态门控。
const inflight = new Map();

function decodeJwtPayload(token) {
  const payload = String(token || "").split(".")[1];
  if (!payload) return null;
  try {
    const normalized = payload.replace(/-/g, "+").replace(/_/g, "/");
    return JSON.parse(Buffer.from(normalized, "base64").toString("utf8"));
  } catch {
    return null;
  }
}

function unquote(value) {
  const text = String(value || "").trim();
  return /^".*"$/.test(text) ? text.slice(1, -1) : text;
}

/**
 * 解析用户粘贴的凭据：完整 Cookie 头或裸 operationToken。
 * userId 优先取 Cookie 里的 userId，其次从 operationToken JWT 的常见 claim 推导。
 */
export function parseTeleagentCredential(input) {
  const raw = typeof input === "string" ? input.trim() : "";
  if (!raw) return { operationToken: "", operToken: "", userId: "", cookieHeader: "" };

  const stripped = raw.replace(/^cookie:\s*/i, "").trim();
  const jar = {};
  const looksLikeCookie = /(?:^|[;\s])(operationToken|operToken|userId|x-token|accessToken)\s*=/i.test(stripped);
  if (looksLikeCookie) {
    for (const chunk of stripped.split(/[;\n]/)) {
      const idx = chunk.indexOf("=");
      if (idx <= 0) continue;
      const name = chunk.slice(0, idx).trim();
      const value = unquote(chunk.slice(idx + 1));
      if (name && value) jar[name] = value;
    }
  }

  let operationToken = jar.operationToken || jar["x-token"] || jar.accessToken || "";
  if (!operationToken) operationToken = stripped.replace(/^bearer\s+/i, "").trim();

  const claims = decodeJwtPayload(operationToken) || {};
  const userInfo = claims.userInfo || claims.user || {};
  const userId = String(
    jar.userId
    || claims.userId
    || claims.accountId
    || claims.uid
    || userInfo.userId
    || userInfo.accountId
    || "",
  );

  return {
    operationToken,
    operToken: jar.operToken || "",
    userId,
    cookieHeader: buildRequestCookieHeader({ operationToken, operToken: jar.operToken || "" }),
  };
}

// 发给门户的 Cookie 只带参考实现里的两个键；userId 走独立请求头。
function buildRequestCookieHeader({ operationToken, operToken }) {
  const parts = [];
  if (operToken) parts.push(`operToken=${operToken}`);
  if (operationToken) parts.push(`operationToken=${operationToken}`);
  return parts.join("; ");
}

/** 续期成功后落库用的可再解析格式（userId 也写进去，避免下次丢失）。 */
export function buildCredentialCookieString({ operationToken, operToken, userId }) {
  const parts = [`operationToken=${operationToken}`];
  if (operToken) parts.push(`operToken=${operToken}`);
  if (userId) parts.push(`userId=${userId}`);
  return parts.join("; ");
}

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
    "X-Token": cred.operationToken,
    Accept: "application/json",
    "User-Agent": "Mozilla/5.0 TeleAgent",
    Referer: "https://agent.teleai.com.cn/teleagent-space",
  };
  if (cred.userId) headers.userId = cred.userId;
  const cookieHeader = buildRequestCookieHeader(cred);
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

/** 读取当日签到状态（只读）。 */
export async function fetchTeleagentDailyStatus(cred, deps = {}) {
  const res = await portalRequest(cred, TELEAGENT_STATUS_PATH, deps);
  if (!res.ok) return { ...res, status: null };
  return { ...res, status: parseDailyStatus(res.json) };
}

async function claimTeleagentDaily(cred, deps = {}) {
  return portalRequest(cred, TELEAGENT_CLAIM_PATH, { ...deps, query: { type: "daily_login" } });
}

/**
 * 聊天 JWT 续期端点（magpie login.mjs 口径）。门户 token 与聊天 JWT 分离，
 * 这里按需求先尝试；响应没有 accessToken 或非 2xx 一律视为失败。
 */
export async function refreshTeleagentToken(token, deps = {}) {
  const fetchFn = deps.fetch;
  if (typeof fetchFn !== "function") return { ok: false, error: "No fetch available" };
  const deviceId = crypto.createHash("sha256").update(`teleagent-device:${token}`).digest("hex").slice(0, 12);
  try {
    const res = await fetchFn(TELEAGENT_TOKEN_REFRESH_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Token": token,
        "X-Timestamp": String(Math.floor(Date.now() / 1000)),
        "X-Nonce": crypto.randomUUID(),
        "X-App-Version": APP_VERSION,
        "X-OS-Type": process.platform,
        "X-SuperAgent-Device-Id": deviceId,
        "User-Agent": "super-agent/1.0",
      },
      body: "",
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    });
    const json = await res.json().catch(() => null);
    const data = json?.data ?? {};
    const nextToken = data.accessToken || data.token || "";
    if (!res.ok || !nextToken) {
      return { ok: false, status: res.status, error: `续期失败：HTTP ${res.status}（可能需要重新导入）` };
    }
    return { ok: true, token: String(nextToken), expiresIn: data.expiresIn ?? null };
  } catch (error) {
    return { ok: false, status: 0, error: `续期失败：${error?.message || "Network error"}` };
  }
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
  const credential = parseTeleagentCredential(connection?.apiKey || connection?.accessToken);
  if (!credential.operationToken) {
    return { ...base, ...failed("未导入 operationToken / Cookie —— 在供应商页的 Cookie Value 中粘贴门户凭据") };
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

  let outcome = await attemptCheckin(credential, fetchFn);
  if (!outcome.authExpired) return { ...base, ...outcome, authExpired: undefined };

  const refresh = await refreshTeleagentToken(credential.operationToken, { fetch: fetchFn });
  if (!refresh.ok) {
    return {
      ...base,
      ...failed("签到凭据已过期，自动续期失败，请重新导入 operationToken / Cookie"),
      authExpired: true,
    };
  }

  const renewed = { ...credential, operationToken: refresh.token };
  outcome = await attemptCheckin(renewed, fetchFn);
  if (outcome.authExpired) {
    return {
      ...base,
      ...failed("签到凭据已过期，续期后仍无效，请重新导入 operationToken / Cookie"),
      authExpired: true,
    };
  }
  return { ...base, ...outcome, authExpired: undefined, refreshedCookie: buildCredentialCookieString(renewed) };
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
