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
  quotas["可用积分"] = {
    used: Math.max(0, total - avail),
    total,
    remaining: avail,
    remainingPercentage: total > 0 ? Math.max(0, Math.min(100, (100 * avail) / total)) : 0,
    resetAt: null,
    displayRemaining: true,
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

// ── 每日积分签到（2026-12 官网现行版 v2 端点，PR #169 当年 404 漏判）────────
// 协议（官网 bundle 考古 + 裸域无凭据探测 401 code 200001 证实端点存活）：
//   1. POST /api/web/points/v2/daily-claim/prepare  body {} → { claim_token, points }
//   2. POST /api/web/points/v2/daily-claim  body { claim_token, captcha_param }
//      → { status:"claimed", granted_points, available_points }
// claim_token 一次性（过期 1000207 需重新 prepare）；captcha_param 来自阿里云滑块
// （SceneId 1pkmy0x3 / prefix hk1r5l，官网前端硬编码），服务端无法静默生成，
// 故需要先不带验证码试（风控不严时直接成功），被拒（1000204）再让前端弹滑块带 param 重试。
const CLAIM_API = `${SITE}/api/web/points/v2/daily-claim`;
export const XIAOHUANXIONG_CAPTCHA_CFG = { region: "cn", prefix: "hk1r5l", sceneId: "1pkmy0x3" };
const CLAIM_ALREADY = 1000007;
const CLAIM_NEED_CAPTCHA = 1000204;
const CLAIM_TOKEN_EXPIRED = 1000207;

async function xhxClaimRequest(url, token, body, proxyOptions) {
  const r = await proxyAwareFetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json", "X-Raccoon-Language": "zh" },
    body: JSON.stringify(body),
  }, proxyOptions);
  const j = await r.json().catch(() => null);
  return { status: r.status, ok: r.ok, code: j?.code ?? (r.ok ? 0 : r.status), message: j?.message || "", data: j?.data || null };
}

/**
 * 每日签到（两步）。captchaParam 为空 = 先试无验证码直领。
 * @returns {{ outcome:'claimed'|'already'|'need_captcha'|'expired'|'failed', points:number,
 *   balance:number|null, message:string, claimToken?:string }}
 *   outcome='need_captcha' 时返回 claimToken，前端弹滑块后带 captchaParam + 同一 claimToken 重试第二步。
 */
export async function claimXiaohuanxiongDaily(accessToken, { captchaParam = "", claimToken = null, proxyOptions = null } = {}) {
  const token = typeof accessToken === "string" ? accessToken.trim() : "";
  if (!token) return { outcome: "failed", points: 0, balance: null, message: "未连接：先扫码登录后再签到。" };

  let ct = claimToken;
  if (!ct) {
    let prep;
    try {
      prep = await xhxClaimRequest(`${CLAIM_API}/prepare`, token, {}, proxyOptions);
    } catch (e) {
      return { outcome: "failed", points: 0, balance: null, message: `签到准备失败: ${e.message}` };
    }
    if (prep.status === 401 || prep.status === 403 || prep.code === 200001) {
      return { outcome: "failed", points: 0, balance: null, message: "登录已过期，请重新扫码。" };
    }
    if (prep.code === CLAIM_ALREADY) return { outcome: "already", points: 0, balance: null, message: "今日积分已领取" };
    if (prep.code !== 0 || !prep.data?.claim_token) {
      return { outcome: "failed", points: 0, balance: null, message: prep.message || "签到准备失败（无 claim_token）" };
    }
    ct = String(prep.data.claim_token);
  }

  let r;
  try {
    r = await xhxClaimRequest(CLAIM_API, token, { claim_token: ct, captcha_param: captchaParam || "" }, proxyOptions);
  } catch (e) {
    return { outcome: "failed", points: 0, balance: null, message: `领取失败: ${e.message}`, claimToken: ct };
  }
  if (r.status === 401 || r.status === 403 || r.code === 200001) {
    return { outcome: "failed", points: 0, balance: null, message: "登录已过期，请重新扫码。" };
  }
  if (r.code === CLAIM_NEED_CAPTCHA) {
    return { outcome: "need_captcha", points: 0, balance: null, message: "需要人机验证", claimToken: ct };
  }
  if (r.code === CLAIM_TOKEN_EXPIRED) {
    // claim_token 一次性且过期：重 prepare 后再试一次（无验证码）
    return { outcome: "expired", points: 0, balance: null, message: "签到凭据已过期，请重试" };
  }
  if (r.code !== 0 || r.data?.status !== "claimed" || !Number.isFinite(Number(r.data?.granted_points))) {
    return { outcome: "failed", points: 0, balance: null, message: r.message || "领取响应异常", claimToken: ct };
  }
  return {
    outcome: "claimed",
    points: Number(r.data.granted_points),
    balance: Number.isFinite(Number(r.data.available_points)) ? Number(r.data.available_points) : null,
    message: `已领取每日积分 +${Number(r.data.granted_points)}`,
  };
}
