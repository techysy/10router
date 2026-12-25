// ZCode（zcode-cn + 含 zcodeJwtToken 的国际线 glm）活动奖励自动领取调度器。
//
// 策略（对齐 CreditDaddy zcodeAutoClaim 无浏览器兜底模式 + 10router xiaohuanxiongCheckin 先例）：
//   1. 每账号持久化稳定 X-Device-Mid（providerSpecificData.zcodeDeviceMid）
//   2. event/report → billing/preview + marketing/touch 双路发现可领活动
//   3. 先不带验证码直接 billing/claim；未风控时直接成功，记录套餐名与待生效时间
//   4. 1003（已领取过）记 already 并携带套餐名；1005（名额已满）按 nextAt 暂休
//   5. 3007 / 3001（需要人机验证或风控拦截）标 need_captcha 并指数退避（30m→1h→2h→6h），
//      提示用户前往官方 ZCode 客户端或 CreditDaddy 完成验证领取；绝不绕过验证码。
//   6. zcode-free（noAuth 本地 CreditDaddy 反代）、无 zcodeJwtToken 的 glm 与 external 显式排除。
//   7. 鉴权凭据：zcode-cn 使用 accessToken；国际线 glm 必须显式读取 providerSpecificData.zcodeJwtToken
//      （glm.accessToken 为 coding-plan API key，不能用于 zcode.z.ai/api/v1/* billing/marketing 接口）。

import crypto from "node:crypto";
import * as log from "../utils/logger.js";
import { recordCheckinResults, localDayKey } from "./checkinStatus.js";
import {
  fetchZcodeCampaignPlans,
  claimZcodeCampaignPlan,
} from "open-sse/services/usage/zcodeCampaign.js";

const TICK_MS = 2 * 60 * 60 * 1000;
const TICK_JITTER_MS = 10 * 60 * 1000;
const CAPTCHA_BACKOFF_MS = [0, 30 * 60_000, 60 * 60_000, 120 * 60_000, 360 * 60_000];

let started = false;
let timerHandle = null;
let doneMap = null;

// 进程内验证码退避（防高频失败触发封号风控）
const captchaFailCount = new Map();
const captchaBackoffUntil = new Map();

function isNonServerRuntime() {
  if (typeof window !== "undefined") return true;
  const phase = process.env.NEXT_PHASE || "";
  if (phase === "phase-production-build" || phase === "phase-export" || phase === "phase-static") return true;
  if (process.env.NEXT_RUNTIME === "edge") return true;
  return false;
}

export function dayKey(nowMs = Date.now()) {
  return localDayKey(nowMs);
}

export function resolveZcodeCampaignToken(conn) {
  if (!conn || conn.external) return "";
  if (conn.provider === "zcode-cn") {
    return typeof conn.accessToken === "string" ? conn.accessToken.trim() : "";
  }
  if (conn.provider === "glm") {
    const jwt = conn.providerSpecificData?.zcodeJwtToken;
    return typeof jwt === "string" ? jwt.trim() : "";
  }
  return "";
}

export function isEligibleZcodeCampaignConnection(conn) {
  // 领活动奖励是账号动作而非路由动作：用户手动禁用的连接（isActive === false）同样参与。
  return Boolean(resolveZcodeCampaignToken(conn));
}

function label(conn) {
  return `ZCode: ${conn.name || conn.displayName || String(conn.id || "?").slice(0, 8)}`;
}

function formatClock(iso, nowMs = Date.now()) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const p2 = (n) => String(n).padStart(2, "0");
  const now = new Date(nowMs);
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  const hm = `${p2(d.getHours())}:${p2(d.getMinutes())}`;
  return sameDay ? hm : `${d.getMonth() + 1}-${p2(d.getDate())} ${hm}`;
}

function recordCaptchaFailure(connId, nowMs) {
  const n = (captchaFailCount.get(connId) || 0) + 1;
  captchaFailCount.set(connId, n);
  const ms = CAPTCHA_BACKOFF_MS[Math.min(n, CAPTCHA_BACKOFF_MS.length - 1)];
  captchaBackoffUntil.set(connId, nowMs + ms);
  return { fails: n, backoffMin: Math.round(ms / 60_000) };
}

function recordCaptchaSuccess(connId) {
  captchaFailCount.delete(connId);
  captchaBackoffUntil.delete(connId);
}

function snoozeUntilMs(conn) {
  const meta = Number(new Date(conn?.providerSpecificData?.zcodeCampaignNextAt || 0)) || 0;
  return meta;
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

async function ensureDeviceMid(conn, deps = {}) {
  const existing = conn?.providerSpecificData?.zcodeDeviceMid;
  if (typeof existing === "string" && existing.trim()) return existing.trim();
  const mid = crypto.randomUUID();
  if (deps.persistDeviceMid) {
    await deps.persistDeviceMid(conn, mid);
  } else if (conn?.id) {
    try {
      const { getProviderConnectionById, updateProviderConnection } = await import("../../lib/localDb.js");
      const latest = (await getProviderConnectionById(conn.id)) || conn;
      await updateProviderConnection(conn.id, {
        providerSpecificData: {
          ...(latest.providerSpecificData || {}),
          zcodeDeviceMid: mid,
        },
      });
    } catch { /* best-effort */ }
  }
  return mid;
}

async function persistClaimMeta(conn, patch, deps = {}) {
  if (deps.persistMeta) {
    await deps.persistMeta(conn, patch);
    return;
  }
  if (!conn?.id) return;
  try {
    const { getProviderConnectionById, updateProviderConnection } = await import("../../lib/localDb.js");
    const latest = (await getProviderConnectionById(conn.id)) || conn;
    await updateProviderConnection(conn.id, {
      providerSpecificData: {
        ...(latest.providerSpecificData || {}),
        ...patch,
      },
    });
  } catch { /* best-effort */ }
}

async function loadDoneMap() {
  if (doneMap) return doneMap;
  const { getSettings } = await import("../../lib/localDb.js");
  const settings = (await getSettings()) || {};
  const raw = settings.zcodeCampaignDone;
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
    await updateSettings({ zcodeCampaignDone: pruned });
    for (const k of Object.keys(doneMap)) delete doneMap[k];
    Object.assign(doneMap, pruned);
  } catch (err) {
    log.warn("ZCODE_CAMPAIGN", `persist daily-done failed: ${err?.message ?? String(err)}`);
  }
}

/**
 * 为单个符合条件的 ZCode 连接（zcode-cn 或含 zcodeJwtToken 的 glm）执行一次活动发现 + 免验证码直领。
 */
export async function claimZcodeCampaignForConnection(conn, opts = {}) {
  const {
    source = "auto",
    nowMs = Date.now(),
    fetchPlans = fetchZcodeCampaignPlans,
    claimPlan = claimZcodeCampaignPlan,
    resolveProxy = proxyOptionsFor,
    persistMeta,
    persistDeviceMid,
  } = opts;

  const token = resolveZcodeCampaignToken(conn);
  if (!token) {
    return { status: "failed", outcome: "failed", claimedAmount: 0, message: "连接没有可用的 ZCode plan JWT", claims: [] };
  }

  if (source !== "manual") {
    const backoff = captchaBackoffUntil.get(conn.id) || 0;
    const snooze = snoozeUntilMs(conn);
    const until = Math.max(backoff, snooze);
    if (until > nowMs) {
      const reason = backoff > nowMs ? "验证码退避中" : "活动名额暂休中";
      return {
        status: backoff > nowMs ? "need_captcha" : "no-activity",
        outcome: backoff > nowMs ? "need_captcha" : "no-activity",
        skipped: true,
        claimedAmount: 0,
        message: `${reason}（至 ${formatClock(new Date(until).toISOString(), nowMs)}）`,
        claims: [],
      };
    }
  }

  const deviceMid = await ensureDeviceMid(conn, { persistDeviceMid });
  const proxyOptions = await resolveProxy(conn).catch(() => null);
  const userId = conn.providerSpecificData?.userId || null;
  const oauthAccessToken = conn.providerSpecificData?.oauthAccessToken || null;

  let plans;
  try {
    const discovery = await fetchPlans({
      token,
      oauthAccessToken,
      userId,
      deviceMid,
      proxyOptions,
    });
    plans = Array.isArray(discovery?.plans) ? discovery.plans : [];
  } catch (err) {
    return {
      status: "failed",
      outcome: "failed",
      claimedAmount: 0,
      message: `活动查询失败：${err?.message || err}`,
      claims: [],
    };
  }

  if (!plans.length) {
    return {
      status: "no-activity",
      outcome: "no-activity",
      claimedAmount: 0,
      message: "当前暂无可领取活动",
      claims: [],
    };
  }

  const claims = [];
  let needCaptcha = false;
  let snoozeAt = 0;

  for (const plan of plans) {
    const planName = plan.name || plan.planId;
    try {
      const r = await claimPlan({
        token,
        planId: plan.planId,
        deviceMid,
        proxyOptions,
      });
      recordCaptchaSuccess(conn.id);
      claims.push({
        planId: plan.planId,
        plan: r?.planName || planName,
        ok: true,
        via: "direct",
        startsAt: r?.startsAt || plan.startsAt || null,
        endsAt: r?.endsAt || plan.endsAt || null,
        grants: plan.grants || [],
      });
    } catch (err) {
      const code = Number(err?.code);
      if (code === 1003) {
        recordCaptchaSuccess(conn.id);
        claims.push({
          planId: plan.planId,
          plan: planName,
          ok: true,
          already: true,
          startsAt: plan.startsAt || null,
          endsAt: plan.endsAt || null,
          grants: plan.grants || [],
        });
      } else if (code === 3007 || code === 3001) {
        needCaptcha = true;
        claims.push({
          planId: plan.planId,
          plan: planName,
          ok: false,
          needCaptcha: true,
          message: err?.message || "需要人机验证",
        });
      } else {
        if (code === 1005 && err?.nextAt) {
          snoozeAt = Math.max(snoozeAt, Number(new Date(err.nextAt)) || 0);
        }
        claims.push({
          planId: plan.planId,
          plan: planName,
          ok: false,
          message: err?.message || "领取失败",
        });
      }
    }
  }

  let backoffMin = 0;
  if (needCaptcha) {
    backoffMin = recordCaptchaFailure(conn.id, nowMs).backoffMin;
  }

  const claimed = claims.filter((c) => c.ok && !c.already);
  const already = claims.filter((c) => c.ok && c.already);
  const failed = claims.filter((c) => !c.ok && !c.needCaptcha);
  const captchaPlans = claims.filter((c) => c.needCaptcha);

  // 组装含套餐名与待生效时间的紧凑消息（对齐 CreditDaddy「已领取：ZCODE WEEKEND BUILD · 23:00 到账」）
  const formatPlanWithEta = (c) => {
    const startMs = c.startsAt ? Date.parse(c.startsAt) : NaN;
    const pendingHint = Number.isFinite(startMs) && startMs > nowMs
      ? ` · ${formatClock(c.startsAt, nowMs)} 到账`
      : "";
    return `${c.plan}${pendingHint}`;
  };

  let status;
  let message;
  if (needCaptcha) {
    // 若部分直领成功、部分需验证码，仍标 need_captcha 避免绿色状态掩盖未领到的活动
    status = "need_captcha";
    const parts = [];
    if (claimed.length) parts.push(`已领取：${claimed.map(formatPlanWithEta).join("、")}`);
    parts.push(`需验证码：${captchaPlans.map((c) => c.plan).join("、")}（请在官方 ZCode 客户端或 CreditDaddy 领取，自动轮退避 ${backoffMin} 分钟）`);
    message = parts.join("；");
  } else if (claimed.length) {
    status = "checked-in";
    message = `已领取：${claimed.map(formatPlanWithEta).join("、")}`;
    if (failed.length) message += `；另有 ${failed.length} 项失败`;
  } else if (already.length && !failed.length) {
    status = "already";
    message = `已领取：${already.map(formatPlanWithEta).join("、")}`;
  } else {
    status = "failed";
    message = `领取失败：${failed[0]?.message || "未知错误"}`;
  }

  const metaPatch = {
    zcodeCampaignLastClaim: {
      day: dayKey(nowMs),
      status,
      message,
      plans: claims.map((c) => ({
        planId: c.planId,
        name: c.plan,
        ok: Boolean(c.ok),
        already: Boolean(c.already),
        needCaptcha: Boolean(c.needCaptcha),
        startsAt: c.startsAt || null,
        endsAt: c.endsAt || null,
      })),
      at: new Date(nowMs).toISOString(),
    },
  };
  if (snoozeAt > 0) {
    metaPatch.zcodeCampaignNextAt = new Date(snoozeAt).toISOString();
  }
  await persistClaimMeta(conn, metaPatch, { persistMeta });

  return { status, outcome: status, claimedAmount: 0, message, claims };
}

/**
 * 调度器单轮执行。
 */
export async function runZcodeCampaignTick({
  skipIfCheckedToday = true,
  force = false,
  source = "auto",
  nowMs = Date.now(),
  loadConnections,
  recordResults,
  claimConnection,
  ...deps
} = {}) {
  const load =
    loadConnections ||
    (async () => {
      const { getProviderConnections } = await import("../../lib/localDb.js");
      const [cn, intl] = await Promise.all([
        getProviderConnections({ provider: "zcode-cn" }),
        getProviderConnections({ provider: "glm" }),
      ]);
      return [
        ...(Array.isArray(cn) ? cn : []),
        ...(Array.isArray(intl) ? intl : []),
      ];
    });

  let connections = [];
  try {
    connections = await load();
  } catch (err) {
    log.warn("ZCODE_CAMPAIGN", `load connections failed: ${err?.message ?? String(err)}`);
    return [];
  }

  const eligible = (Array.isArray(connections) ? connections : []).filter(isEligibleZcodeCampaignConnection);
  if (eligible.length === 0) return [];

  const useMemo = !loadConnections && skipIfCheckedToday && !force;
  const memo = useMemo ? await loadDoneMap() : null;
  const today = dayKey(nowMs);
  const runOne = claimConnection || claimZcodeCampaignForConnection;
  const results = [];
  const recorded = {};

  for (const conn of eligible) {
    if (memo && memo[conn.id] === today) continue;
    const outcome = await runOne(conn, { source: force ? "manual" : source, nowMs, ...deps });
    results.push({ id: conn.id, name: conn.name || conn.id, ...outcome });
    if (!outcome.skipped) {
      recorded[conn.id] = {
        status: outcome.status,
        claimedAmount: outcome.claimedAmount || 0,
        message: outcome.message || "",
      };
      // 已领取 / 已领过 / 无活动 / 需验证码 当日闭环（need_captcha 当天不再自动反复撞风控）
      if (
        memo &&
        (outcome.status === "checked-in" ||
          outcome.status === "already" ||
          outcome.status === "no-activity" ||
          outcome.status === "need_captcha")
      ) {
        memo[conn.id] = today;
      }
      log.info("ZCODE_CAMPAIGN", `${label(conn)}：${outcome.message}`);
    }
  }

  if (useMemo) await persistDoneMap(nowMs);
  if (Object.keys(recorded).length > 0) {
    if (!loadConnections) {
      await (recordResults || recordCheckinResults)("zcode-cn-campaign", recorded, nowMs);
    } else if (recordResults) {
      await recordResults("zcode-cn-campaign", recorded, nowMs);
    }
  }
  return results;
}

async function safeTick(how) {
  try {
    const { getSettings } = await import("../../lib/localDb.js");
    if (((await getSettings()) || {}).zcodeCampaignClaim !== true) return;
    await runZcodeCampaignTick({ skipIfCheckedToday: true, source: "auto" });
  } catch (err) {
    log.warn("ZCODE_CAMPAIGN", `scheduled ${how} failed: ${err?.message ?? String(err)}`);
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

export function startZcodeCampaignClaim() {
  if (started) return false;
  if (isNonServerRuntime()) return false;
  started = true;
  safeTick("boot");
  scheduleNext();
  return true;
}

export function stopZcodeCampaignClaim() {
  if (!started) return false;
  started = false;
  if (timerHandle) clearTimeout(timerHandle);
  timerHandle = null;
  return true;
}

/** 测试钩子：清空进程内状态与验证码退避。 */
export function _resetZcodeCampaignState() {
  started = false;
  doneMap = null;
  captchaFailCount.clear();
  captchaBackoffUntil.clear();
  if (timerHandle) clearTimeout(timerHandle);
  timerHandle = null;
}
