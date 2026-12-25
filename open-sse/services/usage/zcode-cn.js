import crypto from "node:crypto";
import { proxyAwareFetch } from "../../utils/proxyFetch.js";
import { U } from "./shared.js";

// ZCode 国内线（zcode.z.ai plan 线）usage — GET /api/v1/zcode-plan/billing/balance。
// billing 链无风控（2026-11-29 实测：Bearer plan JWT + UA 含 "ZCode/" 子串直连 200，
// X-Device-Mid 可选）。balance 一个请求同时给 plans[]（套餐名/到期）与 balances[]
// （逐包 token 额度：total/used/remaining/expire_at），比 billing/current 多 balances。
// 鉴权 token = 连接 accessToken（OAuth 登录发的 plan JWT，无 exp，被吊销 401 → 提示重登）。
const BALANCE_URL = U("zcode-cn").url.replace(/\/current$/, "/balance");
const BIGMODEL_QUOTA_LIMIT_URL = "https://open.bigmodel.cn/api/monitor/usage/quota/limit";
const BIGMODEL_SUBSCRIPTION_URL = "https://open.bigmodel.cn/api/biz/subscription/list";
const DEFAULT_APP_VERSION = "3.14.3";

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

// epoch 秒（也可能给毫秒）→ ISO；非法返回 null。
function epochIso(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return null;
  return new Date(n < 1e12 ? n * 1000 : n).toISOString();
}

function zcodeHeaders(planJwt, deviceMid = null) {
  // 指纹硬墙：UA 必须含 "ZCode/" 子串，缺 UA/第三方 UA → 405 3012。版本头不发
  // （T-209 口径：上游版本门是动态的，只保底不发）。
  // billing/balance 还要 X-Device-Mid；若连接已持久化 zcodeDeviceMid 则复用，
  // 否则退回随机 UUID（与活动领取侧对齐）。
  const mid = typeof deviceMid === "string" && deviceMid.trim() ? deviceMid.trim() : crypto.randomUUID();
  return {
    Authorization: `Bearer ${planJwt}`,
    "User-Agent": "ZCode/unknown",
    "X-Device-Mid": mid,
    Accept: "application/json",
  };
}

function bigmodelOk(v) {
  const code = v?.code;
  return (code === undefined || code === 200 || code === 0) && v?.success !== false;
}

/**
 * 解析 BigModel quota/limit (+ subscription/list) — 对齐 CreditDaddy normalizeQuotaLimit，
 * 用作 billing/balance 无套餐或空结果时的回退展示。
 */
export function parseBigmodelQuotaLimitResponse(limitResp, subResp = null) {
  const limits = Array.isArray(limitResp?.data?.limits) ? limitResp.data.limits : [];
  const quotas = {};
  for (const l of limits) {
    if (!l || typeof l !== "object") continue;
    const total = num(l.usage);
    const used = num(l.currentValue);
    if (total <= 0 && used <= 0) continue;
    const remaining = Number.isFinite(Number(l.remaining)) ? num(l.remaining) : Math.max(0, total - used);
    const label = l.type === "TOKENS_LIMIT" ? "提示次数" : l.type === "TIME_LIMIT" ? "使用时长" : String(l.type || "额度");
    quotas[label] = {
      used,
      total,
      remaining,
      remainingPercentage: total > 0 ? Math.max(0, (remaining / total) * 100) : 0,
      resetAt: epochIso(l.nextResetTime),
      recurring: true,
      unlimited: false,
    };
  }
  const subList = bigmodelOk(subResp) && Array.isArray(subResp?.data) ? subResp.data : [];
  const sub = subList.find((s) => s?.status === "VALID" && s?.inCurrentPeriod !== false) || subList[0] || null;
  const plan = sub?.productName || limitResp?.data?.level || null;
  return { plan, quotas };
}

/**
 * 解析 billing/balance 应答。
 *
 * 包行 = balances[] 逐包映射（原始 token 数 + expires_at 到期桶，同 CD
 * normalizeBalance 口径）：one_time 包已过期的行丢弃（服务端不清理过期行，
 * remaining 还挂着大数字）；recurring 包的 expires_at 是下一轮重置点，不过滤。
 * balances 为空但 entitlement 还没到账（effective_at 在未来）时，从 active
 * 套餐的 entitlements 派生「待生效」行——显示活动名与生效时间而不是 0 余额。
 *
 * ⚠️ 桶行严禁 isCreditBalance：那是「无到期日的永久余额」语义（灵犀先例），
 * 这些是硬到期的一次性 token 包，标了它连接行的「最早到期」徽标就永远写不进去。
 */
export function parseZcodeCnBalanceResponse(json) {
  const data = json?.data && typeof json.data === "object" ? json.data : {};
  const now = Date.now();
  const expired = (iso) => {
    if (!iso) return false;
    const t = new Date(iso).getTime();
    return Number.isFinite(t) && t <= now;
  };

  const statusActivePlans = Array.isArray(data.plans)
    ? data.plans.filter((p) => String(p?.status || "").toLowerCase() === "active")
    : [];
  const plan = statusActivePlans[0]?.name || statusActivePlans[0]?.plan_id || null;
  const activePlans = statusActivePlans.filter((p) => {
    const planEnd = epochIso(p?.ends_at);
    const hasRecurring = Array.isArray(p?.entitlements)
      && p.entitlements.some((e) => e?.period && e.period !== "one_time");
    // 已过期的一次性活动套餐不再派生额度行（同 balances 过滤口径）
    return hasRecurring || !expired(planEnd);
  });

  const balances = (Array.isArray(data.balances) ? data.balances : [])
    .map((b) => {
      const total = num(b?.total_units);
      const used = num(b?.used_units);
      // 对齐 CreditDaddy normalizeBalance：兼容 available_units / expire_at(单数) / name / plan_id
      const remRaw = b?.remaining_units ?? b?.available_units;
      const remaining = remRaw !== undefined && remRaw !== null && Number.isFinite(Number(remRaw))
        ? num(remRaw)
        : Math.max(0, total - used);
      const expRaw = b?.expire_at ?? b?.expires_at ?? b?.period_end;
      const period = String(b?.period || "one_time").toLowerCase();
      return {
        name: String(b?.show_name || b?.name || b?.entitlement_id || b?.plan_id || "额度包"),
        used,
        total,
        remaining,
        remainingPercentage: total > 0 ? Math.max(0, (remaining / total) * 100) : 0,
        resetAt: epochIso(expRaw),
        // one_time 包（体验包/活动包）；周期包的 expire 是重置点不是硬到期
        recurring: Boolean(b?.period && period !== "one_time"),
      };
    })
    .filter((row) => row.recurring || !expired(row.resetAt));

  // 从生效中的套餐派生权益行：
  // - balances 为空时全量派生（活动权益还没进 balances）
  // - balances 非空时也把「待生效（effective_at 在未来）」的权益追加进来，
  //   避免老包未过期时新领取的待生效套餐（如 ZCODE WEEKEND BUILD）被整段吞掉。
  const deriveEntitlementRows = (onlyPending) =>
    activePlans.flatMap((p) => {
      const planName = String(p?.name || p?.plan_id || "").trim() || null;
      const planEnd = epochIso(p?.ends_at);
      return (Array.isArray(p?.entitlements) ? p.entitlements : [])
        .filter((e) => e?.unit_type === "token" && num(e?.grant_units) > 0)
        .filter((e) => {
          const isOneTime = !e?.period || String(e.period).toLowerCase() === "one_time";
          return !isOneTime || !expired(planEnd);
        })
        .map((e) => {
          const grant = num(e.grant_units);
          const effectiveAt = epochIso(e.effective_at ?? p.starts_at);
          const pending = Boolean(effectiveAt && new Date(effectiveAt).getTime() > now);
          if (onlyPending && !pending) return null;
          const baseName = String(e?.show_name || e?.entitlement_id || "活动额度");
          return {
            name: `${baseName}${pending ? " · 待生效" : ""}`,
            baseName,
            planName,
            used: 0,
            total: grant,
            remaining: pending ? 0 : grant,
            remainingPercentage: pending ? 0 : 100,
            resetAt: planEnd,
            effectiveAt,
            pending,
            recurring: Boolean(e?.period && e.period !== "one_time"),
          };
        })
        .filter(Boolean);
    });

  const rows = balances.length
    ? [...balances, ...deriveEntitlementRows(true)]
    : deriveEntitlementRows(false);

  // 若 balances 非空但 activePlans 中存在「已生效、未在 balances 中出现」的独立套餐权益
  // （避免自有套餐与活动包并存时只显示活动包而漏掉自有套餐），按名称/planName 去重补充。
  if (balances.length > 0) {
    const existingKeys = new Set(balances.map((r) => String(r.name || "").trim().toLowerCase()));
    for (const ent of deriveEntitlementRows(false)) {
      if (ent.pending) continue;
      const baseKey = String(ent.baseName || ent.name || "").trim().toLowerCase();
      const planKey = String(ent.planName || "").trim().toLowerCase();
      const covered = existingKeys.has(baseKey) || (planKey && [...existingKeys].some((k) => k.includes(planKey)));
      if (!covered) {
        rows.push(ent);
        existingKeys.add(baseKey);
      }
    }
  }

  const quotas = {};
  for (const row of rows) {
    let key = row.name;
    // 若出现同名待生效权益（例如多期活动都叫 GLM-5.3-Flash），附带套餐名区分避免覆盖
    if (Object.prototype.hasOwnProperty.call(quotas, key) && row.planName) {
      key = `${row.baseName || row.name} · ${row.planName}${row.pending ? " · 待生效" : ""}`;
    }
    quotas[key] = {
      used: row.used,
      total: row.total,
      remaining: row.remaining,
      remainingPercentage: row.remainingPercentage,
      resetAt: row.resetAt,
      unlimited: false,
      ...(row.pending ? { pending: true } : {}),
      ...(row.effectiveAt ? { effectiveAt: row.effectiveAt } : {}),
      ...(row.planName ? { planName: row.planName } : {}),
    };
  }

  const plans = activePlans.map((p) => {
    const ents = (Array.isArray(p?.entitlements) ? p.entitlements : []).filter(
      (e) => e?.unit_type === "token" && num(e?.grant_units) > 0,
    );
    const pendingEnts = ents.filter((e) => {
      const eff = epochIso(e.effective_at ?? p.starts_at);
      return Boolean(eff && new Date(eff).getTime() > now);
    });
    const pendingAt = pendingEnts
      .map((e) => epochIso(e.effective_at ?? p.starts_at))
      .filter(Boolean)
      .sort()[0] || null;
    return {
      planId: String(p?.plan_id || "").trim() || null,
      name: String(p?.name || p?.plan_id || "").trim() || null,
      startsAt: epochIso(p?.starts_at),
      endsAt: epochIso(p?.ends_at),
      pendingTotal: pendingEnts.reduce((s, e) => s + num(e.grant_units), 0),
      pendingAt,
    };
  });

  return { plan, plans, quotas };
}

/**
 * 尝试用 BigModel Coding Plan 端点回退读取套餐额度（失败或为空返回 null）。
 */
async function tryBigmodelFallback(token, proxyOptions, fetchImpl) {
  if (!token) return null;
  try {
    const headers = {
      Authorization: `Bearer ${token}`,
      "User-Agent": `ZCode/${DEFAULT_APP_VERSION}`,
      Accept: "application/json",
    };
    const limitRes = await fetchImpl(BIGMODEL_QUOTA_LIMIT_URL, { headers }, proxyOptions);
    if (!limitRes.ok) return null;
    const limitJson = await limitRes.json().catch(() => null);
    if (!bigmodelOk(limitJson)) return null;
    let subJson = null;
    try {
      const subRes = await fetchImpl(BIGMODEL_SUBSCRIPTION_URL, { headers }, proxyOptions);
      if (subRes.ok) subJson = await subRes.json().catch(() => null);
    } catch { /* best-effort */ }
    const parsed = parseBigmodelQuotaLimitResponse(limitJson, subJson);
    if (!Object.keys(parsed.quotas).length) return null;
    return { plan: parsed.plan || undefined, quotas: parsed.quotas };
  } catch {
    return null;
  }
}

/**
 * ZCode 国内线 usage。连接 accessToken = OAuth 登录发的 plan JWT。
 * @returns {Promise<{plan?:string, plans?:Array, quotas?:object, message?:string}>}
 */
export async function getZcodeCnUsage(accessToken, proxyOptions = null, providerSpecificData = null, opts = {}) {
  if (!accessToken) {
    return { message: "ZCode CN: 连接上没有 plan 凭证，请重新 OAuth 登录。" };
  }

  const fetchImpl = opts.fetchImpl || proxyAwareFetch;
  const deviceMid = providerSpecificData?.zcodeDeviceMid || null;
  const appVersion = providerSpecificData?.zcodeAppVersion || DEFAULT_APP_VERSION;
  const balanceUrl = `${BALANCE_URL}?app_version=${encodeURIComponent(appVersion)}`;

  try {
    const response = await fetchImpl(balanceUrl, { headers: zcodeHeaders(accessToken, deviceMid) }, proxyOptions);
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        const bmFallback = await tryBigmodelFallback(accessToken, proxyOptions, fetchImpl);
        if (bmFallback) return bmFallback;
        return { message: "ZCode CN: plan 凭证已失效（被吊销或重新登录过），请重新 OAuth 登录。" };
      }
      return { message: `ZCode CN: billing 接口错误 (HTTP ${response.status})。` };
    }

    const json = await response.json();
    if (json?.code !== 0 && json?.code !== 200) {
      const bmFallback = await tryBigmodelFallback(accessToken, proxyOptions, fetchImpl);
      if (bmFallback) return bmFallback;
      return { message: `ZCode CN: billing 接口返回错误${json?.msg ? `（${json.msg}）` : ""}。` };
    }

    const { plan, plans, quotas } = parseZcodeCnBalanceResponse(json);
    if (!Object.keys(quotas).length) {
      const bmFallback = await tryBigmodelFallback(accessToken, proxyOptions, fetchImpl);
      if (bmFallback) return bmFallback;
      return { plan: plan || undefined, ...(plans.length ? { plans } : {}), message: "ZCode CN: 当前没有生效中的额度包。" };
    }
    return { plan: plan || undefined, ...(plans.length ? { plans } : {}), quotas };
  } catch (error) {
    return { message: `ZCode CN: ${error.message}` };
  }
}
