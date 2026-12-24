"use client";

import { useState, useEffect, useCallback } from "react";
import Link from "next/link";
import { Card } from "@/shared/components";
import { onLocaleChange, translate } from "@/i18n/runtime";

// Status badge metadata — kept compact so a 3-column grid stays scannable.
const STATUS_META = {
  "checked-in": {
    label: "Checked in",
    tone: "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/20",
    dot: "bg-emerald-500",
  },
  already: {
    label: "Already done",
    tone: "bg-sky-500/10 text-sky-600 dark:text-sky-400 border-sky-500/20",
    dot: "bg-sky-500",
  },
  pending: {
    label: "Pending",
    tone: "bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/20",
    dot: "bg-amber-500",
  },
  failed: {
    label: "Failed",
    tone: "bg-rose-500/10 text-rose-600 dark:text-rose-400 border-rose-500/20",
    dot: "bg-rose-500",
  },
  need_captcha: {
    label: "Need CAPTCHA",
    tone: "bg-orange-500/10 text-orange-600 dark:text-orange-400 border-orange-500/20",
    dot: "bg-orange-500",
  },
  cooling: {
    label: "Auth cooling",
    tone: "bg-slate-500/10 text-slate-600 dark:text-slate-300 border-slate-500/20",
    dot: "bg-slate-400",
  },
  wechat_required: {
    label: "Bind WeChat",
    tone: "bg-orange-500/10 text-orange-600 dark:text-orange-400 border-orange-500/20",
    dot: "bg-orange-500",
  },
  "no-activity": {
    label: "No activity",
    tone: "bg-bg-alt text-text-muted border-border/60",
    dot: "bg-text-muted/60",
  },
};

// Reuses the existing dictionary entries from the former ToggleCard grid.
// Compact cards show these only on hover (title tooltip) and at the top of
// the expanded details panel so all 11 tiles stay scannable.
const ITEM_DESCRIPTIONS = {
  minimax:
    "Automatically check in daily for MiniMax Code subscription accounts to earn free-pack credits (MiniMax Code Free is not covered — its check-in runs inside CreditDaddy)",
  trae:
    "Automatically check in Trae CN connections daily to claim the free daily credits — international trae.ai connections are not covered (the upstream registers this endpoint on the CN site only)",
  autoclaw:
    "Automatically claim the daily sign-in points for AutoClaw and AutoClaw CN connections — idempotent, retried every ~2 hours until today's claim is confirmed",
  lingxi:
    "Automatically claim the daily check-in credits for Lingxi connections (100 a day, 200 on the seventh) — retries all day until today's claim is confirmed",
  quwork:
    "Automatically claim the QuWork daily sign-in points for every QuWork connection with an account token (checks status first, never blind-claims)",
  lobsterai:
    "Automatically claim the LobsterAI daily credit gift (100 credits) for every LobsterAI connection — checks today's state first, retried every ~2 hours until confirmed",
  "codebuddy-cn":
    "Automatically check in accounts daily (retries all day until confirmed)",
  "codebuddy-intl":
    "Automatically check in CodeBuddy international accounts daily (retries all day until confirmed)",
  meoo:
    "Automatically trigger the daily login for Meoo connections and verify the 2000-point gift lands — replaces the manual button on the quota card",
  qoder:
    "Automatically claim daily campaign credits for Qoder and Qoder CN accounts",
  xiaohuanxiong:
    "Auto-claim the SenseTime Raccoon daily points (no-CAPTCHA direct path only; accounts needing the slider CAPTCHA are marked for manual claim on the connection card)",
  "codebuddy-cn-compensation":
    "Automatically claim temporary campaign compensation and gifts for CodeBuddy CN accounts",
};

const ATTENTION_STATUSES = new Set(["failed", "need_captcha", "cooling", "wechat_required"]);
const DONE_STATUSES = new Set(["checked-in", "already", "no-activity"]);

function formatClock(iso) {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, "0");
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  const hhmm = `${p(d.getHours())}:${p(d.getMinutes())}`;
  return sameDay ? hhmm : `${p(d.getMonth() + 1)}-${p(d.getDate())} ${hhmm}`;
}

function itemHasAttention(item) {
  return (
    item.counts.failed > 0 ||
    item.counts.needCaptcha > 0 ||
    item.counts.cooling > 0 ||
    item.counts.wechatRequired > 0
  );
}

function KpiTile({ label, value, tone = "default", sub }) {
  const tones = {
    default: "border-border-subtle bg-surface text-text-main",
    emerald: "border-emerald-500/25 bg-emerald-500/5 text-emerald-600 dark:text-emerald-400",
    sky: "border-sky-500/25 bg-sky-500/5 text-sky-600 dark:text-sky-400",
    amber: "border-amber-500/25 bg-amber-500/5 text-amber-600 dark:text-amber-400",
    orange: "border-orange-500/25 bg-orange-500/5 text-orange-600 dark:text-orange-400",
    rose: "border-rose-500/25 bg-rose-500/5 text-rose-600 dark:text-rose-400",
    slate: "border-slate-500/25 bg-slate-500/5 text-slate-600 dark:text-slate-300",
  };
  return (
    <div className={`rounded-[var(--radius-pill)] border px-3 py-2.5 flex flex-col gap-0.5 ${tones[tone]}`}>
      <span className="text-[11px] text-text-muted leading-tight">{label}</span>
      <div className="flex items-baseline gap-1.5">
        <span className="text-lg font-semibold tabular-nums leading-none">{value}</span>
        {sub && <span className="text-[11px] font-medium tabular-nums opacity-85">{sub}</span>}
      </div>
    </div>
  );
}

function SubGroup({ title, hint, children }) {
  return (
    <div>
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 mb-2">
        <h4 className="text-xs font-semibold uppercase tracking-wide text-text-muted">
          {title}
        </h4>
        {hint && <span className="text-[11px] text-text-muted/80">{hint}</span>}
      </div>
      {children}
    </div>
  );
}

function AccountRow({ acc, itemKey }) {
  const meta = STATUS_META[acc.status] || STATUS_META.pending;
  const clock = formatClock(acc.at);
  const providerHref = `/dashboard/providers/${acc.provider}`;
  return (
    <div className="flex flex-col gap-1 py-2 border-t border-border/40 first:border-t-0 first:pt-1">
      <div className="flex items-center justify-between gap-2 min-w-0">
        <div className="flex items-center gap-1.5 min-w-0">
          <span className={`size-1.5 rounded-full shrink-0 ${meta.dot}`} />
          <span className="text-xs font-medium truncate" title={acc.name}>
            {acc.name}
          </span>
          {acc.isActive === false && (
            <span
              className="text-[10px] px-1.5 py-0.5 rounded-full border border-border/60 bg-bg-alt text-text-muted shrink-0"
              title={translate("Paused from inference routing, still checked in daily")}
            >
              {translate("Disabled")}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {acc.claimedAmount > 0 && (
            <span className="text-[11px] font-medium text-emerald-600 dark:text-emerald-400 tabular-nums">
              +{acc.claimedAmount}
            </span>
          )}
          <span className={`text-[10px] px-1.5 py-0.5 rounded-full border whitespace-nowrap ${meta.tone}`}>
            {translate(meta.label)}
          </span>
        </div>
      </div>
      {(acc.message || clock || (itemKey === "xiaohuanxiong" && acc.status === "need_captcha")) && (
        <div className="flex items-start justify-between gap-2 pl-3 text-[11px] text-text-muted leading-snug">
          <span className="min-w-0 break-words">
            {acc.message}
            {itemKey === "xiaohuanxiong" && acc.status === "need_captcha" && (
              <>
                {acc.message ? " · " : ""}
                <Link href={providerHref} className="text-primary hover:underline">
                  {translate("Open provider page")}
                </Link>
              </>
            )}
          </span>
          {clock && <span className="shrink-0 tabular-nums opacity-75">{clock}</span>}
        </div>
      )}
    </div>
  );
}

/**
 * Unified Experimental-page check-in card: combines today's live status
 * dashboard with the 11 daily auto check-in / credit-claim toggles in one
 * compact, default-open container (split into "Daily sign-in" and "Granted
 * daily"). Standalone CodeBuddy CN compensation appears read-only only when
 * enabled or populated so its control stays exclusively in Standalone switches.
 */
export default function CheckinStatusCard({ settingsVersion, onSettingChange }) {
  const [snapshot, setSnapshot] = useState(null);
  const [loading, setLoading] = useState(true);
  const [runningKey, setRunningKey] = useState(null); // "__all__" | itemKey | null
  const [togglingKey, setTogglingKey] = useState(null); // itemKey | null
  const [error, setError] = useState("");
  const [detailsOpen, setDetailsOpen] = useState(true);
  const [filter, setFilter] = useState("all"); // all | attention | pending | done
  const [showEmpty, setShowEmpty] = useState(false);
  const [expanded, setExpanded] = useState({});
  // Re-render computed strings like "{on} of {total} enabled" when locale changes.
  const [, setLocaleTick] = useState(0);

  useEffect(() => onLocaleChange(() => setLocaleTick((t) => t + 1)), []);

  const loadStatus = useCallback(async () => {
    setError("");
    try {
      const res = await fetch("/api/checkin/status", { cache: "no-store" });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      setSnapshot(data);
    } catch (err) {
      setError(err?.message || translate("Failed to load check-in status"));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/checkin/status", { cache: "no-store" })
      .then(async (res) => {
        const data = await res.json();
        if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
        return data;
      })
      .then((data) => {
        if (!cancelled) {
          setError("");
          setSnapshot(data);
        }
      })
      .catch((err) => {
        if (!cancelled) setError(err?.message || translate("Failed to load check-in status"));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [settingsVersion]);

  const runCheckin = async (itemKey = null, force = false) => {
    if (runningKey) return;
    setRunningKey(itemKey || "__all__");
    setError("");
    try {
      const res = await fetch("/api/checkin/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(itemKey ? { itemKey, force } : { force }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      if (data?.snapshot) setSnapshot(data.snapshot);
      else await loadStatus();
    } catch (err) {
      setError(err?.message || translate("Failed to run check-in"));
    } finally {
      setRunningKey(null);
    }
  };

  const toggleAuto = async (item) => {
    if (!item || item.slice === "standalone" || !item.settingKey || togglingKey) return;
    const nextEnabled = !item.enabled;
    setTogglingKey(item.key);
    setError("");
    try {
      const res = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ [item.settingKey]: nextEnabled }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);

      setSnapshot((prev) => {
        if (!prev) return prev;
        const nextItems = prev.items.map((it) =>
          it.key === item.key ? { ...it, enabled: nextEnabled } : it
        );
        const dailyEnabled = nextItems.filter(
          (it) => it.slice !== "standalone" && it.enabled
        ).length;
        return {
          ...prev,
          items: nextItems,
          summary: {
            ...prev.summary,
            enabledItems: dailyEnabled,
          },
        };
      });

      if (typeof onSettingChange === "function") {
        const patchData =
          data && typeof data === "object" && !Array.isArray(data) && Object.keys(data).length > 0
            ? data
            : { [item.settingKey]: nextEnabled };
        onSettingChange(patchData);
      }
    } catch (err) {
      setError(err?.message || translate("Failed to update auto check-in setting"));
    } finally {
      setTogglingKey(null);
    }
  };

  const summary = snapshot?.summary;
  const allItems = Array.isArray(snapshot?.items) ? snapshot.items : [];
  const lastRunClock = formatClock(summary?.lastRunAt);

  const matchesFilter = (item) => {
    if (filter === "attention") return itemHasAttention(item);
    if (filter === "pending") return item.counts.pending > 0;
    if (filter === "done") return item.counts.total > 0 && item.counts.pending === 0 && !itemHasAttention(item);
    return true;
  };

  const visibleItems = allItems.filter((item) => {
    // Standalone compensation stays read-only and only appears when active or populated.
    if (item.slice === "standalone" && !item.enabled && item.counts.total === 0) return false;
    if (item.slice !== "standalone" && !showEmpty && item.counts.total === 0 && !item.enabled) return false;
    return matchesFilter(item);
  });

  const signInItems = visibleItems.filter((i) => i.slice === "sign-in");
  const grantedItems = visibleItems.filter((i) => i.slice === "granted");
  const standaloneItems = visibleItems.filter((i) => i.slice === "standalone");

  const groups = [
    {
      id: "sign-in",
      title: translate("Daily sign-in"),
      hint: translate("the account checks in; the scheduler posts the sign-in endpoint"),
      items: signInItems,
    },
    {
      id: "granted",
      title: translate("Granted daily, nothing to press"),
      hint: translate("the provider grants the points on login or through a daily activity claim"),
      items: grantedItems,
    },
    {
      id: "standalone",
      title: translate("Campaign reward"),
      hint: translate("Controlled in Standalone switches below"),
      items: standaloneItems,
    },
  ].filter((g) => g.items.length > 0);

  // Keep every provider card collapsed by default (even when it has attention items)
  // so the merged grid stays compact and uniform until the user opens a tile.
  const isExpanded = (item) => expanded[item.key] === true;

  const toggleExpand = (key, current) => {
    setExpanded((prev) => ({ ...prev, [key]: !current }));
  };

  const attentionTotal =
    (summary?.failed || 0) +
    (summary?.needCaptcha || 0) +
    (summary?.cooling || 0) +
    (summary?.wechatRequired || 0);

  const enabledSummary = summary
    ? translate("{on} of {total} enabled")
        .replace("{on}", String(summary.enabledItems))
        .replace("{total}", String(summary.totalItems))
    : "";

  const renderTile = (item) => {
    const open = isExpanded(item);
    const attention = itemHasAttention(item);
    const runningThis = runningKey === item.key;
    const togglingThis = togglingKey === item.key;
    const isStandalone = item.slice === "standalone";
    const descKey = ITEM_DESCRIPTIONS[item.key];
    const desc = descKey ? translate(descKey) : "";
    const doneCount = item.accounts.filter((a) => DONE_STATUSES.has(a.status)).length;
    const attentionCount = item.accounts.filter((a) => ATTENTION_STATUSES.has(a.status)).length;
    const canExpand = Boolean(desc) || item.accounts.length > 0;

    return (
      <div
        key={item.key}
        title={desc || undefined}
        className={`rounded-[var(--radius-card)] border p-3.5 transition-colors ${
          attention
            ? "border-rose-500/30 bg-rose-500/[0.03]"
            : item.enabled
              ? "border-border-subtle bg-surface"
              : "border-border/50 bg-bg-alt/40"
        }`}
      >
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="flex items-center gap-1.5 flex-wrap">
              <p className="font-medium text-sm leading-snug">{translate(item.label)}</p>
              {isStandalone ? (
                <span
                  title={translate("Controlled in Standalone switches below")}
                  className={`text-[10px] rounded-full px-2 py-0.5 border ${
                    item.enabled
                      ? "border-emerald-500/25 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                      : "border-border/60 bg-bg-alt text-text-muted"
                  }`}
                >
                  {item.enabled ? translate("Auto ON") : translate("Auto OFF")}
                </span>
              ) : (
                <button
                  type="button"
                  aria-pressed={item.enabled}
                  aria-busy={togglingThis}
                  disabled={Boolean(togglingKey)}
                  onClick={() => toggleAuto(item)}
                  title={
                    item.enabled
                      ? translate("Click to disable auto check-in")
                      : translate("Click to enable auto check-in")
                  }
                  className={`inline-flex items-center gap-1 text-[10px] font-medium rounded-full px-2 py-0.5 border transition-colors cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:cursor-wait disabled:opacity-60 ${
                    item.enabled
                      ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 hover:bg-emerald-500/20"
                      : "border-border/60 bg-bg-alt text-text-muted hover:text-text-main hover:border-border-subtle"
                  }`}
                >
                  {togglingThis && (
                    <span className="material-symbols-outlined text-[11px] animate-spin">
                      progress_activity
                    </span>
                  )}
                  {item.enabled ? translate("Auto ON") : translate("Auto OFF")}
                </button>
              )}
            </div>
            <p className="text-[11px] text-text-muted mt-1 tabular-nums flex items-center gap-2 flex-wrap">
              <span>{`${doneCount}/${item.counts.total}`}</span>
              {item.counts.disabled > 0 && (
                <span className="opacity-80">
                  {translate("{count} disabled").replace("{count}", String(item.counts.disabled))}
                </span>
              )}
              {item.claimedToday > 0 && (
                <span className="text-emerald-600 dark:text-emerald-400 font-medium">
                  +{item.claimedToday}
                </span>
              )}
              {attentionCount > 0 && (
                <span className="text-rose-600 dark:text-rose-400 font-medium">
                  {translate("{count} need attention").replace("{count}", String(attentionCount))}
                </span>
              )}
            </p>
          </div>
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={() => runCheckin(item.key, false)}
              disabled={Boolean(runningKey) || item.counts.total === 0}
              title={translate("Run pending accounts for this provider")}
              className="size-7 rounded-full inline-flex items-center justify-center border border-border-subtle bg-surface text-text-muted hover:text-primary hover:border-primary/40 transition-colors disabled:opacity-40"
            >
              <span className={`material-symbols-outlined text-[15px] ${runningThis ? "animate-spin" : ""}`}>
                {runningThis ? "progress_activity" : "play_arrow"}
              </span>
            </button>
            {canExpand && (
              <button
                type="button"
                aria-expanded={open}
                onClick={() => toggleExpand(item.key, open)}
                title={open ? translate("Collapse accounts") : translate("Expand accounts")}
                className="size-7 rounded-full inline-flex items-center justify-center text-text-muted hover:text-text-main hover:bg-bg-alt transition-colors"
              >
                <span className="material-symbols-outlined text-[16px]">
                  {open ? "expand_less" : "expand_more"}
                </span>
              </button>
            )}
          </div>
        </div>

        {open && canExpand && (
          <div className="mt-2.5 pt-2 border-t border-border/50">
            {desc && (
              <p className={`text-[11px] leading-relaxed text-text-muted ${item.accounts.length > 0 ? "mb-2" : ""}`}>
                {desc}
              </p>
            )}
            {item.accounts.length > 0 ? (
              <div className={desc ? "pt-1 border-t border-border/40" : ""}>
                {item.accounts.map((acc) => (
                  <AccountRow key={`${item.key}-${acc.id}`} acc={acc} itemKey={item.key} />
                ))}
              </div>
            ) : (
              <p className="text-[11px] text-text-muted/75 mt-1.5">
                {translate("No accounts tracked yet")}
              </p>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <Card>
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between mb-4">
        <div className="flex items-center gap-3 min-w-0">
          <div className="size-11 rounded-[14px] flex items-center justify-center shrink-0 bg-emerald-500/10 text-emerald-500">
            <span className="material-symbols-outlined text-[20px]">fact_check</span>
          </div>
          <div className="min-w-0">
            <h3 className="text-base sm:text-lg font-semibold leading-snug">
              {translate("Today's check-in status / daily check-in")}
            </h3>
            <p className="text-xs text-text-muted mt-0.5 tabular-nums">
              {summary
                ? `${translate("Accounts tracked")}: ${summary.totalAccounts}` +
                  (summary.disabledAccounts > 0
                    ? ` · ${translate("{count} disabled included").replace("{count}", String(summary.disabledAccounts))}`
                    : "") +
                  (lastRunClock ? ` · ${translate("Last run")} ${lastRunClock}` : "")
                : translate("Loading check-in status...")}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {enabledSummary && (
            <span className="text-xs text-text-muted tabular-nums mr-1">
              {enabledSummary}
            </span>
          )}
          <button
            type="button"
            onClick={loadStatus}
            disabled={loading || Boolean(runningKey)}
            title={translate("Refresh status")}
            className="inline-flex items-center gap-1.5 rounded-full border border-border-subtle bg-surface px-3 py-1.5 text-xs font-medium text-text-main transition-colors hover:bg-bg-alt disabled:opacity-50"
          >
            <span className={`material-symbols-outlined text-[15px] ${loading ? "animate-spin" : ""}`}>
              refresh
            </span>
            {translate("Refresh")}
          </button>
          <button
            type="button"
            onClick={() => runCheckin(null, false)}
            disabled={Boolean(runningKey) || !summary || summary.enabledItems === 0}
            title={translate("Run pending or failed check-ins for enabled automations")}
            className="inline-flex items-center gap-1.5 rounded-full bg-primary px-3.5 py-1.5 text-xs font-medium text-white shadow-sm transition-opacity hover:opacity-90 disabled:opacity-50"
          >
            <span className={`material-symbols-outlined text-[15px] ${runningKey === "__all__" ? "animate-spin" : ""}`}>
              {runningKey === "__all__" ? "progress_activity" : "play_arrow"}
            </span>
            {runningKey === "__all__" ? translate("Running...") : translate("Run pending")}
          </button>
          {summary && (
            <button
              type="button"
              aria-expanded={detailsOpen}
              onClick={() => setDetailsOpen((v) => !v)}
              title={detailsOpen ? translate("Collapse list") : translate("Expand list")}
              className="inline-flex items-center gap-1 rounded-full border border-border-subtle bg-surface px-2.5 py-1.5 text-xs font-medium text-text-muted hover:text-text-main hover:bg-bg-alt transition-colors"
            >
              <span className="material-symbols-outlined text-[16px]">
                {detailsOpen ? "expand_less" : "expand_more"}
              </span>
              {detailsOpen ? translate("Collapse list") : translate("Expand list")}
            </button>
          )}
        </div>
      </div>

      {error && (
        <div className="mb-3 rounded-[var(--radius-pill)] border border-rose-500/30 bg-rose-500/5 px-3 py-2 text-xs text-rose-600 dark:text-rose-400">
          {error}
        </div>
      )}

      {summary && (
        <div className="@container flex flex-col gap-4">
          {/* KPI summary strip */}
          <div className="grid grid-cols-2 @min-[540px]:grid-cols-3 @min-[900px]:grid-cols-6 gap-2.5">
            <KpiTile
              label={translate("Checked in")}
              value={summary.checkedIn}
              tone="emerald"
              sub={summary.totalClaimedToday > 0 ? `+${summary.totalClaimedToday}` : null}
            />
            <KpiTile
              label={translate("Already done")}
              value={summary.already}
              tone="sky"
            />
            <KpiTile
              label={translate("Pending")}
              value={summary.pending}
              tone={summary.pending > 0 ? "amber" : "default"}
            />
            <KpiTile
              label={translate("Need CAPTCHA")}
              value={summary.needCaptcha}
              tone={summary.needCaptcha > 0 ? "orange" : "default"}
            />
            <KpiTile
              label={translate("Failed")}
              value={summary.failed}
              tone={summary.failed > 0 ? "rose" : "default"}
            />
            <KpiTile
              label={translate("Auth cooling")}
              value={summary.cooling}
              tone={summary.cooling > 0 ? "slate" : "default"}
            />
          </div>

          {detailsOpen && (
            <>
              {/* Filter bar */}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  {[
                    { id: "all", label: "All" },
                    { id: "attention", label: "Needs attention", count: attentionTotal },
                    { id: "pending", label: "Pending", count: summary.pending },
                    { id: "done", label: "Done" },
                  ].map((tab) => {
                    const active = filter === tab.id;
                    return (
                      <button
                        key={tab.id}
                        type="button"
                        onClick={() => setFilter(tab.id)}
                        className={`rounded-full px-3 py-1 text-xs font-medium border transition-colors ${
                          active
                            ? "border-primary/40 bg-primary/10 text-primary"
                            : "border-border-subtle bg-surface text-text-muted hover:text-text-main"
                        }`}
                      >
                        {translate(tab.label)}
                        {typeof tab.count === "number" && tab.count > 0 && (
                          <span className="ml-1 tabular-nums opacity-80">{tab.count}</span>
                        )}
                      </button>
                    );
                  })}
                </div>
                <button
                  type="button"
                  onClick={() => setShowEmpty((v) => !v)}
                  className="text-xs text-text-muted hover:text-text-main transition-colors"
                >
                  {showEmpty ? translate("Hide empty items") : translate("Show empty items")}
                </button>
              </div>

              {/* Grouped per-provider compact cards */}
              {groups.length === 0 ? (
                <div className="rounded-[var(--radius-card)] border border-dashed border-border-subtle px-4 py-6 text-center text-xs text-text-muted">
                  {translate("No check-in items match the current filter.")}
                </div>
              ) : (
                <div className="flex flex-col gap-5">
                  {groups.map((group) => (
                    <SubGroup key={group.id} title={group.title} hint={group.hint}>
                      <div className="grid grid-cols-1 @min-[640px]:grid-cols-2 @min-[1020px]:grid-cols-3 gap-3 items-start">
                        {group.items.map(renderTile)}
                      </div>
                    </SubGroup>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      )}
    </Card>
  );
}
