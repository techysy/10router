/**
 * Meoo （秒悟） usage — GET {control plane}/open/v1/cli-compat/account/points
 * Auth: Bearer <OAuth access token | pasted control key (meoo_ak_…)>
 *
 * The points ledger lives on the control plane (meoo.com), not on the
 * model gateway — the project service AK that chat calls carry cannot
 * read it. The credential is therefore the connection's OAuth access
 * token when present, else the stored control key
 * (providerSpecificData.meooControlKey); fetchMeooPoints (meooAk.js)
 * handles the envelope + dual-namespace fallback.
 */

import { fetchMeooPoints, getMeooControlKey } from "../meooAk.js";

/** 卡片明细行上限（余额行之外），超出并进「更远到期」（Lingxi/Trae 同款）。 */
export const MAX_BUCKETS = 19;

/** 到期日键 {YYYY-MM-DD}；无到期日 ""（排最后，无 countdown）。 */
function dayKeyOf(expiresDate) {
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(expiresDate || ""));
  return m ? m[1] : "";
}

const round2 = (n) => Math.round(n * 100) / 100;

/**
 * activeGrants → 逐批次列表（未分桶）。每个 grantDetails[] 条目就是一笔真实
 * 发放的积分，带着自己的 expiresDate —— 到期口径的最小单位是**批次**，不是来源。
 *
 * 批次的原始额度上游只在来源级给出（totalInitialAmount）：来源只有这一笔批次时
 * 可以精确回推 used；多批次来源无法知道消耗发生在哪一笔（FIFO 下是已烧完的那
 * 几笔），幸存批次按剩余额记账（used:0）——宁可少说，也不把别的批次的消耗摊
 * 到这一笔头上。
 */
export function normalizeMeooBatches(grants = []) {
  const out = [];
  for (const g of Array.isArray(grants) ? grants : []) {
    const name = String(g?.sourceName || g?.sourceType || "积分");
    const batches = Array.isArray(g?.batches) ? g.batches : [];
    const totalInitial = Math.max(0, Number(g?.totalInitial) || 0);
    // 只留有余额的批次：烧完的批次剩下的日期是记录不是期限
    // （146a065a0 口径，autoclaw/lingxi 同款）。
    const live = batches.filter((b) => Number(b?.remaining) > 0);
    const soleBatch = batches.length === 1 && live.length === 1;
    for (const b of live) {
      const remaining = Math.max(0, Number(b.remaining) || 0);
      const total = soleBatch && totalInitial > remaining ? totalInitial : remaining;
      out.push({
        name,
        total: round2(total),
        used: round2(Math.max(0, total - remaining)),
        remaining: round2(remaining),
        expiresDate: b.expiresDate || null,
        packs: 1,
      });
    }
  }
  return out;
}

/**
 * 按「来源名 + 到期日」聚桶（Trae CN/Lingxi/MiniMax 账本到期桶先例）：
 * 同名同日并格，先到期先显示（FIFO 消耗语义），无到期日排最后。超过
 * MAX_BUCKETS 的远期桶并入「更远到期 · N 包」一格。
 *
 * 旧形态按来源折叠、resetAt 取该来源最早批次，而 total 是该来源全部批次之和
 * —— 每日领取那 2,000 的到期日被贴到了整包 12,000 的余额上（2026-12-07 用户
 * 截图：「明明是每日领取的 2000，却说是所有的都要过期」）。分桶后每行的
 * 倒计时只对自己那一格余额成立。
 */
export function bucketMeooBatches(batches = [], maxBuckets = MAX_BUCKETS) {
  const buckets = new Map();
  for (const p of batches) {
    const day = dayKeyOf(p.expiresDate);
    const key = `${p.name}|${day}`;
    if (!buckets.has(key)) {
      buckets.set(key, { name: p.name, day, expireAt: p.expiresDate, total: 0, used: 0, remaining: 0, packs: 0 });
    }
    const b = buckets.get(key);
    b.total += p.total;
    b.used += p.used;
    b.remaining += p.remaining;
    b.packs += 1;
    // 同日并格取最早时刻：那才是这一格真正的死线。
    if (p.expiresDate && (!b.expireAt || String(p.expiresDate) < String(b.expireAt))) b.expireAt = p.expiresDate;
  }
  const sorted = [...buckets.values()].sort((a, b) => {
    if (!a.day) return 1;
    if (!b.day) return -1;
    if (a.day !== b.day) return a.day < b.day ? -1 : 1;
    return String(a.name).localeCompare(String(b.name));
  });

  const rows = sorted.slice(0, maxBuckets);
  const overflow = sorted.slice(maxBuckets);
  if (overflow.length) {
    const tail = { name: "__overflow__", day: "", expireAt: null, total: 0, used: 0, remaining: 0, packs: 0 };
    for (const b of overflow) {
      tail.total += b.total;
      tail.used += b.used;
      tail.remaining += b.remaining;
      tail.packs += b.packs;
      if (b.expireAt && (!tail.expireAt || String(b.expireAt) > String(tail.expireAt))) tail.expireAt = b.expireAt;
    }
    rows.push(tail);
  }
  return rows;
}

/** 桶 → detailOnly 明细行。recurring:false = 一次性到期包（非滚动窗口）。 */
function bucketRow(b) {
  const short = b.day ? b.day.slice(5) : "";
  const name =
    b.name === "__overflow__"
      ? `更远到期 · ${b.packs} 包`
      : `${b.name}${short ? ` · ${short}` : ""}${b.packs > 1 ? ` · ${b.packs} 包` : ""}`;
  return {
    name,
    used: round2(b.used),
    total: round2(b.total),
    resetAt: b.expireAt || null,
    detailOnly: true,
    recurring: false,
  };
}

/**
 * @param {string|null|undefined} accessToken - OAuth access token, if any
 * @param {object|null|undefined} providerSpecificData - carries meooControlKey
 * @param {object|null} proxyOptions
 */
export async function getMeooUsage(accessToken = null, providerSpecificData = null, proxyOptions = null) {
  const credential =
    (typeof accessToken === "string" && accessToken.trim()) ||
    getMeooControlKey({ providerSpecificData: providerSpecificData || {} });

  if (!credential) {
    return {
      message:
        "Meoo 积分余额在控制面（meoo.com）上，需要 OAuth 登录或粘贴的控制面 Key（meoo_ak_…）才能读取；当前连接没有可用的控制面凭证，请重新登录 Meoo 或改用粘贴 Key 方式连接。",
    };
  }

  try {
    const account = await fetchMeooPoints(credential, { proxyOptions });
    if (!account || typeof account.availableBalance !== "number") {
      return { plan: "Meoo", message: "Meoo 未返回积分账户数据。" };
    }

    const total = Math.max(0, account.availableBalance);
    // Credit pot, same posture as DeepSeek: show full remaining against
    // the current balance; never set absolute `remaining` — QuotaTable
    // treats it as a 0–100 percentage. The row name starts with "Balance"
    // so balanceExtractor claims it as the connection's quotaBalance.
    //
    // activeGrants carry what the aggregates lack — the per-batch expiry
    // (2026-11-14 probe: SUBSCRIPTION / DAILY_LOGIN / INVITE_REWARD, each
    // grantDetails[] with its own expiresDate). 按「来源名 + 到期日」聚桶后
    // 每桶一行 detailOnly → 逐包明细，行上的倒计时只对该桶余额成立。
    //
    // 头部 `expiringBatch` 取**首个桶**（最早到期那一格），与明细第一行同源
    // 同值 —— 此前它取「最早那一批」而明细行按来源折叠取整包总额，于是
    // 「2,000 · 23h57m后过期」的日期被读成 12,000 整包的死线
    // （2026-12-07 用户截图）。Balance.resetAt 保持 null：它喂下游到期调度，
    // 而余额本身永不过期 —— 只有批次会。
    const buckets = bucketMeooBatches(normalizeMeooBatches(account.activeGrants));
    const grantRows = {};
    for (const b of buckets) {
      const row = bucketRow(b);
      grantRows[row.name] = {
        used: row.used,
        total: row.total,
        resetAt: row.resetAt,
        detailOnly: true,
        recurring: false,
      };
    }
    const first = buckets[0];
    const expiringBatch = first?.expireAt
      ? { remaining: round2(first.remaining), resetAt: first.expireAt }
      : null;
    return {
      plan: "Meoo",
      quotas: {
        "Balance （积分）": {
          used: 0,
          total,
          remainingPercentage: total > 0 ? 100 : 0,
          resetAt: null,
          unlimited: total > 0,
          // 聚合行：grant 批次合计就是它 —— 明细里再印一遍只会渲染出
          // ∞（unlimited 行形态）或重复的 12,000。与 dumate 积分余额行同款。
          summarizesDetail: true,
          ...(expiringBatch ? { expiringBatch } : {}),
        },
        ...grantRows,
      },
    };
  } catch (error) {
    // MeooApiError carries Meoo's own status/message (incl. the
    // success:false business envelope) — surface that summary verbatim.
    return { plan: "Meoo", message: `Meoo 积分查询失败：${error.message}` };
  }
}
