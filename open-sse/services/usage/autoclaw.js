/**
 * AutoClaw（智谱澳龙）credits — GET {account host}/agent-assetmgr/api/v2/wallets?biz_app_id=autoclaw
 * Auth: Bearer <account access token> + the signed managed-layer headers.
 *
 * Pure points model (no total / no reset window): the headline row is the
 * wallet total in the Meoo / DeepSeek credit-pot shape (full remaining
 * against the balance, `unlimited` while > 0, row name starting with
 * "Balance" so balanceExtractor claims it); each non-zero category wallet
 * (reward / daily / subscription / fuel_pack …) rides as a detailOnly row.
 * A daily sign-in STATUS row (checkinToday, dumate shape) is added when the
 * sign-in state is readable — the official check-in card first (asset-operation
 * v2, the only path left since 2026-12-22), the legacy task list as fallback.
 *
 * Expiry buckets (2026-11-29, the "20,486 all green but 10,000 dies tonight"
 * report): the v2 wallets answer flattens every pool into per-CATEGORY numbers
 * with no expiry, so the card cannot show which slice dies when. The per-
 * INSTANCE ledger the desktop client reads (points/expiring-instances) lists
 * each intake pool separately (weekly campaign / daily check-in / new-user
 * grants) with balance + expires_at — grouped per expiry day into detailOnly
 * bucket rows (lingxi's bucketByExpiry shape; the pools grow one per day and
 * per-pool rows would sprawl). Buckets ride under the headline via
 * `summarizesDetail`, and the headline carries `expiringBatch` so the card
 * header prints "9,396 · 11-29 到期" (meoo/lingxi channel). Buckets are never
 * isCreditBalance — that flag means "perpetual balance", and marking a
 * hard-expiry bucket with it silences the earliest-expiry badge forever.
 *
 * Sign-in status: the official check-in card (asset-operation v2) is the
 * authoritative source since 2026-12-22 — its claim_status answers "已领今日"
 * outright; the legacy task row's `status` can lag the ledger (2026-11-29
 * observed: ledger had paid +200/+300 at 01:06 while the row still read
 * incomplete) and the task endpoints now 404 on every domain. The card badge
 * is driven by checkinToday on the status row; a fresh CREDIT ledger entry
 * (description 每日签到, occurred today) proves the day is closed just as
 * well, so it also sets checkinToday — never the reverse (the ledger shows
 * history, not the current moment; no entry ≠ not signed in).
 *
 * "Unreadable" is never reported as zero — a failed read returns a message.
 */

import {
  autoclawRegionFor,
  autoclawLedgerSignedInToday,
  autoclawCardReward,
  autoclawCardSignedInToday,
  fetchAutoclawWallets,
  fetchAutoclawExpiringInstances,
  fetchAutoclawLedgers,
  fetchAutoclawTasks,
  fetchAutoclawCheckinCard,
} from "../../shared/autoclaw/client.js";
import { AUTOCLAW_DAILY_SIGNIN_TASK } from "../../shared/autoclaw/constants.js";


const WALLET_LABELS = {
  reward: "奖励积分",
  daily: "每日积分",
  subscription: "订阅积分",
  fuel_pack: "加油包积分",
  other: "其他积分",
};

/** Detail rows cap (beyond the headline): farthest buckets fold into one overflow row. */
export const MAX_BUCKETS = 19;

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** "2026-11-29T23:59:59+08:00" / 1795967999 → "2026-11-29" (the bucket key). */
export function expiryDayOf(value) {
  if (value == null) return "";
  if (typeof value === "number" || /^\d+$/.test(String(value))) {
    const ms = Number(value);
    if (!Number.isFinite(ms) || ms <= 0) return "";
    return new Date(ms * (ms < 1e12 ? 1000 : 1)).toISOString().slice(0, 10);
  }
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(value));
  return m ? m[1] : "";
}

/**
 * Epoch seconds/ms or ISO → ISO string. Upstream books epoch seconds, but
 * every downstream timing surface (quotaCountdownFromRaw, the persisted
 * expiry column) parses with `new Date(raw)` — a raw seconds value reads as
 * 1970 ms and the deadline is silently dropped. The bucket emits ISO, the one
 * shape every consumer understands (lingxi 同款).
 */
export function expireAtIso(value) {
  if (value == null || value === "") return null;
  if (typeof value === "number" || /^\d+$/.test(String(value))) {
    const ms = Number(value);
    if (!Number.isFinite(ms) || ms <= 0) return null;
    return new Date(ms * (ms < 1e12 ? 1000 : 1)).toISOString();
  }
  const t = new Date(String(value)).getTime();
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

/**
 * Instances → expiry-day buckets (lingxi bucketByExpiry shape). Input
 * instance = { balance, expires_at, wallet_id }; output sorted by day ascending
 * (undated last), beyond maxBuckets the far tail folds into an "__overflow__"
 * bucket. Expired / zero instances are dropped — a burned pool is a record.
 */
export function bucketByExpiry(instances, maxBuckets = MAX_BUCKETS, now = Date.now()) {
  const buckets = new Map();
  for (const inst of Array.isArray(instances) ? instances : []) {
    const balance = num(inst?.balance);
    if (!(balance > 0)) continue;
    const day = expiryDayOf(inst?.expires_at);
    if (!day) continue;
    // 23:59:59 (+08:00 upstream convention) of the bucket day: dead once past.
    const t = new Date(`${day}T23:59:59+08:00`).getTime();
    if (Number.isFinite(t) && t <= now) continue; // already dead
    const iso = expireAtIso(inst.expires_at);
    if (!iso) continue;
    if (!buckets.has(day)) buckets.set(day, { day, expireAt: iso, expireT: t, balance: 0, packs: 0 });
    const b = buckets.get(day);
    b.balance += balance;
    b.packs += 1;
    // keep the EARLIEST deadline of the day (the real deadline of the group)
    if (t < b.expireT) {
      b.expireT = t;
      b.expireAt = iso;
    }
  }
  const sorted = [...buckets.values()].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
  const rows = sorted.slice(0, maxBuckets);
  const overflow = sorted.slice(maxBuckets);
  if (overflow.length) {
    const tail = { day: "__overflow__", expireAt: overflow[0].expireAt, balance: 0, packs: 0 };
    for (const b of overflow) {
      tail.balance += b.balance;
      tail.packs += b.packs;
    }
    rows.push(tail);
  }
  return rows;
}

/** Bucket → quota row (detailOnly; QuotaPackBar renders X + expiry countdown). */
function bucketRow(b) {
  const name =
    b.day === "__overflow__"
      ? `更远到期 · ${b.packs} 包`
      : `${b.day.slice(5)} 到期${b.packs > 1 ? ` · ${b.packs} 包` : ""}`;
  return {
    name,
    used: 0,
    total: b.balance,
    remaining: b.balance,
    remainingPercentage: 100,
    resetAt: b.expireAt || undefined,
    displayRemaining: true,
    detailOnly: true,
    recurring: false,
  };
}

/**
 * Did the ledger already pay today's sign-in? Credit rows carry NO
 * machine reason (live-verified 2026-11-29: metadata.reason exists only on
 * debits — "model_usage"); the sign-in entry is the credit whose
 * description is exactly "每日签到" (the +300 streak bonus books separately
 * as "每日签到奖励" — a prefix match would double-fire on it). Booking day =
 * the +08:00 date on occurred_at (the upstream resets on Beijing midnight,
 * autoclawCheckin dayKey口径).
 *
 * 实现搬到了 shared/autoclaw/client.js（签到调度器也要用同一份口径），
 * 这里保留导出名给既有用法方与测试。
 * @param {Array<{mutation_type, description, occurred_at}>} entries
 */
export function ledgerSignedInToday(entries, nowMs = Date.now()) {
  return autoclawLedgerSignedInToday(entries, nowMs);
}

/**
 * @param {string} provider - "autoclaw" | "autoclaw-cn"
 * @param {{accessToken?: string, refreshToken?: string}} credentials
 * @param {object|null} proxyOptions
 * @param {{fetchImpl?: Function}} [opts]
 */
export async function getAutoclawUsage(provider, credentials = {}, proxyOptions = null, opts = {}) {
  const plan = provider === "autoclaw-cn" ? "AutoClaw CN" : "AutoClaw";
  const accessToken = credentials?.accessToken;
  if (typeof accessToken !== "string" || !accessToken.trim()) {
    return { plan, quotas: {}, message: "AutoClaw 积分需要有效的登录凭据，请重新登录该账号。" };
  }
  const region = autoclawRegionFor(provider, credentials);
  const net = { region, proxyOptions, fetchImpl: opts.fetchImpl || null };

  let wallets;
  try {
    wallets = await fetchAutoclawWallets(accessToken, net);
  } catch (error) {
    const expired = error?.signIn === "expired";
    return {
      plan,
      quotas: {},
      message: expired
        ? "AutoClaw 登录已失效，请重新登录该账号后查看积分。"
        : `AutoClaw 积分查询失败：${error?.message || "unknown"}`,
    };
  }

  const total = Math.max(0, num(wallets?.total_balance) ?? 0);
  // Row name "Balance （积分）": starts with "Balance" so balanceExtractor
  // claims it, and the FULL-WIDTH unit suffix is what the card's settled-
  // balance headline prints (the half-width "(积分)" a previous draft used is
  // invisible to quotaUnitOf's half-width regex — no unit printed at all).
  const quotas = {
    "Balance （积分）": {
      used: 0,
      total,
      remaining: total,
      remainingPercentage: total > 0 ? 100 : 0,
      resetAt: null,
      unlimited: total > 0,
      isCreditBalance: true,
      summarizesDetail: true,
    },
  };

  // Detail rows are ONE breakdown of the headline, never two: the per-day
  // expiry buckets and the per-category wallet rows slice the SAME money, and
  // listing both double-counted the balance in 逐包明细 (dumate 2026-11-14
  // lesson). Buckets win when readable — they carry the dates, which is the
  // whole news the user asked for ("10,000 dies tonight, invisible").
  // Categories stay as the fallback when the bucket read fails or is empty.
  const buckets = [];
  let bucketsReadable = false;
  try {
    const data = await fetchAutoclawExpiringInstances(accessToken, net);
    bucketsReadable = true;
    buckets.push(...bucketByExpiry(data?.instances, MAX_BUCKETS));
  } catch { /* ledger optional — wallets alone still draw the card */ }

  if (bucketsReadable && buckets.length) {
    for (const b of buckets) {
      const row = bucketRow(b);
      quotas[row.name] = row;
    }
    // Money outside the 366d look-ahead window (long-dated packs): one
    // undated residual row so the details still sum to the headline —
    // completeQuotaBreakdown rejects a partial breakdown anyway, but the
    // row makes the gap visible instead of silent.
    const covered = buckets.reduce((s, b) => s + b.balance, 0);
    const residual = Math.round((total - covered) * 1000) / 1000;
    if (residual > 1) {
      quotas["远期积分"] = {
        used: 0,
        total: residual,
        remaining: residual,
        remainingPercentage: 100,
        resetAt: null,
        displayRemaining: true,
        detailOnly: true,
        recurring: false,
      };
    }
  } else {
    for (const w of Array.isArray(wallets?.wallets) ? wallets.wallets : []) {
      const balance = num(w?.balance);
      if (!(balance > 0)) continue;
      const label = String(w.display_name || WALLET_LABELS[w.public_wallet_type] || w.public_wallet_type || "积分");
      quotas[label] = {
        used: 0,
        total: balance,
        remaining: balance,
        remainingPercentage: 100,
        resetAt: w.expire_at || w.expires_at || null,
        detailOnly: true,
        recurring: false,
      };
    }
  }

  const first = buckets[0];
  if (first && first.day !== "__overflow__") {
    // expiringBatch only — NOT the headline's own resetAt. The header
    // countdown and the meta line read `expiringBatch` / the bucket rows;
    // putting the earliest bucket date on the headline itself made the pool
    // bar tooltip claim the WHOLE balance dies tonight (2026-11-29 shape:
    // "19,792 … expires in 20h 45m" where only 9,292 does). A settled
    // balance has no deadline of its own.
    quotas["Balance （积分）"].expiringBatch = {
      remaining: first.balance,
      resetAt: first.expireAt,
    };
  }

  let signin = null;
  // 签到状态：官方 2026-12-22 起改成新版签到卡（asset-operation v2），旧
  // task-list / task-complete 在三个域名全 404 —— 先读新卡，读不到才回旧任务面。
  const card = await fetchAutoclawCheckinCard(accessToken, net);
  if (card) {
    const reward = autoclawCardReward(card);
    signin = { done: autoclawCardSignedInToday(card), reward: reward.points };
    // Status row, NOT an allowance: used/total 0/1 is what painted the
    // card's "每日签到 0/1" red bar (and a done day read 1/1 and was hidden
    // as depleted). dumate shape: zero-value row carrying checkinToday for
    // the card-header badge, detailOnly + summarizesDetail so it lands in
    // neither the pack pool nor the bucket breakdown.
    quotas["每日签到"] = {
      used: 0,
      total: 0,
      checkinToday: signin.done,
      ...(reward.streak ? { streakDays: reward.streak } : {}),
      isCreditBalance: false,
      detailOnly: true,
      summarizesDetail: true,
    };
  } else {
    try {
      const tasks = await fetchAutoclawTasks(accessToken, net);
      const t = tasks.find((x) => x?.task_id === AUTOCLAW_DAILY_SIGNIN_TASK);
      if (t) {
        const done = String(t.status || "") === "completed";
        const reward = num(t.reward_points) || 0;
        signin = { done, reward };
        const streak = /^已签到\s*(\d+)/.exec(String(t.status_description || ""));
        quotas["每日签到"] = {
          used: 0,
          total: 0,
          checkinToday: done,
          ...(streak ? { streakDays: Number(streak[1]) } : {}),
          isCreditBalance: false,
          detailOnly: true,
          summarizesDetail: true,
        };
      }
    } catch { /* task list is optional decoration */ }
  }
  if (signin && signin.done !== true) {
    // The status row lags its own ledger (2026-11-29: +200/+300 booked at 01:06
    // while the row still read incomplete). A fresh credit entry is proof the
    // day closed; the reverse never holds (history ≠ now), so this only ever
    // flips false → true.
    try {
      const ledgers = await fetchAutoclawLedgers(accessToken, net);
      if (ledgerSignedInToday(ledgers?.entries)) {
        signin.done = true;
        quotas["每日签到"].checkinToday = true;
      }
    } catch { /* ledger check is best-effort */ }
  }

  return {
    plan,
    quotas,
    ...(signin ? { autoclaw: { dailySignin: signin } } : {}),
  };
}

export const __test__ = { bucketRow, ledgerSignedInToday, WALLET_LABELS };
