"use client";

import { useState, useEffect, useCallback } from "react";
import Link from "next/link";
import { Button, Card, Toggle } from "@/shared/components";
import ProviderIcon from "@/shared/components/ProviderIcon";
import { onLocaleChange, translate } from "@/i18n/runtime";

const FOCUS_CLASSES =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500/35 focus-visible:ring-offset-2 focus-visible:ring-offset-surface";

// Status badge metadata — aligned to 10Router's semantic palette (green / blue /
// amber / red / neutral surface tokens) so the board matches the rest of the app.
export const STATUS_META = {
  "checked-in": {
    label: "Checked in",
    tone: "bg-green-500/10 text-green-600 dark:text-green-400 border-green-500/20",
    dot: "bg-green-500",
  },
  already: {
    label: "Already done",
    tone: "bg-blue-500/10 text-blue-600 dark:text-blue-400 border-blue-500/20",
    dot: "bg-blue-500",
  },
  pending: {
    label: "Pending",
    tone: "bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/20",
    dot: "bg-amber-500",
  },
  failed: {
    label: "Failed",
    tone: "bg-red-500/10 text-red-600 dark:text-red-400 border-red-500/20",
    dot: "bg-red-500",
  },
  need_captcha: {
    label: "Need CAPTCHA",
    tone: "bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/20",
    dot: "bg-amber-500",
  },
  cooling: {
    label: "Auth cooling",
    tone: "bg-surface-2 text-text-muted border-border",
    dot: "bg-text-muted",
  },
  wechat_required: {
    label: "Bind WeChat",
    tone: "bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/20",
    dot: "bg-amber-500",
  },
  "no-activity": {
    label: "No activity",
    tone: "bg-bg-alt text-text-muted border-border",
    dot: "bg-text-subtle",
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
    "Automatically claim daily campaign credits for Qoder and Qoder CN accounts (international requires device risk identity and is limited to one claim per device per day)",
  xiaohuanxiong:
    "Check SenseTime Raccoon daily points status (accounts requiring slider CAPTCHA are marked need_captcha for manual completion on the connection card)",
  loomy:
    "Automatically claim Loomy 2.0 daily check-in points (checks auth/points-summary first, never blind-claims; marks need_captcha when security verification is required)",
  "codebuddy-cn-compensation":
    "Automatically claim temporary campaign compensation and gifts for CodeBuddy CN accounts",
};

export const ATTENTION_STATUSES = new Set(["failed", "need_captcha", "cooling", "wechat_required"]);
export const DONE_STATUSES = new Set(["checked-in", "already", "no-activity"]);

export function formatClock(iso) {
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

function formatNumber(val) {
  const n = Number(val) || 0;
  return n.toLocaleString("en-US");
}

export function itemHasAttention(item) {
  return (
    item.counts.failed > 0 ||
    item.counts.needCaptcha > 0 ||
    item.counts.cooling > 0 ||
    item.counts.wechatRequired > 0
  );
}

// Group ordering: enabled tiles come first (healthy -> pending -> attention),
// disabled/auto-off tiles sink to the end (also healthy -> pending -> attention).
function itemSortRank(item) {
  const enabledOffset = item.enabled ? 0 : 3;
  if (itemHasAttention(item)) return enabledOffset + 2;
  if (item.counts?.pending > 0) return enabledOffset + 1;
  return enabledOffset;
}

function compareCheckinItems(a, b) {
  return itemSortRank(a) - itemSortRank(b);
}

function resolveCardIconProvider(item) {
  const accounts = Array.isArray(item.accounts) ? item.accounts : [];
  if (accounts.length > 0) {
    const distinct = new Set(accounts.map((a) => a.provider).filter(Boolean));
    if (distinct.size === 1) return [...distinct][0];
  }
  if (Array.isArray(item.providers) && item.providers[0]) return item.providers[0];
  return item.key;
}

function resolveFallbackText(label) {
  const clean = String(label || "?").trim();
  if (!clean) return "?";
  const words = clean.split(/\s+/).filter(Boolean);
  if (words.length >= 2) return `${words[0][0]}${words[1][0]}`.toUpperCase();
  return clean.slice(0, 2).toUpperCase();
}

export function summarizeIssues(counts) {
  const parts = [];
  if (counts.failed > 0) {
    parts.push(translate("Failed {count}").replace("{count}", String(counts.failed)));
  }
  if (counts.needCaptcha > 0) {
    parts.push(translate("CAPTCHA {count}").replace("{count}", String(counts.needCaptcha)));
  }
  if (counts.cooling > 0) {
    parts.push(translate("Cooling {count}").replace("{count}", String(counts.cooling)));
  }
  if (counts.wechatRequired > 0) {
    parts.push(translate("WeChat {count}").replace("{count}", String(counts.wechatRequired)));
  }
  return parts.join(" · ");
}

export function SegmentedProgressBar({ done = 0, pending = 0, attention = 0, total = 0, muted = false }) {
  const safeTotal = Math.max(0, Number(total) || 0);
  const donePct = safeTotal > 0 ? Math.min(100, (done / safeTotal) * 100) : 0;
  const pendingPct = safeTotal > 0 ? Math.min(100 - donePct, (pending / safeTotal) * 100) : 0;
  const attentionPct = safeTotal > 0 ? Math.min(100 - donePct - pendingPct, (attention / safeTotal) * 100) : 0;

  return (
    <div
      role="progressbar"
      aria-label={translate("Check-in progress")}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(donePct)}
      aria-valuetext={`${done} / ${safeTotal}`}
      className="h-2 w-full rounded-full bg-surface-2/80 overflow-hidden flex"
    >
      {donePct > 0 && (
        <div
          className={`h-full transition-all duration-300 motion-reduce:transition-none ${muted ? "bg-text-subtle/45" : "bg-green-500"}`}
          style={{ width: `${donePct}%` }}
        />
      )}
      {pendingPct > 0 && (
        <div
          className={`h-full transition-all duration-300 motion-reduce:transition-none ${muted ? "bg-amber-500/40" : "bg-amber-500"}`}
          style={{ width: `${pendingPct}%` }}
        />
      )}
      {attentionPct > 0 && (
        <div
          className={`h-full transition-all duration-300 motion-reduce:transition-none ${muted ? "bg-red-500/45" : "bg-red-500"}`}
          style={{ width: `${attentionPct}%` }}
        />
      )}
    </div>
  );
}

// Compact overview tile: icon and label establish the scan path, while the
// value and its supporting detail stay visually distinct at dashboard density.
function KpiTile({ icon, label, value, valueSuffix, badge, badgeTone = "default", valueTone = "default", sub, progress }) {
  const tones = {
    default: "text-text-main",
    green: "text-green-600 dark:text-green-400",
    blue: "text-blue-600 dark:text-blue-400",
    amber: "text-amber-600 dark:text-amber-400",
    red: "text-red-600 dark:text-red-400",
    muted: "text-text-muted",
  };
  const badgeTones = {
    default: "bg-surface-2 text-text-muted border-border-subtle",
    green: "bg-green-500/10 text-green-600 dark:text-green-400 border-green-500/20",
    red: "bg-red-500/10 text-red-600 dark:text-red-400 border-red-500/20",
    amber: "bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/20",
  };
  return (
    <div className="relative min-w-0 overflow-hidden rounded-[var(--radius-pill)] border border-border-subtle bg-bg px-4 py-3.5 flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2 min-w-0">
        <div className="flex items-center gap-2 min-w-0">
          {icon && (
            <span aria-hidden="true" className="material-symbols-outlined text-[17px] text-text-muted shrink-0">
              {icon}
            </span>
          )}
          <span className="text-[11px] font-medium text-text-muted leading-tight truncate">{label}</span>
        </div>
        {badge && (
          <span className={`shrink-0 text-[10px] font-medium px-1.5 py-0.5 rounded-full border leading-none whitespace-nowrap ${badgeTones[badgeTone]}`}>
            {badge}
          </span>
        )}
      </div>
      <div className="flex items-baseline gap-1.5 min-w-0">
        <span className={`text-[26px] font-semibold tabular-nums leading-none tracking-tight ${tones[valueTone]}`}>
          {value}
        </span>
        {valueSuffix && (
          <span className="text-xs font-medium tabular-nums text-text-muted leading-none">
            {valueSuffix}
          </span>
        )}
      </div>
      {progress}
      {sub && (
        <span className="text-[11px] text-text-muted leading-tight truncate tabular-nums" title={sub}>
          {sub}
        </span>
      )}
    </div>
  );
}

function CheckinSkeleton() {
  return (
    <div className="flex flex-col gap-3.5" role="status" aria-label={translate("Loading check-in status...")}>
      <span className="sr-only">{translate("Loading check-in status...")}</span>
      <div className="grid grid-cols-2 @min-[740px]:grid-cols-4 gap-2.5">
        {["accounts", "completed", "credits", "issues"].map((key) => (
          <div key={key} className="h-[116px] rounded-[var(--radius-pill)] border border-border-subtle bg-bg p-4">
            <div className="h-3 w-20 rounded-full bg-surface-2 animate-pulse motion-reduce:animate-none" />
            <div className="mt-4 h-7 w-16 rounded-lg bg-surface-2 animate-pulse motion-reduce:animate-none" />
            <div className="mt-4 h-2 w-full rounded-full bg-surface-2 animate-pulse motion-reduce:animate-none" />
          </div>
        ))}
      </div>
      <div className="grid grid-cols-1 @min-[500px]:grid-cols-2 @min-[740px]:grid-cols-3 gap-3">
        {["first", "second", "third"].map((key) => (
          <div key={key} className="h-48 rounded-[var(--radius-pill)] border border-border-subtle bg-bg animate-pulse motion-reduce:animate-none" />
        ))}
      </div>
    </div>
  );
}

export function AccountRow({ acc, itemKey }) {
  const meta = STATUS_META[acc.status] || STATUS_META.pending;
  const clock = formatClock(acc.at);
  const providerHref = `/dashboard/providers/${acc.provider}`;
  return (
    <div className="flex flex-col gap-1 py-2 border-t border-border-subtle first:border-t-0 first:pt-1">
      <div className="flex items-center justify-between gap-2 min-w-0">
        <div className="flex items-center gap-1.5 min-w-0">
          <span className={`size-1.5 rounded-full shrink-0 ${meta.dot}`} />
          <span className="text-xs font-medium text-text-main truncate" title={acc.name}>
            {acc.name}
          </span>
          {acc.isActive === false && (
            <span
              className="text-[10px] px-1.5 py-0.5 rounded-full border border-border bg-bg-alt text-text-muted shrink-0"
              title={translate("Paused from inference routing, still checked in daily")}
            >
              {translate("Disabled")}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {acc.claimedAmount > 0 && (
            <span className="text-[11px] font-medium text-green-600 dark:text-green-400 tabular-nums">
              +{formatNumber(acc.claimedAmount)}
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
 * dashboard with the 11 daily auto check-in / credit-claim toggles using
 * 10Router's shared Card / Button / Toggle components, real provider logos,
 * segmented progress bars, and warm semantic palette.
 * Every provider tile defaults to collapsed. Standalone campaign rewards
 * (CodeBuddy CN compensation) live exclusively inside the
 * Standalone switches section below.
 */
export default function CheckinStatusCard({ settingsVersion, onSettingChange, onSnapshotChange }) {
  const [snapshot, setSnapshot] = useState(null);
  const [loading, setLoading] = useState(true);
  const [runningKey, setRunningKey] = useState(null); // "__all__" | itemKey | null
  const [togglingKey, setTogglingKey] = useState(null); // itemKey | null
  const [error, setError] = useState("");
  const [detailsOpen, setDetailsOpen] = useState(true);
  const [filter, setFilter] = useState("all"); // all | attention | pending | done
  const [sliceFilter, setSliceFilter] = useState("all"); // all | sign-in | granted
  const [showEmpty, setShowEmpty] = useState(false);
  const [expanded, setExpanded] = useState({});
  // Re-render computed strings like "{on} of {total} enabled" when locale changes.
  const [, setLocaleTick] = useState(0);

  useEffect(() => onLocaleChange(() => setLocaleTick((t) => t + 1)), []);

  const commitSnapshot = useCallback(
    (next) => {
      setSnapshot(next);
      if (typeof onSnapshotChange === "function") onSnapshotChange(next);
    },
    [onSnapshotChange]
  );

  const loadStatus = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const res = await fetch("/api/checkin/status", { cache: "no-store" });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      commitSnapshot(data);
    } catch (err) {
      setError(err?.message || translate("Failed to load check-in status"));
    } finally {
      setLoading(false);
    }
  }, [commitSnapshot]);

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
          commitSnapshot(data);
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
  }, [settingsVersion, commitSnapshot]);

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
      if (data?.snapshot) commitSnapshot(data.snapshot);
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
        const nextSnap = {
          ...prev,
          items: nextItems,
          summary: {
            ...prev.summary,
            enabledItems: dailyEnabled,
          },
        };
        if (typeof onSnapshotChange === "function") onSnapshotChange(nextSnap);
        return nextSnap;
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
  const dailyItems = allItems.filter((item) => item.slice !== "standalone");
  const lastRunClock = formatClock(summary?.lastRunAt);

  const matchesFilter = (item) => {
    if (filter === "attention") return itemHasAttention(item);
    if (filter === "pending") return item.counts.pending > 0;
    if (filter === "done") return item.counts.total > 0 && item.counts.pending === 0 && !itemHasAttention(item);
    return true;
  };

  // Visibility rule (before status / slice tabs): standalone campaign rewards
  // are surfaced exclusively in the Standalone switches section below.
  const baseVisibleItems = dailyItems.filter((item) => {
    if (!showEmpty && item.counts.total === 0 && !item.enabled) return false;
    return true;
  });

  const hiddenEmptyCount = dailyItems.filter(
    (item) => item.counts.total === 0 && !item.enabled
  ).length;

  const visibleItems = baseVisibleItems.filter(matchesFilter);

  const signInItems = visibleItems.filter((i) => i.slice === "sign-in").sort(compareCheckinItems);
  const grantedItems = visibleItems.filter((i) => i.slice === "granted").sort(compareCheckinItems);

  // Unified 4-column ordered grid eliminates mid-grid orphan holes across groups.
  const gridItems =
    sliceFilter === "sign-in"
      ? signInItems
      : sliceFilter === "granted"
        ? grantedItems
        : [...visibleItems].sort(compareCheckinItems);

  const sliceTabs = [
    {
      id: "all",
      label: translate("All types"),
      title: undefined,
      count: visibleItems.length,
    },
    {
      id: "sign-in",
      label: translate("Daily sign-in"),
      title: translate("the account checks in; the scheduler posts the sign-in endpoint"),
      count: signInItems.length,
    },
    {
      id: "granted",
      label: translate("Auto grant"),
      title: translate("Granted daily, nothing to press"),
      count: grantedItems.length,
    },
  ].filter((tab) => tab.id === "all" || tab.count > 0 || sliceFilter === tab.id);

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

  const doneTotal =
    (summary?.checkedIn || 0) +
    (summary?.already || 0) +
    (summary?.noActivity || 0);

  const totalAccounts = summary?.totalAccounts || 0;
  const completionRate = totalAccounts > 0 ? Math.round((doneTotal / totalAccounts) * 100) : 0;

  const topEarner = dailyItems
    .filter((i) => i.claimedToday > 0)
    .sort((a, b) => b.claimedToday - a.claimedToday)[0];

  const trackedSub = summary
    ? [
        summary.disabledAccounts > 0
          ? translate("{count} disabled included").replace("{count}", String(summary.disabledAccounts))
          : null,
        translate("{count} active channels").replace("{count}", String(summary.enabledItems)),
      ]
        .filter(Boolean)
        .join(" · ")
    : "";

  const completedSub = summary
    ? summary.pending > 0 || summary.failed > 0
      ? translate("Pending {pending} · Failed {failed}")
          .replace("{pending}", String(summary.pending))
          .replace("{failed}", String(summary.failed))
      : attentionTotal > 0
        ? summarizeIssues(summary)
        : translate("Checked in {ok} · Already {already}")
            .replace("{ok}", String(summary.checkedIn))
            .replace("{already}", String(summary.already))
    : "";

  const creditsSub = summary
    ? topEarner
      ? translate("Top: {name} +{amount}")
          .replace("{name}", translate(topEarner.label))
          .replace("{amount}", formatNumber(topEarner.claimedToday))
      : summary.totalClaimedToday > 0
        ? translate("Completion rate {rate}%").replace("{rate}", String(completionRate))
        : `${translate("Completion rate {rate}%").replace("{rate}", String(completionRate))} · ${translate("No new credits yet")}`
    : "";

  const issueBreakdown = summary ? summarizeIssues(summary) : "";
  const issuesSub = summary
    ? attentionTotal > 0
      ? [issueBreakdown, lastRunClock ? `${translate("Last run")} ${lastRunClock}` : null]
          .filter(Boolean)
          .join(" · ")
      : [translate("No issues"), lastRunClock ? `${translate("Last run")} ${lastRunClock}` : null]
          .filter(Boolean)
          .join(" · ")
    : "";

  const enabledSummary = summary
    ? translate("{on} of {total} enabled")
        .replace("{on}", String(summary.enabledItems))
        .replace("{total}", String(summary.totalItems))
    : "";

  const renderTile = (item) => {
    const open = isExpanded(item);
    const attention = itemHasAttention(item);
    const hasPending = item.counts.pending > 0;
    const runningThis = runningKey === item.key;
    const togglingThis = togglingKey === item.key;
    const isGranted = item.slice === "granted";
    const descKey = ITEM_DESCRIPTIONS[item.key];
    const desc = descKey ? translate(descKey) : "";
    const doneCount = item.accounts.filter((a) => DONE_STATUSES.has(a.status)).length;
    const attentionCount = item.accounts.filter((a) => ATTENTION_STATUSES.has(a.status)).length;
    const canExpand = Boolean(desc) || item.accounts.length > 0;
    const iconProvider = resolveCardIconProvider(item);
    const labelText = translate(item.label);
    const itemClock = formatClock(item.lastRunAt);
    const detailsId = `checkin-details-${item.key}`;

    let cardTone = "border-border-subtle bg-surface shadow-[var(--shadow-soft)] hover:border-brand-500/25 hover:shadow-[var(--shadow-card)]";
    if (!item.enabled) {
      cardTone = attention
        ? "border-red-500/25 bg-bg-alt/70 hover:border-red-500/40"
        : "border-border-subtle bg-bg-alt/60 hover:border-border";
    } else if (attention) {
      cardTone = "border-red-500/35 bg-red-500/[0.03] shadow-[var(--shadow-soft)] hover:border-red-500/50";
    } else if (hasPending) {
      cardTone = "border-amber-500/30 bg-amber-500/[0.025] shadow-[var(--shadow-soft)] hover:border-amber-500/45";
    }

    let statusText = translate("All done");
    let statusBadgeClass = "border-green-500/20 bg-green-500/10 text-green-600 dark:text-green-400";
    let statusIcon = "check_circle";
    if (attentionCount > 0) {
      const compactIssues = summarizeIssues(item.counts);
      statusText = compactIssues || translate("{count} need attention").replace("{count}", String(attentionCount));
      statusBadgeClass = "border-red-500/20 bg-red-500/10 text-red-600 dark:text-red-400";
      statusIcon = "error";
    } else if (!item.enabled) {
      const suffix = hasPending
        ? translate("Pending {count}").replace("{count}", String(item.counts.pending))
        : item.counts.disabled > 0
          ? translate("{count} disabled").replace("{count}", String(item.counts.disabled))
          : "";
      statusText = suffix ? `${translate("Auto OFF")} · ${suffix}` : translate("Auto OFF");
      statusBadgeClass = "border-border bg-surface-2 text-text-muted";
      statusIcon = "pause_circle";
    } else if (hasPending) {
      statusText = translate("Pending {count}").replace("{count}", String(item.counts.pending));
      statusBadgeClass = "border-amber-500/20 bg-amber-500/10 text-amber-600 dark:text-amber-400";
      statusIcon = "schedule";
    } else if (item.counts.total === 0) {
      statusText = translate("No accounts tracked yet");
      statusBadgeClass = "border-border bg-surface-2 text-text-muted";
      statusIcon = "info";
    }

    const lastRunMeta = itemClock || "—";
    const statusDisplay =
      item.counts.disabled > 0 && item.enabled
        ? `${statusText} · ${translate("{count} disabled").replace("{count}", String(item.counts.disabled))}`
        : statusText;

    const accountLabel = translate("{count} accounts").replace("{count}", String(item.counts.total));

    return (
      <div
        key={item.key}
        title={desc || undefined}
        aria-busy={runningThis || togglingThis}
        className={`group relative self-start min-w-0 rounded-[var(--radius-pill)] border p-4 transition-all duration-200 motion-reduce:transition-none focus-within:ring-2 focus-within:ring-brand-500/20 ${cardTone}`}
      >
        {/* Provider identity and current state are visible before any metrics. */}
        <div className="flex items-start justify-between gap-2 min-w-0">
          <div className="flex items-center gap-2.5 min-w-0 flex-1">
            <div className="size-9 rounded-[12px] border border-border-subtle bg-bg flex items-center justify-center shrink-0 overflow-hidden shadow-[var(--shadow-soft)]">
              <ProviderIcon
                providerId={iconProvider}
                alt={labelText}
                size={24}
                fallbackText={resolveFallbackText(item.label)}
                fallbackColor="var(--color-primary)"
                className="size-6 object-contain"
              />
            </div>
            <div className="min-w-0 flex-1">
              <p className="font-semibold text-sm text-text-main leading-tight truncate" title={labelText}>
                {labelText}
              </p>
              <div className="mt-1 flex items-center gap-1.5 min-w-0 flex-wrap">
                <span className="text-[10px] text-text-muted tabular-nums leading-tight whitespace-nowrap">
                  {accountLabel}
                </span>
                {isGranted && (
                  <span
                    title={translate("Granted daily, nothing to press")}
                    className="text-[9px] font-medium px-1.5 py-[1px] rounded-full bg-surface-2 text-text-muted border border-border-subtle leading-tight whitespace-nowrap"
                  >
                    {translate("Auto grant")}
                  </span>
                )}
              </div>
            </div>
          </div>

          <span
            title={statusDisplay}
            className={`inline-flex max-w-[46%] min-w-0 items-center gap-1 rounded-full border px-2 py-1 text-[10px] font-medium leading-none ${statusBadgeClass}`}
          >
            <span aria-hidden="true" className="material-symbols-outlined text-[13px] shrink-0">
              {statusIcon}
            </span>
            <span className="truncate tabular-nums">{statusDisplay}</span>
          </span>
        </div>

        {/* The ratio is the primary metric; the bar explains its composition. */}
        <div className="mt-4 rounded-[12px] bg-bg/75 px-3 py-3">
          <div className="flex items-end justify-between gap-2 mb-2.5">
            <span className="text-[11px] text-text-muted leading-none">{translate("Progress")}</span>
            <div className="flex items-baseline gap-1 tabular-nums leading-none">
              <span className="text-[22px] font-semibold tracking-tight text-text-main">{doneCount}</span>
              <span className="text-xs font-medium text-text-muted">/ {item.counts.total}</span>
            </div>
          </div>
          <SegmentedProgressBar
            done={doneCount}
            pending={item.counts.pending}
            attention={attentionCount}
            total={item.counts.total}
            muted={!item.enabled}
          />
        </div>

        {/* Secondary metadata shares one row instead of repeating a status list. */}
        <div className="mt-3 grid grid-cols-2 gap-3 text-[11px] leading-snug">
          <div className="min-w-0">
            <span className="flex items-center gap-1 text-[10px] text-text-muted">
              <span aria-hidden="true" className="material-symbols-outlined text-[13px]">toll</span>
              {translate("Credits today")}
            </span>
            <p
              className={`mt-1 tabular-nums truncate ${
                item.claimedToday > 0
                  ? "text-green-600 dark:text-green-400 font-semibold"
                  : "text-text-muted"
              }`}
            >
              {item.claimedToday > 0 ? `+${formatNumber(item.claimedToday)}` : "—"}
            </p>
          </div>
          <div className="min-w-0 text-right">
            <span className="flex items-center justify-end gap-1 text-[10px] text-text-muted">
              <span aria-hidden="true" className="material-symbols-outlined text-[13px]">schedule</span>
              {translate("Last run")}
            </span>
            <p className="mt-1 text-text-main tabular-nums truncate">{lastRunMeta}</p>
          </div>
        </div>

        {/* Automation is separated from one-off actions to prevent mode confusion. */}
        <div className="mt-4 pt-3 border-t border-border-subtle flex flex-wrap items-center justify-between gap-2">
          <div
            aria-busy={togglingThis}
            title={
              item.enabled
                ? translate("Click to disable auto check-in")
                : translate("Click to enable auto check-in")
            }
            className="inline-flex min-h-8 items-center gap-1.5"
          >
            <span className="text-[10px] text-text-muted whitespace-nowrap">{translate("Auto check-in")}</span>
            {togglingThis && (
              <span aria-hidden="true" className="material-symbols-outlined text-[13px] text-primary animate-spin motion-reduce:animate-none">
                progress_activity
              </span>
            )}
            <Toggle
              size="sm"
              checked={item.enabled}
              disabled={Boolean(togglingKey)}
              onChange={() => toggleAuto(item)}
              aria-label={`${labelText} · ${translate("Auto check-in")}`}
            />
          </div>

          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => runCheckin(item.key, false)}
              disabled={Boolean(runningKey) || item.counts.total === 0}
              title={translate("Run pending accounts for this provider")}
              className={`inline-flex min-h-8 items-center gap-1 rounded-[8px] px-2 py-1 text-[11px] font-medium text-text-muted hover:text-primary hover:bg-primary/5 transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${FOCUS_CLASSES}`}
            >
              <span aria-hidden="true" className={`material-symbols-outlined text-[14px] ${runningThis ? "animate-spin motion-reduce:animate-none" : ""}`}>
                {runningThis ? "progress_activity" : "play_arrow"}
              </span>
              <span>{runningThis ? translate("Running...") : translate("Retry check-in")}</span>
            </button>
            {canExpand && (
              <button
                type="button"
                aria-expanded={open}
                aria-controls={detailsId}
                onClick={() => toggleExpand(item.key, open)}
                title={open ? translate("Collapse accounts") : translate("Expand accounts")}
                className={`inline-flex min-h-8 items-center gap-0.5 rounded-[8px] px-2 py-1 text-[11px] font-medium text-text-muted hover:text-text-main hover:bg-surface-2 transition-colors cursor-pointer ${FOCUS_CLASSES}`}
              >
                <span>{open ? translate("Collapse") : translate("View details")}</span>
                <span aria-hidden="true" className="material-symbols-outlined text-[15px]">
                  {open ? "expand_less" : "expand_more"}
                </span>
              </button>
            )}
          </div>
        </div>

        {open && canExpand && (
          <div id={detailsId} className="mt-3 pt-3 border-t border-border-subtle">
            {desc && (
              <p className={`text-[11px] leading-relaxed text-text-muted ${item.accounts.length > 0 ? "mb-2" : ""}`}>
                {desc}
              </p>
            )}
            {item.accounts.length > 0 ? (
              <div className={desc ? "pt-1 border-t border-border-subtle" : ""}>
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
      <div className="@container" role="region" aria-busy={loading} aria-labelledby="checkin-status-title">
      <div className="flex flex-col gap-4 @min-[900px]:flex-row @min-[900px]:items-center @min-[900px]:justify-between mb-5">
        <div className="flex items-center gap-3 min-w-0">
          <div className="size-11 rounded-[14px] flex items-center justify-center shrink-0 bg-primary/10 text-primary ring-1 ring-inset ring-primary/10">
            <span aria-hidden="true" className="material-symbols-outlined text-[22px]">fact_check</span>
          </div>
          <div className="min-w-0">
            <h3 id="checkin-status-title" className="text-base sm:text-lg font-semibold leading-snug text-text-main tracking-tight">
              {translate("Today's check-in status / daily check-in")}
            </h3>
            <p className="text-xs text-text-muted mt-1 tabular-nums">
              {summary
                ? [
                    summary.disabledAccounts > 0
                      ? translate("{count} disabled included").replace("{count}", String(summary.disabledAccounts))
                      : null,
                    lastRunClock ? `${translate("Last run")} ${lastRunClock}` : null,
                  ].filter(Boolean).join(" · ") || enabledSummary
                : loading
                  ? translate("Loading check-in status...")
                  : translate("Failed to load check-in status")}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {enabledSummary && (
            <span className="inline-flex h-8 items-center gap-1.5 rounded-full border border-border-subtle bg-bg px-2.5 text-[11px] text-text-muted tabular-nums mr-1">
              <span aria-hidden="true" className="material-symbols-outlined text-[15px] text-primary">toggle_on</span>
              {enabledSummary}
            </span>
          )}
          <Button
            type="button"
            variant="secondary"
            size="sm"
            icon="refresh"
            loading={loading}
            onClick={loadStatus}
            disabled={Boolean(runningKey)}
            title={translate("Refresh status")}
            className={`h-8 rounded-[10px] ${FOCUS_CLASSES}`}
          >
            {translate("Refresh")}
          </Button>
          <Button
            type="button"
            variant="primary"
            size="sm"
            icon="play_arrow"
            loading={runningKey === "__all__"}
            onClick={() => runCheckin(null, false)}
            disabled={Boolean(runningKey) || !summary || summary.enabledItems === 0}
            title={translate("Run pending or failed check-ins for enabled automations")}
            className={`h-8 rounded-[10px] ${FOCUS_CLASSES}`}
          >
            {runningKey === "__all__" ? translate("Running...") : translate("Run pending")}
          </Button>
          {summary && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              icon={detailsOpen ? "expand_less" : "expand_more"}
              aria-expanded={detailsOpen}
              aria-controls="checkin-details-panel"
              onClick={() => setDetailsOpen((v) => !v)}
              title={detailsOpen ? translate("Collapse list") : translate("Expand list")}
              className={`h-8 rounded-[10px] ${FOCUS_CLASSES}`}
            >
              {detailsOpen ? translate("Collapse list") : translate("Expand list")}
            </Button>
          )}
        </div>
      </div>

      {error && (
        <div role="alert" className="mb-4 flex flex-wrap items-center gap-2 rounded-[var(--radius-pill)] border border-red-500/30 bg-red-500/5 px-3 py-2.5 text-xs text-red-600 dark:text-red-400">
          <span aria-hidden="true" className="material-symbols-outlined text-[17px] shrink-0">error</span>
          <span className="min-w-0 flex-1 break-words">{error}</span>
          <button
            type="button"
            onClick={loadStatus}
            disabled={loading || Boolean(runningKey)}
            className={`inline-flex min-h-7 items-center gap-1 rounded-[8px] px-2 font-medium hover:bg-red-500/10 disabled:opacity-50 ${FOCUS_CLASSES}`}
          >
            <span aria-hidden="true" className="material-symbols-outlined text-[14px]">refresh</span>
            {translate("Retry")}
          </button>
        </div>
      )}

      {loading && !summary && <CheckinSkeleton />}

      {summary && (
        <div className="flex flex-col gap-4">
          {/* 4-column high-density KPI overview strip */}
          <div className="grid grid-cols-2 @min-[740px]:grid-cols-4 gap-2.5">
            <KpiTile
              icon="group"
              label={translate("Accounts tracked")}
              value={summary.totalAccounts}
              sub={trackedSub}
            />
            <KpiTile
              icon="task_alt"
              label={translate("Completed today")}
              value={doneTotal}
              valueSuffix={`/ ${summary.totalAccounts}`}
              valueTone={
                summary.totalAccounts > 0 && doneTotal === summary.totalAccounts
                  ? "green"
                  : "default"
              }
              progress={
                <SegmentedProgressBar
                  done={doneTotal}
                  pending={summary.pending}
                  attention={attentionTotal}
                  total={summary.totalAccounts}
                />
              }
              sub={completedSub}
            />
            <KpiTile
              icon="toll"
              label={translate("Credits today")}
              value={
                summary.totalClaimedToday > 0
                  ? `+${formatNumber(summary.totalClaimedToday)}`
                  : "0"
              }
              valueTone={summary.totalClaimedToday > 0 ? "green" : "muted"}
              sub={creditsSub}
            />
            <KpiTile
              icon="priority_high"
              label={translate("Attention / issues")}
              value={attentionTotal}
              valueTone={attentionTotal > 0 ? "red" : "green"}
              badge={attentionTotal > 0 ? translate("Needs attention") : translate("All clear")}
              badgeTone={attentionTotal > 0 ? "red" : "green"}
              sub={issuesSub}
            />
          </div>

          {detailsOpen && (
            <div id="checkin-details-panel" className="flex flex-col gap-3.5">
              {/* Status and type filters have separate scan paths and clear result feedback. */}
              <div className="rounded-[var(--radius-pill)] border border-border-subtle bg-bg/70 p-2.5 flex flex-col gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="w-8 shrink-0 text-[10px] font-medium tracking-wide text-text-muted">{translate("Status")}</span>
                  <div role="group" aria-label={translate("Status")} className="flex flex-wrap items-center gap-1">
                    {[
                      { id: "all", label: "All" },
                      { id: "attention", label: "Needs attention", count: attentionTotal, tone: "red" },
                      { id: "pending", label: "Pending", count: summary.pending, tone: "amber" },
                      { id: "done", label: "Done" },
                    ].map((tab) => {
                      const active = filter === tab.id;
                      const countClass =
                        active
                          ? "opacity-90"
                          : tab.tone === "red"
                            ? "text-red-600 dark:text-red-400 font-semibold"
                            : tab.tone === "amber"
                              ? "text-amber-600 dark:text-amber-400 font-semibold"
                              : "opacity-75";
                      return (
                        <button
                          key={tab.id}
                          type="button"
                          aria-pressed={active}
                          onClick={() => setFilter(tab.id)}
                          className={`min-h-8 rounded-[9px] px-2.5 py-1 text-[11px] font-medium border transition-colors cursor-pointer whitespace-nowrap ${FOCUS_CLASSES} ${
                            active
                              ? "border-primary/35 bg-primary/10 text-primary shadow-[var(--shadow-soft)]"
                              : "border-transparent bg-transparent text-text-muted hover:text-text-main hover:bg-surface-2"
                          }`}
                        >
                          {translate(tab.label)}
                          {typeof tab.count === "number" && tab.count > 0 && (
                            <span className={`ml-1 tabular-nums ${countClass}`}>{tab.count}</span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                  <button
                    type="button"
                    aria-pressed={showEmpty}
                    onClick={() => setShowEmpty((v) => !v)}
                    className={`ml-auto inline-flex min-h-8 items-center gap-1 rounded-[9px] px-2 py-1 text-[11px] text-text-muted hover:text-text-main hover:bg-surface-2 transition-colors cursor-pointer whitespace-nowrap tabular-nums ${FOCUS_CLASSES}`}
                  >
                    <span aria-hidden="true" className="material-symbols-outlined text-[14px]">
                      {showEmpty ? "visibility_off" : "visibility"}
                    </span>
                    {showEmpty
                      ? translate("Hide empty items")
                      : `${translate("Show empty items")}${hiddenEmptyCount > 0 ? ` (${hiddenEmptyCount})` : ""}`}
                  </button>
                </div>

                <div className="flex flex-wrap items-center gap-2 border-t border-border-subtle pt-2">
                  <span className="w-8 shrink-0 text-[10px] font-medium tracking-wide text-text-muted">{translate("Type")}</span>
                  <div role="group" aria-label={translate("Type")} className="flex flex-wrap items-center gap-1">
                    {sliceTabs.map((tab) => {
                      const active = sliceFilter === tab.id;
                      return (
                        <button
                          key={tab.id}
                          type="button"
                          aria-pressed={active}
                          title={tab.title}
                          onClick={() => setSliceFilter(tab.id)}
                          className={`min-h-8 rounded-[9px] px-2.5 py-1 text-[11px] font-medium border transition-colors cursor-pointer whitespace-nowrap ${FOCUS_CLASSES} ${
                            active
                              ? "border-border bg-surface text-text-main shadow-[var(--shadow-soft)]"
                              : "border-transparent bg-transparent text-text-muted hover:text-text-main hover:bg-surface-2"
                          }`}
                        >
                          {tab.label}
                          <span className="ml-1 tabular-nums text-[10px] opacity-70">{tab.count}</span>
                        </button>
                      );
                    })}
                  </div>
                  <span aria-live="polite" className="ml-auto text-[11px] text-text-muted whitespace-nowrap tabular-nums">
                    {gridItems.length} {translate("providers")}
                  </span>
                </div>
              </div>

              {/* Unified responsive 4-column card grid */}
              {gridItems.length === 0 ? (
                <div role="status" className="rounded-[var(--radius-pill)] border border-dashed border-border bg-bg px-4 py-8 text-center">
                  <div className="mx-auto size-10 rounded-full bg-surface-2 text-text-muted flex items-center justify-center">
                    <span aria-hidden="true" className="material-symbols-outlined text-[20px]">filter_alt_off</span>
                  </div>
                  <p className="mt-3 text-xs text-text-muted">{translate("No check-in items match the current filter.")}</p>
                  <button
                    type="button"
                    onClick={() => {
                      setFilter("all");
                      setSliceFilter("all");
                      setShowEmpty(true);
                    }}
                    className={`mt-3 inline-flex min-h-8 items-center gap-1 rounded-[9px] border border-border bg-surface px-3 text-[11px] font-medium text-text-main hover:border-primary/35 hover:text-primary ${FOCUS_CLASSES}`}
                  >
                    <span aria-hidden="true" className="material-symbols-outlined text-[14px]">filter_alt_off</span>
                    {translate("Clear filters")}
                  </button>
                </div>
              ) : (
                <div className="grid grid-cols-1 @min-[500px]:grid-cols-2 @min-[740px]:grid-cols-3 @min-[960px]:grid-cols-4 gap-3 items-start">
                  {gridItems.map(renderTile)}
                </div>
              )}
            </div>
          )}
        </div>
      )}
      </div>
    </Card>
  );
}
