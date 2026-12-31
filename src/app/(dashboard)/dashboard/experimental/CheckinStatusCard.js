"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import Link from "next/link";
import { Button, Card, Toggle } from "@/shared/components";
import ProviderIcon from "@/shared/components/ProviderIcon";
import { onLocaleChange, translate } from "@/i18n/runtime";
import { useNotificationStore } from "@/store/notificationStore";

const FOCUS_CLASSES =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/35 focus-visible:ring-offset-1 focus-visible:ring-offset-surface";

// Status badge metadata — driven by semantic theme variables via globals.css
// so badges adapt cleanly to light warm glass, dark, brutal, Nord and Dracula.
export const STATUS_META = {
  "checked-in": {
    label: "Checked in",
    tone: "ui-tone-success",
    dot: "bg-success",
  },
  already: {
    label: "Already done",
    tone: "ui-tone-info",
    dot: "bg-info",
  },
  pending: {
    label: "Pending",
    tone: "ui-tone-warning",
    dot: "bg-warning",
  },
  failed: {
    label: "Failed",
    tone: "ui-tone-danger",
    dot: "bg-danger",
  },
  need_captcha: {
    label: "Need CAPTCHA",
    tone: "ui-tone-warning",
    dot: "bg-warning",
  },
  cooling: {
    label: "Auth cooling",
    tone: "bg-surface-2 text-text-muted border-border",
    dot: "bg-text-muted",
  },
  wechat_required: {
    label: "Bind WeChat",
    tone: "ui-tone-warning",
    dot: "bg-warning",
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
  return n.toLocaleString();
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
      className="h-1.5 w-full rounded-full bg-surface-2 overflow-hidden flex"
    >
      {donePct > 0 && (
        <div
          className={`h-full transition-all duration-300 motion-reduce:transition-none ${muted ? "ui-bar-success-muted" : "ui-bar-success"}`}
          style={{ width: `${donePct}%` }}
        />
      )}
      {pendingPct > 0 && (
        <div
          className={`h-full transition-all duration-300 motion-reduce:transition-none ${muted ? "ui-bar-warning-muted" : "ui-bar-warning"}`}
          style={{ width: `${pendingPct}%` }}
        />
      )}
      {attentionPct > 0 && (
        <div
          className={`h-full transition-all duration-300 motion-reduce:transition-none ${muted ? "ui-bar-danger-muted" : "ui-bar-danger"}`}
          style={{ width: `${attentionPct}%` }}
        />
      )}
    </div>
  );
}

// Restrained overview tile aligned to 10Router's warm inset surface:
// uniform label/value/footer baselines across all four KPI cards.
function KpiTile({ label, value, valueSuffix, badge, badgeTitle, badgeTone = "default", valueTone = "default", sub, progress }) {
  const tones = {
    default: "text-text-main",
    green: "ui-text-success",
    blue: "ui-text-info",
    amber: "ui-text-warning",
    red: "ui-text-danger",
    muted: "text-text-muted",
  };
  const badgeTones = {
    default: "bg-surface-2/80 text-text-muted border-border-subtle",
    green: "ui-tone-success",
    red: "ui-tone-danger",
    amber: "ui-tone-warning",
  };
  return (
    <div className="min-h-[100px] rounded-[var(--radius-pill)] border border-border-subtle bg-bg px-3.5 py-3 flex flex-col justify-between gap-2 min-w-0">
      <div className="flex items-center justify-between gap-2 min-h-[18px] min-w-0">
        <span className="text-[11px] font-medium text-text-muted leading-none truncate">{label}</span>
        {badge && (
          <span
            title={badgeTitle || undefined}
            className={`shrink-0 text-[10px] font-medium px-1.5 py-0.5 rounded-full border leading-none whitespace-nowrap tabular-nums ${badgeTones[badgeTone]}`}
          >
            {badge}
          </span>
        )}
      </div>
      <div className="flex flex-col gap-2 min-w-0">
        <div className="flex items-baseline gap-1 min-w-0">
          <span className={`text-[24px] font-semibold tabular-nums leading-none tracking-tight ${tones[valueTone]}`}>
            {value}
          </span>
          {valueSuffix && (
            <span className="text-xs font-medium tabular-nums text-text-muted leading-none">
              {valueSuffix}
            </span>
          )}
        </div>
        {progress}
      </div>
      <span className="text-[11px] text-text-muted leading-none truncate tabular-nums min-h-[14px]" title={sub || undefined}>
        {sub || ""}
      </span>
    </div>
  );
}

// Soft initial loading placeholder mirroring the 4-tile KPI strip and card tray.
function CheckinSkeleton() {
  return (
    <div className="@container flex flex-col gap-3.5" role="status" aria-label={translate("Loading check-in status...")}>
      <span className="sr-only">{translate("Loading check-in status...")}</span>
      <div className="grid grid-cols-2 @min-[740px]:grid-cols-4 gap-2.5">
        {[0, 1, 2, 3].map((idx) => (
          <div key={idx} className="min-h-[100px] rounded-[var(--radius-pill)] border border-border-subtle bg-bg px-3.5 py-3 flex flex-col justify-between gap-2">
            <div className="h-2.5 w-16 rounded-full bg-surface-2 animate-pulse motion-reduce:animate-none" />
            <div className="h-6 w-12 rounded-md bg-surface-2 animate-pulse motion-reduce:animate-none" />
            <div className="h-2.5 w-24 rounded-full bg-surface-2/80 animate-pulse motion-reduce:animate-none" />
          </div>
        ))}
      </div>
      <div className="rounded-[16px] border border-border-subtle bg-bg p-3">
        <div className="grid grid-cols-1 @min-[500px]:grid-cols-2 @min-[740px]:grid-cols-3 @min-[960px]:grid-cols-4 gap-3">
          {[0, 1, 2, 3, 4, 5].map((idx) => (
            <div key={idx} className="h-[132px] rounded-[var(--radius-pill)] border border-border-subtle bg-surface p-3 flex flex-col justify-between">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <div className="size-8 rounded-[10px] bg-surface-2 animate-pulse motion-reduce:animate-none" />
                  <div className="space-y-1.5">
                    <div className="h-3 w-20 rounded-full bg-surface-2 animate-pulse motion-reduce:animate-none" />
                    <div className="h-2 w-12 rounded-full bg-surface-2/80 animate-pulse motion-reduce:animate-none" />
                  </div>
                </div>
                <div className="h-4 w-8 rounded-full bg-surface-2 animate-pulse motion-reduce:animate-none" />
              </div>
              <div className="h-1.5 w-full rounded-full bg-surface-2 animate-pulse motion-reduce:animate-none" />
              <div className="h-3 w-2/3 rounded-full bg-surface-2/80 animate-pulse motion-reduce:animate-none" />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

// Same-origin manual slider CAPTCHA pages shared by Web, NAS/Docker/CLI and
// Electron desktop (attachWindowOpenRouting preserves window.opener for sized
// popups). Only providers whose upstream verification protocol is verified are
// listed here; Loomy stays on the "Open provider page" hint until captured.
export const WEB_CAPTCHA_URLS = Object.freeze({
  xiaohuanxiong: "/api/oauth/xiaohuanxiong/captcha",
});

export function AccountRow({
  acc,
  itemKey,
  canManualVerify = false,
  verifying = false,
  verifyingThis = false,
  onManualVerify = null,
}) {
  const meta = STATUS_META[acc.status] || STATUS_META.pending;
  const clock = formatClock(acc.at);
  const providerHref = `/dashboard/providers/${acc.provider}`;
  const showManualVerify =
    acc.status === "need_captcha" && canManualVerify && typeof onManualVerify === "function";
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
            <span className="text-[11px] font-medium ui-text-success tabular-nums">
              +{formatNumber(acc.claimedAmount)}
            </span>
          )}
          <span className={`text-[10px] px-1.5 py-0.5 rounded-full border whitespace-nowrap ${meta.tone}`}>
            {translate(meta.label)}
          </span>
        </div>
      </div>
      {(acc.message || clock || ATTENTION_STATUSES.has(acc.status)) && (
        <div className="flex items-start justify-between gap-2 pl-3 text-[11px] text-text-muted leading-snug">
          <span className="min-w-0 break-words">
            {acc.message}
            {showManualVerify && (
              <>
                {acc.message ? " · " : ""}
                <button
                  type="button"
                  disabled={verifying}
                  onClick={() => onManualVerify(itemKey, acc)}
                  className="text-primary font-medium hover:underline cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {verifyingThis ? translate("Running...") : translate("Verify manually")}
                </button>
              </>
            )}
            {ATTENTION_STATUSES.has(acc.status) && (
              <>
                {acc.message || showManualVerify ? " · " : ""}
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
 * dashboard with the daily auto check-in / credit-claim toggles using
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
  const [verifyingConnId, setVerifyingConnId] = useState(null); // connId | null
  const xhxPendingRef = useRef(null); // { connId, claimToken } | null
  const xhxPopupTimerRef = useRef(null);
  const [error, setError] = useState("");
  const [detailsOpen, setDetailsOpen] = useState(true);
  const [filter, setFilter] = useState("all"); // all | attention | pending | done
  const [sliceFilter, setSliceFilter] = useState("all"); // all | sign-in | granted
  const [showEmpty, setShowEmpty] = useState(false);
  const [expanded, setExpanded] = useState({});
  // Re-render computed strings like "{on} of {total} enabled" when locale changes.
  const [, setLocaleTick] = useState(0);
  const addNotification = useNotificationStore((state) => state.addNotification);

  useEffect(() => onLocaleChange(() => setLocaleTick((t) => t + 1)), []);

  const commitSnapshot = useCallback(
    (next) => {
      setSnapshot(next);
      if (typeof onSnapshotChange === "function") onSnapshotChange(next);
    },
    [onSnapshotChange]
  );

  const loadStatus = useCallback(async ({ silent = false } = {}) => {
    if (!silent) setLoading(true);
    setError("");
    try {
      const res = await fetch("/api/checkin/status", { cache: "no-store" });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      commitSnapshot(data);
    } catch (err) {
      const msg = err?.message || translate("Failed to load check-in status");
      setError(msg);
      if (!silent) addNotification({ type: "error", message: msg });
    } finally {
      if (!silent) setLoading(false);
    }
  }, [addNotification, commitSnapshot]);

  // 切回页面（例如去供应商页重登/重新抓 Cookie 后回来）时静默刷新最新状态。
  useEffect(() => {
    const refresh = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      loadStatus({ silent: true });
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [loadStatus]);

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
      else await loadStatus({ silent: true });

      const errCount = data?.errors ? Object.keys(data.errors).length : 0;
      const nextSnap = data?.snapshot;
      if (errCount > 0) {
        addNotification({
          type: "warning",
          message: translate("Failed {count}").replace("{count}", String(errCount)),
        });
      } else if (nextSnap?.summary) {
        const s = nextSnap.summary;
        const target = itemKey ? (nextSnap.items || []).find((i) => i.key === itemKey) : null;
        const counts = target?.counts || s;
        addNotification({
          type: counts.failed > 0 ? "warning" : "success",
          message:
            counts.pending > 0 || counts.failed > 0
              ? translate("Pending {pending} · Failed {failed}")
                  .replace("{pending}", String(counts.pending))
                  .replace("{failed}", String(counts.failed))
              : translate("Checked in {ok} · Already {already}")
                  .replace("{ok}", String(counts.checkedIn))
                  .replace("{already}", String(counts.already)),
        });
      } else {
        addNotification({ type: "success", message: translate("Claim completed") });
      }
    } catch (err) {
      const msg = err?.message || translate("Failed to run check-in");
      setError(msg);
      addNotification({ type: "error", message: msg });
    } finally {
      setRunningKey(null);
    }
  };

  const clearXhxPopupTimer = useCallback(() => {
    if (xhxPopupTimerRef.current) {
      clearInterval(xhxPopupTimerRef.current);
      clearTimeout(xhxPopupTimerRef.current);
      xhxPopupTimerRef.current = null;
    }
  }, []);

  // Listen for same-origin postMessage from /api/oauth/xiaohuanxiong/captcha
  // and submit the user's manual CAPTCHA receipt exactly once (no auto-retry).
  useEffect(() => {
    const onMessage = async (event) => {
      if (event.origin !== window.location.origin) return;
      const d = event.data;
      if (!d || d.type !== "xhx-captcha" || typeof d.token !== "string") return;
      const token = d.token.trim();
      if (!token || token.length > 16384) return;
      const pending = xhxPendingRef.current;
      if (!pending) return;
      xhxPendingRef.current = null;
      clearXhxPopupTimer();
      try {
        const submitRes = await fetch(
          `/api/usage/${encodeURIComponent(pending.connId)}/xiaohuanxiong-daily-claim`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ captchaParam: token, claimToken: pending.claimToken }),
          }
        );
        const result = await submitRes.json().catch(() => ({}));
        if (!submitRes.ok) {
          throw new Error(result?.message || result?.error || `HTTP ${submitRes.status}`);
        }
        addNotification({
          type: result.outcome === "claimed" || result.outcome === "already" ? "success" : "warning",
          message: result.message || translate("Verification failed"),
        });
        await loadStatus({ silent: true });
      } catch (err) {
        const msg = err?.message || translate("Verification failed");
        setError(msg);
        addNotification({ type: "error", message: msg });
      } finally {
        setVerifyingConnId(null);
      }
    };
    window.addEventListener("message", onMessage);
    return () => {
      window.removeEventListener("message", onMessage);
      clearXhxPopupTimer();
    };
  }, [addNotification, loadStatus, clearXhxPopupTimer]);

  // Single user-initiated manual slider check-in (zero auto-retry). Works
  // identically on Web, NAS/Docker/CLI and Electron desktop shell.
  const handleManualCaptcha = async (itemKey, acc) => {
    if (verifyingConnId || runningKey) return;
    const captchaUrl = WEB_CAPTCHA_URLS[itemKey];
    if (!captchaUrl || itemKey !== "xiaohuanxiong") return;
    clearXhxPopupTimer();
    setVerifyingConnId(acc.id);
    setError("");
    const endpoint = `/api/usage/${encodeURIComponent(acc.id)}/xiaohuanxiong-daily-claim`;
    try {
      const firstRes = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      const first = await firstRes.json().catch(() => ({}));
      if (!firstRes.ok) throw new Error(first?.message || first?.error || `HTTP ${firstRes.status}`);

      if (first.outcome === "claimed" || first.outcome === "already") {
        addNotification({ type: "success", message: first.message || translate("Claim completed") });
        await loadStatus({ silent: true });
        setVerifyingConnId(null);
        return;
      }
      if (first.outcome !== "need_captcha" || !first.claimToken) {
        addNotification({ type: "warning", message: first.message || translate("Verification failed") });
        await loadStatus({ silent: true });
        setVerifyingConnId(null);
        return;
      }

      // Omit noopener so /api/oauth/xiaohuanxiong/captcha can postMessage back.
      const claimToken = first.claimToken;
      xhxPendingRef.current = { connId: acc.id, claimToken };
      const popup = window.open(captchaUrl, "xhx-captcha", "width=460,height=620");
      if (!popup) {
        xhxPendingRef.current = null;
        addNotification({
          type: "warning",
          message: translate("Popup blocked by browser. Please allow popups and try again, or verify on the provider page."),
        });
        setVerifyingConnId(null);
        return;
      }
      addNotification({
        type: "info",
        message: translate("Complete the slider check in the popup window to finish claiming."),
      });
      xhxPopupTimerRef.current = setInterval(() => {
        if (!xhxPendingRef.current || xhxPendingRef.current.claimToken !== claimToken) {
          clearXhxPopupTimer();
          return;
        }
        if (popup.closed) {
          clearXhxPopupTimer();
          // Brief grace period so a postMessage sent right before close wins the race.
          xhxPopupTimerRef.current = setTimeout(() => {
            xhxPopupTimerRef.current = null;
            if (xhxPendingRef.current && xhxPendingRef.current.claimToken === claimToken) {
              xhxPendingRef.current = null;
              addNotification({ type: "warning", message: translate("Verification cancelled") });
              setVerifyingConnId(null);
            }
          }, 1500);
        }
      }, 500);
    } catch (err) {
      xhxPendingRef.current = null;
      const msg = err?.message || translate("Verification failed");
      setError(msg);
      addNotification({ type: "error", message: msg });
      setVerifyingConnId(null);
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
      const msg = err?.message || translate("Failed to update auto check-in setting");
      setError(msg);
      addNotification({ type: "error", message: msg });
    } finally {
      setTogglingKey(null);
    }
  };

  const summary = snapshot?.summary;
  const allItems = Array.isArray(snapshot?.items) ? snapshot.items : [];
  const dailyItems = allItems.filter((item) => item.slice !== "standalone");
  const lastRunClock = formatClock(summary?.lastRunAt);
  const hasActiveFilter = filter !== "all" || sliceFilter !== "all" || showEmpty;

  const resetFilters = () => {
    setFilter("all");
    setSliceFilter("all");
    setShowEmpty(false);
  };

  const matchesFilter = (item) => {
    if (filter === "attention") return itemHasAttention(item);
    if (filter === "pending") return item.counts.pending > 0;
    if (filter === "done") return item.counts.total > 0 && item.counts.pending === 0 && !itemHasAttention(item);
    return true;
  };

  // Visibility rule (before status / slice tabs): standalone campaign rewards
  // are surfaced exclusively in the Standalone switches section below.
  // Empty items and auto-off items whose accounts are all disabled collapse
  // behind "Show empty items" so the default grid stays focused.
  const isHiddenByDefault = (item) =>
    !item.enabled && (item.counts.total === 0 || item.counts.disabled === item.counts.total);

  const baseVisibleItems = dailyItems.filter((item) => {
    if (!showEmpty && isHiddenByDefault(item)) return false;
    return true;
  });

  const hiddenEmptyCount = dailyItems.filter(isHiddenByDefault).length;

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

  // Type tab counts stay anchored to baseVisibleItems so tabs never vanish or
  // jump sideways when toggling the status filter above.
  const baseSignInCount = baseVisibleItems.filter((i) => i.slice === "sign-in").length;
  const baseGrantedCount = baseVisibleItems.filter((i) => i.slice === "granted").length;

  const sliceTabs = [
    {
      id: "all",
      label: translate("All types"),
      title: undefined,
      count: baseVisibleItems.length,
    },
    {
      id: "sign-in",
      label: translate("Daily sign-in"),
      title: translate("the account checks in; the scheduler posts the sign-in endpoint"),
      count: baseSignInCount,
    },
    {
      id: "granted",
      label: translate("Auto grant"),
      title: translate("Granted daily, nothing to press"),
      count: baseGrantedCount,
    },
  ];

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
        ? ""
        : translate("No new credits yet")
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
    const actionable = attention || hasPending;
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

    let cardTone = "border-border-subtle bg-surface shadow-[var(--shadow-soft)] hover:border-border";
    if (!item.enabled) {
      cardTone = attention
        ? "ui-card-danger-muted bg-bg-alt/65 opacity-85 hover:opacity-100"
        : "border-border-subtle bg-bg-alt/65 opacity-80 hover:opacity-100";
    } else if (attention) {
      cardTone = "ui-card-danger bg-surface shadow-[var(--shadow-soft)]";
    } else if (hasPending) {
      cardTone = "ui-card-warning bg-surface shadow-[var(--shadow-soft)]";
    }

    let statusText = translate("All done");
    let statusBadgeClass = "ui-tone-success";
    if (attentionCount > 0) {
      const compactIssues = summarizeIssues(item.counts);
      statusText = compactIssues || translate("{count} need attention").replace("{count}", String(attentionCount));
      statusBadgeClass = "ui-tone-danger";
    } else if (!item.enabled) {
      const suffix = hasPending
        ? translate("Pending {count}").replace("{count}", String(item.counts.pending))
        : item.counts.disabled > 0
          ? translate("{count} disabled").replace("{count}", String(item.counts.disabled))
          : "";
      statusText = suffix ? `${translate("Auto OFF")} · ${suffix}` : translate("Auto OFF");
      statusBadgeClass = "border-border-subtle bg-surface-2/80 text-text-muted";
    } else if (hasPending) {
      statusText = translate("Pending {count}").replace("{count}", String(item.counts.pending));
      statusBadgeClass = "ui-tone-warning";
    } else if (item.counts.total === 0) {
      statusText = translate("No accounts tracked yet");
      statusBadgeClass = "border-border-subtle bg-surface-2/80 text-text-muted";
    }

    const disabledNote =
      item.counts.disabled > 0 && item.enabled
        ? translate("{count} disabled").replace("{count}", String(item.counts.disabled))
        : "";
    const lastRunMeta = itemClock || "—";

    let retryTone =
      "text-text-subtle/70 border border-transparent hover:text-text-main hover:bg-surface-2";
    if (attention && item.enabled) {
      retryTone = "border ui-btn-retry-danger";
    } else if (actionable && item.enabled) {
      retryTone = "border ui-btn-retry-primary";
    } else if (actionable) {
      retryTone =
        "text-text-muted border border-border-subtle hover:text-primary hover:bg-primary/5";
    }

    const accountLabel = translate("{count} accounts").replace("{count}", String(item.counts.total));

    return (
      <div
        key={item.key}
        title={desc || undefined}
        className={`self-start rounded-[var(--radius-pill)] border p-3 transition-colors duration-200 motion-reduce:transition-none min-w-0 ${cardTone}`}
      >
        {/* Row 1: logo + title/meta + signature 10Router Toggle */}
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
              <p
                className="font-semibold text-[13px] text-text-main leading-tight truncate"
                title={labelText}
              >
                {labelText}
              </p>
              <div className="mt-0.5 flex items-center gap-1.5 min-w-0 flex-wrap">
                <span className="text-[10px] text-text-muted tabular-nums leading-tight whitespace-nowrap">
                  {accountLabel}
                </span>
                {isGranted && (
                  <span
                    title={translate("Granted daily, nothing to press")}
                    className="text-[10px] font-medium px-1.5 py-[1px] rounded bg-surface-2 text-text-muted border border-border-subtle leading-tight whitespace-nowrap"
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
        </div>

        {/* Row 2: progress ratio + segmented horizontal bar */}
        <div className="mt-3">
          <div className="flex items-baseline justify-between gap-2 text-[11px] mb-1.5">
            <span className="text-text-muted leading-none">{translate("Progress")}</span>
            <span
              className={`font-semibold tabular-nums leading-none ${
                attention ? "ui-text-danger" : "text-text-main"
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

        {/* Row 3: lightweight semantic status badge + earned credits (only when > 0) */}
        <div className="mt-2.5 flex items-center justify-between gap-2 min-w-0">
          <span
            title={statusText}
            className={`inline-flex max-w-full min-w-0 items-center rounded-full border px-1.5 py-[2px] text-[10px] font-medium leading-none truncate tabular-nums ${statusBadgeClass}`}
          >
            {statusText}
          </span>
          {item.claimedToday > 0 && (
            <span
              title={translate("Credits today")}
              className="shrink-0 text-[11px] font-semibold tabular-nums ui-text-success"
            >
              +{formatNumber(item.claimedToday)}
            </span>
          )}
        </div>

        {/* Row 4: quiet metadata line (last run + optional routing-disabled note) */}
        <div className="mt-1.5 flex items-center justify-between gap-2 text-[10px] text-text-muted/85 leading-none min-w-0">
          <span className="tabular-nums truncate" title={translate("Last run")}>
            {translate("Last run")} {lastRunMeta}
          </span>
          {disabledNote && (
            <span
              className="shrink-0 truncate tabular-nums text-text-subtle"
              title={translate("Paused from inference routing, still checked in daily")}
            >
              {disabledNote}
            </span>
          )}
        </div>

        {/* Row 5: compact footer action bar — highlight retry only when actionable */}
        <div className="mt-2.5 pt-2 border-t border-border-subtle flex items-center justify-between gap-1">
          <button
            type="button"
            onClick={() => runCheckin(item.key, false)}
            disabled={Boolean(runningKey) || item.counts.total === 0}
            title={translate("Run pending accounts for this provider")}
            className={`inline-flex shrink-0 items-center gap-1 rounded-[8px] px-1.5 py-1 text-[11px] font-medium whitespace-nowrap transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${retryTone} ${FOCUS_CLASSES}`}
          >
            <span aria-hidden="true" className={`material-symbols-outlined text-[13px] ${runningThis ? "animate-spin motion-reduce:animate-none" : ""}`}>
              {runningThis ? "progress_activity" : "play_arrow"}
            </span>
            <span>
              {runningThis
                ? translate("Running...")
                : attention
                  ? translate("Retry")
                  : hasPending
                    ? translate("Run")
                    : translate("Recheck")}
            </span>
          </button>
          {canExpand && (
            <button
              type="button"
              aria-expanded={open}
              aria-controls={detailsId}
              onClick={() => toggleExpand(item.key, open)}
              title={open ? translate("Collapse accounts") : translate("Expand accounts")}
              className={`inline-flex shrink-0 items-center gap-0.5 rounded-[8px] px-1.5 py-1 text-[11px] font-medium whitespace-nowrap text-text-muted hover:text-text-main hover:bg-surface-2 transition-colors cursor-pointer ${FOCUS_CLASSES}`}
            >
              <span>{open ? translate("Collapse") : translate("View details")}</span>
              <span aria-hidden="true" className="material-symbols-outlined text-[15px]">
                {open ? "expand_less" : "expand_more"}
              </span>
            </button>
          )}
        </div>

        {open && canExpand && (
          <div id={detailsId} className="mt-2 pt-2 border-t border-border-subtle">
            {desc && (
              <p className={`text-[11px] leading-relaxed text-text-muted ${item.accounts.length > 0 ? "mb-2" : ""}`}>
                {desc}
              </p>
            )}
            {item.accounts.length > 0 ? (
              <div className={desc ? "pt-1 border-t border-border-subtle" : ""}>
                {item.accounts.map((acc) => (
                  <AccountRow
                    key={`${item.key}-${acc.id}`}
                    acc={acc}
                    itemKey={item.key}
                    canManualVerify={Boolean(WEB_CAPTCHA_URLS[item.key])}
                    verifying={Boolean(verifyingConnId) || Boolean(runningKey)}
                    verifyingThis={verifyingConnId === acc.id}
                    onManualVerify={handleManualCaptcha}
                  />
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
      <div role="region" aria-busy={loading} aria-labelledby="checkin-status-title">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between mb-4">
          <div className="flex items-center gap-3 min-w-0">
            <div className="size-10 rounded-[12px] flex items-center justify-center shrink-0 bg-primary/10 text-primary">
              <span aria-hidden="true" className="material-symbols-outlined text-[20px]">fact_check</span>
            </div>
            <div className="min-w-0">
              <h3 id="checkin-status-title" className="text-base sm:text-lg font-semibold leading-snug text-text-main">
                {translate("Today's check-in status / daily check-in")}
              </h3>
              <p className="text-xs text-text-muted mt-0.5 tabular-nums">
                {summary
                  ? enabledSummary
                  : loading
                    ? translate("Loading check-in status...")
                    : translate("Failed to load check-in status")}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              icon="refresh"
              loading={loading}
              onClick={loadStatus}
              disabled={Boolean(runningKey)}
              title={translate("Refresh status")}
              className={FOCUS_CLASSES}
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
              className={FOCUS_CLASSES}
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
                className={FOCUS_CLASSES}
              >
                {detailsOpen ? translate("Collapse list") : translate("Expand list")}
              </Button>
            )}
          </div>
        </div>

        {error && (
          <div role="alert" className="mb-3 flex flex-wrap items-center gap-2 rounded-[var(--radius-pill)] border ui-alert-danger px-3 py-2 text-xs">
            <span aria-hidden="true" className="material-symbols-outlined text-[16px] shrink-0">error</span>
            <span className="min-w-0 flex-1 break-words">{error}</span>
            <button
              type="button"
              onClick={loadStatus}
              disabled={loading || Boolean(runningKey)}
              className={`inline-flex items-center gap-1 rounded-[8px] px-2 py-0.5 font-medium hover:bg-danger/10 cursor-pointer disabled:opacity-50 ${FOCUS_CLASSES}`}
            >
              {translate("Retry")}
            </button>
          </div>
        )}

        {loading && !summary && <CheckinSkeleton />}

        {summary && (
          <div className="@container flex flex-col gap-3.5">
            {/* 4-column overview strip with uniform baselines and completion rate on Completed today */}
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
                badge={`${completionRate}%`}
                badgeTitle={translate("Completion rate {rate}%").replace("{rate}", String(completionRate))}
                badgeTone={totalAccounts > 0 && doneTotal === totalAccounts ? "green" : "default"}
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
              <div id="checkin-details-panel" className="flex flex-col gap-3.5">
                {/* Single-row compact filter bar on desktop; wraps naturally on narrow screens */}
                <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <div role="group" aria-label={translate("Status")} className="flex flex-wrap items-center gap-1.5">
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
                              ? "ui-text-danger font-semibold"
                              : tab.tone === "amber"
                                ? "ui-text-warning font-semibold"
                                : "opacity-75";
                        return (
                          <button
                            key={tab.id}
                            type="button"
                            aria-pressed={active}
                            onClick={() => setFilter(tab.id)}
                            className={`rounded-[10px] px-2.5 py-1 text-xs font-medium border transition-colors cursor-pointer whitespace-nowrap ${FOCUS_CLASSES} ${
                              active
                                ? "border-primary/35 bg-primary/10 text-primary"
                                : "border-border-subtle bg-surface/80 text-text-muted hover:text-text-main hover:border-border hover:bg-surface-2"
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

                    <span className="hidden sm:inline-block h-4 w-px bg-border mx-1" aria-hidden="true" />

                    <div role="group" aria-label={translate("Type")} className="flex flex-wrap items-center gap-1">
                      {sliceTabs.map((tab) => {
                        const active = sliceFilter === tab.id;
                        const empty = tab.id !== "all" && tab.count === 0;
                        return (
                          <button
                            key={tab.id}
                            type="button"
                            aria-pressed={active}
                            disabled={empty && !active}
                            title={tab.title}
                            onClick={() => setSliceFilter(tab.id)}
                            className={`rounded-[10px] px-2.5 py-1 text-xs font-medium border transition-colors cursor-pointer whitespace-nowrap disabled:opacity-45 disabled:cursor-not-allowed ${FOCUS_CLASSES} ${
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
                  </div>

                  <div className="flex items-center gap-1 ml-auto">
                    {hasActiveFilter && (
                      <button
                        type="button"
                        onClick={resetFilters}
                        className={`rounded-[10px] px-2 py-1 text-xs text-text-muted hover:text-primary hover:bg-primary/5 transition-colors cursor-pointer whitespace-nowrap ${FOCUS_CLASSES}`}
                      >
                        {translate("Reset")}
                      </button>
                    )}
                    <button
                      type="button"
                      aria-pressed={showEmpty}
                      onClick={() => setShowEmpty((v) => !v)}
                      className={`rounded-[10px] px-2 py-1 text-xs text-text-muted hover:text-text-main hover:bg-surface-2 transition-colors cursor-pointer whitespace-nowrap tabular-nums ${FOCUS_CLASSES}`}
                    >
                      {showEmpty
                        ? translate("Hide empty items")
                        : `${translate("Show empty items")}${hiddenEmptyCount > 0 ? ` (${hiddenEmptyCount})` : ""}`}
                    </button>
                  </div>
                </div>

                {/* Unified responsive 4-column card tray */}
                {gridItems.length === 0 ? (
                  <div role="status" className="rounded-[var(--radius-pill)] border border-dashed border-border bg-bg px-4 py-6 text-center">
                    <p className="text-xs text-text-muted">
                      {translate("No check-in items match the current filter.")}
                    </p>
                    {hasActiveFilter && (
                      <button
                        type="button"
                        onClick={resetFilters}
                        className={`mt-2.5 inline-flex items-center rounded-[10px] border border-border bg-surface px-2.5 py-1 text-xs font-medium text-text-main hover:border-primary/35 hover:text-primary transition-colors cursor-pointer ${FOCUS_CLASSES}`}
                      >
                        {translate("Clear filters")}
                      </button>
                    )}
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
