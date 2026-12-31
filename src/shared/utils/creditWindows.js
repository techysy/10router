/**
 * Credit windows for the quota timeline's "积分" view.
 *
 * The same local caches the quota page/timeline already paint from are the
 * source here — the home page never calls an upstream just to draw a count.
 * A "credit" is a points-based balance (积分 / credits / isCreditBalance),
 * never a CNY/USD cash wallet. Only one-shot packs with a future expiry inside
 * the next seven days are "expiring"; recurring daily/monthly windows and
 * perpetual balances are excluded even when they carry a resetAt.
 */
import { isAggregateQuotaRow, isRecurringQuotaRow, isResettingRow, percentOf } from "./quotaRows.js";

export const CREDIT_WINDOW_DAYS = 7;
export const QUOTA_CACHE_DATA = "quotaCacheData";
export const QUOTA_WINDOWS_CACHE = "quotaWindowsCache";

const CURRENCY_RE = /\(\s*(?:CNY|USD|RMB|EUR|GBP|JPY|HKD|\$|€|£|¥)\s*\)|\b(?:CNY|USD|RMB|EUR|GBP|JPY|HKD)\b|\b(?:cash|currency|fiat)\b|现金|代金券/i;
// "Balance （积分）" (AutoClaw), "Total Points", "永久积分", "积分余额"…
const CREDIT_RE = /积分|points?|credits?|算力币|灵点|智点/i;
const CURRENCY_NAME_RE = /balance\s*\(|余额\s*\(/i;
const GRANT_RE = /每日|daily|weekly|monthly|每周|每月|周|月|滚动|rolling|5h|window|签到|check-?in|gift/i;
// Detail rows often carry only an expiry date ("12-08 到期 · 2 包") because the
// provider's headline row has already established the points unit. They belong
// to the credit bucket when their parent is a isCreditBalance summary row.
const EXPIRY_LANE_RE = /^\s*\d{1,2}-\d{1,2}\s*到期|更远到期/i;
// CodeBuddy's one-shot packs are plain "Bonus Pack N" rows with a hard expiry,
// not the legacy `detailOnly` bucket lanes. Recognise them by name so their
// expiry shows up in the credit timeline (they are already credit rows by
// virtue of the connection's Total Points headline).
const BONUS_PACK_RE = /^bonus pack\s*\d+$/i;
const isBonusPackName = (name) => BONUS_PACK_RE.test(String(name || "").trim());

function rowName(row) {
  return String(row?.name || "");
}

/** True only for a points-type balance row — cash wallets never enter the total. */
export function isCashRow(row) {
  if (!row || typeof row !== "object") return false;
  if (row.currency || row.unitType === "currency") return true;
  const name = rowName(row);
  return CURRENCY_RE.test(name) || (CURRENCY_NAME_RE.test(name) && !CREDIT_RE.test(name));
}

export function isCreditRow(row, { hasCreditParent = false } = {}) {
  if (!row || typeof row !== "object") return false;
  if (isCashRow(row)) return false;
  if (row.isCreditBalance === true || CREDIT_RE.test(rowName(row))) return true;
  // CodeBuddy bonus packs are named "Bonus Pack N" with no unit word; their
  // connection carries a "Total Points" aggregate row. Treat them as points
  // lanes under that parent, never as cash or generic quota windows.
  if (hasCreditParent && isBonusPackName(rowName(row))) return true;
  // "12-08 到期 · 2 包" has no unit word, but it is the detail lane of the
  // connection's points headline — the only rows using this date-lane shape.
  return hasCreditParent && EXPIRY_LANE_RE.test(rowName(row));
}

/** A one-shot credit pack that expires within seven days (never a reset window). */
export function isExpiringCreditRow(row, now = Date.now(), { hasCreditParent = false } = {}) {
  if (!isCreditRow(row, { hasCreditParent })) return false;
  // Loomy 2.0 daily points are claimed for the day and expire at 23:59:59
  // +08:00 — a real one-day grant, not an auto-refilling monthly pool. The
  // usage parser stamps `creditGrantExpiresToday` so the credit view can show
  // it as a single-day lane while the quota card keeps its recurring rendering.
  const expiresTodayGrant = row?.creditGrantExpiresToday === true;
  if (!expiresTodayGrant && (isResettingRow(row) || isRecurringQuotaRow(row) || row.recurring === true)) return false;
  // Recurring grants (每日/每周/每月, check-in gifts) refil on a schedule —
  // they are not one-shot packs even when a parser marks them detailOnly.
  if (!expiresTodayGrant && !EXPIRY_LANE_RE.test(rowName(row)) && GRANT_RE.test(rowName(row)) && row.isCreditBalance !== true) return false;
  // CodeBuddy's one-shot "Bonus Pack N" rows are NOT emitted detailOnly — they
  // are ordinary quota rows with a hard expiry (recurring:false). Requiring
  // detailOnly hid every CodeBuddy pack from the credit timeline while its
  // "Total Points" headline still showed a big balance elsewhere. A dated,
  // non-recurring points row is a one-shot pack regardless of that flag.
  // The "12-08 到期 · N 包" bucket lanes still work as before.
  if (!expiresTodayGrant && row.detailOnly !== true && !EXPIRY_LANE_RE.test(rowName(row)) && !isBonusPackName(rowName(row))) return false;
  if (!expiresTodayGrant && row.giftPack === true && !EXPIRY_LANE_RE.test(rowName(row)) && !isBonusPackName(rowName(row))) return false;
  const t = new Date(row.resetAt || row.expiresAt).getTime();
  if (!Number.isFinite(t) || t <= now) return false;
  return t - now <= CREDIT_WINDOW_DAYS * 24 * 60 * 60 * 1000;
}

/** Any points balance row that establishes an account's credit total. */
export function isCreditBalanceRow(row, { hasCreditParent = false } = {}) {
  if (!isCreditRow(row, { hasCreditParent })) return false;
  if (row.detailOnly === true && !isExpiringCreditRow(row, Date.now(), { hasCreditParent })) return false;
  return creditValue(row) >= 0;
}

function measuredCreditValue(row) {
  if (Number.isFinite(row?.remainingNum)) return Math.max(0, Number(row.remainingNum));
  if (Number.isFinite(row?.remaining)) return Math.max(0, Number(row.remaining));
  const rawTotal = row?.totalNum ?? row?.total;
  if (rawTotal == null || rawTotal === "") return null;
  const total = Number(rawTotal);
  const used = Number(row?.used ?? 0);
  return Number.isFinite(total) && Number.isFinite(used) ? Math.max(0, total - used) : null;
}

export function creditValue(row) {
  return measuredCreditValue(row) ?? 0;
}

function addRow(bucket, provider, remaining) {
  bucket.total += remaining;
  bucket.byProvider.set(provider, (bucket.byProvider.get(provider) || 0) + remaining);
}

/**
 * Aggregate cached quota/timeline rows into the credit headline + expiry lanes.
 * `quotaCacheData` is keyed by connection id and carries the quota rows;
 * `quotaWindowsCache.connections` is the timeline's own snapshot of the same
 * accounts (which is why both are merged by connection id).
 *
 * `connectionIds` narrows the summary to the accounts currently on screen so
 * the headline and the chart never disagree about scope; omit it for a global
 * total (e.g. the gateway status card).
 */
export function summarizeCreditWindows({ quotaCache = {}, connections = [], now = Date.now(), connectionIds = null } = {}) {
  const balance = { total: 0, byProvider: new Map() };
  // Only create an entry for a measured balance. Missing and zero are distinct.
  const byConnection = new Map();
  const expiring = { total: 0, byProvider: new Map(), rows: [] };
  const seen = new Set();
  const scope = connectionIds === null ? null : new Set(connectionIds);
  const inScope = (id) => !scope || scope.has(id);
  const seenKey = (connectionId, name, resetAt, value) => `${connectionId}|${name}|${resetAt || ""}|${value}`;

  const visit = (row, provider, connectionId, hasCreditParent, hasCreditSummary) => {
    if (!isCreditRow(row, { hasCreditParent })) return;
    if (row.unlimited || row.percentScale || row.amountUnavailable) return;
    if (row.creditGrantExpiresToday !== true && !EXPIRY_LANE_RE.test(rowName(row)) && GRANT_RE.test(rowName(row)) && !row.isCreditBalance) return;
    if (row.detailOnly === true && !isExpiringCreditRow(row, now, { hasCreditParent })) return;
    // Aggregate rows ("Total Points") are derived sums: counting them together
    // with their packs double-counts the balance. They still identify the
    // connection as points-based, so only their own contribution is skipped.
    if (isAggregateQuotaRow(row)) return;
    const remaining = measuredCreditValue(row);
    if (remaining === null) return;
    const key = seenKey(connectionId, rowName(row), row.resetAt || row.expiresAt, remaining);
    if (seen.has(key)) return;
    seen.add(key);
    // When a non-aggregate credit summary row (summarizesDetail: true, e.g.
    // lingxi「智点余额」/ xiaohuanxiong「可用积分」/ dumate「积分余额」) is
    // present, it already includes every detailOnly pack (inside and outside
    // the 7-day window). Count the summary once into balance and keep
    // detailOnly rows exclusively for the 7-day expiring lanes.
    if (!(hasCreditSummary && row.detailOnly === true)) {
      byConnection.set(connectionId, (byConnection.get(connectionId) ?? 0) + remaining);
      addRow(balance, provider, remaining);
    }
    if (isExpiringCreditRow(row, now, { hasCreditParent })) {
      addRow(expiring, provider, remaining);
      expiring.rows.push({
        connectionId,
        provider,
        name: rowName(row),
        resetAt: row.resetAt || row.expiresAt,
        remaining,
        pct: percentOf(row),
      });
    }
  };

  const visitRows = (rows, provider, connectionId) => {
    // "Total Points" (CodeBuddy) is a recognised credit row but has neither
    // isCreditBalance nor a provider-specific flag. Its presence marks this
    // connection as points-based so its ordinary "Bonus Pack N" rows pass the
    // credit classifier and can carry expiry lanes.
    const hasCreditParent = (rows || []).some((r) =>
      r && (r.isCreditBalance === true && r.summarizesDetail !== false || isAggregateQuotaRow(r) && isCreditRow(r)),
    );
    const hasCreditSummary = (rows || []).some((r) =>
      r &&
      r.detailOnly !== true &&
      r.summarizesDetail === true &&
      !isAggregateQuotaRow(r) &&
      !r.unlimited &&
      !r.percentScale &&
      !r.amountUnavailable &&
      isCreditRow(r, { hasCreditParent }) &&
      measuredCreditValue(r) !== null,
    );
    for (const row of rows || []) visit(row, provider, connectionId, hasCreditParent, hasCreditSummary);
  };
  // A refresh can change the value of the same pack. The two dated snapshots
  // then have different deduplication keys, but only the newer balance is live.
  const checkedAt = new Map((connections || []).map((c) => [c?.id || c?.connectionId, Date.parse(c?.checkedAt)]));
  for (const [connectionId, entry] of Object.entries(quotaCache || {})) {
    if (!inScope(connectionId) || !Array.isArray(entry?.quotas)) continue;
    if (checkedAt.get(connectionId) > Date.parse(entry.cachedAt)) continue;
    visitRows(entry.quotas, entry.provider || "", connectionId);
  }
  for (const conn of connections || []) {
    const connectionId = conn?.id || conn?.connectionId || "";
    if (!inScope(connectionId) || conn?.error) continue;
    if (Date.parse(quotaCache?.[connectionId]?.cachedAt) >= Date.parse(conn?.checkedAt)) continue;
    visitRows(Array.isArray(conn?.quotas) ? conn.quotas : [], conn.provider || "", connectionId);
  }

  expiring.rows.sort((a, b) => new Date(a.resetAt) - new Date(b.resetAt) || b.remaining - a.remaining);
  return {
    total: balance.total,
    expiringTotal: expiring.total,
    expiringCount: expiring.rows.length,
    providers: balance.byProvider.size,
    byProvider: Object.fromEntries(balance.byProvider),
    byConnection: Object.fromEntries(byConnection),
    rows: expiring.rows,
  };
}

/** Read both browser caches; returns null when neither has ever been populated. */
export function readCreditWindowsCache(storage) {
  if (!storage) return null;
  let quotaCache = null;
  let timeline = null;
  try {
    quotaCache = JSON.parse(storage.getItem(QUOTA_CACHE_DATA) || "null");
  } catch { /* ignore corrupt cache */ }
  try {
    timeline = JSON.parse(storage.getItem(QUOTA_WINDOWS_CACHE) || "null");
  } catch { /* ignore corrupt cache */ }
  if (!quotaCache && !timeline) return null;
  return {
    quotaCache: quotaCache && typeof quotaCache === "object" ? quotaCache : {},
    connections: Array.isArray(timeline?.connections) ? timeline.connections : [],
  };
}

/**
 * Backfill the shared timeline cache with credit expiry lanes so the bar's
 * nearest-reset chip and the timeline's "积分" view agree. Existing rows are
 * left alone; this is pure data and callers decide when to persist it.
 */
export function withCreditLanes(connections = [], summary = null) {
  if (!summary || !Array.isArray(connections)) return connections;
  const lanes = new Map();
  for (const row of summary.rows || []) {
    if (!lanes.has(row.connectionId)) lanes.set(row.connectionId, []);
    lanes.get(row.connectionId).push(row);
  }
  return connections.map((conn) => {
    const rows = lanes.get(conn?.id || conn?.connectionId);
    if (!rows?.length) return conn;
    const quotas = Array.isArray(conn.quotas) ? [...conn.quotas] : [];
    const known = new Set(quotas.map((q) => `${q.name}|${q.resetAt || q.expiresAt || ""}`));
    for (const row of rows) {
      const key = `${row.name}|${row.resetAt || ""}`;
      if (known.has(key)) continue;
      known.add(key);
      quotas.push({
        name: row.name,
        provider: row.provider,
        recurring: false,
        detailOnly: true,
        credit: true,
        resetAt: row.resetAt,
        total: row.remaining,
        used: 0,
        remaining: row.remaining,
      });
    }
    return { ...conn, quotas };
  });
}
