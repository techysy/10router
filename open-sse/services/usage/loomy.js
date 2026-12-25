/**
 * Loomy usage — GET https://loomyad.xunfei.cn/api/v1/points/records?pageNo=1&pageSize=1&recordType=all
 * Auth: `token: <session>`（与 /models 同款自定义头，issue #92/#93）
 *
 * 客户端没有 /points/balance 端点——余额字段就挂在 records 响应 data.data 上：
 *   balance      永久积分（客户端 UI 就叫「永久积分」，不过期）
 *   dailyBalance 每日赠送积分剩余（每日登录自动刷新为 5000，上限来自文案口径）
 *   dailyConsumedPoints 今日已消耗（服务端报了就直读，否则按上限-剩余倒推）
 * 另兼容少量旧字段名（permanentPoints/currentBalance、dailyPoints/dailyGiftPoints、
 * dailyLimit/daily_limit，与 CD normalizePointsBalance 同口径）。不提供积分 base 覆盖：
 * 积分域钉死 loomyad——base 可配正是当年打错 ossptest 测试环境的根因（CD 留了
 * meta.pointsBaseUrl 逃生门，这里有意不留）。
 * 成功码字符串 '000000'；100002 = 会话不被积分侧识别 → 按客户端协议补调
 * POST /api/v1/points/first-login（幂等初始化）后重试一次。
 *
 * ⚠️ 积分服务与 models/auth 同域 loomyad.xunfei.cn。客户端 points-config 的
 * ossptest.voicecloud.cn 是测试环境，积分会话表与生产独立——生产 session 打它
 * 必得 100002（认证层 baseInfo 却活着，极具迷惑性）。绝不要打 ossptest。
 * 100002 重试后仍失败时只报「积分暂不可查」，绝不误判成登录过期（认证层可能
 * 仍是好的——issue #93 坑 2）。
 */

import { proxyAwareFetch } from "../../utils/proxyFetch.js";

const POINTS_RECORDS_URL =
  "https://loomyad.xunfei.cn/api/v1/points/records?pageNo=1&pageSize=1&recordType=all";
const POINTS_FIRST_LOGIN_URL = "https://loomyad.xunfei.cn/api/v1/points/first-login";
const WORKSPACE_POINTS_SUMMARY_URL =
  "https://loomy.xunfei.cn/api/workspace/auth/points-summary";
const WORKSPACE_FIRST_LOGIN_URL =
  "https://loomy.xunfei.cn/api/workspace/points/first-login";
const WORKSPACE_CLIENT_IDENTITY = "loomy-desktop/2.0.0";
/** 客户端文案口径：每日赠送积分在每日登录后自动刷新为 5000（生产响应不回上限） */
const DAILY_LIMIT_DEFAULT = 5000;

const OK_CODES = new Set(["000000", 0, "0"]);
const SESSION_UNRECOGNIZED = new Set(["100002", "020002"]);

/**
 * Loomy 2.0 客户端把签到状态挂在 workspace 面 `auth/points-summary` 的
 * `dailyCheckIn:{status,amount,businessDate,resetsAt}` 上（status: available / claimed / inactive）。
 * 10R 走的是原生面 legacy records 接口，历史响应没有这个字段；若上游顺带下发了，
 * 就按 AutoClaw/dumate 同款状态行暴露给额度卡（detailOnly，不参与余额汇总），
 * 让「今日可领 / 今日已签到」在 10R 侧可见。绝不臆造状态：缺字段就不出行。
 */
function checkinStatusOf(value) {
  const s = value?.dailyCheckIn ?? value?.daily_checkin ?? value?.checkin;
  if (!s || typeof s !== "object" || !["available", "claimed", "inactive"].includes(s.status)) return null;
  return s;
}

function toFiniteNumber(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

async function recordsCall(apiKey, proxyOptions) {
  const response = await proxyAwareFetch(
    POINTS_RECORDS_URL,
    {
      method: "GET",
      headers: { token: String(apiKey).trim(), Accept: "application/json" },
    },
    proxyOptions,
  );
  if (response.status === 401 || response.status === 403) {
    return { status: response.status };
  }
  const data = await response.json().catch(() => null);
  return { status: response.status, data };
}

async function firstLogin(apiKey, proxyOptions) {
  // 幂等初始化；失败不阻断——把暴露交给余额重试
  try {
    await proxyAwareFetch(
      POINTS_FIRST_LOGIN_URL,
      {
        method: "POST",
        headers: { token: String(apiKey).trim(), "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({}),
      },
      proxyOptions,
    );
  } catch { /* best effort */ }
}

function buildLoomyQuotasFromPayload(d) {
  const ci = checkinStatusOf(d);
  const permanent = toFiniteNumber(d.permanent ?? d.balance ?? d.permanentPoints ?? d.currentBalance ?? d.longTermPoints);
  const dailyRemaining = toFiniteNumber(d.daily ?? d.dailyBalance ?? d.dailyPoints ?? d.dailyGiftPoints);
  // Loomy 2.0 手动签到未领前（status==='available' && daily===0）不倒推「已用 5000」
  const waitingCheckin = Boolean(ci && ci.status === "available" && dailyRemaining === 0);
  const hasBalance = [
    "permanent", "daily",
    "balance", "permanentPoints", "currentBalance", "longTermPoints",
    "dailyBalance", "dailyPoints", "dailyGiftPoints",
  ].some((key) => d[key] !== undefined && d[key] !== null);
  const ciAmount = ci && Number.isFinite(Number(ci.amount)) ? Number(ci.amount) : DAILY_LIMIT_DEFAULT;
  const rawLimit = toFiniteNumber(d.dailyLimitPoints ?? d.dailyLimit ?? d.daily_limit, 0);
  const dailyLimit = rawLimit > 0
    ? rawLimit
    : waitingCheckin
      ? 0
      : (ci && (ci.status === "claimed" || dailyRemaining > 0)
        ? Math.max(dailyRemaining, ciAmount)
        : (hasBalance ? DAILY_LIMIT_DEFAULT : 0));
  const hasConsumed = d.dailyConsumedPoints !== undefined && d.dailyConsumedPoints !== null;
  const dailyUsed = waitingCheckin
    ? 0
    : (hasConsumed ? toFiniteNumber(d.dailyConsumedPoints) : Math.max(0, dailyLimit - dailyRemaining));

  const quotas = {};
  if (permanent > 0) {
    quotas["永久积分"] = {
      isCreditBalance: true,
      used: 0,
      total: permanent,
      remainingPercentage: 100,
      resetAt: null,
      unlimited: true,
    };
  }
  if (!waitingCheckin && (dailyRemaining > 0 || (hasBalance && dailyLimit > 0))) {
    const now = new Date();
    const shanghaiDate = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
    }).format(now);
    const todayEnd = new Date(`${shanghaiDate}T23:59:59+08:00`);
    quotas["每日赠送积分"] = {
      recurring: true,
      used: Math.max(0, dailyUsed),
      total: dailyLimit,
      resetAt: todayEnd.toISOString(),
      creditGrantExpiresToday: true,
    };
  }
  if (ci) {
    quotas["每日签到"] = {
      used: 0,
      total: 0,
      checkinToday: ci.status === "claimed",
      ...(Number.isFinite(Number(ci.amount)) ? { checkinAmount: Number(ci.amount) } : {}),
      ...(typeof ci.businessDate === "string" ? { checkinBusinessDate: ci.businessDate } : {}),
      ...(typeof ci.resetsAt === "string" ? { resetAt: ci.resetsAt } : {}),
      isCreditBalance: false,
      detailOnly: true,
      summarizesDetail: true,
    };
  }
  return quotas;
}

async function workspaceSummaryCall(apiKey, proxyOptions) {
  const response = await proxyAwareFetch(
    WORKSPACE_POINTS_SUMMARY_URL,
    {
      method: "GET",
      headers: {
        token: String(apiKey).trim(),
        Accept: "application/json",
        "X-Loomy-Client": WORKSPACE_CLIENT_IDENTITY,
      },
    },
    proxyOptions,
  );
  if (response.status === 401 || response.status === 403 || response.status === 404) {
    return { status: response.status, data: null };
  }
  const data = await response.json().catch(() => null);
  return { status: response.status, data };
}

/**
 * @param {string|null|undefined} apiKey - loomy session（SMS 直登 / 本机导入）
 * @param {object|null} proxyOptions
 */
export async function getLoomyUsage(apiKey = null, proxyOptions = null) {
  if (!apiKey || typeof apiKey !== "string" || !apiKey.trim()) {
    return { message: "Loomy session not available. Add a connection (SMS login or paste session) to view points." };
  }

  try {
    // 优先 Loomy 2.0 Workspace auth/points-summary（携带每日签到状态），404 或不支持时回退旧面 records。
    try {
      let ws = await workspaceSummaryCall(apiKey, proxyOptions);
      if (ws.status === 401 || ws.status === 403 || ws.data?.code === "UNAUTHENTICATED") {
        return {
          plan: "Loomy",
          message: "Loomy authentication failed. The session has expired — log in again (SMS or client).",
        };
      }
      if (ws.status !== 404 && ws.data?.success === true && ws.data?.data && typeof ws.data.data === "object") {
        let wd = ws.data.data;
        if (wd.permanent == null && wd.daily == null && !wd.dailyCheckIn) {
          await proxyAwareFetch(
            WORKSPACE_FIRST_LOGIN_URL,
            {
              method: "POST",
              headers: {
                token: String(apiKey).trim(),
                Accept: "application/json",
                "Content-Type": "application/json",
                Origin: "https://loomy.xunfei.cn",
                "X-Loomy-Client": WORKSPACE_CLIENT_IDENTITY,
              },
              body: JSON.stringify({}),
            },
            proxyOptions,
          ).catch(() => {});
          ws = await workspaceSummaryCall(apiKey, proxyOptions);
          if (ws.data?.success === true && ws.data?.data && typeof ws.data.data === "object") wd = ws.data.data;
        }
        if (wd.permanent != null || wd.daily != null || wd.dailyCheckIn) {
          const wsQuotas = buildLoomyQuotasFromPayload(wd);
          if (Object.keys(wsQuotas).length > 0) return { plan: "Loomy", quotas: wsQuotas };
        }
      }
    } catch { /* Workspace 不可达时平滑回退旧面 points/records */ }

    let result = await recordsCall(apiKey, proxyOptions);
    if (result.status === 401 || result.status === 403) {
      return {
        plan: "Loomy",
        message: "Loomy authentication failed. The session has expired — log in again (SMS or client).",
      };
    }

    let data = result.data;
    if (data && SESSION_UNRECOGNIZED.has(String(data.code))) {
      // 按客户端协议补 first-login 初始化后重试一次
      await firstLogin(apiKey, proxyOptions);
      result = await recordsCall(apiKey, proxyOptions);
      data = result.data;
    }

    if (!data || typeof data !== "object" || (data.code !== undefined && !OK_CODES.has(String(data.code)))) {
      const desc = data?.desc || data?.message || "";
      // 认证层可能仍是好的——只报积分面不可查，绝不建议把连接标记失效
      return {
        plan: "Loomy",
        message: desc
          ? `Loomy points unavailable: ${desc}`
          : `Loomy points API error (${result.status})`,
      };
    }

    const d = data?.data || {};
    const quotas = buildLoomyQuotasFromPayload(d);

    if (Object.keys(quotas).length === 0) {
      return { plan: "Loomy", message: "Loomy connected. No points data returned." };
    }

    return { plan: "Loomy", quotas };
  } catch (error) {
    return { message: `Loomy error: ${error.message}` };
  }
}
