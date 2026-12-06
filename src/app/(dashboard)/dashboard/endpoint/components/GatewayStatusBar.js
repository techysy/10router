"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import PropTypes from "prop-types";
import Card from "@/shared/components/Card";
import { fmtCost } from "@/shared/utils/currency";
import { fmtTokens } from "@/shared/utils/compactNumber";
import { getCurrentLocale, translate } from "@/i18n/runtime";
import { quotaDateWord } from "@/shared/components/QuotaMeter";
import { windowKind } from "@/shared/utils/quotaWindows";

const QUOTA_WINDOWS_CACHE = "quotaWindowsCache"; // the quota tracker's browser cache (QuotaWindowTimeline)
const STATS_REFRESH_MS = 60000;
const TICK_MS = 30000;

// Nearest upcoming window reset across all connections, read from the quota
// tracker's browser cache. No upstream calls — the bar paints instantly, and
// when the quota page has never run (cache empty) the chip simply stays hidden.
function nextResetFromCache() {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(QUOTA_WINDOWS_CACHE);
    const connections = raw ? JSON.parse(raw)?.connections : null;
    if (!Array.isArray(connections)) return null;
    const now = Date.now();
    let next = null;
    for (const conn of connections) {
      for (const q of Array.isArray(conn?.quotas) ? conn.quotas : []) {
        if (!windowKind(q) && !(q?.credit === true && q?.detailOnly === true)) continue;
        const t = new Date(q.resetAt).getTime();
        if (Number.isFinite(t) && t > now && (next === null || t < next)) next = t;
      }
    }
    return next;
  } catch {
    return null;
  }
}

function Divider() {
  return <span className="hidden sm:block h-4 w-px shrink-0 bg-border" aria-hidden="true" />;
}

function Segment({ href, label, value, children }) {
  return (
    <Link href={href} className="flex min-w-0 items-center gap-1.5 transition-opacity hover:opacity-75">
      {children}
      <span className="text-text-muted">{label}</span>
      {value !== undefined && (
        <span className="font-semibold tabular-nums text-text-main">{value}</span>
      )}
    </Link>
  );
}

Segment.propTypes = {
  href: PropTypes.string.isRequired,
  label: PropTypes.string.isRequired,
  value: PropTypes.node,
  children: PropTypes.node,
};

/**
 * Gateway status bar — the home page's "is my gateway healthy" glance.
 *
 * Live in-flight requests from the usage SSE stream, today's requests/tokens
 * and estimated cost (regional currency) from the usage stats REST, the
 * nearest quota-window reset from the quota tracker's browser cache, and an
 * error chip when the stream reports a failing provider. Every segment links
 * to where the detail lives. Mounts at the top of the endpoint (home) page.
 */
export default function GatewayStatusBar() {
  const [today, setToday] = useState(null);
  const [activeCount, setActiveCount] = useState(0);
  const [errorProvider, setErrorProvider] = useState("");
  const [nextReset, setNextReset] = useState(null);
  const [, setTick] = useState(0); // re-render so countdown wording follows the clock

  useEffect(() => {
    let alive = true;
    const loadStats = async () => {
      try {
        const res = await fetch("/api/usage/stats?period=today", { cache: "no-store" });
        const d = res.ok ? await res.json() : null;
        if (alive && d) setToday(d);
      } catch {
        // keep the last painted values; the bar never blocks the page
      }
    };
    // Inline IIFE on mount (named-callback calls from effect bodies trip
    // react-hooks/set-state-in-effect in this repo's lint config).
    (async () => {
      try {
        const res = await fetch("/api/usage/stats?period=today", { cache: "no-store" });
        const d = res.ok ? await res.json() : null;
        if (alive && d) setToday(d);
      } catch {
        // keep the last painted values; the bar never blocks the page
      }
      // First paint of the reset chip — placed past the await so this is not a
      // synchronous setState within the effect body (react-hooks/set-state-in-effect).
      setNextReset(nextResetFromCache());
    })();

    const id = setInterval(() => {
      loadStats();
      setNextReset(nextResetFromCache());
    }, STATS_REFRESH_MS);
    const tick = setInterval(() => setTick((t) => t + 1), TICK_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") {
        loadStats();
        setNextReset(nextResetFromCache());
      }
    };
    document.addEventListener("visibilitychange", onVisible);

    const es = new EventSource("/api/usage/stream");
    es.onmessage = (e) => {
      try {
        const d = JSON.parse(e.data);
        setActiveCount(Array.isArray(d.activeRequests) ? d.activeRequests.length : 0);
        setErrorProvider(d.errorProvider || "");
      } catch {
        // transient SSE payload — ignore
      }
    };

    return () => {
      alive = false;
      clearInterval(id);
      clearInterval(tick);
      document.removeEventListener("visibilitychange", onVisible);
      es.close();
    };
  }, []);

  const live = activeCount > 0;
  const locale = getCurrentLocale();

  return (
    <Card padding="sm" className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-2.5">
      {/* Live in-flight requests — the dot breathes while anything is running */}
      <Segment href="/dashboard/usage" label={translate("Active")} value={activeCount}>
        <span className={`size-2 shrink-0 rounded-full ${live ? "bg-success animate-pulse" : "bg-border"}`} />
      </Segment>
      <Divider />
      {/* Today at a glance: requests, tokens in/out, est. cost */}
      {/* Own gateway traffic (gatewayRequests), NOT the all-inclusive
          totalRequests: this bar sits right above the per-API-key digest
          card, and imported client-ledger rows (mirasim / ZCode sync) never
          appear there — mixing the two made the numbers disagree. Older
          servers without the field fall back to the total. */}
      <Segment href="/dashboard/usage" label={translate("Today")} value={today ? fmtTokens(today.gatewayRequests ?? today.totalRequests, locale) : "—"}>
        <span className="material-symbols-outlined text-[16px] text-text-muted">insights</span>
      </Segment>
      {today && (
        <span className="truncate text-xs tabular-nums text-text-muted">
          <span className="text-primary">{fmtTokens(today.totalPromptTokens, locale)}↑</span>
          {" "}
          <span className="text-success">{fmtTokens(today.totalCompletionTokens, locale)}↓</span>
        </span>
      )}
      <Divider />
      <Segment href="/dashboard/usage" label={translate("Est. Cost")} value={today ? `~${fmtCost(today.totalCost)}` : "—"}>
        <span className="material-symbols-outlined text-[16px] text-text-muted">payments</span>
      </Segment>
      {/* Nearest quota-window reset (from the quota tracker's cache) */}
      {nextReset && (
        <>
          <Divider />
          <Segment
            href="/dashboard/quota"
            label={quotaDateWord(true, new Date(nextReset).toISOString())}
          >
            <span className="material-symbols-outlined text-[16px] text-text-muted">schedule</span>
          </Segment>
        </>
      )}
      {/* The stream tells us which provider last errored — surface it here */}
      {errorProvider && (
        <span
          className="ml-auto flex items-center gap-1.5 rounded-full border border-danger/30 bg-danger/10 px-2.5 py-0.5 text-xs font-medium text-danger"
          title={translate("The most recent request to this provider failed")}
        >
          <span className="material-symbols-outlined text-[14px]">error</span>
          {errorProvider}
        </span>
      )}
    </Card>
  );
}
