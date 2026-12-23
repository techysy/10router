// AutoClaw（智谱澳龙）account-plane + chat shaping helpers.
//
// Pure functions + thin fetch wrappers, no DB access: routes / refresh
// handlers / executors own persistence. Every network helper takes
// `{ fetchImpl, proxyOptions }` so tests can stub the wire.
//
// Envelope rule (official client: `if (envelope.code === 0)`): the account
// plane answers HTTP 200 for business failures too — success is judged on
// body.code, never on the HTTP status.

import crypto from "node:crypto";
import { proxyAwareFetch } from "../../utils/proxyFetch.js";
import {
  AUTOCLAW_APP_ID,
  AUTOCLAW_APP_KEY,
  AUTOCLAW_PRODUCT,
  AUTOCLAW_SOURCE_ID,
  AUTOCLAW_CN_SOURCE_ID,
  AUTOCLAW_REGIONS,
  AUTOCLAW_PATHS,
  AUTOCLAW_REFRESH_FALLBACK_CODE,
  AUTOCLAW_DAILY_SIGNIN_TASK,
  AUTOCLAW_ACCEL_HOST,
  AUTOCLAW_CHECKIN_FAIL_CODES,
  AUTOCLAW_OAUTH_HOSTS,
  AUTOCLAW_OAUTH_TRUSTED_DOMAINS,
  AUTOCLAW_OAUTH_VENDORS,
  AUTOCLAW_BUSINESS_CODES,
  AUTOCLAW_HTTP_TIMEOUT_MS,
  AUTOCLAW_CHECKIN_TIMEOUT_MS,
  AUTOCLAW_FALLBACK_EXPIRES_IN_S,
  AUTOCLAW_BANNER,
  AUTOCLAW_FORBIDDEN_FIELDS,
  AUTOCLAW_STRIP_FIELDS,
  AUTOCLAW_FOREIGN_IDENTITY_PHRASES,
  AUTOCLAW_FOREIGN_IDENTITY_REPLACEMENT,
  AUTOCLAW_FOREIGN_IDENTITY_REPLACEMENTS,
  AUTOCLAW_REASONING_LEVELS,
  AUTOCLAW_DEFAULT_MODEL,
  stripAutoclawModelPrefix,
} from "./constants.js";

export class AutoclawApiError extends Error {
  constructor(message, { code = null, status = null, data = null, signIn = null } = {}) {
    super(message);
    this.name = "AutoclawApiError";
    this.code = code;
    this.status = status;
    this.data = data;
    // "expired" = the login itself is dead (re-authorization required)
    this.signIn = signIn;
  }
}

// ── Token helpers ───────────────────────────────────────────────────────────

/** Strip any (possibly repeated) "Bearer " prefix: desktop-exported tokens carry one. */
export function bareToken(value) {
  let t = String(value ?? "").trim();
  while (t.toLowerCase().startsWith("bearer ")) t = t.slice(7).trim();
  return t;
}

/** Decode a JWT payload without verifying (only our own account's claims). */
export function jwtPayload(token) {
  const part = bareToken(token).split(".")[1];
  if (!part) return null;
  try {
    return JSON.parse(Buffer.from(part.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
  } catch {
    return null;
  }
}

export function jwtClaim(token, key) {
  const payload = jwtPayload(token);
  return payload && Object.prototype.hasOwnProperty.call(payload, key) ? payload[key] : undefined;
}

/**
 * Which source_id an account-plane request body must carry — FOLLOWS THE
 * REGION, never a constant (CreditDaddy issue #78's root cause).
 *
 * The account plane (/userapi/v1/refresh etc.) mints the outgoing token
 * family from the request body's source_id:
 *   "agent"    → agentaccess_token / agentrefresh_token (CN family)
 *   "autoclaw" → autoclaw* (intl family)
 * and the downstream region check (autoclawRegionOfToken) reads that very
 * prefix (agent* = CN). Sending the constant "autoclaw" for a CN account
 * therefore mints its refreshed access into the intl family → region flips
 * to intl → chat hits the wrong domain → [401] Invalid token → gateway
 * refresh-failed ×3 → account lock loop (observed for 4 straight days).
 *
 * Live-verified 2026-12-07: same CN refresh token, same CN host, same
 * device_id, only the body's source_id differs — "agent" mints
 * agentaccess_token (region chain intact), "autoclaw" mints autoclaw*
 * (everything 401s afterwards).
 */
export function autoclawSourceId(region) {
  return region === "cn" ? AUTOCLAW_CN_SOURCE_ID : AUTOCLAW_SOURCE_ID;
}

/**
 * Which account system a token belongs to: JWT source_id starting with
 * "agent" = CN (SMS); any other source_id = intl (OAuth); undecodable =
 * null (caller falls back to the connection's provider id).
 */
export function autoclawRegionOfToken(token) {
  const sid = jwtClaim(token, "source_id");
  if (typeof sid !== "string" || !sid) return null;
  return /^agent/i.test(sid) ? "cn" : "intl";
}

/**
 * Region for a connection.
 * 1. refresh-token claim (reliable: CN refresh tokens carry source_id agent*).
 * 2. access-token claim only when it says CN — a non-agent access claim proves
 *    nothing (intl refreshes mint autoclawaccess_token, and a CN token that was
 *    refreshed through the pre-#78 body still does, so it must not flip the
 *    card; usage callers often pass only the access token).
 * 3. providerSpecificData.region ("cn" | "intl") when set.
 * 4. provider id: autoclaw-cn → cn, otherwise intl.
 */
export function autoclawRegionFor(provider, credentials = {}) {
  const fromRefresh = autoclawRegionOfToken(credentials?.refreshToken);
  if (fromRefresh) return fromRefresh;
  if (autoclawRegionOfToken(credentials?.accessToken) === "cn") return "cn";
  const psdRegion = credentials?.providerSpecificData?.region;
  if (psdRegion === "cn" || psdRegion === "intl") return psdRegion;
  return provider === "autoclaw-cn" ? "cn" : "intl";
}

export function autoclawRegionConfig(region) {
  return AUTOCLAW_REGIONS[region === "cn" ? "cn" : "intl"];
}

/** Account hosts to try, home region first (refresh host matching rule). */
export function autoclawHostOrder(region) {
  return region === "cn"
    ? [AUTOCLAW_REGIONS.cn.accountHost, AUTOCLAW_REGIONS.intl.accountHost]
    : [AUTOCLAW_REGIONS.intl.accountHost, AUTOCLAW_REGIONS.cn.accountHost];
}

/** epoch-ms expiry from the access JWT; falls back to expires_in / 5h. */
export function autoclawExpiresIn(data) {
  const exp = jwtClaim(data?.access_token, "exp");
  if (typeof exp === "number" && Number.isFinite(exp) && exp > 0) {
    return Math.max(1, Math.floor(exp - Date.now() / 1000));
  }
  const ei = Number(data?.expires_in);
  return Number.isFinite(ei) && ei > 0 ? ei : AUTOCLAW_FALLBACK_EXPIRES_IN_S;
}

/**
 * Stable per-install device id (64 hex, the official client's shape). The
 * account plane binds device_id into the JWT and re-checks it on refresh, so
 * oauth-url / oauth-login / sms-login / refresh must all send the same one.
 */
export async function autoclawDeviceId() {
  // Lazy: this module sits on DefaultExecutor's import chain (via the refresh
  // handlers) — a static node-machine-id import would load the native-id
  // probe into every executor consumer.
  const { getConsistentMachineId } = await import("../machineId.js");
  const seed = await getConsistentMachineId("autoclaw-device-id");
  return crypto.createHash("sha256").update(`autoclaw:${seed}`).digest("hex");
}

// ── Headers ─────────────────────────────────────────────────────────────────

/** Official client X-Tm: win | mac | linux-x64 (bare "linux" → overseas 403). */
export function autoclawPlatformTm(platform = process.platform) {
  if (platform === "win32") return "win";
  if (platform === "darwin") return "mac";
  return "linux-x64";
}

export function autoclawUserAgent(region) {
  return `AutoClaw/${autoclawRegionConfig(region).version}`;
}

/** X-Auth-* managed-layer signature: md5(appId&ts&appKey), recomputed per call. */
export function autoclawSignHeaders(nowMs = Date.now()) {
  const ts = String(Math.floor(nowMs / 1000));
  return {
    "X-Auth-Appid": AUTOCLAW_APP_ID,
    "X-Auth-TimeStamp": ts,
    "X-Auth-Sign": crypto.createHash("md5").update(`${AUTOCLAW_APP_ID}&${ts}&${AUTOCLAW_APP_KEY}`).digest("hex"),
  };
}

/** Client identity headers (managed layer). Never X-Harness-Type: 406 on 2.x. */
export function autoclawIdentityHeaders(region) {
  const cfg = autoclawRegionConfig(region);
  return {
    "User-Agent": autoclawUserAgent(region),
    "X-Version": cfg.version,
    "X-Tm": autoclawPlatformTm(),
    "X-Product": AUTOCLAW_PRODUCT,
    "X-Channel": cfg.channel,
    "X-Lang": "zh-CN",
    "X-Client-Type": "pc",
  };
}

/** Account-plane headers (login / refresh / wallets / tasks). */
export function autoclawBizHeaders(region, accessToken = null) {
  const headers = {
    "Content-Type": "application/json",
    Accept: "*/*",
    ...autoclawIdentityHeaders(region),
    ...autoclawSignHeaders(),
    "X-Trace-Id": crypto.randomBytes(8).toString("hex"),
    Origin: "http://localhost:18432",
    Referer: "http://localhost:18432/",
  };
  if (accessToken) headers.Authorization = `Bearer ${bareToken(accessToken)}`;
  return headers;
}

// ── Envelope ────────────────────────────────────────────────────────────────

function defaultFetch(proxyOptions) {
  return (url, init) => proxyAwareFetch(url, init, proxyOptions);
}

export function explainAutoclawCode(code) {
  const n = Number(code);
  return Number.isInteger(n) ? AUTOCLAW_BUSINESS_CODES[n] || null : null;
}

/**
 * POST an account-plane endpoint with source_id + device_id merged into the
 * body. Returns `data` on code===0; throws AutoclawApiError otherwise.
 */
export async function autoclawPost(host, path, payload, {
  region = "intl",
  accessToken = null,
  deviceId = null,
  fetchImpl = null,
  proxyOptions = null,
} = {}) {
  const doFetch = fetchImpl || defaultFetch(proxyOptions);
  const body = {
    ...(payload || {}),
    source_id: autoclawSourceId(region),
    device_id: deviceId || (await autoclawDeviceId()),
  };
  let res;
  let text = "";
  try {
    res = await doFetch(`${host}${path}`, {
      method: "POST",
      headers: autoclawBizHeaders(region, accessToken),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(AUTOCLAW_HTTP_TIMEOUT_MS),
    });
    text = await res.text();
  } catch (e) {
    throw new AutoclawApiError(`AutoClaw 账号面请求失败: ${e?.message || e}`);
  }
  let env = null;
  try { env = text ? JSON.parse(text) : null; } catch { env = null; }
  if (!env || typeof env !== "object") {
    const dead = res.status === 401 || res.status === 403;
    throw new AutoclawApiError(
      `AutoClaw 账号面返回非 JSON（HTTP ${res.status}）: ${String(text).slice(0, 120)}`,
      { status: res.status, signIn: dead ? "expired" : null },
    );
  }
  if (env.code !== 0) {
    const reason = explainAutoclawCode(env.code);
    const msg = reason ? `${reason}${env.msg ? `（上游：${env.msg}）` : ""}` : env.msg || `AutoClaw 业务失败 (code ${env.code})`;
    throw new AutoclawApiError(msg, { code: env.code ?? null, status: res.status, data: env });
  }
  return env.data && typeof env.data === "object" ? env.data : {};
}

/** Login / refresh response → normalized pair (snake_case upstream). */
export function autoclawTokenFields(data, fallbackRefresh = null) {
  const accessToken = bareToken(data?.access_token);
  if (!accessToken) throw new AutoclawApiError("AutoClaw 响应里没有 access_token", { data });
  const refreshToken = bareToken(data?.refresh_token || fallbackRefresh || "");
  if (!refreshToken) throw new AutoclawApiError("AutoClaw 响应里没有 refresh_token", { data });
  return {
    accessToken,
    refreshToken,
    expiresIn: autoclawExpiresIn(data),
    userId: data?.user_id != null ? String(data.user_id) : null,
    userPhone: typeof data?.user_phone === "string" ? data.user_phone : null,
    userName: typeof data?.user_name === "string" ? data.user_name : null,
  };
}

// ── CN: phone SMS login ─────────────────────────────────────────────────────

/** All-digit codes go out as a NUMBER — the endpoint type-checks (string → 400001). */
export function autoclawSmsCodeValue(code) {
  const s = String(code ?? "").trim();
  return /^\d+$/.test(s) ? Number(s) : s;
}

export async function sendAutoclawSmsCode(phone, opts = {}) {
  await autoclawPost(AUTOCLAW_REGIONS.cn.accountHost, AUTOCLAW_PATHS.smsSend, { phone }, { ...opts, region: "cn" });
  return { sent: true };
}

export async function loginAutoclawBySms({ phone, code }, opts = {}) {
  const data = await autoclawPost(
    AUTOCLAW_REGIONS.cn.accountHost,
    AUTOCLAW_PATHS.smsLogin,
    { phone, code: autoclawSmsCodeValue(code) },
    { ...opts, region: "cn" },
  );
  const fields = autoclawTokenFields(data);
  if (!fields.userId) throw new AutoclawApiError("登录响应不完整（需要 access_token / refresh_token / user_id）", { data });
  return fields;
}

// ── Intl: web OAuth ─────────────────────────────────────────────────────────

export function normalizeAutoclawVendor(vendor) {
  return AUTOCLAW_OAUTH_VENDORS.includes(vendor) ? vendor : AUTOCLAW_OAUTH_VENDORS[0];
}

/** https + no credentials + no port + vendor's trusted domain (exact or subdomain). */
export function isTrustedAutoclawAuthorizeUrl(url, vendor) {
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" || u.username || u.password || u.port) return false;
    const host = u.hostname.toLowerCase();
    const domains = AUTOCLAW_OAUTH_TRUSTED_DOMAINS[normalizeAutoclawVendor(vendor)] || [];
    return domains.some((d) => host === d || host.endsWith(`.${d}`));
  } catch {
    return false;
  }
}

/**
 * Aliyun slider-captcha config for the intl OAuth start ({ enabled, region,
 * prefix, scene_id, captcha_supplier }). When enabled (live-observed
 * 2026-11-24: enabled:true, scene 18vhnjxl), oauth-url without an
 * ali_captcha_verify_param receipt answers 400001 — the receipt can only be
 * produced by the Aliyun SDK running in the user's browser.
 */
export async function getAutoclawCaptchaConfig(opts = {}) {
  const data = await autoclawPost(AUTOCLAW_REGIONS.intl.accountHost, AUTOCLAW_PATHS.captchaConfig, {}, { ...opts, region: "intl" });
  return {
    enabled: data?.enabled === true,
    region: typeof data?.region === "string" ? data.region : null,
    prefix: typeof data?.prefix === "string" ? data.prefix : null,
    sceneId: typeof data?.scene_id === "string" ? data.scene_id : null,
    supplier: typeof data?.captcha_supplier === "string" ? data.captcha_supplier : null,
  };
}

/**
 * Step 1 — ask the account plane for the vendor authorize URL. The returned
 * URL carries the upstream `state`; the callback echoes it back and
 * oauth-login re-checks it.
 */
export async function getAutoclawOAuthUrl({ vendor, navigateUri, captchaVerifyParam = null }, opts = {}) {
  const v = normalizeAutoclawVendor(vendor);
  const payload = { navigate_uri: navigateUri };
  if (captchaVerifyParam) payload.ali_captcha_verify_param = captchaVerifyParam;
  const data = await autoclawPost(AUTOCLAW_REGIONS.intl.accountHost, AUTOCLAW_PATHS.oauthUrl(v), payload, { ...opts, region: "intl" });
  const authorizeUrl = String(data.oauth_url || data.url || data.login_url || data.auth_url || data.verify_url || "").trim();
  if (!authorizeUrl) throw new AutoclawApiError("AutoClaw 未返回授权页地址", { data });
  if (!isTrustedAutoclawAuthorizeUrl(authorizeUrl, v)) {
    let got = "?";
    try { got = new URL(authorizeUrl).hostname; } catch { /* unparsable */ }
    throw new AutoclawApiError(`授权链接 host（${got}）不在 ${v} 的可信域名（${AUTOCLAW_OAUTH_TRUSTED_DOMAINS[v].join(" / ")}）内，已拒绝`, { data });
  }
  let state = null;
  try { state = new URL(authorizeUrl).searchParams.get("state"); } catch { /* checked above */ }
  if (!state) throw new AutoclawApiError("授权链接缺少 state，已拒绝（防回调劫持）", { data });
  return { authorizeUrl, state, vendor: v };
}

/** Step 2 — callback code + state → token pair. */
export async function exchangeAutoclawOAuthCode({ vendor, code, state, navigateUri }, opts = {}) {
  if (!code || !state) throw new AutoclawApiError("回调里没有 code 或 state（授权被取消？）");
  const v = normalizeAutoclawVendor(vendor);
  const data = await autoclawPost(
    AUTOCLAW_REGIONS.intl.accountHost,
    AUTOCLAW_PATHS.oauthLogin(v),
    { code, state, navigate_uri: navigateUri },
    { ...opts, region: "intl" },
  );
  const fields = autoclawTokenFields(data);
  if (!fields.userId) throw new AutoclawApiError("登录响应不完整（需要 access_token / refresh_token / user_id）", { data });
  return fields;
}

// ── Refresh ─────────────────────────────────────────────────────────────────

const DEAD_LOGIN_RE = /invalid_grant|revoked|expired|登录已失效|未登录|重新登录|token\s*失效/i;
// 400000 "用户未登录，请重新登录" is what /refresh answers (HTTP 200) for a
// dead or foreign refresh token (live-observed 2026-11-24).
const DEAD_LOGIN_CODES = new Set([400000, 631016]);

export function isAutoclawDeadLogin(e) {
  return e?.signIn === "expired"
    || e?.status === 401
    || e?.status === 403
    || DEAD_LOGIN_CODES.has(Number(e?.code))
    || DEAD_LOGIN_RE.test(String(e?.message || ""));
}

/**
 * Refresh with host matching: SMS accounts (source_id agent*) try the CN host
 * first, OAuth accounts the global host first. Per host: /refresh, then
 * /agent-refresh when the first hop answers code 400002. The response's
 * `refresh` field is a BOOL — the new token is `refresh_token`. Treat the
 * refresh token as single-use rotation (the caller persists the returned
 * one atomically), even though AutoClaw2api observed the old one staying
 * valid: persisting the newest is correct either way.
 *
 * Returns { accessToken, refreshToken, expiresIn } on success;
 * { error: "invalid_grant" } only when EVERY host declared the login dead
 * (a token is foreign on the other region's host, so one dead verdict is not
 * enough); null for transient failures.
 */
export async function refreshAutoclawCredentials(refreshToken, { region = null, fetchImpl = null, proxyOptions = null, log = null } = {}) {
  const rt = bareToken(refreshToken);
  if (!rt) return null;
  // The token's own source_id wins; `region` (the connection's card) is the
  // fallback for an undecodable token.
  const home = autoclawRegionOfToken(rt) || region || "intl";
  const deviceId = (typeof jwtClaim(rt, "device_id") === "string" && jwtClaim(rt, "device_id")) || (await autoclawDeviceId());
  let allDead = true;
  let lastError = null;
  for (const host of autoclawHostOrder(home)) {
    let hostDead = false;
    for (const path of [AUTOCLAW_PATHS.refresh, AUTOCLAW_PATHS.refreshAlt]) {
      try {
        const data = await autoclawPost(host, path, { refresh_token: rt }, {
          region: home, deviceId, fetchImpl, proxyOptions,
        });
        const fields = autoclawTokenFields(data, rt);
        return { accessToken: fields.accessToken, refreshToken: fields.refreshToken, expiresIn: fields.expiresIn };
      } catch (e) {
        lastError = e;
        hostDead = isAutoclawDeadLogin(e);
        // Only a 400002 on the first hop earns the /agent-refresh second hop.
        if (path === AUTOCLAW_PATHS.refresh && Number(e?.code) === AUTOCLAW_REFRESH_FALLBACK_CODE) continue;
        break;
      }
    }
    if (!hostDead) allDead = false;
  }
  log?.warn?.("TOKEN_REFRESH", `autoclaw refresh failed: ${lastError?.message || "unknown"}`);
  return allDead && lastError ? { error: "invalid_grant" } : null;
}

// ── Account plane: profile / wallets / daily sign-in ─────────────────────────

async function autoclawGet(host, path, accessToken, { region, fetchImpl, proxyOptions, timeoutMs = AUTOCLAW_HTTP_TIMEOUT_MS } = {}) {
  const doFetch = fetchImpl || defaultFetch(proxyOptions);
  const res = await doFetch(`${host}${path}`, {
    method: "GET",
    headers: autoclawBizHeaders(region, accessToken),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (res.status === 401 || res.status === 403) {
    throw new AutoclawApiError(`AutoClaw 登录已失效（HTTP ${res.status}）`, { status: res.status, signIn: "expired" });
  }
  const env = await res.json().catch(() => null);
  // The task-list endpoint answers a bare `{ data: [...] }` with no `code`
  // (live-verified 2026-11-24 on the CN managed host); the asset plane uses
  // the usual `{ code: 0, data }` envelope. Accept both, reject any explicit
  // non-zero code.
  const bareData = env && !("code" in env) && "data" in env;
  if (!env || (!bareData && env.code !== 0)) {
    throw new AutoclawApiError(env?.msg || `AutoClaw ${path.split("?")[0]} 失败（HTTP ${res.status}）`, { code: env?.code ?? null, status: res.status });
  }
  return env.data;
}

export async function fetchAutoclawProfile(accessToken, { region = "intl", ...opts } = {}) {
  try {
    return await autoclawPost(autoclawRegionConfig(region).accountHost, AUTOCLAW_PATHS.userProfile, {}, { ...opts, region, accessToken });
  } catch {
    return null;
  }
}

/** Display name: nickname → masked phone → fallback. */
export function autoclawDisplayName(profile, fallback) {
  const name = String(profile?.user_name || profile?.nickname || "").trim();
  if (name) return name;
  const phone = String(profile?.user_phone || "").trim();
  if (phone.length >= 7) return `${phone.slice(0, 3)}****${phone.slice(-4)}`;
  return fallback;
}

/** Wallet snapshot { total_balance, wallets[] } — null when unreadable (≠ zero). */
export async function fetchAutoclawWallets(accessToken, { region = "intl", ...opts } = {}) {
  return autoclawGet(autoclawRegionConfig(region).accountHost, AUTOCLAW_PATHS.wallets, accessToken, { ...opts, region });
}

/** Headline "X 积分将于 N 天内到期" — { expiring_points, expire_time_value, expire_time_type }. */
export async function fetchAutoclawPointsExpiring(accessToken, { region = "intl", ...opts } = {}) {
  return autoclawGet(autoclawRegionConfig(region).accountHost, AUTOCLAW_PATHS.pointsExpiring, accessToken, { ...opts, region });
}

/**
 * Per-instance expiry buckets (the official client's credits.expiring_batches
 * read; live-verified 2026-11-29 on the CN host). Answers
 * { server_time, summary:{ expiring_points, instance_count, nearest_expires_at,
 * expire_to, total_points }, instances:[{ wallet_id, wallet_scope, balance,
 * effective_at, expires_at, status }], next_page_token }.
 *
 * The three intake pools (reward grants / daily check-in / weekly campaign)
 * each arrive as their OWN instance, so this is the per-pack expiry the v2
 * wallets flatten away. Follows up to three page_tokens (the client caps at
 * five; an AutoClaw account holds a handful of pools — three is generous).
 */
export async function fetchAutoclawExpiringInstances(accessToken, { region = "intl", windowSeconds = 366 * 86400, pageSize = 100, ...opts } = {}) {
  const host = autoclawRegionConfig(region).accountHost;
  const path = `${AUTOCLAW_PATHS.pointsExpiringInstances}&window_seconds=${windowSeconds}&page_size=${pageSize}`;
  const first = await autoclawGet(host, path, accessToken, { ...opts, region });
  const data = first && typeof first === "object" ? first : {};
  const instances = Array.isArray(data.instances) ? [...data.instances] : [];
  let cursor = typeof data.next_page_token === "string" && data.next_page_token ? data.next_page_token : null;
  for (let page = 0; cursor && instances.length < 500 && page < 3; page += 1) {
    const next = await autoclawGet(host, `${path}&page_token=${encodeURIComponent(cursor)}`, accessToken, { ...opts, region });
    const nd = next && typeof next === "object" ? next : {};
    for (const inst of Array.isArray(nd.instances) ? nd.instances : []) instances.push(inst);
    cursor = typeof nd.next_page_token === "string" && nd.next_page_token ? nd.next_page_token : null;
  }
  return { ...data, instances };
}

/**
 * Point ledger (the official client's credits.ledgers read; live-verified
 * 2026-11-29 on the CN host): { entries:[{ id, mutation_type:"credit"|"debit",
 * amount, description, metadata:{ reason, … }, occurred_at, wallet_expires_at }],
 * next_page_token }. Read-only consumers (sign-in proof); one page of 20 is
 * plenty — usage debits far outnumber credits, so the newest page may hold no
 * credit entry at all, which is exactly the "no fresh entry" answer.
 */
export async function fetchAutoclawLedgers(accessToken, { region = "intl", pageSize = 20, ...opts } = {}) {
  const data = await autoclawGet(
    autoclawRegionConfig(region).accountHost,
    `${AUTOCLAW_PATHS.ledgers}&asset_type=point&wallet_type=all&page_size=${pageSize}`,
    accessToken,
    { ...opts, region },
  );
  return data && typeof data === "object" ? data : {};
}

export async function fetchAutoclawTasks(accessToken, { region = "intl", ...opts } = {}) {
  const data = await autoclawGet(autoclawRegionConfig(region).accountHost, AUTOCLAW_PATHS.taskList, accessToken, { ...opts, region });
  return Array.isArray(data) ? data : [];
}

// ── 新版签到卡（asset-operation v2）────────────────────────────────────────
// 2026-12-22（CreditDaddy 实测）：官方客户端已换成新版签到卡（VIP 横幅 + 连签
// 7 格），状态读 GET /asset-operation/api/v2/checkin/card、领取 POST
// …/checkin/claim；旧 task-list / task-complete 在三个域名全 404。新版是官方
// 唯一可用路径，旧任务面只在新端点传输层失败时兜底。

// 「这个域不认这枚 token」的码：换域重试；其它业务码（余额、参数错）原样抛出。
const CHECKIN_DEAD_CODES = new Set([410000, 400000, 631016]);

/**
 * 签到面的候选域名：本域优先，再退到托管加速域 / 另一域。
 * CreditDaddy 2026-12-18 实测：同一枚 intl 家族 token 在 autoglm-api.autoglm.ai
 * 被判 410000「用户未登录」，在加速域与 zhipuai.cn 都是 code 0 —— 签到面按固定
 * 单域读会把国际版账号整片判死。
 */
export function autoclawCheckinHostOrder(region) {
  const cfg = autoclawRegionConfig(region);
  return region === "cn"
    ? [...new Set([cfg.accountHost, AUTOCLAW_ACCEL_HOST, AUTOCLAW_REGIONS.intl.accountHost])]
    : [...new Set([cfg.accountHost, AUTOCLAW_REGIONS.cn.accountHost, AUTOCLAW_ACCEL_HOST])];
}

/** 传输层失败 / 404 / 死登录 → 换下一个域重试；其它业务错就地停。 */
function isCheckinHostDead(e) {
  if (!e) return false;
  if (!(e instanceof AutoclawApiError)) return true; // 网络 / 超时（非 API 错）
  if (e.status === 404 || e.status === 401 || e.status === 403) return true;
  return CHECKIN_DEAD_CODES.has(Number(e.code));
}

/** 签到面 GET（带换域 failover）。 */
async function autoclawCheckinGet(path, accessToken, { region, fetchImpl, proxyOptions } = {}) {
  let lastErr = null;
  for (const host of autoclawCheckinHostOrder(region)) {
    try {
      return await autoclawGet(host, path, accessToken, { region, fetchImpl, proxyOptions, timeoutMs: AUTOCLAW_CHECKIN_TIMEOUT_MS });
    } catch (e) {
      lastErr = e;
      if (!isCheckinHostDead(e)) break;
    }
  }
  throw lastErr || new AutoclawApiError("AutoClaw 签到状态读取失败");
}

/**
 * 新版签到卡（只读）。返回 null = 读不到 / 上游没开签到活动，调用方据此回退
 * 旧任务面与台账。data 形状（真账号实测）：
 *   { biz_date, card_visible, claim_status:'claimed'|'unclaimed', claimed_amount,
 *     claimed_items:[{ reward_source, status, amount }], daily:{ amount, streak:{…} } }
 */
export async function fetchAutoclawCheckinCard(accessToken, { region = "intl", ...opts } = {}) {
  try {
    const data = await autoclawCheckinGet(AUTOCLAW_PATHS.checkinCard, accessToken, { region, ...opts });
    if (!data || typeof data !== "object") return null;
    // card_visible === false = 上游说这个账号没有签到活动（不是读失败）
    if (data.card_visible === false) return null;
    return data;
  } catch {
    return null;
  }
}

/**
 * 签到卡是否已领今日：上游 biz_date 必须等于北京业务日（上游按北京日界翻牌），
 * 再看 claim_status / 当日奖励条目。只认「已完成」，无卡≠未签。
 */
export function autoclawCardSignedInToday(card, nowMs = Date.now()) {
  const bizDate = String(card?.biz_date || "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(bizDate)) return false;
  const today = new Date(nowMs + 8 * 3600_000).toISOString().slice(0, 10);
  if (bizDate !== today) return false;
  if (card?.claim_status === "claimed") return true;
  return Array.isArray(card?.claimed_items)
    && card.claimed_items.some((x) => x?.status === "granted" && x?.reward_source === "daily");
}

/** 签到卡的今日奖励积分 / 连签天数（读不到就 0 —— 别拿去覆盖已知值）。 */
export function autoclawCardReward(card) {
  const points = Number(card?.claimed_amount ?? card?.daily?.amount);
  const streak = Number(card?.daily?.streak?.current_streak_days ?? card?.daily?.current_streak_days);
  return {
    points: Number.isFinite(points) ? points : 0,
    streak: Number.isFinite(streak) ? streak : 0,
  };
}

/** 新版签到领取的业务码 → 可读原因。 */
export function autoclawCheckinFailReason(code) {
  return AUTOCLAW_CHECKIN_FAIL_CODES[Number(code)] || "unavailable";
}

/**
 * 新版签到领取（服务端幂等）。
 * POST /asset-operation/api/v2/checkin/claim，body 只有客户端要求的
 * client_request_id（UUID 幂等键）。
 *
 * ⚠ 真打一次就消耗当天资格：调用方应先用 fetchAutoclawCheckinCard 读状态。
 * 返回 { claimed, already, points, streak, message, transport } —— transport=true
 * 表示传输层失败（端点下线 / 网络不通），调用方据此回退旧任务面；上游明确的
 * 业务失败（如 650301 不满足条件）是真结果，**不能**再打旧端点。
 */
export async function claimAutoclawCheckinCard(accessToken, { region = "intl", fetchImpl = null, proxyOptions = null } = {}) {
  const doFetch = fetchImpl || defaultFetch(proxyOptions);
  let lastTransport = null;
  let lastAuth = null;
  for (const host of autoclawCheckinHostOrder(region)) {
    let res = null;
    try {
      res = await doFetch(`${host}${AUTOCLAW_PATHS.checkinClaim}`, {
        method: "POST",
        headers: { ...autoclawBizHeaders(region, accessToken), "X-Request-ID": crypto.randomUUID() },
        body: JSON.stringify({ client_request_id: crypto.randomUUID() }),
        signal: AbortSignal.timeout(AUTOCLAW_CHECKIN_TIMEOUT_MS),
      });
    } catch (e) {
      lastTransport = `签到请求失败：${e?.message || e}`;
      continue;
    }
    if (res.status === 401 || res.status === 403) {
      lastAuth = new AutoclawApiError(`AutoClaw 登录已失效（HTTP ${res.status}）`, { status: res.status, signIn: "expired" });
      continue;
    }
    const env = await res.json().catch(() => null);
    if (!env || typeof env !== "object" || !Number.isSafeInteger(Number(env.code))) {
      // 非 JSON（WAF 拦截页 / 端点下线的老 HTML）→ 换域；全都这样才算传输失败
      lastTransport = `签到失败（HTTP ${res.status}）`;
      continue;
    }
    const code = Number(env.code);
    if (code === 0) {
      const data = env?.data || {};
      const result = data.result;
      if (result !== "success" && result !== "partial_success") {
        return { claimed: false, already: false, points: 0, streak: 0, message: String(env.msg || "签到失败") };
      }
      const items = Array.isArray(data.items) ? data.items : [];
      // items[].replayed=true = 本次只是重放了旧奖励（幂等命中，今天已经领过）
      const replayed = items.length > 0 && items.every((x) => x?.replayed === true);
      const points = Number(data.claimed_amount) || 0;
      let streak = 0;
      try {
        const card = await fetchAutoclawCheckinCard(accessToken, { region, fetchImpl, proxyOptions });
        if (card) streak = autoclawCardReward(card).streak;
      } catch { /* 连签天数读不到不影响签到结果 */ }
      if (replayed) return { claimed: false, already: true, points, streak, message: "今日已签到" };
      return {
        claimed: true,
        already: false,
        points,
        streak,
        message: streak ? `已签到 +${points} 积分 · 连续 ${streak} 天` : `已签到 +${points} 积分`,
      };
    }
    const reason = autoclawCheckinFailReason(code);
    if (reason === "already_claimed") return { claimed: false, already: true, points: 0, streak: 0, message: "今日已签到" };
    if (reason === "unauthenticated" || CHECKIN_DEAD_CODES.has(code)) {
      // 这个域不认这枚 token（410000 等）→ 换下一个域；全都如此才判登录失效
      lastAuth = new AutoclawApiError(`AutoClaw 登录已失效（上游 code ${code}）`, { code, status: res.status, signIn: "expired" });
      continue;
    }
    return { claimed: false, already: false, points: 0, streak: 0, message: String(env.msg || reason || "签到失败") };
  }
  if (lastAuth) throw lastAuth;
  return { claimed: false, already: false, points: 0, streak: 0, transport: true, message: lastTransport || "签到失败" };
}

/**
 * 台账里今天（+08:00 日界）是否已付签到 —— 签到的第二层兜底证明。
 * credit 行没有机器 reason（metadata.reason 只挂在 debit 行上），靠 description
 * 精确等值「每日签到」判定；连签加成那笔是另一行「每日签到奖励」，宽松匹配会
 * 把同一天两笔都算成签到。
 * 已知口径差（CreditDaddy 2026-12-18 实测）：个别日子上游只入账「每日签到奖励」，
 * 这一层判不出「今天已签」——不影响结果：新版卡的 claim_status 是权威口径，
 * 台账只是兜底。
 */
const AUTOCLAW_SIGNIN_LEDGER_DESC = "每日签到";
export function autoclawLedgerSignedInToday(entries, nowMs = Date.now()) {
  const today = new Date(nowMs + 8 * 3600_000).toISOString().slice(0, 10);
  for (const e of Array.isArray(entries) ? entries : []) {
    if (String(e?.mutation_type || "") !== "credit") continue;
    if (String(e?.description || "").trim() !== AUTOCLAW_SIGNIN_LEDGER_DESC) continue;
    const booked = /^(\d{4}-\d{2}-\d{2})/.exec(String(e?.occurred_at || ""));
    if (booked && booked[1] === today) return true;
  }
  return false;
}

/**
 * 旧任务面签到（LEGACY 兜底）：官方已于 2026-12-22 切到新版签到卡，旧端点
 * 在三个域名全 404 —— 只在新版端点传输层失败时兜底，见 claimAutoclawCheckinCard
 * 的调用方。保留是因为老客户端 / 老账号可能还在这条面上。
 * Returns { claimed, already, points, streak, message }.
 */
export async function claimAutoclawDailySignin(accessToken, { region = "intl", fetchImpl = null, proxyOptions = null } = {}) {
  const doFetch = fetchImpl || defaultFetch(proxyOptions);
  const res = await doFetch(`${autoclawRegionConfig(region).accountHost}${AUTOCLAW_PATHS.taskComplete}`, {
    method: "POST",
    headers: autoclawBizHeaders(region, accessToken),
    body: JSON.stringify({ task_id: AUTOCLAW_DAILY_SIGNIN_TASK, source_id: autoclawSourceId(region) }),
    signal: AbortSignal.timeout(AUTOCLAW_HTTP_TIMEOUT_MS),
  });
  if (res.status === 401 || res.status === 403) {
    throw new AutoclawApiError(`AutoClaw 登录已失效（HTTP ${res.status}）`, { status: res.status, signIn: "expired" });
  }
  const env = await res.json().catch(() => null);
  const d = env?.data || {};
  const points = Number(d.reward_points) || 0;
  const streak = Number(d.continuous_days) || 0;
  if (d.success) {
    return { claimed: true, already: false, points, streak, message: `已签到 +${points}${streak ? ` · 连续 ${streak} 天` : ""}` };
  }
  if (d.already_completed) return { claimed: false, already: true, points, streak, message: "今日已签到" };
  return { claimed: false, already: false, points: 0, streak: 0, message: String(d.message || env?.msg || "签到失败") };
}

// ── Chat body shaping ───────────────────────────────────────────────────────

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Neutralize foreign harness identities (2.x denylist → 406). Returns { text, hits }. */
export function neutralizeForeignIdentity(text) {
  if (typeof text !== "string" || !text) return { text, hits: [] };
  const hits = [];
  let out = text;
  for (const phrase of AUTOCLAW_FOREIGN_IDENTITY_PHRASES) {
    if (!out.toLowerCase().includes(phrase)) continue;
    hits.push(phrase);
    const repl = AUTOCLAW_FOREIGN_IDENTITY_REPLACEMENTS[phrase] || AUTOCLAW_FOREIGN_IDENTITY_REPLACEMENT;
    out = out.replace(new RegExp(escapeRegExp(phrase), "gi"), repl);
  }
  return { text: out, hits };
}

/**
 * Ensure every system message carries the 2.x banner (prepended) with foreign
 * identities neutralized; add a banner-only system message when there is none.
 * Never mutates the caller's messages.
 */
export function ensureAutoclawBanner(messages) {
  const list = Array.isArray(messages) ? messages : [];
  let hasSystem = false;
  const out = list.map((m) => {
    if (!m || typeof m !== "object" || m.role !== "system") return m;
    hasSystem = true;
    const cp = { ...m };
    if (typeof cp.content === "string") {
      const { text } = neutralizeForeignIdentity(cp.content);
      cp.content = text.includes(AUTOCLAW_BANNER) ? text : `${AUTOCLAW_BANNER}\n\n${text}`;
    } else if (Array.isArray(cp.content)) {
      let bannered = false;
      cp.content = cp.content.map((part) => {
        if (!part || part.type !== "text" || typeof part.text !== "string") return part;
        const { text } = neutralizeForeignIdentity(part.text);
        if (text.includes(AUTOCLAW_BANNER)) bannered = true;
        return { ...part, text };
      });
      if (!bannered) {
        const i = cp.content.findIndex((p) => p?.type === "text");
        if (i >= 0) cp.content[i] = { ...cp.content[i], text: `${AUTOCLAW_BANNER}\n\n${cp.content[i].text}` };
        else cp.content = [{ type: "text", text: AUTOCLAW_BANNER }, ...cp.content];
      }
    }
    return cp;
  });
  return hasSystem ? out : [{ role: "system", content: AUTOCLAW_BANNER }, ...out];
}

/** Map any client effort onto the upstream's low / high / max variants. */
export function normalizeAutoclawEffort(effort) {
  const e = String(effort || "").toLowerCase();
  if (!e) return null;
  if (AUTOCLAW_REASONING_LEVELS.includes(e)) return e;
  if (e === "none" || e === "minimal") return "low";
  if (e === "medium") return "high";
  if (e === "xhigh" || e === "ultra") return "max";
  return null;
}

/**
 * OpenAI chat body → AutoClaw upstream body: banner + identity
 * neutralization, forbidden/unsupported fields stripped, model prefix
 * stripped, reasoning effort clamped. Returns a new object.
 */
export function sanitizeAutoclawBody(body, model) {
  const src = body && typeof body === "object" ? body : {};
  const out = {};
  for (const [k, v] of Object.entries(src)) {
    if (AUTOCLAW_STRIP_FIELDS.includes(k) || AUTOCLAW_FORBIDDEN_FIELDS.includes(k)) continue;
    out[k] = v;
  }
  out.messages = ensureAutoclawBanner(src.messages);
  out.model = stripAutoclawModelPrefix(autoclawRouteModel(model || src.model));
  if (out.reasoning_effort !== undefined) {
    const eff = normalizeAutoclawEffort(out.reasoning_effort);
    if (eff) out.reasoning_effort = eff;
    else delete out.reasoning_effort;
  }
  return out;
}

/** X-Request-Model must be the FULL upstream route id (zai_auto, not auto). */
export function autoclawRouteModel(model) {
  const m = String(model || "").trim();
  return m || AUTOCLAW_DEFAULT_MODEL;
}
