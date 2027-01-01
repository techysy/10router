"use client";

import { useState, useEffect, useMemo, useCallback, useRef } from "react";
import { useSearchParams, useRouter } from "next/navigation";
import { FREE_PROVIDERS, AI_PROVIDERS } from "@/shared/constants/providers";
import { getModelFamilyInfo, getFamilyKindMeta } from "@/shared/utils/modelFamily";
import { collectProviderDataMap, CUSTOM_PROVIDER_BADGE, EXTERNAL_APP_BADGE, UNKNOWN_PROVIDER_KEY } from "@/shared/utils/usageByProvider";
import { translate } from "@/i18n/runtime";

// Keep providers without serviceKinds (default LLM) or with "llm" in serviceKinds
function isLLMProvider(id) {
  const p = AI_PROVIDERS[id];
  if (!p?.serviceKinds) return true;
  return p.serviceKinds.includes("llm");
}

// A noAuth free provider is shown on the usage topology canvas unless the user
// has hidden it via the providers-page toggle, or it defaults hidden (e.g. a
// terminated service like mimo-free) and hasn't been explicitly shown.
function isTopologyVisible(p, topologyVisibility) {
  const setting = topologyVisibility?.[p.id];
  if (setting === false) return false;
  if (setting === true) return true;
  return !p.topologyHiddenByDefault;
}
import Badge from "./Badge";
import Card from "./Card";
import ProviderIcon from "./ProviderIcon";
import OverviewCards from "@/app/(dashboard)/dashboard/usage/components/OverviewCards";
import UsageTable, { fmt, fmtTime } from "@/app/(dashboard)/dashboard/usage/components/UsageTable";
import dynamic from "next/dynamic";
// Lazy-load: keeps @xyflow/react and recharts out of the initial bundle
const ProviderTopology = dynamic(() => import("@/app/(dashboard)/dashboard/usage/components/ProviderTopology"), { ssr: false });
const UsageChart = dynamic(() => import("@/app/(dashboard)/dashboard/usage/components/UsageChart"), { ssr: false });

function timeAgo(timestamp) {
  const diff = Math.floor((Date.now() - new Date(timestamp)) / 1000);
  if (diff < 60) return `${diff}s ago`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}

// Auto-update time display every second without re-rendering parent
function TimeAgo({ timestamp }) {
  const [, setTick] = useState(0);
  
  useEffect(() => {
    const timer = setInterval(() => setTick(t => t + 1), 1000);
    return () => clearInterval(timer);
  }, []);
  
  return <>{timeAgo(timestamp)}</>;
}

function RecentRequests({ requests = [] }) {
  return (
    <Card className="flex min-w-0 flex-col overflow-hidden" padding="sm" style={{ height: 480 }}>
      {/* Header */}
      <div className="px-1 py-2 border-b border-border shrink-0">
        <span className="text-xs font-semibold text-text-muted uppercase tracking-wide">Recent Requests</span>
      </div>

      {!requests.length ? (
        <div className="flex-1 flex items-center justify-center text-text-muted text-sm">No requests yet.</div>
      ) : (
        <div className="flex-1 overflow-y-auto">
          <table className="w-full min-w-[300px] border-collapse text-xs">
            <thead className="sticky top-0 bg-bg z-10">
              <tr className="border-b border-border">
                <th className="py-1.5 text-left font-semibold text-text-muted w-2"></th>
                <th className="py-1.5 text-left font-semibold text-text-muted">Model</th>
                <th className="py-1.5 text-right font-semibold text-text-muted whitespace-nowrap">In / Out</th>
                <th className="py-1.5 text-right font-semibold text-text-muted">When</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/50">
              {requests.map((r, i) => {
                const ok = !r.status || r.status === "ok" || r.status === "success";
                return (
                  <tr key={i} className="hover:bg-bg-alt transition-colors">
                    <td className="py-1.5">
                      <span className={`block w-1.5 h-1.5 rounded-full ${ok ? "bg-success" : "bg-danger"}`} />
                    </td>
                    <td className="py-1.5 font-mono truncate max-w-[120px]" title={r.rawModel && r.rawModel !== r.model ? r.rawModel : r.model}>{r.model}</td>
                    <td className="py-1.5 text-right whitespace-nowrap">
                      <span className="text-primary">{fmt(r.promptTokens)}↑</span>
                      {" "}
                      <span className="text-success">{fmt(r.completionTokens)}↓</span>
                    </td>
                    <td className="py-1.5 text-right text-text-muted whitespace-nowrap"><TimeAgo timestamp={r.timestamp} /></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

function sortData(dataMap, pendingMap = {}, sortBy, sortOrder) {
  return Object.entries(dataMap || {})
    .map(([key, data]) => {
      const totalTokens = (data.promptTokens || 0) + (data.completionTokens || 0);
      const totalCost = data.cost || 0;
      // ponytail: cost split is a token-share allocation of the (rate-accurate)
      // server total, not a per-rate recompute. cached is a subset of prompt, so
      // peel it out of the input share. Upgrade to a stored per-component cost
      // breakdown if exact cached-rate cost display is needed.
      const cachedTokens = data.cachedTokens || 0;
      const nonCachedInput = Math.max(0, (data.promptTokens || 0) - cachedTokens);
      const inputCost = totalTokens > 0 ? nonCachedInput * (totalCost / totalTokens) : 0;
      const cachedCost = totalTokens > 0 ? cachedTokens * (totalCost / totalTokens) : 0;
      const outputCost = totalTokens > 0 ? (data.completionTokens || 0) * (totalCost / totalTokens) : 0;
      return { ...data, key, totalTokens, totalCost, inputCost, cachedCost, outputCost, pending: pendingMap[key] || 0 };
    })
    .sort((a, b) => {
      let valA = a[sortBy];
      let valB = b[sortBy];
      if (typeof valA === "string") valA = valA.toLowerCase();
      if (typeof valB === "string") valB = valB.toLowerCase();
      if (valA < valB) return sortOrder === "asc" ? -1 : 1;
      if (valA > valB) return sortOrder === "asc" ? 1 : -1;
      return 0;
    });
}

function getGroupKey(item, keyField) {
  switch (keyField) {
    // 按模型统计统一按规范模型家族分组，与首页端点卡和顶部图表口径一致。
    case "modelFamily": return getModelFamilyInfo(item.rawModel, item.modelDisplay).key;
    // 按供应商统计按规整后的 providerId（缺失归到 UNKNOWN_PROVIDER_KEY）分组。
    case "provider": return item.providerGroupKey || UNKNOWN_PROVIDER_KEY;
    // 分组仍按原始 id：同模型的历史行都落在同一组，展示名只用于显示。
    case "rawModel": return item.rawModel || "Unknown Model";
    case "accountName": return item.accountName || `Account ${item.connectionId?.slice(0, 8)}...` || "Unknown Account";
    case "keyName": return item.keyName || "Unknown Key";
    case "endpoint": return item.endpoint || "Unknown Endpoint";
    default: return item[keyField] || "Unknown";
  }
}

// 统计行的模型显示名：优先服务端映射（modelDisplay），无则原样 rawModel。
function modelCell(item) {
  return item.modelDisplay || item.rawModel || "Unknown Model";
}

// 原始 id 与展示名不同时给悬浮提示，方便对回上游报错里的原始代号。
function modelTitle(item) {
  const raw = item.rawModel || "";
  const display = modelCell(item);
  return raw && raw !== display ? raw : undefined;
}

function groupDataByKey(data, keyField) {
  if (!Array.isArray(data)) return [];
  const groups = {};
  data.forEach((item) => {
    const gk = getGroupKey(item, keyField);
    if (!groups[gk]) {
      const familyMeta = keyField === "modelFamily"
        ? getModelFamilyInfo(item.rawModel, item.modelDisplay)
        : null;
      const providerMeta = keyField === "provider" ? (item.providerMeta || null) : null;
      groups[gk] = {
        groupKey: gk,
        groupLabel: familyMeta ? familyMeta.label : (providerMeta ? providerMeta.label : gk),
        groupMeta: familyMeta || providerMeta,
        summary: { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, totalTokens: 0, cost: 0, inputCost: 0, cachedCost: 0, outputCost: 0, lastUsed: null, pending: 0 },
        items: [],
      };
    }
    const s = groups[gk].summary;
    s.requests += item.requests || 0;
    s.promptTokens += item.promptTokens || 0;
    s.completionTokens += item.completionTokens || 0;
    s.cachedTokens += item.cachedTokens || 0;
    s.totalTokens += item.totalTokens || 0;
    s.cost += item.cost || 0;
    s.inputCost += item.inputCost || 0;
    s.cachedCost += item.cachedCost || 0;
    s.outputCost += item.outputCost || 0;
    s.pending += item.pending || 0;
    if (item.lastUsed && (!s.lastUsed || new Date(item.lastUsed) > new Date(s.lastUsed))) {
      s.lastUsed = item.lastUsed;
    }
    groups[gk].items.push(item);
  });
  return Object.values(groups);
}

// Value columns the table renders (tokens + costs + requests/lastUsed).
// Rows on screen are group summaries, so sorting by one of these must order
// the GROUPS by their summary totals — ordering the pre-group items (what
// sortData does) leaves the visible group order decided by whichever group
// happens to own the first-ranked single item.
const SUMMARY_SORT_FIELDS = new Set([
  "requests", "lastUsed",
  "promptTokens", "cachedTokens", "completionTokens", "totalTokens",
  "cost", "inputCost", "cachedCost", "outputCost",
]);

function sortGroupsBySummary(groups, sortBy, sortOrder) {
  if (!SUMMARY_SORT_FIELDS.has(sortBy)) return groups;
  const dir = sortOrder === "asc" ? 1 : -1;
  return [...groups].sort((a, b) => {
    let valA = a.summary[sortBy];
    let valB = b.summary[sortBy];
    if (sortBy === "lastUsed") {
      valA = valA ? new Date(valA).getTime() : 0;
      valB = valB ? new Date(valB).getTime() : 0;
    }
    return ((valA || 0) - (valB || 0)) * dir;
  });
}

function buildGroupedTableData(dataMap, pendingMap, keyField, sortBy, sortOrder) {
  const sorted = sortData(dataMap, pendingMap, sortBy, sortOrder);
  const groups = groupDataByKey(sorted, keyField);
  if ((keyField === "modelFamily" && sortBy === "rawModel") || (keyField === "provider" && sortBy === "provider")) {
    const dir = sortOrder === "asc" ? 1 : -1;
    return [...groups].sort(
      (a, b) => String(a.groupLabel || a.groupKey).localeCompare(String(b.groupLabel || b.groupKey)) * dir
    );
  }
  if (keyField === "provider" && sortBy === "rawModel") {
    return [...groups].sort(
      (a, b) => String(a.groupLabel || a.groupKey).localeCompare(String(b.groupLabel || b.groupKey))
    );
  }
  return sortGroupsBySummary(groups, sortBy, sortOrder);
}

const MODEL_COLUMNS = [
  { field: "rawModel", label: "Model" },
  { field: "provider", label: "Provider" },
  { field: "requests", label: "Requests", align: "right" },
  { field: "lastUsed", label: "Last Used", align: "right" },
];

const PROVIDER_COLUMNS = [
  { field: "provider", label: "Provider" },
  { field: "rawModel", label: "Model" },
  { field: "requests", label: "Requests", align: "right" },
  { field: "lastUsed", label: "Last Used", align: "right" },
];

const ACCOUNT_COLUMNS = [
  { field: "rawModel", label: "Model" },
  { field: "provider", label: "Provider" },
  { field: "accountName", label: "Account" },
  { field: "requests", label: "Requests", align: "right" },
  { field: "lastUsed", label: "Last Used", align: "right" },
];

const API_KEY_COLUMNS = [
  { field: "keyName", label: "API Key Name" },
  { field: "rawModel", label: "Model" },
  { field: "provider", label: "Provider" },
  { field: "requests", label: "Requests", align: "right" },
  { field: "lastUsed", label: "Last Used", align: "right" },
];

const ENDPOINT_COLUMNS = [
  { field: "endpoint", label: "Endpoint" },
  { field: "rawModel", label: "Model" },
  { field: "provider", label: "Provider" },
  { field: "requests", label: "Requests", align: "right" },
  { field: "lastUsed", label: "Last Used", align: "right" },
];

const TABLE_OPTIONS = [
  { value: "model", label: "Usage by Model" },
  { value: "provider", label: "Usage by Provider" },
  { value: "account", label: "Usage by Account" },
  { value: "apiKey", label: "Usage by API Key" },
  { value: "endpoint", label: "Usage by Endpoint" },
];

const PERIODS = [
  { value: "today", label: "Today" },
  { value: "24h", label: "24h" },
  { value: "7d", label: "7D" },
  { value: "30d", label: "30D" },
  { value: "60d", label: "60D" },
  { value: "all", label: "All" },
];

export default function UsageStats({ period: periodProp, setPeriod: setPeriodProp, hidePeriodSelector = false } = {}) {
  const router = useRouter();
  const searchParams = useSearchParams();

  const sortBy = searchParams.get("sortBy") || "rawModel";
  const sortOrder = searchParams.get("sortOrder") || "asc";

  const [stats, setStats] = useState(null);
  const [loading, setLoading] = useState(true);
  const [fetching, setFetching] = useState(false);
  const [tableView, setTableView] = useState("model");
  const [viewMode, setViewMode] = useState("costs");
  const [providers, setProviders] = useState([]);
  const [providerNodeMap, setProviderNodeMap] = useState({});
  const [topologyVisibility, setTopologyVisibility] = useState({});
  const [periodLocal, setPeriodLocal] = useState("today");
  const isInitialLoad = useRef(true);
  const hasLoadedStats = useRef(false);
  const period = periodProp ?? periodLocal;
  const setPeriod = setPeriodProp ?? setPeriodLocal;

  // Fetch connected providers once, deduplicate by provider type
  // Always include noAuth free providers (e.g. opencode) regardless of connections
  useEffect(() => {
    Promise.all([
      fetch("/api/providers").then((r) => r.ok ? r.json() : null),
      fetch("/api/provider-nodes", { cache: "no-store" }).then((r) => r.ok ? r.json() : null),
      fetch("/api/settings", { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : null))
        .then((s) => ({
          topologyVisibility: s?.topologyVisibility || {},
          showCommunityProviders: s?.showCommunityProviders !== false,
        })),
    ])
      .then(([d, nodesData, { topologyVisibility, showCommunityProviders }]) => {
        setTopologyVisibility(topologyVisibility);
        // Build node name and metadata lookup for custom providers
        const nodeNameMap = {};
        const nodeMetaMap = {};
        for (const node of (nodesData?.nodes || [])) {
          nodeNameMap[node.id] = node.name;
          nodeMetaMap[node.id] = { name: node.name, website: node.website || null };
        }
        setProviderNodeMap(nodeMetaMap);
        // Trial providers (体验) are hidden from
        // the topology unless the "Show community providers" setting is on — keep
        // this in sync with the providers page filter.
        const isCommunityHidden = (providerId) =>
          !showCommunityProviders && AI_PROVIDERS[providerId]?.community === true;
        const seen = new Set();
        const unique = (d?.connections || []).filter((c) => {
          if (c.isActive === false) return false;
          // Ghost rows: a connection whose provider left the registry (e.g.
          // tokenharbor-free, delisted in 1.4.1 while its DB rows survived)
          // must not resurrect on the canvas — AI_PROVIDERS[id] is undefined,
          // so every registry-based filter below would silently pass it and
          // getProviderConfig would paint a grey unnamed box.
          if (!AI_PROVIDERS[c.provider]) return false;
          if (!isLLMProvider(c.provider)) return false;
          if (isCommunityHidden(c.provider)) return false;
          // hidden 供应商（如 zed，registry 里 hidden: true）即便已连账号也
          // 不进 provider 列表，与下方 noAuth 分支的 !p.hidden 对齐。
          if (AI_PROVIDERS[c.provider]?.hidden) return false;
          if (seen.has(c.provider)) return false;
          seen.add(c.provider);
          return true;
        }).map((c) => ({
          ...c,
          nodeName: nodeNameMap[c.provider] || null,
        }));
        const noAuthProviders = Object.values(FREE_PROVIDERS)
          .filter((p) =>
            p.noAuth &&
            !p.hidden &&
            !isCommunityHidden(p.id) &&
            !seen.has(p.id) &&
            isLLMProvider(p.id) &&
            isTopologyVisible(p, topologyVisibility),
          )
          .map((p) => ({ provider: p.id, name: p.name }));
        setProviders([...unique, ...noAuthProviders]);
      })
      .catch(() => {});
  }, []);

  // Fetch filtered stats via REST when period changes
  useEffect(() => {
    // First load: show full spinner; subsequent: show subtle fetching indicator
    if (isInitialLoad.current) {
      isInitialLoad.current = false;
      setLoading(true);
    } else {
      setFetching(true);
    }

    fetch(`/api/usage/stats?period=${period}`)
      .then((r) => r.ok ? r.json() : null)
      .then((data) => {
        if (data) {
          hasLoadedStats.current = true;
          setStats((prev) => ({ ...prev, ...data }));
        }
      })
      .catch(() => {})
      .finally(() => {
        setLoading(false);
        setFetching(false);
      });
  }, [period]);

  // SSE connection - real-time updates for activeRequests + recentRequests only
  useEffect(() => {
    const es = new EventSource("/api/usage/stream");

    es.onmessage = (e) => {
      try {
        const data = JSON.parse(e.data);
        // Always merge only real-time fields, never overwrite full stats from REST
        setStats((prev) => {
          if (!prev) return prev;
          return {
            ...prev,
            activeRequests: data.activeRequests,
            recentRequests: data.recentRequests,
            errorProvider: data.errorProvider,
            pending: data.pending,
          };
        });
        if (hasLoadedStats.current) setLoading(false);
      } catch (err) {
        console.error("[SSE CLIENT] parse error:", err);
      }
    };

    es.onerror = () => setLoading(false);

    return () => es.close();
  }, []);

  const toggleSort = useCallback((tableType, field) => {
    const params = new URLSearchParams(searchParams.toString());
    if (params.get("sortBy") === field) {
      params.set("sortOrder", params.get("sortOrder") === "asc" ? "desc" : "asc");
    } else {
      params.set("sortBy", field);
      params.set("sortOrder", "asc");
    }
    router.replace(`?${params.toString()}`, { scroll: false });
  }, [searchParams, router]);

  // Compute active table data
  const activeTableConfig = useMemo(() => {
    if (!stats) return null;
    switch (tableView) {
      case "model": {
        const pendingMap = stats.pending?.byModel || {};
        return {
          columns: MODEL_COLUMNS,
          groupedData: buildGroupedTableData(stats.byModel, pendingMap, "modelFamily", sortBy, sortOrder),
          storageKey: "usage-stats:expanded-model-families",
          emptyMessage: "No usage recorded yet.",
          renderGroupLabel: (group) => {
            const kindMeta = getFamilyKindMeta(group.groupMeta?.kind);
            return (
            <div className="flex min-w-0 items-center gap-2">
              {group.groupMeta?.iconSrc ? (
                <img
                  src={group.groupMeta.iconSrc}
                  alt=""
                  width={20}
                  height={20}
                  className={`size-5 shrink-0 rounded object-contain${group.groupMeta?.iconClassName ? ` ${group.groupMeta.iconClassName}` : ""}`}
                  loading="lazy"
                  decoding="async"
                />
              ) : (
                <span className="material-symbols-outlined size-5 shrink-0 text-[18px] text-text-muted">
                  {kindMeta?.fallbackIcon || "category"}
                </span>
              )}
              <span
                className={`truncate font-semibold transition-colors ${group.summary.pending > 0 ? "text-primary" : "text-text-main"}`}
                title={group.groupLabel}
              >
                {group.groupLabel}
              </span>
              {kindMeta && (
                <span className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium leading-none ${kindMeta.badgeClass}`}>
                  {translate(kindMeta.label)}
                </span>
              )}
              <span className="shrink-0 rounded-full bg-surface-2 px-1.5 py-0.5 text-[10px] font-medium leading-none text-text-muted tabular-nums">
                {group.items.length}
              </span>
            </div>
            );
          },
          renderSummaryCells: (group) => (
            <>
              <td className="px-6 py-3 text-text-muted">—</td>
              <td className="px-6 py-3 text-right">{fmt(group.summary.requests)}</td>
              <td className="px-6 py-3 text-right text-text-muted whitespace-nowrap">{fmtTime(group.summary.lastUsed)}</td>
            </>
          ),
          renderDetailCells: (item) => (
            <>
              <td className={`py-3 pl-12 pr-6 font-medium transition-colors ${item.pending > 0 ? "text-primary" : ""}`} title={modelTitle(item)}>{modelCell(item)}</td>
              <td className="px-6 py-3"><Badge variant={item.pending > 0 ? "primary" : "neutral"} size="sm">{item.provider}</Badge></td>
              <td className="px-6 py-3 text-right">{fmt(item.requests)}</td>
              <td className="px-6 py-3 text-right text-text-muted whitespace-nowrap">{fmtTime(item.lastUsed)}</td>
            </>
          ),
        };
      }
      case "provider": {
        const pendingMap = stats.pending?.byModel || {};
        const mergedProviderData = collectProviderDataMap(
          stats.byModel,
          stats.byProvider,
          AI_PROVIDERS,
          providerNodeMap,
        );
        return {
          columns: PROVIDER_COLUMNS,
          groupedData: buildGroupedTableData(mergedProviderData, pendingMap, "provider", sortBy, sortOrder),
          storageKey: "usage-stats:expanded-providers",
          emptyMessage: "No provider usage recorded yet.",
          renderGroupLabel: (group) => {
            const meta = group.groupMeta || {};
            const displayLabel = (meta.isUnknown || meta.isCustomCompatibleGroup)
              ? translate(meta.label)
              : (meta.label || group.groupLabel);
            const distinctProviderIds = [...new Set(
              group.items
                .map((item) => item.providerMeta?.providerId || item.providerId)
                .filter(Boolean)
            )];
            const customNodeEntries = meta.isCustomCompatibleGroup
              ? [...new Map(
                  group.items
                    .map((item) => [
                      item.providerMeta?.providerId || item.providerId,
                      item.providerMeta?.compatibleProtocol || "",
                    ])
                    .filter(([id]) => Boolean(id))
                ).entries()]
              : [];
            const titleText = meta.isCustomCompatibleGroup && customNodeEntries.length > 0
              ? `${displayLabel} (${customNodeEntries.map(([id, proto]) => (proto ? `${proto}: ${id}` : id)).join(", ")})`
              : distinctProviderIds.length > 1
                ? `${displayLabel} (${distinctProviderIds.join(", ")})`
                : (distinctProviderIds[0] && distinctProviderIds[0] !== displayLabel
                  ? `${displayLabel} (${distinctProviderIds[0]})`
                  : displayLabel);
            const detailCount = group.items.filter((item) => !item.isSummaryOnly).length;
            return (
              <div className="flex min-w-0 items-center gap-2">
                {meta.isUnknown ? (
                  <span className="material-symbols-outlined size-5 shrink-0 text-[18px] text-text-muted">
                    help_outline
                  </span>
                ) : meta.isCustomCompatibleGroup ? (
                  <span className="material-symbols-outlined size-5 shrink-0 text-[18px] text-text-muted">
                    hub
                  </span>
                ) : meta.isCompatible && meta.faviconSrc ? (
                  <ProviderIcon
                    src={meta.faviconSrc}
                    alt={displayLabel}
                    size={20}
                    className="size-5 shrink-0 rounded object-contain"
                    fallbackText={meta.textIcon}
                    fallbackColor={meta.color}
                  />
                ) : (
                  <ProviderIcon
                    providerId={meta.iconProviderId || meta.providerId}
                    alt={displayLabel}
                    size={20}
                    className="size-5 shrink-0 rounded object-contain"
                    fallbackText={meta.textIcon}
                    fallbackColor={meta.color}
                  />
                )}
                <span
                  className={`truncate font-semibold transition-colors ${group.summary.pending > 0 ? "text-primary" : "text-text-main"}`}
                  title={titleText}
                >
                  {displayLabel}
                </span>
                {meta.isExternalApp && (
                  <span
                    className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium leading-none ${EXTERNAL_APP_BADGE.badgeClass}`}
                    title={titleText}
                  >
                    {translate(EXTERNAL_APP_BADGE.label)}
                  </span>
                )}
                {meta.isCustomCompatibleGroup && (
                  <span
                    className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium leading-none ${CUSTOM_PROVIDER_BADGE.badgeClass}`}
                    title={titleText}
                  >
                    {translate(CUSTOM_PROVIDER_BADGE.label)}
                  </span>
                )}
                {detailCount > 0 && (
                  <span className="shrink-0 rounded-full bg-surface-2 px-1.5 py-0.5 text-[10px] font-medium leading-none text-text-muted tabular-nums">
                    {detailCount}
                  </span>
                )}
              </div>
            );
          },
          renderSummaryCells: (group) => (
            <>
              <td className="px-6 py-3 text-text-muted">—</td>
              <td className="px-6 py-3 text-right">{fmt(group.summary.requests)}</td>
              <td className="px-6 py-3 text-right text-text-muted whitespace-nowrap">{fmtTime(group.summary.lastUsed)}</td>
            </>
          ),
          renderDetailCells: (item) => {
            const meta = item.providerMeta || {};
            const badgeText = meta.isUnknown
              ? translate("Unknown Provider")
              : (meta.providerId || meta.label || item.provider || "—");
            const detailTitle = meta.isCustomCompatibleGroup && meta.compatibleProtocol
              ? `${meta.compatibleProtocol}: ${badgeText}`
              : undefined;
            return (
              <>
                <td className="py-3 pl-12 pr-6">
                  {meta.isCustomCompatibleGroup ? (
                    <div className="flex min-w-0 items-center gap-1.5" title={detailTitle}>
                      <Badge variant={item.pending > 0 ? "primary" : "neutral"} size="sm">
                        <span className="inline-block max-w-[220px] truncate align-bottom">{badgeText}</span>
                      </Badge>
                      {meta.compatibleProtocol && (
                        <span className="shrink-0 text-[10px] text-text-muted">
                          {meta.compatibleProtocol}
                        </span>
                      )}
                    </div>
                  ) : (
                    <Badge variant={item.pending > 0 ? "primary" : "neutral"} size="sm">{badgeText}</Badge>
                  )}
                </td>
                <td className={`px-6 py-3 font-medium transition-colors ${item.pending > 0 ? "text-primary" : ""}`} title={item.isSummaryOnly ? undefined : modelTitle(item)}>
                  {item.isSummaryOnly ? "—" : modelCell(item)}
                </td>
                <td className="px-6 py-3 text-right">{fmt(item.requests)}</td>
                <td className="px-6 py-3 text-right text-text-muted whitespace-nowrap">{fmtTime(item.lastUsed)}</td>
              </>
            );
          },
        };
      }
      case "account": {
        const pendingMap = {};
        if (stats?.pending?.byAccount) {
          Object.entries(stats.byAccount || {}).forEach(([accountKey, data]) => {
            const connPending = stats.pending.byAccount[data.connectionId];
            if (connPending) {
              const modelKey = data.provider ? `${data.rawModel} (${data.provider})` : data.rawModel;
              pendingMap[accountKey] = connPending[modelKey] || 0;
            }
          });
        }
        return {
          columns: ACCOUNT_COLUMNS,
          groupedData: buildGroupedTableData(stats.byAccount, pendingMap, "accountName", sortBy, sortOrder),
          storageKey: "usage-stats:expanded-accounts",
          emptyMessage: "No account-specific usage recorded yet.",
          renderSummaryCells: (group) => (
            <>
              <td className="px-6 py-3 text-text-muted">—</td>
              <td className="px-6 py-3 text-text-muted">—</td>
              <td className="px-6 py-3 text-right">{fmt(group.summary.requests)}</td>
              <td className="px-6 py-3 text-right text-text-muted whitespace-nowrap">{fmtTime(group.summary.lastUsed)}</td>
            </>
          ),
          renderDetailCells: (item) => (
            <>
              <td className={`px-6 py-3 font-medium transition-colors ${item.pending > 0 ? "text-primary" : ""}`}>{item.accountName || `Account ${item.connectionId?.slice(0, 8)}...`}</td>
              <td className={`px-6 py-3 font-medium transition-colors ${item.pending > 0 ? "text-primary" : ""}`} title={modelTitle(item)}>{modelCell(item)}</td>
              <td className="px-6 py-3"><Badge variant={item.pending > 0 ? "primary" : "neutral"} size="sm">{item.provider}</Badge></td>
              <td className="px-6 py-3 text-right">{fmt(item.requests)}</td>
              <td className="px-6 py-3 text-right text-text-muted whitespace-nowrap">{fmtTime(item.lastUsed)}</td>
            </>
          ),
        };
      }
      case "apiKey": {
        return {
          columns: API_KEY_COLUMNS,
          groupedData: buildGroupedTableData(stats.byApiKey, {}, "keyName", sortBy, sortOrder),
          storageKey: "usage-stats:expanded-apikeys",
          emptyMessage: "No API key usage recorded yet.",
          renderSummaryCells: (group) => (
            <>
              <td className="px-6 py-3 text-text-muted">—</td>
              <td className="px-6 py-3 text-text-muted">—</td>
              <td className="px-6 py-3 text-right">{fmt(group.summary.requests)}</td>
              <td className="px-6 py-3 text-right text-text-muted whitespace-nowrap">{fmtTime(group.summary.lastUsed)}</td>
            </>
          ),
          renderDetailCells: (item) => (
            <>
              <td className="px-6 py-3 font-medium">{item.keyName}</td>
              <td className="px-6 py-3" title={modelTitle(item)}>{modelCell(item)}</td>
              <td className="px-6 py-3"><Badge variant="neutral" size="sm">{item.provider}</Badge></td>
              <td className="px-6 py-3 text-right">{fmt(item.requests)}</td>
              <td className="px-6 py-3 text-right text-text-muted whitespace-nowrap">{fmtTime(item.lastUsed)}</td>
            </>
          ),
        };
      }
      case "endpoint":
      default: {
        return {
          columns: ENDPOINT_COLUMNS,
          groupedData: buildGroupedTableData(stats.byEndpoint, {}, "endpoint", sortBy, sortOrder),
          storageKey: "usage-stats:expanded-endpoints",
          emptyMessage: "No endpoint usage recorded yet.",
          renderSummaryCells: (group) => (
            <>
              <td className="px-6 py-3 text-text-muted">—</td>
              <td className="px-6 py-3 text-text-muted">—</td>
              <td className="px-6 py-3 text-right">{fmt(group.summary.requests)}</td>
              <td className="px-6 py-3 text-right text-text-muted whitespace-nowrap">{fmtTime(group.summary.lastUsed)}</td>
            </>
          ),
          renderDetailCells: (item) => (
            <>
              <td className="px-6 py-3 font-medium font-mono text-sm">{item.endpoint}</td>
              <td className="px-6 py-3" title={modelTitle(item)}>{modelCell(item)}</td>
              <td className="px-6 py-3"><Badge variant="neutral" size="sm">{item.provider}</Badge></td>
              <td className="px-6 py-3 text-right">{fmt(item.requests)}</td>
              <td className="px-6 py-3 text-right text-text-muted whitespace-nowrap">{fmtTime(item.lastUsed)}</td>
            </>
          ),
        };
      }
    }
  }, [stats, tableView, sortBy, sortOrder, providerNodeMap]);

  if (!stats && !loading) return <div className="text-text-muted">Failed to load usage statistics.</div>;

  const spinner = (
    <div className="flex items-center justify-center py-12 text-text-muted">
      <span className="material-symbols-outlined text-[32px] animate-spin">progress_activity</span>
    </div>
  );

  return (
    <div className="flex min-w-0 flex-col gap-6">
      {/* Period selector (hidden when controlled by parent) */}
      {!hidePeriodSelector && (
        <div className="flex w-full items-center gap-2 sm:w-auto sm:self-end">
          <div className="grid flex-1 grid-cols-6 items-center gap-1 rounded-lg border border-border bg-bg-alt p-1 sm:flex sm:flex-none">
            {PERIODS.map((p) => (
              <button
                key={p.value}
                onClick={() => setPeriod(p.value)}
                disabled={fetching}
                className={`rounded-md px-3 py-1 text-sm font-medium transition-colors ${period === p.value ? "bg-primary text-white shadow-sm" : "text-text-muted hover:bg-surface-2 hover:text-text"}`}
              >
                {p.label}
              </button>
            ))}
          </div>
          {fetching && (
            <span className="material-symbols-outlined text-[16px] text-text-muted animate-spin">progress_activity</span>
          )}
        </div>
      )}

      {/* Overview cards */}
      {loading ? spinner : <OverviewCards stats={stats} />}

      {/* Provider topology + Recent Requests */}
      {loading ? spinner : (
        <div className="grid min-w-0 grid-cols-1 items-stretch gap-2 lg:grid-cols-[minmax(0,2fr)_minmax(280px,1fr)]">
          <ProviderTopology
            providers={providers}
            activeRequests={stats.activeRequests || []}
            lastProvider={stats.recentRequests?.[0]?.provider || ""}
            errorProvider={stats.errorProvider || ""}
          />
          <RecentRequests requests={stats.recentRequests || []} />
        </div>
      )}

      {/* Token / Cost / Model / Provider chart - sync period */}
      {loading ? spinner : <UsageChart period={period} providerNodeMap={providerNodeMap} />}

      {/* Table with dropdown selector */}
      <div className="flex flex-col gap-3">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <select
            value={tableView}
            onChange={(e) => setTableView(e.target.value)}
            className="w-full rounded-lg border border-border bg-surface px-3 py-1.5 text-sm font-medium text-text-main focus:outline-none focus:ring-2 focus:ring-primary/50 sm:w-auto"
            style={{ colorScheme: 'auto' }}
          >
            {TABLE_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>{opt.label}</option>
            ))}
          </select>
          <div className="grid grid-cols-2 items-center gap-1 rounded-lg border border-border bg-bg-alt p-1 sm:flex">
            <button
              onClick={() => setViewMode("costs")}
              className={`px-3 py-1 rounded-md text-sm font-medium transition-colors ${viewMode === "costs" ? "bg-primary text-white shadow-sm" : "text-text-muted hover:text-text hover:bg-surface-2"}`}
            >
              Costs
            </button>
            <button
              onClick={() => setViewMode("tokens")}
              className={`px-3 py-1 rounded-md text-sm font-medium transition-colors ${viewMode === "tokens" ? "bg-primary text-white shadow-sm" : "text-text-muted hover:text-text hover:bg-surface-2"}`}
            >
              Tokens
            </button>
          </div>
        </div>
        {loading ? spinner : activeTableConfig && (
          <UsageTable
            title=""
            columns={activeTableConfig.columns}
            groupedData={activeTableConfig.groupedData}
            tableType={tableView}
            sortBy={sortBy}
            sortOrder={sortOrder}
            onToggleSort={toggleSort}
            viewMode={viewMode}
            storageKey={activeTableConfig.storageKey}
            renderGroupLabel={activeTableConfig.renderGroupLabel}
            renderSummaryCells={activeTableConfig.renderSummaryCells}
            renderDetailCells={activeTableConfig.renderDetailCells}
            emptyMessage={activeTableConfig.emptyMessage}
          />
        )}
      </div>
    </div>
  );
}
