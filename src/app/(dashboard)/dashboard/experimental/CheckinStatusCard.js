"use client";

import { useState, useEffect, useCallback } from "react";
import Link from "next/link";
import { Button, Card, Toggle } from "@/shared/components";
import ProviderIcon from "@/shared/components/ProviderIcon";
import { onLocaleChange, translate } from "@/i18n/runtime";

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
  "zcode-cn-campaign":
    "Discover and direct-claim ZCode campaign packages without CAPTCHA (covers CN and international accounts with a ZCode JWT; marks need_captcha when verification is required — finish manually in ZCode client or CreditDaddy). ZCode Free proxy lines are excluded.",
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
    <div className="h-1.5 w-full rounded-full bg-surface-2 overflow-hidden flex">
      {donePct > 0 && (
        <div
          className={`h-full transition-all duration-300 ${muted ? "bg-text-subtle/45" : "bg-green-500"}`}
          style={{ width: `${donePct}%` }}
        />
      )}
      {pendingPct > 0 && (
        <div
          className={`h-full transition-all duration-300 ${muted ? "bg-amber-500/40" : "bg-amber-500"}`}
          style={{ width: `${pendingPct}%` }}
        />
      )}
      {attentionPct > 0 && (
        <div
          className={`h-full transition-all duration-300 ${muted ? "bg-red-500/45" : "bg-red-500"}`}
          style={{ width: `${attentionPct}%` }}
        />
      )}
    </div>
  );
}

// Compact high-density overview tile aligned to 10Router's warm inset surface.
function KpiTile({ label, value, valueSuffix, badge, badgeTone = "default", valueTone = "default", sub, progress }) {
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
    <div className="rounded-[var(--radius-pill)] border border-border-subtle bg-bg px-3.5 py-3 flex flex-col justify-between gap-1.5 min-w-0">
      <div className="flex items-center justify-between gap-2 min-w-0">
        <span className="text-[11px] font-medium text-text-muted leading-tight truncate">{label}</span>
        {badge && (
          <span className={`shrink-0 text-[10px] font-medium px-1.5 py-0.5 rounded-full border leading-none whitespace-nowrap ${badgeTones[badgeTone]}`}>
            {badge}
          </span>
        )}
      </div>
      <div className="flex items-baseline gap-1 min-w-0">
        <span className={`text-[22px] font-semibold tabular-nums leading-none tracking-tight ${tones[valueTone]}`}>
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

export function AccountRow({ acc, itemKey }) {
  const meta = STATUS_META[acc.status] || STATUS_META.pending;
  const clock = formatClock(acc.at);
  const providerHref = `/dashboard/providers/${acc.provider}`;
  const zcodePlans =
    itemKey === "zcode-cn-campaign" && Array.isArray(acc.plans) ? acc.plans : [];
  const planChips = zcodePlans.filter((p) => {
    if (!p?.name || !p.ok) return false;
    const startMs = p.startsAt ? Date.parse(p.startsAt) : NaN;
    const isPending = Number.isFinite(startMs) && startMs > Date.now();
    // Avoid duplicating a plan already spelled out in acc.message unless it has a pending ETA.
    return isPending || !acc.message || !acc.message.includes(p.name);
  });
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
      {planChips.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 pl-3">
          {planChips.map((plan, idx) => {
            const startMs = plan.startsAt ? Date.parse(plan.startsAt) : NaN;
            const eta = Number.isFinite(startMs) && startMs > Date.now() ? formatClock(plan.startsAt) : "";
            return (
              <span
                key={`${plan.name}-${idx}`}
                className="inline-flex items-center gap-1 rounded-full border border-amber-500/25 bg-amber-500/10 px-2 py-0.5 text-[10px] font-medium text-amber-600 dark:text-amber-400"
              >
                <span>{plan.name}</span>
                {eta && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="tabular-nums">
                      {translate("{time} arrives").replace("{time}", eta)}
                    </span>
                  </>
                )}
              </span>
            );
          })}
        </div>
      )}
      {(acc.message || clock || (itemKey === "xiaohuanxiong" && acc.status === "need_captcha") || (itemKey === "zcode-cn-campaign" && acc.status === "need_captcha")) && (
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
            {itemKey === "zcode-cn-campaign" && acc.status === "need_captcha" && (
              <>
                {acc.message ? " · " : ""}
                <span className="text-amber-600 dark:text-amber-400">
                  {translate("Complete CAPTCHA in ZCode client or CreditDaddy")}
                </span>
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
 * (CodeBuddy CN compensation, ZCode campaign) live exclusively inside the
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

    let cardTone = "border-border-subtle bg-surface shadow-[var(--shadow-soft)] hover:border-border";
    if (!item.enabled) {
      cardTone = attention
        ? "border-red-500/25 bg-bg-alt/70 opacity-85 hover:opacity-100"
        : "border-border-subtle bg-bg-alt/70 opacity-80 hover:opacity-100";
    } else if (attention) {
      cardTone = "border-red-500/35 bg-surface shadow-[var(--shadow-soft)] hover:border-red-500/50";
    } else if (hasPending) {
      cardTone = "border-amber-500/30 bg-surface shadow-[var(--shadow-soft)] hover:border-amber-500/45";
    }

    let statusText = translate("All done");
    let statusClass = "text-green-600 dark:text-green-400 font-medium";
    if (attentionCount > 0) {
      const compactIssues = summarizeIssues(item.counts);
      statusText = compactIssues || translate("{count} need attention").replace("{count}", String(attentionCount));
      statusClass = "text-red-600 dark:text-red-400 font-medium";
    } else if (!item.enabled) {
      const suffix = hasPending
        ? translate("Pending {count}").replace("{count}", String(item.counts.pending))
        : item.counts.disabled > 0
          ? translate("{count} disabled").replace("{count}", String(item.counts.disabled))
          : "";
      statusText = suffix ? `${translate("Auto OFF")} · ${suffix}` : translate("Auto OFF");
      statusClass = "text-text-muted";
    } else if (hasPending) {
      statusText = translate("Pending {count}").replace("{count}", String(item.counts.pending));
      statusClass = "text-amber-600 dark:text-amber-400 font-medium";
    } else if (item.counts.total === 0) {
      statusText = translate("No accounts tracked yet");
      statusClass = "text-text-muted";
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
        className={`self-start rounded-[var(--radius-pill)] border p-3 transition-all min-w-0 ${cardTone}`}
      >
        {/* Row 1: logo + title/meta + standard 10Router Toggle */}
        <div className="flex items-start justify-between gap-1.5 min-w-0">
          <div className="flex items-center gap-2 min-w-0 flex-1">
            <div className="size-8 rounded-[10px] border border-border-subtle bg-bg flex items-center justify-center shrink-0 overflow-hidden">
              <ProviderIcon
                providerId={iconProvider}
                alt={labelText}
                size={22}
                fallbackText={resolveFallbackText(item.label)}
                fallbackColor="var(--color-primary)"
                className="size-[22px] object-contain"
              />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5 min-w-0">
                {attention && (
                  <span className="size-1.5 rounded-full bg-red-500 shrink-0" />
                )}
                <p
                  className="font-semibold text-[13px] text-text-main leading-tight truncate"
                  title={labelText}
                >
                  {labelText}
                </p>
              </div>
              <div className="mt-0.5 flex items-center gap-1.5 min-w-0 flex-wrap">
                <span className="text-[10px] text-text-muted tabular-nums leading-tight whitespace-nowrap">
                  {accountLabel}
                </span>
                {isGranted && (
                  <span
                    title={translate("Granted daily, nothing to press")}
                    className="text-[9px] font-medium px-1.5 py-[1px] rounded bg-surface-2 text-text-muted border border-border-subtle leading-tight whitespace-nowrap"
                  >
                    {translate("Auto grant")}
                  </span>
                )}
              </div>
            </div>
          </div>

          <div
            aria-busy={togglingThis}
            title={
              item.enabled
                ? translate("Click to disable auto check-in")
                : translate("Click to enable auto check-in")
            }
            className="shrink-0 mt-1 inline-flex items-center gap-1"
          >
            {togglingThis && (
              <span className="material-symbols-outlined text-[13px] text-primary animate-spin">
                progress_activity
              </span>
            )}
            <Toggle
              size="sm"
              checked={item.enabled}
              disabled={Boolean(togglingKey)}
              onChange={() => toggleAuto(item)}
            />
          </div>
        </div>

        {/* Row 2: progress ratio + segmented horizontal bar */}
        <div className="mt-3">
          <div className="flex items-baseline justify-between gap-2 text-[11px] mb-1.5">
            <span className="text-text-muted leading-none">{translate("Progress")}</span>
            <span
              className={`font-semibold tabular-nums leading-none ${
                attention ? "text-red-600 dark:text-red-400" : "text-text-main"
              }`}
            >
              {`${doneCount} / ${item.counts.total}`}
            </span>
          </div>
          <SegmentedProgressBar
            done={doneCount}
            pending={item.counts.pending}
            attention={attentionCount}
            total={item.counts.total}
            muted={!item.enabled}
          />
        </div>

        {/* Row 3: crisp aligned key-value metrics */}
        <div className="mt-2.5 flex flex-col gap-1 text-[11px] leading-snug">
          <div className="flex items-center justify-between gap-2 min-w-0">
            <span className="text-text-muted shrink-0">{translate("Credits today")}</span>
            <span
              className={`tabular-nums truncate ${
                item.claimedToday > 0
                  ? "text-green-600 dark:text-green-400 font-semibold"
                  : "text-text-subtle"
              }`}
            >
              {item.claimedToday > 0 ? `+${formatNumber(item.claimedToday)}` : "—"}
            </span>
          </div>
          <div className="flex items-center justify-between gap-2 min-w-0">
            <span className="text-text-muted shrink-0">{translate("Status")}</span>
            <span className={`truncate tabular-nums ${statusClass}`} title={statusDisplay}>
              {statusDisplay}
            </span>
          </div>
          <div className="flex items-center justify-between gap-2 min-w-0">
            <span className="text-text-muted shrink-0">{translate("Last run")}</span>
            <span className="text-text-muted tabular-nums truncate">
              {lastRunMeta}
            </span>
          </div>
        </div>

        {/* Row 4: compact footer action bar */}
        <div className="mt-3 pt-2 border-t border-border-subtle flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => runCheckin(item.key, false)}
            disabled={Boolean(runningKey) || item.counts.total === 0}
            title={translate("Run pending accounts for this provider")}
            className="inline-flex items-center gap-1 rounded-[8px] px-2 py-1 text-[11px] font-medium text-text-muted hover:text-primary hover:bg-primary/5 transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
          >
            <span className={`material-symbols-outlined text-[14px] ${runningThis ? "animate-spin" : ""}`}>
              {runningThis ? "progress_activity" : "play_arrow"}
            </span>
            <span>{runningThis ? translate("Running...") : translate("Retry check-in")}</span>
          </button>
          {canExpand && (
            <button
              type="button"
              aria-expanded={open}
              onClick={() => toggleExpand(item.key, open)}
              title={open ? translate("Collapse accounts") : translate("Expand accounts")}
              className="inline-flex items-center gap-0.5 rounded-[8px] px-2 py-1 text-[11px] font-medium text-text-muted hover:text-text-main hover:bg-surface-2 transition-colors cursor-pointer"
            >
              <span>{open ? translate("Collapse") : translate("View details")}</span>
              <span className="material-symbols-outlined text-[15px]">
                {open ? "expand_less" : "expand_more"}
              </span>
            </button>
          )}
        </div>

        {open && canExpand && (
          <div className="mt-2 pt-2 border-t border-border-subtle">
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
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between mb-4">
        <div className="flex items-center gap-3 min-w-0">
          <div className="size-10 rounded-[12px] flex items-center justify-center shrink-0 bg-primary/10 text-primary">
            <span className="material-symbols-outlined text-[20px]">fact_check</span>
          </div>
          <div className="min-w-0">
            <h3 className="text-base sm:text-lg font-semibold leading-snug text-text-main">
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
          <Button
            type="button"
            variant="secondary"
            size="sm"
            icon="refresh"
            loading={loading}
            onClick={loadStatus}
            disabled={Boolean(runningKey)}
            title={translate("Refresh status")}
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
              onClick={() => setDetailsOpen((v) => !v)}
              title={detailsOpen ? translate("Collapse list") : translate("Expand list")}
            >
              {detailsOpen ? translate("Collapse list") : translate("Expand list")}
            </Button>
          )}
        </div>
      </div>

      {error && (
        <div className="mb-3 rounded-[var(--radius-pill)] border border-red-500/30 bg-red-500/5 px-3 py-2 text-xs text-red-600 dark:text-red-400">
          {error}
        </div>
      )}

      {summary && (
        <div className="@container flex flex-col gap-3.5">
          {/* 4-column high-density KPI overview strip */}
          <div className="grid grid-cols-2 @min-[740px]:grid-cols-4 gap-2.5">
            <KpiTile
              label={translate("Accounts tracked")}
              value={summary.totalAccounts}
              sub={trackedSub}
            />
            <KpiTile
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
              label={translate("Attention / issues")}
              value={attentionTotal}
              valueTone={attentionTotal > 0 ? "red" : "green"}
              badge={attentionTotal === 0 ? translate("All clear") : undefined}
              badgeTone="green"
              sub={issuesSub}
            />
          </div>

          {detailsOpen && (
            <>
              {/* Compact status + category filter bar */}
              <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                <div className="flex flex-wrap items-center gap-1.5">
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
                        className={`rounded-[10px] px-2.5 py-1 text-xs font-medium border transition-colors cursor-pointer whitespace-nowrap ${
                          active
                            ? "border-primary/40 bg-primary/10 text-primary"
                            : "border-border bg-surface text-text-muted hover:text-text-main hover:bg-surface-2"
                        }`}
                      >
                        {translate(tab.label)}
                        {typeof tab.count === "number" && tab.count > 0 && (
                          <span className={`ml-1 tabular-nums ${countClass}`}>{tab.count}</span>
                        )}
                      </button>
                    );
                  })}

                  <span className="hidden sm:inline-block h-4 w-px bg-border mx-1" aria-hidden="true" />

                  {sliceTabs.map((tab) => {
                    const active = sliceFilter === tab.id;
                    return (
                      <button
                        key={tab.id}
                        type="button"
                        aria-pressed={active}
                        title={tab.title}
                        onClick={() => setSliceFilter(tab.id)}
                        className={`rounded-[10px] px-2.5 py-1 text-xs font-medium border transition-colors cursor-pointer whitespace-nowrap ${
                          active
                            ? "border-border bg-bg-alt text-text-main"
                            : "border-transparent bg-transparent text-text-muted hover:text-text-main hover:bg-surface-2"
                        }`}
                      >
                        {tab.label}
                        <span className="ml-1 tabular-nums text-[10px] opacity-70">{tab.count}</span>
                      </button>
                    );
                  })}
                </div>

                <button
                  type="button"
                  aria-pressed={showEmpty}
                  onClick={() => setShowEmpty((v) => !v)}
                  className="rounded-[10px] px-2 py-1 text-xs text-text-muted hover:text-text-main hover:bg-surface-2 transition-colors cursor-pointer whitespace-nowrap tabular-nums"
                >
                  {showEmpty
                    ? translate("Hide empty items")
                    : `${translate("Show empty items")}${hiddenEmptyCount > 0 ? ` (${hiddenEmptyCount})` : ""}`}
                </button>
              </div>

              {/* Unified responsive 4-column card tray */}
              {gridItems.length === 0 ? (
                <div className="rounded-[var(--radius-pill)] border border-dashed border-border bg-bg px-4 py-6 text-center text-xs text-text-muted">
                  {translate("No check-in items match the current filter.")}
                </div>
              ) : (
                <div className="rounded-[16px] border border-border-subtle bg-bg p-3">
                  <div className="grid grid-cols-1 @min-[500px]:grid-cols-2 @min-[740px]:grid-cols-3 @min-[960px]:grid-cols-4 gap-3 items-start">
                    {gridItems.map(renderTile)}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </Card>
  );
}
