"use client";

import { useState, useEffect, useCallback } from "react";
import Link from "next/link";
import { Button, Card, Toggle } from "@/shared/components";
import { onLocaleChange, translate } from "@/i18n/runtime";

// Status badge metadata — aligned to 10Router's semantic palette (green / blue /
// amber / red / neutral surface tokens) so the board matches the rest of the app.
const STATUS_META = {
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
    "Automatically claim daily campaign credits for Qoder and Qoder CN accounts",
  xiaohuanxiong:
    "Auto-claim the SenseTime Raccoon daily points (no-CAPTCHA direct path only; accounts needing the slider CAPTCHA are marked for manual claim on the connection card)",
  "codebuddy-cn-compensation":
    "Automatically claim temporary campaign compensation and gifts for CodeBuddy CN accounts",
  "zcode-cn-campaign":
    "Discover and direct-claim ZCode CN campaign packages without CAPTCHA (marks need_captcha when verification is required; finish manually in ZCode client or CreditDaddy). ZCode Free proxy lines are excluded.",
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

// Restrained inset tile matching Card.Section (`bg-bg` + `border-border-subtle`);
// only the number itself picks up a semantic color when non-zero.
function KpiTile({ label, value, valueTone = "default", sub }) {
  const tones = {
    default: "text-text-main",
    green: "text-green-600 dark:text-green-400",
    blue: "text-blue-600 dark:text-blue-400",
    amber: "text-amber-600 dark:text-amber-400",
    red: "text-red-600 dark:text-red-400",
    muted: "text-text-muted",
  };
  return (
    <div className="rounded-[var(--radius-pill)] border border-border-subtle bg-bg px-3.5 py-2.5 flex flex-col gap-0.5">
      <span className="text-[11px] text-text-muted leading-tight">{label}</span>
      <div className="flex items-baseline gap-1.5">
        <span className={`text-lg font-semibold tabular-nums leading-none ${tones[valueTone]}`}>
          {value}
        </span>
        {sub && (
          <span className="text-[11px] font-medium tabular-nums text-green-600 dark:text-green-400">
            {sub}
          </span>
        )}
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
              +{acc.claimedAmount}
            </span>
          )}
          <span className={`text-[10px] px-1.5 py-0.5 rounded-full border whitespace-nowrap ${meta.tone}`}>
            {translate(meta.label)}
          </span>
        </div>
      </div>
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
 * 10Router's shared Card / Button / Toggle components and warm semantic palette.
 * Every provider tile defaults to collapsed; standalone CodeBuddy CN
 * compensation stays read-only when enabled or populated.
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

  const signInItems = visibleItems.filter((i) => i.slice === "sign-in").sort(compareCheckinItems);
  const grantedItems = visibleItems.filter((i) => i.slice === "granted").sort(compareCheckinItems);
  const standaloneItems = visibleItems.filter((i) => i.slice === "standalone").sort(compareCheckinItems);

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
        className={`self-start rounded-[var(--radius-pill)] border p-3.5 transition-colors ${
          item.enabled
            ? attention
              ? "border-red-500/35 bg-primary/5"
              : "border-primary/40 bg-primary/5"
            : attention
              ? "border-red-500/30 bg-bg"
              : "border-border bg-bg"
        }`}
      >
        {/* Row 1: title + standard 10Router Toggle (read-only badge for standalone) */}
        <div className="flex items-center justify-between gap-2 min-w-0">
          <div className="flex items-center gap-1.5 min-w-0">
            {attention && (
              <span className="size-1.5 rounded-full bg-red-500 shrink-0" />
            )}
            <p className="font-medium text-sm text-text-main leading-snug truncate">
              {translate(item.label)}
            </p>
          </div>
          {isStandalone ? (
            <span
              title={translate("Controlled in Standalone switches below")}
              className={`shrink-0 text-[10px] font-medium rounded-full px-2 py-0.5 border whitespace-nowrap ${
                item.enabled
                  ? "border-primary/30 bg-primary/10 text-primary"
                  : "border-border bg-bg-alt text-text-muted"
              }`}
            >
              {item.enabled ? translate("Auto ON") : translate("Auto OFF")}
            </span>
          ) : (
            <div
              aria-busy={togglingThis}
              title={
                item.enabled
                  ? translate("Click to disable auto check-in")
                  : translate("Click to enable auto check-in")
              }
              className="shrink-0 inline-flex items-center gap-1.5"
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
          )}
        </div>

        {/* Row 2: compact counters + run / expand icon buttons */}
        <div className="mt-2 flex items-center justify-between gap-2 min-w-0">
          <p className="text-[11px] text-text-muted tabular-nums flex items-center gap-x-2 gap-y-0.5 flex-wrap min-w-0">
            <span>{`${doneCount}/${item.counts.total}`}</span>
            {item.counts.disabled > 0 && (
              <span className="opacity-80">
                {translate("{count} disabled").replace("{count}", String(item.counts.disabled))}
              </span>
            )}
            {item.claimedToday > 0 && (
              <span className="text-green-600 dark:text-green-400 font-medium">
                +{item.claimedToday}
              </span>
            )}
            {attentionCount > 0 && (
              <span className="text-red-600 dark:text-red-400 font-medium">
                {translate("{count} need attention").replace("{count}", String(attentionCount))}
              </span>
            )}
          </p>
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={() => runCheckin(item.key, false)}
              disabled={Boolean(runningKey) || item.counts.total === 0}
              title={translate("Run pending accounts for this provider")}
              className="size-7 rounded-[8px] inline-flex items-center justify-center border border-border bg-surface text-text-muted hover:text-primary hover:border-primary/40 hover:bg-surface-2 transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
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
                className="size-7 rounded-[8px] inline-flex items-center justify-center text-text-muted hover:text-text-main hover:bg-surface-2 transition-colors cursor-pointer"
              >
                <span className="material-symbols-outlined text-[16px]">
                  {open ? "expand_less" : "expand_more"}
                </span>
              </button>
            )}
          </div>
        </div>

        {open && canExpand && (
          <div className="mt-2.5 pt-2 border-t border-border-subtle">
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
          <div className="size-11 rounded-[14px] flex items-center justify-center shrink-0 bg-primary/10 text-primary">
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
        <div className="@container flex flex-col gap-4">
          {/* KPI summary strip */}
          <div className="grid grid-cols-2 @min-[540px]:grid-cols-3 @min-[900px]:grid-cols-6 gap-2.5">
            <KpiTile
              label={translate("Checked in")}
              value={summary.checkedIn}
              valueTone={summary.checkedIn > 0 ? "green" : "default"}
              sub={summary.totalClaimedToday > 0 ? `+${summary.totalClaimedToday}` : null}
            />
            <KpiTile
              label={translate("Already done")}
              value={summary.already}
              valueTone={summary.already > 0 ? "blue" : "default"}
            />
            <KpiTile
              label={translate("Pending")}
              value={summary.pending}
              valueTone={summary.pending > 0 ? "amber" : "default"}
            />
            <KpiTile
              label={translate("Need CAPTCHA")}
              value={summary.needCaptcha}
              valueTone={summary.needCaptcha > 0 ? "amber" : "default"}
            />
            <KpiTile
              label={translate("Failed")}
              value={summary.failed}
              valueTone={summary.failed > 0 ? "red" : "default"}
            />
            <KpiTile
              label={translate("Auth cooling")}
              value={summary.cooling}
              valueTone={summary.cooling > 0 ? "muted" : "default"}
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
                        className={`rounded-[8px] px-3 py-1 text-xs font-medium border transition-colors cursor-pointer ${
                          active
                            ? "border-primary/40 bg-primary/10 text-primary"
                            : "border-border bg-surface text-text-muted hover:text-text-main hover:bg-surface-2"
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
                  className="text-xs text-text-muted hover:text-text-main transition-colors cursor-pointer"
                >
                  {showEmpty ? translate("Hide empty items") : translate("Show empty items")}
                </button>
              </div>

              {/* Grouped per-provider compact cards */}
              {groups.length === 0 ? (
                <div className="rounded-[var(--radius-pill)] border border-dashed border-border bg-bg px-4 py-6 text-center text-xs text-text-muted">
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
