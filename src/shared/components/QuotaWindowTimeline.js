"use client";

import { useEffect, useMemo, useState } from "react";
import { getCurrentLocale, onLocaleChange, translate } from "@/i18n/runtime";
import Link from "next/link";
import PropTypes from "prop-types";
import Card from "@/shared/components/Card";
import ProviderIcon from "@/shared/components/ProviderIcon";
import { meterFill, meterSolid } from "@/shared/components/QuotaMeter";
import { translateQuotaName } from "@/shared/utils/quotaName";
import { splitFamilyWindow } from "@/shared/utils/quotaRows";
import { buildTimelineRows, viewRange, VIEWS, DAY_MS } from "@/shared/utils/quotaWindows";
import {
  CREDIT_WINDOW_DAYS,
  QUOTA_WINDOWS_CACHE,
  isExpiringCreditRow,
  readCreditWindowsCache,
  summarizeCreditWindows,
  withCreditLanes,
} from "@/shared/utils/creditWindows";
import { fmtTokens } from "@/shared/utils/compactNumber";
import { cn } from "@/shared/utils/cn";

/**
 * 配额窗口 — every account's cycle windows on one time axis (endpoint page).
 *
 *   账号                 | 一 09/28 | 二 09/29 | 三 09/30 | …
 *   ● Antigravity        |  [▓▓▓▓▓▓53% · 10/01 10:40 重置]┊ 10/01 10:40 ┊ …
 *     Gemini · 每周 53%   |            ↑ now
 *
 * The current window is a meter (fill = what is left, the same health gradient
 * as every quota bar); the windows after it are dashed outlines starting at the
 * next reset. Two views: 按周 (two weeks — daily/weekly/monthly windows) and
 * 5 小时 (the 24h around now — the 5h windows).
 *
 * Data is /api/usage/quotas (server-cached per connection), painted first from
 * the browser's copy so the page never waits on upstream quota APIs.
 *
 * Lives as the "配额窗口" view of the quota tracker, which passes its own
 * provider / account-status filters and bumps `refreshKey` from its refresh
 * button (that refetch uses ?force=1).
 */
const CACHE_KEY = QUOTA_WINDOWS_CACHE;
const LEFT_COL = "w-[220px] shrink-0";

function readCache() {
  try {
    const raw = window.localStorage.getItem(CACHE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function writeCache(connections) {
  try {
    window.localStorage.setItem(CACHE_KEY, JSON.stringify({ connections, at: Date.now() }));
  } catch {
    // best effort
  }
}

// One-shot credit packs that are not rows in quotaCacheData still belong on the
// axis. Cache them as detailOnly quota rows so the gateway's reset chip and the
// "积分" timeline read the same snapshot without an extra upstream call.
function cacheCreditLanes(summary) {
  if (!summary?.rows?.length) return;
  try {
    const raw = window.localStorage.getItem(CACHE_KEY);
    const cache = raw ? JSON.parse(raw) : {};
    cache.connections = withCreditLanes(Array.isArray(cache.connections) ? cache.connections : [], summary);
    cache.at = Date.now();
    window.localStorage.setItem(CACHE_KEY, JSON.stringify(cache));
  } catch {
    // best effort
  }
}

const pad = (n) => String(n).padStart(2, "0");
const mmdd = (t) => {
  const d = new Date(t);
  return `${pad(d.getMonth() + 1)}/${pad(d.getDate())}`;
};
const hhmm = (t) => {
  const d = new Date(t);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

function weekday(t) {
  try {
    return new Date(t).toLocaleDateString(getCurrentLocale() || undefined, { weekday: "short" });
  } catch {
    return "";
  }
}

/** Short lane label: the family ("Gemini 模型") when a row carries one, else the row name. */
function laneLabel(name) {
  const split = splitFamilyWindow(name);
  return split ? translate(split.family) : translateQuotaName(name);
}

function Segmented({ value, options, onChange }) {
  return (
    <div className="flex h-8 items-center rounded-lg border border-black/10 bg-surface p-0.5 dark:border-white/10">
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          onClick={() => onChange(o.value)}
          aria-pressed={value === o.value}
          className={cn(
            "h-full rounded-md px-2.5 text-xs transition-colors",
            value === o.value ? "bg-primary/10 font-medium text-primary" : "text-text-muted hover:text-text",
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

Segmented.propTypes = {
  value: PropTypes.string.isRequired,
  options: PropTypes.arrayOf(PropTypes.shape({ value: PropTypes.string, label: PropTypes.node })).isRequired,
  onChange: PropTypes.func.isRequired,
};

/** One window on the axis, positioned in % of [start, end). */
function WindowBar({ win, lane, range, showLabel, view }) {
  // Same-day axis: the date is noise, the time is the information.
  const at = (t) => (view === "hours" ? hhmm(t) : `${mmdd(t)} ${hhmm(t)}`);
  const fmtCredit = (n) => fmtTokens(n, getCurrentLocale());
  const span = range.end - range.start;
  const left = Math.max(0, (win.start - range.start) / span) * 100;
  const right = Math.min(1, (win.end - range.start) / span) * 100;
  const width = Math.max(0.5, right - left);
  const clippedLeft = win.start < range.start;
  const clippedRight = win.end > range.end;
  const radius = cn(!clippedLeft && "rounded-l-[4px]", !clippedRight && "rounded-r-[4px]");
  const style = { left: `${left}%`, width: `${width}%` };

  if (!win.current) {
    return (
      <div
        className={cn("absolute inset-y-0 overflow-hidden border border-dashed border-black/15 dark:border-white/15", radius)}
        style={style}
        title={`${laneLabel(lane.name)} · ${mmdd(win.start)} ${hhmm(win.start)} – ${mmdd(win.end)} ${hhmm(win.end)}`}
      >
        <span className="absolute inset-y-0 left-1.5 right-1.5 flex items-center truncate text-[10px] tabular-nums text-text-muted/70">
          {at(win.start)}
        </span>
      </div>
    );
  }

  const pct = Math.round(lane.pct);
  const credit = lane.kind === "credit";
  const when = translate(credit ? "expires {date}" : "resets {date}").replace("{date}", at(win.end));
  const label = `${showLabel ? `${laneLabel(lane.name)} · ` : ""}${credit ? `${fmtCredit(lane.remaining ?? 0)} ${translate("credits")} · ` : `${pct}% · `}${when}`;
  return (
    <div
      className={cn("absolute inset-y-0 overflow-hidden bg-black/[0.06] dark:bg-white/[0.08]", radius)}
      style={style}
      title={label}
    >
      <div className="absolute inset-y-0 left-0" style={{ width: `${pct}%`, opacity: 0.85, ...meterFill(pct) }} />
      <span className="absolute inset-y-0 left-1.5 right-1.5 flex items-center truncate text-[10px] font-medium tabular-nums text-text">
        {label}
      </span>
    </div>
  );
}

WindowBar.propTypes = {
  win: PropTypes.object.isRequired,
  lane: PropTypes.object.isRequired,
  range: PropTypes.object.isRequired,
  showLabel: PropTypes.bool,
  view: PropTypes.string,
};

export default function QuotaWindowTimeline({
  providerFilter = "all",
  accountFilter = "all",
  refreshKey = 0,
  showTrackerLink = true,
  onShowAllAccounts,
  initialView = "week",
}) {
  const [connections, setConnections] = useState(null);
  const [error, setError] = useState(null);
  const [refreshing, setRefreshing] = useState(false);
  // The tracker now opens this component from either the 配额窗口 or 积分 tab;
  // the initial lane is decided by the tab, the internal segmented control
  // still lets people cross between the two without remounting the fetches.
  const [view, setView] = useState(initialView);
  // Both top-level tabs render the same component instance; a tab switch must
  // re-select its lane even though React keeps the component mounted.
  useEffect(() => setView(initialView), [initialView]);
  const [offset, setOffset] = useState(0);
  const [now, setNow] = useState(null);
  const [creditSummary, setCreditSummary] = useState(null);
  const [creditCacheMissing, setCreditCacheMissing] = useState(false);
  // 积分视图可选「仅显示 7 天内过期的账户」：本地视图筛选，不触发上游请求。
  const [onlyExpiring, setOnlyExpiring] = useState(false);
  const [, setLocaleTick] = useState(0);

  // Painting from cache is synchronous with mount; the clock and the language
  // subscription start in effects so the server markup never carries a time.
  useEffect(() => onLocaleChange(() => setLocaleTick((t) => t + 1)), []);

  // The tracker's own filters apply here too. Kept above the credit effects so
  // the headline, chart and empty state all use exactly the same account set.
  const filtered = useMemo(
    () =>
      (connections || []).filter((c) => {
        if (providerFilter !== "all" && c.provider !== providerFilter) return false;
        if (accountFilter === "active" && c.isActive === false) return false;
        if (accountFilter === "inactive" && c.isActive !== false) return false;
        return true;
      }),
    [connections, providerFilter, accountFilter],
  );
  const filteredIds = useMemo(() => filtered.map((c) => c.id), [filtered]);

  // A stable key: `filteredIds` is a new array on every parent re-render, and
  // using it as an effect dependency used to refetch /api/usage/quotas (58
  // connections here) each time the page ticked. The join string only changes
  // when the account set actually changes; the scoping effect below still runs
  // with the live array.
  const filteredIdsKey = useMemo(() => filteredIds.join("\u0000"), [filteredIds]);

  useEffect(() => {
    let cancelled = false;
    // `scopeIds` mirrors the visible accounts; backfilling lanes with a global
    // summary here would reintroduce other accounts' packs into this snapshot.
    const paintCredits = (conns, scopeIds) => {
      const cache = readCreditWindowsCache(window.localStorage);
      if (!cache) {
        if (!cancelled) {
          setCreditSummary(null);
          setCreditCacheMissing(true);
        }
        return null;
      }
      const quota = cache.quotaCache || {};
      if (conns) {
        for (const c of conns) {
          const known = quota[c.id];
          if (Array.isArray(c.quotas) && (!known || !Array.isArray(known.quotas))) {
            quota[c.id] = { provider: c.provider, quotas: c.quotas };
          }
        }
      }
      const summary = summarizeCreditWindows({
        quotaCache: quota,
        connections: cache.connections,
        now: Date.now(),
        connectionIds: scopeIds,
      });
      if (!cancelled) {
        setCreditSummary(summary);
        setCreditCacheMissing(false);
      }
      return summary;
    };
    // The first paint never waits on the network: timeline snapshot + the
    // quota card cache already hold everything the credit summary needs.
    const cached = refreshKey === 0 ? readCache() : null;
    const cachedCredit = readCreditWindowsCache(window.localStorage);
    (async () => {
      const scope = filteredIds.length ? filteredIds : (cached?.connections || []).map((c) => c.id);
      const cachedSummary = cachedCredit
        ? summarizeCreditWindows({ ...cachedCredit, now: Date.now(), connectionIds: scope })
        : null;
      if (cached?.connections) setConnections(withCreditLanes(cached.connections, cachedSummary));
      setNow(Date.now());
      paintCredits(cached?.connections || null, scope);
    })();
    const load = async () => {
      setRefreshing(true);
      try {
        const res = await fetch(`/api/usage/quotas${refreshKey > 0 ? "?force=1" : ""}`, { cache: "no-store" });
        const body = await res.json();
        if (!res.ok) throw new Error(body?.error || `HTTP ${res.status}`);
        if (cancelled) return;
        const conns = body.connections || [];
        const scope = filteredIds.length ? filteredIds : conns.map((c) => c.id);
        const summary = paintCredits(conns, scope);
        const laneConns = withCreditLanes(conns, summary);
        setConnections(laneConns);
        setError(null);
        writeCache(laneConns);
      } catch (err) {
        if (!cancelled) setError(err.message || "Failed to load quotas");
      } finally {
        if (!cancelled) setRefreshing(false);
      }
    };
    load();
    const tick = setInterval(() => {
      const t = Date.now();
      setNow(t);
      paintCredits(null, filteredIds);
    }, 60_000);
    const onStorage = () => paintCredits(null, filteredIds);
    window.addEventListener("storage", onStorage);
    return () => {
      cancelled = true;
      clearInterval(tick);
      window.removeEventListener("storage", onStorage);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshKey, filteredIdsKey]); // filter changes never refetch — the effect below re-scopes locally

  // Re-scope the cached summary whenever the tracker's filters change; no
  // network round trip, so the header follows the chart immediately.
  useEffect(() => {
    if (!connections) return;
    const cache = readCreditWindowsCache(window.localStorage);
    const quota = cache?.quotaCache || {};
    for (const c of connections) {
      const known = quota[c.id];
      if (Array.isArray(c.quotas) && (!known || !Array.isArray(known.quotas))) {
        quota[c.id] = { provider: c.provider, quotas: c.quotas };
      }
    }
    const summary = summarizeCreditWindows({
      quotaCache: quota,
      connections: cache?.connections || [],
      now: Date.now(),
      connectionIds: filteredIds,
    });
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setCreditSummary(summary);
    setCreditCacheMissing(!cache);
  }, [filteredIds, connections]);

  const range = useMemo(() => (now ? viewRange(view, now, offset) : null), [view, now, offset]);
  const rows = useMemo(() => {
    if (!range || !connections) return [];
    // 积分视图的「仅显示 7 天内过期的账户」是纯本地筛选。判定必须与时间轴
    // 画条同源：按账户自己的 quotas 里是否存在 7 天内到期的积分行（含注入的
    // credit lane），不能只看 creditSummary.rows —— 汇总去重会丢掉 CodeBuddy
    // 的逐包行，导致明明画着到期条却被筛掉。
    const visible = view === "credit" && onlyExpiring
      ? filtered.filter((c) => {
          const quotas = Array.isArray(c?.quotas) ? c.quotas : [];
          const hasCreditParent = quotas.some((q) =>
            q && (q.isCreditBalance === true && q.summarizesDetail !== false ||
              /points?|credits?|积分/i.test(String(q.name || ""))),
          );
          return quotas.some((q) => {
            if (q?.credit === true) {
              const t = new Date(q.resetAt || q.expiresAt).getTime();
              return Number.isFinite(t) && t > (now ?? 0) && t - (now ?? 0) <= CREDIT_WINDOW_DAYS * 86400000;
            }
            return isExpiringCreditRow(q, now ?? 0, { hasCreditParent });
          });
        })
      : filtered;
    return buildTimelineRows(visible, {
      view, rangeStart: range.start, rangeEnd: range.end, now: now ?? 0,
      // 开关打开时 chips 也只留真正到期的行，去掉「总积分/永久积分」这类
      // 无到期日的余额 chip（它们会让人以为账户没到期）。
      creditOnlyExpiring: view === "credit" && onlyExpiring,
    });
  }, [connections, filtered, onlyExpiring, view, range, now]);

  const ticks = useMemo(() => {
    if (!range) return [];
    const step = VIEWS[view].tickMs;
    const out = [];
    for (let t = range.start; t < range.end; t += step) out.push(t);
    return out;
  }, [range, view]);

  const nowPct = range && now >= range.start && now < range.end ? ((now - range.start) / (range.end - range.start)) * 100 : null;
  const todayStart = now ? new Date(new Date(now).setHours(0, 0, 0, 0)).getTime() : null;

  const subtitle = range
    ? view === "hours"
      ? `${mmdd(range.start)} ${hhmm(range.start)} – ${mmdd(range.end)} ${hhmm(range.end)}`
      : view === "credit"
        ? `${mmdd(range.start)} – ${mmdd(range.end - DAY_MS)} · ${translate("Next 7 days")}`
        : `${mmdd(range.start)} – ${mmdd(range.end - DAY_MS)} · ${translate("two weeks")}`
    : "";
  const creditView = view === "credit";
  const locale = getCurrentLocale();
  const fmtCredit = (n) => fmtTokens(n, locale);
  // Headline, chart and empty state all answer the same question: what is
  // visible under the tracker's current provider/account filters.
  const creditScopeLabel = providerFilter === "all" && accountFilter === "all"
    ? translate("All accounts")
    : translate("Current filter");
  const creditEmptyNode = creditCacheMissing
    ? translate("No credit expiry data yet — open the quota tracker once to cache it")
    : providerFilter === "all" && accountFilter === "all"
      ? translate("No credits expiring in the next 7 days")
      : translate("No credits expiring in the next 7 days for the current filter");

  return (
    <Card>
      <div className="mb-4 flex flex-wrap items-center gap-3">
        {/* 窄屏下时间翻页 + 档位按钮会先占满首行，标题块若 flex-1 被压到
            几十像素，中文标题就逐字竖排（手机截图实测）。给标题块一个最小
            宽度让它整块换行，标题本身不折行。 */}
        <div className="min-w-[10rem] flex-1">
          <h2 className="flex items-center gap-2 whitespace-nowrap text-lg font-semibold">
            <span className="material-symbols-outlined shrink-0 text-[20px] text-primary">{creditView ? "diamond" : "date_range"}</span>
            {translate(creditView ? "Credit windows" : "Quota windows")}
            {refreshing && (
              <span className="material-symbols-outlined animate-spin text-[14px] text-text-muted" aria-label={translate("Refreshing")}>
                progress_activity
              </span>
            )}
          </h2>
          <p className="mt-0.5 text-xs text-text-muted tabular-nums">
            {subtitle}
            {offset === 0 && subtitle ? ` · ${translate("current")}` : ""}
            {creditView && creditSummary && (
              <span className="ml-2" data-credit-scope={creditScopeLabel}>
                {translate("Total credits")} <b className="font-semibold text-text">{fmtCredit(creditSummary.total)}</b>
                <span className="mx-1.5 text-border">·</span>
                {translate("Expiring in 7 days")} <b className="font-semibold text-text">{fmtCredit(creditSummary.expiringTotal)}</b>
                <span className="mx-1.5 text-border">·</span>
                {creditScopeLabel}
              </span>
            )}
          </p>
        </div>
        {creditView && (
          <button
            type="button"
            role="switch"
            aria-checked={onlyExpiring}
            onClick={() => setOnlyExpiring((v) => !v)}
            className={cn(
              "flex h-8 shrink-0 items-center gap-1.5 rounded-lg border px-2.5 text-xs transition-colors",
              onlyExpiring
                ? "border-primary/40 bg-primary/10 text-primary"
                : "border-black/10 text-text-muted hover:text-text dark:border-white/10",
            )}
            title={translate("Only accounts with credits expiring in 7 days")}
          >
            <span className="material-symbols-outlined text-[15px]">filter_alt</span>
            <span className="whitespace-nowrap">{translate("Only expiring in 7 days")}</span>
          </button>
        )}
        {/* 积分视图只看未来 7 天的到期包；「按周 / 5 小时」是配额窗口自己的
            周期档位，放进积分页会让用户以为积分也分周期（用户截图反馈）。
            翻页按钮同理：积分的 7 天窗口固定，不需要上一周/下一周。 */}
        {!creditView && (
          <div className="flex h-8 items-center rounded-lg border border-black/10 bg-surface dark:border-white/10">
            <button type="button" onClick={() => setOffset((o) => o - 1)} className="flex h-full w-8 items-center justify-center text-text-muted hover:text-text" aria-label={translate("Previous")}>
              <span className="material-symbols-outlined text-[16px]">chevron_left</span>
            </button>
            <button
              type="button"
              onClick={() => setOffset(0)}
              disabled={offset === 0}
              className="h-full border-x border-black/10 px-2.5 text-xs text-text disabled:text-text-muted dark:border-white/10"
            >
              {translate(view === "hours" ? "current" : "Today")}
            </button>
            <button type="button" onClick={() => setOffset((o) => o + 1)} className="flex h-full w-8 items-center justify-center text-text-muted hover:text-text" aria-label={translate("Next")}>
              <span className="material-symbols-outlined text-[16px]">chevron_right</span>
            </button>
          </div>
        )}
        {!creditView && (
          <Segmented
            value={view}
            onChange={(v) => {
              setView(v);
              setOffset(0);
            }}
            options={[
              { value: "week", label: translate("By week") },
              { value: "hours", label: translate("5 hours") },
            ]}
          />
        )}
        {showTrackerLink && (
        <Link href="/dashboard/quota" className="flex h-8 items-center gap-1 rounded-lg px-2 text-xs text-text-muted hover:bg-black/[0.04] hover:text-text dark:hover:bg-white/[0.06]">
          {translate("Quota Tracker")}
          <span className="material-symbols-outlined text-[14px]">arrow_forward</span>
        </Link>
        )}
      </div>

      {connections === null ? (
        <div className="py-10 text-center text-xs text-text-muted">
          <span className="material-symbols-outlined animate-spin text-[22px]">progress_activity</span>
        </div>
      ) : rows.length === 0 ? (
        <div className="py-8 text-center text-xs text-text-muted">
          {error
            ? `${translate("Failed to load quotas")} · ${error}`
            : creditView ? creditEmptyNode : translate("No accounts with recurring quota windows")}
          {creditView && !creditCacheMissing && !error && providerFilter !== "all" && onShowAllAccounts && (
            <button type="button" onClick={onShowAllAccounts} className="ml-2 text-primary hover:underline">
              {translate("View all accounts")}
            </button>
          )}
        </div>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-black/10 dark:border-white/10">
          <div className="min-w-[760px]">
            {/* Axis */}
            <div className="flex border-b border-black/10 bg-black/[0.015] dark:border-white/10 dark:bg-white/[0.02]">
              <div className={cn(LEFT_COL, "flex items-end px-3 pb-1.5 text-[11px] text-text-muted")}>{translate(creditView ? "Credit account" : "Account")}</div>
              <div className="relative flex flex-1">
                {ticks.map((t, i) => {
                  const isToday = (view === "week" || creditView) && t === todayStart;
                  const showHourLabel = view !== "hours" || new Date(t).getHours() % 2 === 0;
                  return (
                    <div
                      key={t}
                      className={cn(
                        "flex-1 border-l border-black/5 px-0.5 py-1.5 text-center dark:border-white/5",
                        i === 0 && "border-l-0",
                        isToday && "bg-primary/[0.06]",
                      )}
                    >
                      {view === "hours" ? (
                        <div className="text-[10px] tabular-nums text-text-muted">{showHourLabel ? `${pad(new Date(t).getHours())}` : ""}</div>
                      ) : creditView ? (
                        <div className={cn("text-[11px] font-medium tabular-nums", isToday ? "text-primary" : "text-text")}>{mmdd(t)}</div>
                      ) : (
                        <>
                          <div className={cn("text-[10px]", isToday ? "text-primary" : "text-text-muted")}>{weekday(t)}</div>
                          <div className={cn("text-[11px] font-medium tabular-nums", isToday ? "text-primary" : "text-text")}>{mmdd(t)}</div>
                        </>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Rows */}
            {rows.map((row) => (
              <div key={row.id} className={cn("flex border-b border-black/5 last:border-b-0 dark:border-white/5", !row.isActive && "opacity-55")}>
                <div className={cn(LEFT_COL, "space-y-1 px-3 py-2.5")}>
                  <div className="flex min-w-0 items-center gap-1.5">
                    <ProviderIcon
                      src={`/providers/${row.provider}.png`}
                      providerId={row.provider}
                      alt={row.provider}
                      size={16}
                      className="shrink-0 rounded object-contain"
                      fallbackText={String(row.provider || "?").slice(0, 2).toUpperCase()}
                    />
                    <span className="truncate text-xs font-medium text-text" title={`${row.providerName} · ${row.label}`}>
                      {row.label}
                    </span>
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {row.chips.map((chip) => (
                      <span
                        key={chip.name}
                        className="inline-flex max-w-full items-center gap-1 rounded-[3px] bg-black/[0.04] px-1.5 py-px text-[10px] text-text-muted dark:bg-white/[0.06]"
                        title={translateQuotaName(chip.name)}
                      >
                        <span className="size-1.5 shrink-0 rounded-full" style={{ background: meterSolid(chip.pct) }} />
                        <span className="truncate">{translateQuotaName(chip.name)}</span>
                        <b className="font-semibold tabular-nums text-text">
                          {chip.kind === "credit"
                            ? `${fmtCredit(chip.remaining ?? 0)} ${translate("credits")}`
                            : `${chip.pct}%`}
                        </b>
                      </span>
                    ))}
                  </div>
                </div>
                <div className="relative flex-1 py-2.5">
                  {/* day/hour grid */}
                  <div className="pointer-events-none absolute inset-0 flex">
                    {ticks.map((t, i) => (
                      <div
                        key={t}
                        className={cn(
                          "flex-1 border-l border-black/[0.04] dark:border-white/[0.05]",
                          i === 0 && "border-l-0",
                          (view === "week" || creditView) && t === todayStart && "bg-primary/[0.04]",
                        )}
                      />
                    ))}
                  </div>
                  {nowPct !== null && (
                    <div className="pointer-events-none absolute inset-y-0 w-px bg-primary/60" style={{ left: `${nowPct}%` }} />
                  )}
                  <div className="relative space-y-1">
                    {row.lanes.length === 0 ? (
                      <div className="flex h-[18px] items-center px-2 text-[10px] text-text-muted/70">
                        {translate(creditView ? "No credits expiring in the next 7 days" : view === "hours" ? "No 5-hour window" : "No daily / weekly / monthly window")}
                      </div>
                    ) : (
                      row.lanes.map((lane) => (
                        <div key={lane.name} className="relative h-[18px]">
                          {lane.windows.map((win) => (
                            <WindowBar key={`${lane.name}-${win.start}`} win={win} lane={lane} range={range} view={view} showLabel={row.lanes.length > 1} />
                          ))}
                        </div>
                      ))
                    )}
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </Card>
  );
}

QuotaWindowTimeline.propTypes = {
  providerFilter: PropTypes.string,
  accountFilter: PropTypes.string,
  refreshKey: PropTypes.number,
  showTrackerLink: PropTypes.bool,
  onShowAllAccounts: PropTypes.func,
  initialView: PropTypes.oneOf(["week", "hours", "credit"]),
};
