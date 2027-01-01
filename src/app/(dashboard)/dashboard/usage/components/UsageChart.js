"use client";

import { useState, useEffect, useMemo } from "react";
import PropTypes from "prop-types";
import {
  AreaChart,
  Area,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
} from "recharts";
import Card from "@/shared/components/Card";
import { AI_PROVIDERS } from "@/shared/constants/providers";
import { fmtCost } from "@/shared/utils/currency";
import { formatFamilyLabel } from "@/shared/utils/modelFamily";
import { resolveProviderMeta } from "@/shared/utils/usageByProvider";
import { translate } from "@/i18n/runtime";

const fmtTokens = (n) => {
  if (n >= 1000000000) return `${(n / 1000000000).toFixed(1)}B`;
  if (n >= 1000000) return `${(n / 1000000).toFixed(1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}K`;
  return String(n || 0);
};

const fmtChartCost = (n) => fmtCost(n, 4);

// Series palette (by legend order); "other" always renders neutral gray.
// Colors live in the theme layer (--chart-* in globals.css) so all eight
// themes restyle the charts from CSS alone; "other" is its own token.
const seriesColor = (key, idx) =>
  key === "other" ? "var(--chart-other)" : `var(--chart-${(idx % 8) + 1})`;

// Display cap: at most 8 series (top 7 named items + "other"), matching
// server-side finalizeSeriesBuckets(..., 7) and the 8 --chart-* theme slots.
const MAX_LEGEND_SERIES = 8;

const formatProviderLabel = (providerKey, providerNodeMap) => {
  if (providerKey === "other") return translate("Other");
  const meta = resolveProviderMeta({
    providerId: providerKey,
    providerMap: AI_PROVIDERS,
    nodeMap: providerNodeMap,
  });
  return translate(meta.label || providerKey);
};

const CHART_TOOLTIP_CONTENT_STYLE = {
  backgroundColor: "var(--chart-tooltip-bg, var(--color-surface))",
  border: "1px solid var(--color-border)",
  borderRadius: "8px",
  fontSize: "12px",
  color: "var(--color-text-main)",
  boxShadow: "var(--shadow-soft)",
};

const CHART_TOOLTIP_LABEL_STYLE = {
  color: "var(--color-text-main)",
  fontWeight: 600,
  marginBottom: 4,
};

const CHART_AXIS_TICK = { fontSize: 10, fill: "var(--color-text-muted)" };
const CHART_ACTIVE_DOT = { r: 4, stroke: "var(--color-surface)", strokeWidth: 2 };

export default function UsageChart({ period = "7d", providerNodeMap = {} }) {
  const [data, setData] = useState([]);
  const [loading, setLoading] = useState(true);
  const [viewMode, setViewMode] = useState("tokens");

  // No setLoading(true): state starts true; period changes re-fetch with the
  // fresh result (inline IIFE mirrors UsageDashboard — a named callback that
  // sets state trips react-hooks/set-state-in-effect when called from here).
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(`/api/usage/chart?period=${period}`);
        if (res.ok) {
          const json = await res.json();
          if (!cancelled) setData(json);
        }
      } catch (e) {
        console.error("Failed to fetch chart data:", e);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [period]);

  const isMultiSeries = viewMode === "models" || viewMode === "providers";
  const seriesField = viewMode === "providers" ? "byProvider" : "byModel";

  // Series keys ordered by period total (server already folded the tail into
  // "other"); rows are flattened so each series renders as its own Area layer.
  const orderedSeriesKeys = useMemo(() => {
    if (!isMultiSeries) return [];
    const totals = {};
    for (const d of data) {
      for (const [k, t] of Object.entries(d[seriesField] || {})) totals[k] = (totals[k] || 0) + t;
    }
    return Object.keys(totals).sort((a, b) => totals[b] - totals[a]);
  }, [data, isMultiSeries, seriesField]);

  const displayedSeries = useMemo(() => {
    const hasOther = orderedSeriesKeys.includes("other");
    const named = orderedSeriesKeys.filter((k) => k !== "other");
    const top = named.slice(0, hasOther ? MAX_LEGEND_SERIES - 1 : MAX_LEGEND_SERIES);
    return hasOther ? [...top, "other"] : top;
  }, [orderedSeriesKeys]);

  const multiSeriesData = useMemo(() => {
    if (!isMultiSeries) return [];
    const shown = new Set(displayedSeries);
    const named = displayedSeries.filter((k) => k !== "other");
    const keepOther = displayedSeries.includes("other");
    const rows = data.map((d) => {
      const src = d[seriesField] || {};
      const row = { label: d.label };
      for (const k of named) row[k] = typeof src[k] === "number" ? src[k] : 0;
      if (keepOther) {
        let agg = typeof src.other === "number" ? src.other : 0;
        for (const [k, v] of Object.entries(src)) {
          if (!shown.has(k)) agg += typeof v === "number" ? v : 0;
        }
        row.other = agg;
      }
      return row;
    });
    // Bucket gaps are filled with real 0s — ALWAYS, including interior gaps.
    // A series that ran at 02:00 and again at 18:00 was simply idle in between;
    // zero-filling makes idle time visibly idle and lets monotone smoothing
    // shape runs of real samples instead of drawing a flat connector.
    for (const k of displayedSeries) {
      for (let i = 0; i < rows.length; i++) {
        if (typeof rows[i][k] !== "number") rows[i][k] = 0;
      }
    }
    return rows;
  }, [data, isMultiSeries, seriesField, displayedSeries]);

  const formatSeriesLabel = (key) =>
    viewMode === "providers"
      ? formatProviderLabel(key, providerNodeMap)
      : formatFamilyLabel(key);

  const hasData = isMultiSeries
    ? displayedSeries.length > 0
    : data.some((d) => d.tokens > 0 || d.cost > 0);

  const MODES = [
    { key: "tokens", label: "Tokens" },
    { key: "cost", label: "Cost" },
    { key: "models", label: "Model Type" },
    { key: "providers", label: "Provider" },
  ];

  return (
    <Card className="flex min-w-0 flex-col gap-3 p-3 sm:p-4">
      {/* Top row: mode tabs on the left, multi-series legend pinned to the
          container's right edge (in Model Type / Provider views). The chart's
          own <Legend> renders below the plot and wastes a row, so the legend
          is hand-built here — same colors via seriesColor(), staying in sync.

          Responsive: 2×2 tab grid on narrow phones keeps labels readable without
          wrapping; from `sm` up it expands to a single 4-column row and the
          legend hugs the right edge (`sm:w-auto sm:justify-end`). */}
      <div className="flex w-full flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <div className="grid w-full grid-cols-2 items-center gap-1 rounded-lg border border-border bg-bg-alt p-1 sm:w-auto sm:grid-cols-4">
          {MODES.map((m) => (
            <button
              key={m.key}
              onClick={() => setViewMode(m.key)}
              className={`whitespace-nowrap px-2.5 sm:px-3 py-1.5 sm:py-1 rounded-md text-sm font-medium transition-colors ${viewMode === m.key ? "bg-primary text-white shadow-sm" : "text-text-muted hover:text-text hover:bg-surface-2"}`}
            >
              {m.label}
            </button>
          ))}
        </div>

        {isMultiSeries && displayedSeries.length > 0 && (
          <div className="flex w-full min-w-0 flex-wrap items-center justify-start gap-x-3 gap-y-1.5 text-[11px] leading-none text-text-muted sm:w-auto sm:justify-end sm:gap-y-1 sm:pr-3">
            {displayedSeries.map((k, i) => (
              <span key={k} className="flex max-w-full min-w-0 items-center gap-1.5 whitespace-nowrap">
                <span
                  className="inline-block size-1.5 shrink-0 rounded-full"
                  style={{ backgroundColor: seriesColor(k, i) }}
                />
                <span className="truncate">{formatSeriesLabel(k)}</span>
              </span>
            ))}
          </div>
        )}
      </div>

      {loading ? (
        <div className="h-48 flex items-center justify-center text-text-muted text-sm">Loading...</div>
      ) : !hasData ? (
        <div className="h-48 flex items-center justify-center text-text-muted text-sm">No data for this period</div>
      ) : isMultiSeries ? (
        <div className="w-full min-w-0">
          <ResponsiveContainer width="100%" height={264}>
          <AreaChart data={multiSeriesData} margin={{ top: 4, right: 8, left: 0, bottom: 0 }}>
            {/* Same soft vertical-fade fill as the Tokens/Cost curves, one
                gradient per series color. */}
            <defs>
              {displayedSeries.map((k, i) => (
                <linearGradient key={k} id={`gradSeries-${viewMode}-${i}`} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="5%" stopColor={seriesColor(k, i)} stopOpacity={0.25} />
                  <stop offset="95%" stopColor={seriesColor(k, i)} stopOpacity={0} />
                </linearGradient>
              ))}
            </defs>
            <CartesianGrid strokeDasharray="3 3" stroke="var(--color-border)" />
            <XAxis
              dataKey="label"
              tick={CHART_AXIS_TICK}
              tickLine={false}
              axisLine={false}
              interval="preserveStartEnd"
            />
            <YAxis
              tick={CHART_AXIS_TICK}
              tickLine={false}
              axisLine={false}
              tickFormatter={fmtTokens}
              width={50}
            />
            <Tooltip
              contentStyle={CHART_TOOLTIP_CONTENT_STYLE}
              labelStyle={CHART_TOOLTIP_LABEL_STYLE}
              formatter={(value, name) => [fmtTokens(value), formatSeriesLabel(name)]}
              itemSorter={(item) => -(Number(item.value) || 0)}
            />
            {/* Legend lives in the header row (see above) — no <Legend> here. */}
            {displayedSeries.map((k, i) => (
              <Area
                key={k}
                type="monotone"
                dataKey={k}
                stroke={seriesColor(k, i)}
                strokeWidth={2}
                fill={`url(#gradSeries-${viewMode}-${i})`}
                // No connectNulls: every bucket is a real number now (gaps are
                // zero-filled above), so the curve dives to the baseline during
                // idle hours instead of floating a connector over them.
                dot={false}
                activeDot={CHART_ACTIVE_DOT}
                name={k}
              />
            ))}
          </AreaChart>
          </ResponsiveContainer>
        </div>
      ) : (
        <div className="w-full min-w-0">
          <ResponsiveContainer width="100%" height={264}>
          <AreaChart data={data} margin={{ top: 4, right: 8, left: 0, bottom: 0 }}>
            <defs>
              <linearGradient id="gradTokens" x1="0" y1="0" x2="0" y2="1">
                <stop offset="5%" stopColor="var(--chart-tokens)" stopOpacity={0.25} />
                <stop offset="95%" stopColor="var(--chart-tokens)" stopOpacity={0} />
              </linearGradient>
              <linearGradient id="gradCost" x1="0" y1="0" x2="0" y2="1">
                <stop offset="5%" stopColor="var(--chart-cost)" stopOpacity={0.25} />
                <stop offset="95%" stopColor="var(--chart-cost)" stopOpacity={0} />
              </linearGradient>
            </defs>
            <CartesianGrid strokeDasharray="3 3" stroke="var(--color-border)" />
            <XAxis
              dataKey="label"
              tick={CHART_AXIS_TICK}
              tickLine={false}
              axisLine={false}
              interval="preserveStartEnd"
            />
            <YAxis
              tick={CHART_AXIS_TICK}
              tickLine={false}
              axisLine={false}
              tickFormatter={viewMode === "tokens" ? fmtTokens : fmtChartCost}
              width={50}
            />
            <Tooltip
              contentStyle={CHART_TOOLTIP_CONTENT_STYLE}
              labelStyle={CHART_TOOLTIP_LABEL_STYLE}
              formatter={(value, name) =>
                name === "tokens" ? [fmtTokens(value), "Tokens"] : [fmtChartCost(value), "Cost"]
              }
            />
            {viewMode === "tokens" ? (
              <Area
                type="monotone"
                dataKey="tokens"
                stroke="var(--chart-tokens)"
                strokeWidth={2}
                fill="url(#gradTokens)"
                dot={false}
                activeDot={CHART_ACTIVE_DOT}
              />
            ) : (
              <Area
                type="monotone"
                dataKey="cost"
                stroke="var(--chart-cost)"
                strokeWidth={2}
                fill="url(#gradCost)"
                dot={false}
                activeDot={CHART_ACTIVE_DOT}
              />
            )}
          </AreaChart>
          </ResponsiveContainer>
        </div>
      )}
    </Card>
  );
}

UsageChart.propTypes = {
  period: PropTypes.string,
  providerNodeMap: PropTypes.object,
};
