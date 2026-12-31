/**
 * 商汤小浣熊 usage — GET /api/web/points/v1/balance + /api/web/points/v1/tasks
 * Auth: Bearer <IAM access_token>
 *
 * 积分是任务制+邀请制（注册礼包/桌面登录/移动登录、拉新 1500 分/人上限20），
 * 完成后服务端自动发放。PR #169（2026-11-24）曾实测「无签到端点、13 路径全 404」——
 * 该结论已过期：2026-12 官网现行版前端 bundle 出现两步每日签到端点，见下方
 * claimXiaohuanxiongDaily（prepare + /v2/daily-claim）。
 *
 * balance -> {code:0, data:{available_points, daily_points, monthly_points,
 *   reward_points, topup_points, enterprise_topup_points, total_chargeable_points,
 *   topup_frozen, ...}}
 * tasks   -> {code:0, data:{invite:{invite_code, register_reward_points,
 *   registered_invitee_count, remaining_reward_invitees, granted_points},
 *   invitee_task_states:[], new_user_task_states:[{key,status}]}}
 *   task keys: register_pack / desktop_login / mobile_login; status: completed|unfinished
 *
 * 邀请链接（官网 B.uX 拼法）：{site}/{locale}/events/refer?code={invite_code}
 *   &utm_source=friend_invitation_action —— 塞进 quota 行 note 供复制。
 */

import { proxyAwareFetch } from "../../utils/proxyFetch.js";
import { toFiniteNumber } from "./shared.js";

const SITE = "https://xiaohuanxiong.com";
const POINTS_API = `${SITE}/api/web/points/v1`;

const TASK_LABELS = {
  register_pack: "注册礼包",
  desktop_login: "桌面端登录",
  mobile_login: "移动端登录",
};

/**
 * @param {string|null|undefined} accessToken  IAM JWT（oauth 连接的 accessToken）
 * @param {object|null} proxyOptions
 */
export async function getXiaohuanxiongUsage(accessToken = null, proxyOptions = null) {
  const token = typeof accessToken === "string" ? accessToken.trim() : "";
  if (!token) {
    return { plan: "商汤小浣熊", message: "未连接：先扫码登录后查看配额。" };
  }

  const headers = { Authorization: `Bearer ${token}`, Accept: "application/json" };

  let bal;
  try {
    const r = await proxyAwareFetch(`${POINTS_API}/balance`, { method: "GET", headers }, proxyOptions);
    if (r.status === 401 || r.status === 403) {
      return { plan: "商汤小浣熊", message: "登录已过期，请重新扫码。" };
    }
    const j = await r.json().catch(() => null);
    if (!r.ok || !j || j.code !== 0 || !j.data) {
      return {
        plan: "商汤小浣熊",
        message: `积分接口异常 (HTTP ${r.status}${j?.message ? `: ${j.message}` : ""})。`,
      };
    }
    bal = j.data;
  } catch (e) {
    return { plan: "商汤小浣熊", message: `积分查询失败: ${e.message}` };
  }

  let tasks = null;
  try {
    const r = await proxyAwareFetch(`${POINTS_API}/tasks`, { method: "GET", headers }, proxyOptions);
    const j = await r.json().catch(() => null);
    if (j && j.code === 0 && j.data) tasks = j.data;
  } catch {}

  const N = (v) => toFiniteNumber(v, 0);
  const quotas = {};

  const avail = N(bal.available_points);
  const total = N(bal.total_chargeable_points) || avail;
  // available_points already includes the daily/monthly/reward/top-up buckets.
  // Keep it as the authoritative balance and expose those buckets only as its
  // breakdown; counting both levels would double the account's points.
  quotas["可用积分"] = {
    used: Math.max(0, total - avail),
    total,
    remaining: avail,
    remainingPercentage: total > 0 ? Math.max(0, Math.min(100, (100 * avail) / total)) : 0,
    resetAt: null,
    displayRemaining: true,
    isCreditBalance: true,
    summarizesDetail: true,
    unlimited: false,
  };

  const bucket = (label, v) => {
    const n = N(v);
    if (n > 0) {
      quotas[label] = {
        used: 0,
        total: n,
        remaining: n,
        remainingPercentage: 100,
        resetAt: null,
        displayRemaining: true,
        detailOnly: true,
        unlimited: false,
      };
    }
  };
  bucket("日常积分", bal.daily_points);
  bucket("月度积分", bal.monthly_points);
  bucket("奖励积分", bal.reward_points);
  bucket("充值积分", N(bal.topup_points) + N(bal.enterprise_topup_points));

  let plan = "商汤小浣熊";
  if (tasks) {
    const HINTS = { mobile_login: "装App登录" };
    const rows = [];
    for (const s of tasks.new_user_task_states || []) {
      const done = s.status === "completed";
      const hint = done ? "✓" : `○${HINTS[s.key] ? `(${HINTS[s.key]})` : ""}`;
      rows.push(`${TASK_LABELS[s.key] || s.key}:${hint}`);
    }
    const inv = tasks.invite || {};
    const inviteUrl = inv.invite_code
      ? `${SITE}/zh/events/refer?code=${inv.invite_code}&utm_source=friend_invitation_action`
      : null;
    rows.push(`邀请 ${N(inv.registered_invitee_count)}/${N(inv.remaining_reward_invitees)}人 已得${N(inv.granted_points)}分`);
    if (inviteUrl) rows.push(`邀请链接: ${inviteUrl}`);
    if (rows.length) {
      quotas["积分任务"] = {
        used: (tasks.new_user_task_states || []).filter((s) => s.status === "completed").length,
        total: (tasks.new_user_task_states || []).length || rows.length,
        remainingPercentage: 0,
        resetAt: null,
        detailOnly: true,
        recurring: true,
        note: rows.join(" · "),
      };
    }
  }
  if (bal.topup_frozen) plan += " (充值冻结)";

  return { plan, quotas, subscriptionInfo: { pointsTotal: avail } };
}

// ── 每日积分签到（2026-12 官网现行版 v2 端点；2026-12-25 对齐上游最新语义）───
// 协议（官网 bundle 71697/86878 号模块考古 + 真机实测）：
//   0. GET  /api/web/office/v3/setting_info（企业带 X-Org-Code 走 org/user/office/v1）
//      → data.daily_point_claim.{enabled, status, points, business_date_timestamp}
//      status=="claimed" 即今日已领——这是上游唯一可靠的「今天领过没有」判据。
//      ⚠️ 老址 /api/web/auth/v1/setting_info 已 404（回 HTML），不再请求；
//      404 / 非 0 回退另一个候选地址，不误判会话失效。
//   1. POST /api/web/points/v2/daily-claim/prepare  body {} → { claim_token, points, business_date }
//      ⚠️ 2026-12-25 实测：当天已领时 prepare 照样返回 code 0 + 新 claim_token
//      （不再打 1000007），不能当「今日已领」探针；code 1000007 仅保留兼容。
//   2. POST /api/web/points/v2/daily-claim  body { claim_token, captcha_param }
//      → { status:"claimed", granted_points, available_points }
//      claim_token 一次性（1000203 / 1000207 过期需重新 prepare）；captcha_param 来自
//      阿里云滑块（SceneId 1pkmy0x3 / prefix hk1r5l，官网前端硬编码），服务端强制非空。
//      错误码（bundle 71697 精确映射）：
//        100000  = request_body_error（验证码参数为空/体不合法）
//        1000201 = 验证码无效
//        1000202 = 验证码组件不可用（终止本轮，不弹滑块）
//        1000203 = claim_token 过期
//        1000204 = 今日已领（alreadyClaimed，绝不是「需验证码」！）
//        1000205 = 上游处理中（状态未知，不重试）
//        1000206 = 验证码验证失败
//        1000207 = claim_token 过期
export const XHX_SETTING_INFO_URL = `${SITE}/api/web/office/v3/setting_info`;
export const XHX_SETTING_INFO_URL_ORG = `${SITE}/api/web/org/user/office/v1/setting_info`;
const CLAIM_API = `${SITE}/api/web/points/v2/daily-claim`;
export const XIAOHUANXIONG_CAPTCHA_CFG = { region: "cn", prefix: "hk1r5l", sceneId: "1pkmy0x3" };
const CLAIM_ALREADY = 1000007;             // prepare 侧兼容保留（12-25 实测已领时不再返回）
const CLAIM_BODY_INVALID = 100000;         // request_body_error：验证码参数为空/体不合法
const CLAIM_CAPTCHA_INVALID = 1000201;     // captcha_invalid：验证码被判无效
const CLAIM_CAPTCHA_UNAVAILABLE = 1000202; // 验证码组件不可用（终止本轮）
const CLAIM_TOKEN_EXPIRED_OLD = 1000203;   // claim_token 过期（bundle: expired + clearToken）
const CLAIM_ALREADY_ON_CLAIM = 1000204;    // 今日已领（bundle: alreadyClaimed，绝非「需验证码」）
const CLAIM_PROCESSING = 1000205;          // 上游处理中（bundle: processing，别重试）
const CLAIM_CAPTCHA_FAIL = 1000206;        // 验证码验证失败
const CLAIM_TOKEN_EXPIRED = 1000207;       // claim_token 过期

function xhxBizDay(nowMs = Date.now()) {
  return new Date(nowMs + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

function xhxRequestHeaders(token, orgCode = "", extra = {}) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
    "X-Raccoon-Language": "zh",
    ...(orgCode ? { "X-Org-Code": orgCode } : {}),
    ...extra,
  };
}

/**
 * 读取上游权威签到资格（setting_info → data.daily_point_claim）。
 * 个人走 office/v3，企业（带 X-Org-Code）走 org/user/office/v1；404/非 0 自动回退
 * 另一地址，HTML 404 不判会话失效。网络异常返回 null（不阻断主流程）。
 * @returns {Promise<{enabled:boolean|null, status:string|null, points?:number|null, businessDate?:string|null, authExpired?:boolean}|null>}
 */
export async function fetchXiaohuanxiongClaimQualification(accessToken, { proxyOptions = null, orgCode = "" } = {}) {
  const token = typeof accessToken === "string" ? accessToken.trim() : "";
  if (!token) return null;
  const urls = orgCode
    ? [XHX_SETTING_INFO_URL_ORG, XHX_SETTING_INFO_URL]
    : [XHX_SETTING_INFO_URL, XHX_SETTING_INFO_URL_ORG];
  const headers = xhxRequestHeaders(token, orgCode);
  for (const url of urls) {
    let r;
    let j = null;
    try {
      r = await proxyAwareFetch(url, { method: "GET", headers }, proxyOptions);
      j = await r.json().catch(() => null);
    } catch {
      return null; // 网络异常不重试第二个候选地址
    }
    const code = j?.code ?? (r.ok ? 0 : r.status);
    if (r.status === 401 || r.status === 403 || code === 200001) {
      return { authExpired: true, enabled: null, status: null, points: null, businessDate: null };
    }
    if (code !== 0) continue; // 404 HTML / 其他非 0 → 换下一个候选地址
    const dc = j?.data?.daily_point_claim;
    if (!dc || typeof dc !== "object") continue;
    const ts = Number(dc.business_date_timestamp);
    return {
      enabled: dc.enabled === true,
      status: dc.status || null,
      points: Number.isFinite(Number(dc.points)) ? Number(dc.points) : null,
      businessDate: Number.isFinite(ts) && ts > 0 ? xhxBizDay(ts) : null,
    };
  }
  return null;
}

async function xhxClaimRequest(url, token, body, proxyOptions, orgCode = "") {
  const r = await proxyAwareFetch(url, {
    method: "POST",
    headers: xhxRequestHeaders(token, orgCode, { "Content-Type": "application/json" }),
    body: JSON.stringify(body),
  }, proxyOptions);
  const j = await r.json().catch(() => null);
  return { status: r.status, ok: r.ok, code: j?.code ?? (r.ok ? 0 : r.status), message: j?.message || "", data: j?.data || null };
}

/**
 * 每日签到（资格预检 + prepare + claim）。
 * 首调（无 claimToken 且无 captchaParam）先查 setting_info：已领直接返回 already（零 prepare/claim）。
 * @returns {{ outcome:'claimed'|'already'|'need_captcha'|'captcha_unavailable'|'processing'|'no-activity'|'expired'|'failed',
 *   points:number, balance:number|null, message:string, claimToken?:string, authExpired?:boolean,
 *   claimState?:{status:string, businessDate:string, points:number|null} }}
 */
export async function claimXiaohuanxiongDaily(
  accessToken,
  { captchaParam = "", claimToken = null, proxyOptions = null, orgCode = "", nowMs = Date.now() } = {}
) {
  const token = typeof accessToken === "string" ? accessToken.trim() : "";
  if (!token) return { outcome: "failed", points: 0, balance: null, message: "未连接：先扫码登录后再签到。" };

  const bizToday = xhxBizDay(nowMs);
  let prepPoints = null;

  // 第 0 步：首调预检 setting_info（唯一可靠的「今日已领」判据，官网手动领过也能立即识别）
  if (!claimToken && !captchaParam) {
    const qual = await fetchXiaohuanxiongClaimQualification(token, { proxyOptions, orgCode });
    if (qual?.authExpired) {
      return { outcome: "failed", authExpired: true, points: 0, balance: null, message: "登录已过期，请重新扫码。" };
    }
    if (qual && qual.enabled === false) {
      return { outcome: "no-activity", points: 0, balance: null, message: "当前账号未开启每日积分领取" };
    }
    if (qual && qual.status === "claimed") {
      return {
        outcome: "already",
        points: 0,
        balance: null,
        message: "今日积分已领取",
        claimState: { status: "claimed", businessDate: qual.businessDate || bizToday, points: qual.points ?? null },
      };
    }
    if (qual && Number.isFinite(Number(qual.points))) prepPoints = Number(qual.points);
  }

  let ct = claimToken;
  if (!ct) {
    let prep;
    try {
      prep = await xhxClaimRequest(`${CLAIM_API}/prepare`, token, {}, proxyOptions, orgCode);
    } catch (e) {
      return { outcome: "failed", points: 0, balance: null, message: `签到准备失败: ${e.message}` };
    }
    if (prep.status === 401 || prep.status === 403 || prep.code === 200001) {
      return { outcome: "failed", authExpired: true, points: 0, balance: null, message: "登录已过期，请重新扫码。" };
    }
    if (prep.code === CLAIM_ALREADY) {
      return {
        outcome: "already",
        points: 0,
        balance: null,
        message: "今日积分已领取",
        claimState: { status: "claimed", businessDate: bizToday, points: null },
      };
    }
    if (prep.code !== 0 || !prep.data?.claim_token) {
      return { outcome: "failed", points: 0, balance: null, message: prep.message || "签到准备失败（无 claim_token）" };
    }
    ct = String(prep.data.claim_token);
    if (Number.isFinite(Number(prep.data.points))) prepPoints = Number(prep.data.points);
  }

  let r;
  try {
    r = await xhxClaimRequest(CLAIM_API, token, { claim_token: ct, captcha_param: captchaParam || "" }, proxyOptions, orgCode);
  } catch (e) {
    return { outcome: "failed", points: 0, balance: null, message: `领取失败: ${e.message}`, claimToken: ct };
  }
  if (r.status === 401 || r.status === 403 || r.code === 200001) {
    return { outcome: "failed", authExpired: true, points: 0, balance: null, message: "登录已过期，请重新扫码。" };
  }
  // 1000204 = 今日已领（bundle 71697 alreadyClaimed），绝不再返回 claimToken 诱发重复滑块
  if (r.code === CLAIM_ALREADY_ON_CLAIM) {
    return {
      outcome: "already",
      points: 0,
      balance: null,
      message: "今日积分已领取",
      claimState: { status: "claimed", businessDate: bizToday, points: null },
    };
  }
  // 1000202 = 验证码组件不可用，终止本轮（不弹滑块、不记已领）
  if (r.code === CLAIM_CAPTCHA_UNAVAILABLE) {
    return {
      outcome: "captcha_unavailable",
      points: 0,
      balance: null,
      message: r.message || "验证码组件不可用，请稍后重试",
      claimState: { status: "claimable", businessDate: bizToday, points: prepPoints },
    };
  }
  // 1000205 = 上游处理中，状态未知，别重试
  if (r.code === CLAIM_PROCESSING) {
    return {
      outcome: "processing",
      points: 0,
      balance: null,
      message: "上游正在处理本次领取，请稍后刷新查看是否已到账",
    };
  }
  // 1000203 / 1000207 = claim_token 过期
  if (r.code === CLAIM_TOKEN_EXPIRED_OLD || r.code === CLAIM_TOKEN_EXPIRED) {
    return { outcome: "expired", points: 0, balance: null, message: "签到凭据已过期，请重试" };
  }
  // 1000201 / 1000206 = 验证码无效/验证失败
  if (r.code === CLAIM_CAPTCHA_INVALID || r.code === CLAIM_CAPTCHA_FAIL) {
    return {
      outcome: "need_captcha",
      points: 0,
      balance: null,
      message: captchaParam ? "验证码未通过，请重新点击领取并完成滑块验证" : "需要人机验证",
      claimToken: ct,
      claimState: { status: "claimable", businessDate: bizToday, points: prepPoints },
    };
  }
  if (r.code === CLAIM_BODY_INVALID && !captchaParam) {
    // 服务端强制 captcha_param 非空：不带验证码直领必被这句通用 body 错挡下——
    // 直接归「需人机验证」，同时回传 claimable 避免误记已领。
    return {
      outcome: "need_captcha",
      points: 0,
      balance: null,
      message: "需要人机验证",
      claimToken: ct,
      claimState: { status: "claimable", businessDate: bizToday, points: prepPoints },
    };
  }
  if (r.code !== 0 || r.data?.status !== "claimed" || !Number.isFinite(Number(r.data?.granted_points))) {
    return { outcome: "failed", points: 0, balance: null, message: r.message || "领取响应异常", claimToken: ct };
  }
  const granted = Number(r.data.granted_points);
  return {
    outcome: "claimed",
    points: granted,
    balance: Number.isFinite(Number(r.data.available_points)) ? Number(r.data.available_points) : null,
    message: `已领取每日积分 +${granted}`,
    claimState: { status: "claimed", businessDate: bizToday, points: granted },
  };
}
