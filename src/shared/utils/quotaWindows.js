/**
 * Quota windows on a time axis — pure, DOM-free (the endpoint page's
 * "配额窗口" timeline, QuotaWindowTimeline.js).
 *
 * A cycle row (resets, has a resetAt) is one window of a known length ending at
 * resetAt: 5h / daily / weekly / monthly, read from the row's name like every
 * other quota surface does. The current window is [resetAt − length, resetAt];
 * the ones after it repeat every length. One-shot packs have no length — they
 * are not windows and stay off the axis.
 */
import { isResettingRow, percentOf, splitFamilyWindow } from "./quotaRows.js";
import { creditValue, isCreditBalanceRow, isExpiringCreditRow } from "./creditWindows.js";
import { isAggregateQuotaRow } from "./quotaRows.js";

export const HOUR_MS = 60 * 60 * 1000;
export const DAY_MS = 24 * HOUR_MS;

const PERIODS = [
  { re: /5h|five[\s_-]?hour|session|rolling|滚动|5\s*小时/i, ms: 5 * HOUR_MS, key: "5h" },
  { re: /daily|\bday\b|24h|每日|每天/i, ms: DAY_MS, key: "day" },
  { re: /week|7d|周/i, ms: 7 * DAY_MS, key: "week" },
  { re: /month|月/i, ms: null, key: "month" }, // calendar month, see windowStart
];

/** "5h" | "day" | "week" | "month" | "credit" | null for a row off the axis. */
export function windowKind(row, { credit = false, now = Date.now(), hasCreditParent = false } = {}) {
  // A monthly GRANT (CodeBuddy `giftPack`) is a pack that expires, not a plan
  // window; per-pack breakdown rows are never on the axis either — except in
  // the "积分" view, where the only lanes ARE those one-shot expiry packs.
  if (credit) return (isExpiringCreditRow(row, now, { hasCreditParent }) || row?.credit === true) ? "credit" : null;
  if (row?.giftPack === true || row?.detailOnly === true) return null;
  if (!isResettingRow(row) || !row?.resetAt) return null;
  const name = String(row?.name || "");
  // "Gemini Models · 5h Window" — judge the window half, not the family.
  const judged = splitFamilyWindow(name)?.window || name;
  for (const p of PERIODS) if (p.re.test(judged)) return p.key;
  return null;
}

/**
 * Shift a timestamp by whole calendar months, clamping the day-of-month:
 * Mar 31 − 1 month is Feb 28/29, never the JS overflow Mar 3 — that would
 * produce a window starting after it ends and draw a misplaced bar.
 */
function addMonths(t, delta) {
  const d = new Date(t);
  const day = d.getDate();
  d.setDate(1);
  d.setMonth(d.getMonth() + delta);
  const daysInTarget = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
  d.setDate(Math.min(day, daysInTarget));
  return d.getTime();
}

/** Start of the window that ends at `end` (a calendar month back for monthly). */
export function windowStart(kind, end) {
  const t = new Date(end).getTime();
  if (kind === "credit") return t - 7 * DAY_MS;
  if (kind === "month") return addMonths(t, -1);
  const p = PERIODS.find((x) => x.key === kind);
  return p?.ms ? t - p.ms : NaN;
}

/** End of the window after the one ending at `end`. */
export function nextWindowEnd(kind, end) {
  const t = new Date(end).getTime();
  if (kind === "month") return addMonths(t, 1);
  const p = PERIODS.find((x) => x.key === kind);
  return p?.ms ? t + p.ms : NaN;
}

/** Views: which window kinds each one draws, and how wide / how far a step goes. */
export const VIEWS = {
  week: { kinds: ["day", "week", "month"], spanMs: 14 * DAY_MS, stepMs: 7 * DAY_MS, tickMs: DAY_MS },
  hours: { kinds: ["5h"], spanMs: DAY_MS, stepMs: DAY_MS, tickMs: HOUR_MS },
  credit: { kinds: ["credit"], spanMs: 7 * DAY_MS, stepMs: DAY_MS, tickMs: DAY_MS },
};

/** Monday 00:00 (local) of the week containing `t`. */
export function startOfWeek(t) {
  const d = new Date(t);
  d.setHours(0, 0, 0, 0);
  const dow = (d.getDay() + 6) % 7; // Mon = 0
  d.setDate(d.getDate() - dow);
  return d.getTime();
}

export function startOfHour(t) {
  const d = new Date(t);
  d.setMinutes(0, 0, 0);
  return d.getTime();
}

/**
 * [start, end) of a view, `offset` steps away from the one containing `now`.
 * The hours view is the 24h AROUND now ([now−12h, now+12h), floored to the
 * hour) — a calendar day buries "now" at the right edge by evening, which is
 * exactly when the 5h window matters.
 */
export function viewRange(view, now, offset = 0) {
  const v = VIEWS[view] || VIEWS.week;
  const base = view === "hours"
    ? startOfHour(now - 12 * HOUR_MS)
    : view === "credit"
      ? new Date(new Date(now).setHours(0, 0, 0, 0)).getTime() - 2 * DAY_MS
      : startOfWeek(now);
  const start = base + offset * v.stepMs;
  return { start, end: start + v.spanMs };
}

/**
 * The windows of one row that overlap [rangeStart, rangeEnd): the current one
 * (with its remaining share) and the repeats after it. A window is never
 * inferred BEFORE the current one — we do not know what past windows held.
 */
export function rowWindows(row, kind, rangeStart, rangeEnd, maxRepeats = 60) {
  const out = [];
  let end = new Date(row?.resetAt).getTime();
  let start = windowStart(kind, end);
  if (!Number.isFinite(end) || !Number.isFinite(start)) return out;
  for (let i = 0; i <= maxRepeats && start < rangeEnd; i += 1) {
    if (end > rangeStart) out.push({ start, end, current: i === 0 });
    const next = nextWindowEnd(kind, end);
    if (!Number.isFinite(next)) break;
    start = end; // the next window begins where this one resets
    end = next;
  }
  return out;
}

/**
 * Timeline rows for the given quota overview (/api/usage/quotas connections).
 * Each connection with at least one window of the view's kinds becomes a row
 * with one lane per window row; every window row (any kind) is also listed as
 * a chip so the 5h numbers stay visible in the week view and vice versa.
 */
export function buildTimelineRows(connections = [], { view = "week", rangeStart, rangeEnd, now = Date.now(), creditOnlyExpiring = false } = {}) {
  const kinds = (VIEWS[view] || VIEWS.week).kinds;
  const credit = view === "credit";
  const rows = [];
  for (const conn of connections || []) {
    const quotas = Array.isArray(conn?.quotas) ? conn.quotas : [];
    const hasCreditParent = credit && quotas.some((q) =>
      q && (q.isCreditBalance === true && q.summarizesDetail !== false ||
        isAggregateQuotaRow(q) && (q.isCreditBalance === true || /points?|credits?|积分/i.test(q.name || ""))),
    );
    // Burnt packs (0 balance) are records, not deadlines — showing them as
    // grey bars crowds out the account's real credit balance (CodeBuddy CN's
    // screenshot showed seven 0-credit lanes instead of Total Points).
    const windowRows = quotas
      .map((q) => ({ q, kind: windowKind(q, { credit, now, hasCreditParent }) }))
      .filter((x) => x.kind && (!credit || creditValue(x.q) > 0));
    // A points account whose packs all expire later must still appear in the
    // credit view — otherwise CodeBuddy CN looks like it has no credits at all
    // even though its "Total Points" balance is on the card. When no positive
    // one-shot pack exists, show the account's real total (the aggregate row)
    // as the chip instead of a wall of burnt 0-credit packs.
    const balanceChips = credit && windowRows.length === 0
      ? quotas.filter((q) => isCreditBalanceRow(q, { hasCreditParent }))
        .sort((a, b) => (isAggregateQuotaRow(b) ? 1 : 0) - (isAggregateQuotaRow(a) ? 1 : 0))
        .slice(0, 1)
        .map((q) => ({ q, kind: "credit", name: q.name }))
      : [];
    // Non-expiring balance chips must not create a fake 7-day lane — they only
    // explain why the account is on screen.
    const shownRows = windowRows.length ? windowRows : balanceChips.map((x) => ({ ...x, fromBalance: true }));
    // 「仅显示 7 天内到期」开启时，连 chip 也只留真正到期的积分行：
    // 「总积分 / 永久积分」这类没有到期日的汇总行不能再挂在列表里误导。
    const expiringRows = credit && creditOnlyExpiring
      ? shownRows.filter(({ q, fromBalance }) => {
          if (fromBalance) return false;
          if (q?.credit === true) {
            const t = new Date(q.resetAt || q.expiresAt).getTime();
            return Number.isFinite(t) && t > now && t - now <= 7 * 86400000;
          }
          return isExpiringCreditRow(q, now, { hasCreditParent });
        })
      : shownRows;
    if (expiringRows.length === 0) continue;
    const chips = expiringRows.map(({ q, name = q.name, kind }) => ({
      name,
      kind,
      pct: Math.round(percentOf(q)),
      remaining: kind === "credit" ? creditValue(q) : undefined,
    }));
    const lanes = expiringRows
      .filter(({ kind, fromBalance }) => !fromBalance && kinds.includes(kind))
      .map(({ q, name = q.name, kind }) => ({
        name,
        kind,
        pct: percentOf(q),
        remaining: kind === "credit" ? creditValue(q) : undefined,
        resetAt: q.resetAt,
        windows: rowWindows(q, kind, rangeStart, rangeEnd),
      }))
      .filter((lane) => lane.windows.length > 0);
    rows.push({
      id: conn.id,
      provider: conn.provider,
      label: conn.name || conn.email || conn.providerName || conn.provider,
      providerName: conn.providerName || conn.provider,
      isActive: conn.isActive !== false,
      chips,
      lanes,
    });
  }
  return rows;
}
