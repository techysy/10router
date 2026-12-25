import crypto from "node:crypto";
import { proxyAwareFetch } from "../../utils/proxyFetch.js";

// ZCode 国内线活动发现与免验证码直领客户端（纯 Node，无浏览器 / 无验证码 SDK）。
// 协议对照 CreditDaddy src/zcodeClient.js 与 zcodeAutoClaim.js：
//   1. POST /api/v1/event/report          上报 app_launch / app_daily_active（激活前置）
//   2. GET  /api/v1/zcode-plan/billing/preview   公开活动列表
//   3. GET  /api/v1/marketing/touch              投放活动列表（含隐藏活动）
//   4. POST /api/v1/zcode-plan/billing/claim     领取（仅直领；遇 3007/3001 交由上层标 need_captcha）
//
// 安全红线：严禁在此加载/模拟阿里云验证码 SDK 或尝试绕过任何反机器人挑战。

export const ZCODE_EVENT_REPORT_URL = "https://zcode.z.ai/api/v1/event/report";
export const ZCODE_BILLING_PREVIEW_URL = "https://zcode.z.ai/api/v1/zcode-plan/billing/preview";
export const ZCODE_BILLING_CLAIM_URL = "https://zcode.z.ai/api/v1/zcode-plan/billing/claim";
export const ZCODE_MARKETING_TOUCH_URL = "https://zcode.z.ai/api/v1/marketing/touch";
export const ZCODE_APP_VERSION_FALLBACK = "3.14.3";

const ACTIVATION_EVENTS = ["app_launch", "app_daily_active"];
const SCREEN_RESOLUTION = "2560x1440";

const PLAN_PERIOD_LABEL = {
  daily: "每日",
  weekly: "每周",
  monthly: "每月",
};

export const ZCODE_CLAIM_FAIL = {
  1001: "套餐不存在",
  1002: "活动已结束或套餐暂不可领取",
  1003: "该套餐已经领取过",
  1004: "不符合领取条件",
  1005: "今日领取名额已用完",
  3001: "领取参数被拒或触发风控，请稍后重试或前往官方客户端领取",
  3007: "需要人机验证，请在官方 ZCode 客户端或 CreditDaddy 完成领取",
  401: "请先登录后再领取",
};

function currentPlatform() {
  const arch =
    process.arch === "arm64" ? "arm64" : process.arch === "x64" ? "x64" : process.arch;
  return `${process.platform}-${arch}`;
}

function currentOsCategory() {
  if (process.platform === "win32") return "windows";
  if (process.platform === "darwin") return "macos";
  return "linux";
}

function formatGrantUnits(units) {
  const n = Number(units) || 0;
  if (n >= 1e8) return `${+(n / 1e8).toFixed(1)}亿`;
  if (n >= 1e4) return `${+(n / 1e4).toFixed(1)}万`;
  return String(Math.round(n));
}

function toIso(epoch) {
  const n = Number(epoch);
  if (!Number.isFinite(n) || n <= 0) return null;
  return new Date(n < 1e12 ? n * 1000 : n).toISOString();
}

/**
 * 从 ZCode plan JWT payload 解码 user_id / sub（不做验签，仅作缺失 providerSpecificData.userId 时的兜底）。
 */
export function decodeZcodeUserIdFromJwt(jwt) {
  if (typeof jwt !== "string") return null;
  const parts = jwt.split(".");
  if (parts.length < 2 || !parts[1]) return null;
  try {
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const payload = JSON.parse(Buffer.from(padded, "base64").toString("utf8"));
    const uid = payload?.user_id ?? payload?.sub;
    return uid !== undefined && uid !== null && String(uid).trim() ? String(uid).trim() : null;
  } catch {
    return null;
  }
}

export function buildZcodeCampaignHeaders(planJwt, deviceMid, appVersion = ZCODE_APP_VERSION_FALLBACK) {
  return {
    "User-Agent": `ZCode/${appVersion}`,
    "HTTP-Referer": "https://zcode.z.ai",
    "X-Title": "Z Code@electron",
    "X-ZCode-App-Version": appVersion,
    "X-Platform": currentPlatform(),
    "X-Release-Channel": "stable",
    "X-Client-Language": "zh-CN",
    "X-Client-Timezone": Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai",
    "X-Os-Category": currentOsCategory(),
    ...(deviceMid ? { "X-Device-Mid": deviceMid } : {}),
    Authorization: `Bearer ${planJwt}`,
    Accept: "application/json",
    "x-request-id": crypto.randomUUID(),
  };
}

/** billing/preview → 归一化活动列表 */
export function normalizeZcodePreviewPlans(previewResp) {
  const plans = Array.isArray(previewResp?.data?.plans) ? previewResp.data.plans : [];
  const out = [];
  for (const p of plans) {
    const planId = String(p?.plan_id || p?.planId || "").trim();
    if (!planId) continue;
    const grants = (Array.isArray(p?.entitlements) ? p.entitlements : [])
      .filter((e) => e?.meter === "model_usage" && e?.unit_type === "token" && String(e?.show_name || "").trim())
      .map((e) => {
        const name = String(e.show_name).trim();
        const units = Number(e.grant_units ?? e.grantUnits ?? 0);
        const period = PLAN_PERIOD_LABEL[String(e.period || "one_time")] || "一次性";
        return `${name} · ${formatGrantUnits(units)} Token（${period}）`;
      });
    out.push({
      planId,
      name: String(p?.name || "").trim() || planId,
      description: String(p?.description || "").trim(),
      priority: Number(p?.priority || 0),
      grants,
      startsAt: toIso(p?.starts_at),
      endsAt: toIso(p?.ends_at),
      source: "preview",
    });
  }
  out.sort((a, b) => b.priority - a.priority || a.planId.localeCompare(b.planId));
  return out;
}

/** 递归收集 marketing/touch 中所有 claim_zcode_plan 的 plan_id */
export function collectZcodeClaimActions(node, out) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) collectZcodeClaimActions(item, out);
    return;
  }
  if (node.type === "claim_zcode_plan" && node.args && typeof node.args.plan_id === "string") {
    const id = node.args.plan_id.trim();
    if (id) out.add(id);
  }
  for (const v of Object.values(node)) collectZcodeClaimActions(v, out);
}

/** 递归收集 marketing/touch 中所有 zcode_plan 元数据 */
export function collectZcodePlanMeta(node, out) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) collectZcodePlanMeta(item, out);
    return;
  }
  const zp = node.zcode_plan;
  if (zp && typeof zp === "object" && typeof zp.plan_id === "string") {
    const id = zp.plan_id.trim();
    if (id && !out.has(id)) {
      // 对齐 CreditDaddy 2e4b81e1：只认 meter==='model_usage' 的权益，并按 unit_type 格式化
      const grants = (Array.isArray(zp.entitlements) ? zp.entitlements : [])
        .filter((e) => e && e.meter === "model_usage")
        .map((e) => {
          const period = PLAN_PERIOD_LABEL[String(e?.period || "one_time")] || "一次性";
          const unitType = typeof e?.unit_type === "string" && e.unit_type ? e.unit_type : "token";
          const unitLabel = unitType === "token" ? "Token" : unitType;
          return `${e?.show_name || e?.showName || "额度"} · ${formatGrantUnits(e?.grant_units)} ${unitLabel}（${period}）`;
        });
      out.set(id, {
        name: String(zp.name || "").trim() || id,
        description: String(zp.description || "").trim(),
        grants,
        priority: Number(zp.priority) || 0,
        startsAt: toIso(zp.starts_at),
        endsAt: toIso(zp.ends_at),
      });
    }
  }
  for (const v of Object.values(node)) collectZcodePlanMeta(v, out);
}

async function parseJsonSafe(res) {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return { code: res.ok ? -1 : res.status, msg: (text || `empty response (HTTP ${res.status})`).slice(0, 160) };
  }
}

/**
 * 上报激活事件（app_launch / app_daily_active）。失败不阻塞活动发现。
 */
export async function reportZcodeActivationEvents({
  token,
  userId = null,
  deviceMid,
  appVersion = ZCODE_APP_VERSION_FALLBACK,
  proxyOptions = null,
  fetchImpl = proxyAwareFetch,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
} = {}) {
  const resolvedUserId = (userId && String(userId).trim()) || decodeZcodeUserIdFromJwt(token);
  if (!resolvedUserId) {
    return { reported: false, userId: null, error: "缺少 user_id，无法上报激活事件" };
  }
  const osCategory = currentOsCategory();
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai";

  for (const element of ACTIVATION_EVENTS) {
    const body = {
      event_id: crypto.randomUUID(),
      client_timezone: tz,
      client_language: "zh-CN",
      element_name: element,
      event_region: "app",
      event_type: "view",
      event_text: "",
      event_extra_detail: {},
      user_id: resolvedUserId,
      screen_resolution: SCREEN_RESOLUTION,
      app_version: appVersion,
      device_os_category: osCategory,
      device_os_version: "",
      device_mid: deviceMid,
      mac_id: "",
      marketing_params: "{}",
    };
    const headers = {
      ...buildZcodeCampaignHeaders(token, deviceMid, appVersion),
      "Content-Type": "application/json",
    };
    try {
      let res = await fetchImpl(
        ZCODE_EVENT_REPORT_URL,
        { method: "POST", headers, body: JSON.stringify(body) },
        proxyOptions,
      );
      if (res.status === 429) {
        await sleep(3000);
        res = await fetchImpl(
          ZCODE_EVENT_REPORT_URL,
          { method: "POST", headers, body: JSON.stringify(body) },
          proxyOptions,
        );
      }
      const json = await parseJsonSafe(res);
      if (Number(json?.code ?? -1) !== 0) {
        return {
          reported: false,
          userId: resolvedUserId,
          error: `激活事件 ${element} 上报未成功（code ${json?.code}${json?.msg ? `：${json.msg}` : ""}）`,
        };
      }
    } catch (err) {
      return { reported: false, userId: resolvedUserId, error: `激活事件 ${element} 上报失败：${err?.message || err}` };
    }
  }
  return { reported: true, userId: resolvedUserId };
}

/**
 * 双路活动发现（先报激活事件，再合并 billing/preview 与 marketing/touch）。
 * 仅两路同时失败时才抛出异常；任一路成功但为空 = 当前无活动。
 */
export async function fetchZcodeCampaignPlans({
  token,
  oauthAccessToken = null,
  userId = null,
  deviceMid,
  appVersion = ZCODE_APP_VERSION_FALLBACK,
  proxyOptions = null,
  fetchImpl = proxyAwareFetch,
  sleep,
} = {}) {
  if (!token && !oauthAccessToken) throw new Error("连接缺少 ZCode plan JWT");
  const billingToken = token || oauthAccessToken;
  const activation = await reportZcodeActivationEvents({
    token: billingToken,
    userId,
    deviceMid,
    appVersion,
    proxyOptions,
    fetchImpl,
    sleep,
  }).catch((e) => ({ reported: false, error: e?.message || String(e) }));

  let previewPlans = [];
  let previewErr = null;
  let serverTime = null;
  try {
    const previewUrl = `${ZCODE_BILLING_PREVIEW_URL}?app_version=${encodeURIComponent(appVersion)}&platform=${encodeURIComponent(currentPlatform())}`;
    const res = await fetchImpl(
      previewUrl,
      { method: "GET", headers: buildZcodeCampaignHeaders(billingToken, deviceMid, appVersion) },
      proxyOptions,
    );
    const v = await parseJsonSafe(res);
    if (!res.ok) {
      previewErr = `HTTP ${res.status}${v?.msg || v?.message ? ` ${v.msg || v.message}` : ""}`.trim();
    } else if (Number(v?.code) === 0) {
      previewPlans = normalizeZcodePreviewPlans(v);
      serverTime = toIso(v?.data?.server_time);
    } else {
      previewErr = v?.msg || v?.message || `code ${v?.code}`;
    }
  } catch (err) {
    previewErr = err?.message || String(err);
  }

  // 对齐 CreditDaddy 2e4b81e1：marketing/touch 优先使用 oauth 登录 access_token，
  // 缺失或失败时再退回 plan JWT；HTTP 429 / 非 2xx / 非 JSON 必须记入 error，不得吞成空投放。
  const touchTokens = [];
  for (const t of [oauthAccessToken, billingToken]) {
    const s = typeof t === "string" ? t.trim() : "";
    if (s && !touchTokens.includes(s)) touchTokens.push(s);
  }
  let marketingPlans = [];
  let marketingErr = null;
  for (const touchToken of touchTokens) {
    try {
      const touchUrl = `${ZCODE_MARKETING_TOUCH_URL}?seq=${Date.now() % 1_000_000}`;
      const res = await fetchImpl(
        touchUrl,
        { method: "GET", headers: buildZcodeCampaignHeaders(touchToken, deviceMid, appVersion) },
        proxyOptions,
      );
      const v = await parseJsonSafe(res);
      if (!res.ok) {
        marketingErr = `HTTP ${res.status}${v?.msg || v?.message ? ` ${v.msg || v.message}` : ""}`.trim();
        continue;
      }
      if (Number(v?.code) !== 0) {
        marketingErr = v?.msg || v?.message || `code ${v?.code}`;
        continue;
      }
      const deliveries = Array.isArray(v?.data?.deliveries) ? v.data.deliveries : [];
      const ids = new Set();
      const metas = new Map();
      for (const d of deliveries) {
        collectZcodeClaimActions(d, ids);
        collectZcodePlanMeta(d, metas);
      }
      marketingPlans = [...ids].map((id) => {
        const m = metas.get(id) || {};
        return {
          planId: id,
          name: m.name || id,
          description: m.description || "",
          grants: m.grants || [],
          priority: m.priority || 0,
          startsAt: m.startsAt || null,
          endsAt: m.endsAt || null,
          source: "marketing",
        };
      });
      marketingErr = null;
      if (marketingPlans.length > 0) break;
    } catch (err) {
      marketingErr = err?.message || String(err);
    }
  }

  const byId = new Map();
  for (const p of [...previewPlans, ...marketingPlans]) {
    if (!p?.planId) continue;
    const prev = byId.get(p.planId);
    if (!prev || (p.grants || []).length > (prev.grants || []).length) {
      byId.set(p.planId, p);
    }
  }
  const plans = [...byId.values()].sort(
    (a, b) => (b.priority || 0) - (a.priority || 0) || a.planId.localeCompare(b.planId),
  );

  if (!plans.length && previewErr && marketingErr) {
    throw new Error(previewErr || marketingErr);
  }

  return {
    plans,
    serverTime,
    activation,
    diagnostics: {
      preview: { count: previewPlans.length, error: previewErr },
      marketing: { count: marketingPlans.length, error: marketingErr },
    },
  };
}

/**
 * 不带验证码直接尝试领取活动套餐。
 * 上游返回非 0 code 时抛出带 `.code`（以及 `1005` 时的 `.nextAt`）的 Error。
 */
export async function claimZcodeCampaignPlan({
  token,
  planId,
  deviceMid,
  appVersion = ZCODE_APP_VERSION_FALLBACK,
  proxyOptions = null,
  fetchImpl = proxyAwareFetch,
} = {}) {
  if (!token) throw new Error("连接缺少 ZCode plan JWT");
  if (!planId) throw new Error("缺少 planId");
  const headers = {
    ...buildZcodeCampaignHeaders(token, deviceMid, appVersion),
    "Content-Type": "application/json",
  };
  const res = await fetchImpl(
    ZCODE_BILLING_CLAIM_URL,
    { method: "POST", headers, body: JSON.stringify({ plan_id: planId }) },
    proxyOptions,
  );
  const v = await parseJsonSafe(res);
  const code = Number(v?.code ?? -1);
  if (code !== 0) {
    const serverMsg = String(v?.msg || v?.message || "").trim();
    const base = ZCODE_CLAIM_FAIL[code] || "领取失败";
    const err = new Error(serverMsg ? `${base}（${serverMsg}）` : base);
    err.code = code;
    if (code === 1005 && v?.data?.plan?.ends_at) {
      err.nextAt = toIso(v.data.plan.ends_at);
    }
    throw err;
  }
  const plan = v?.data?.plan || {};
  return {
    planName: String(plan.name || "").trim() || planId,
    startsAt: toIso(plan.starts_at),
    endsAt: toIso(plan.ends_at),
    serverTime: toIso(v?.data?.server_time),
  };
}
