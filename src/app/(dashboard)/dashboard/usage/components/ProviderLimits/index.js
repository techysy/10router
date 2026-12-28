"use client";

import { useState, useEffect, useCallback, useRef, useMemo, useSyncExternalStore, memo } from "react";
import { useSearchParams, useRouter, usePathname } from "next/navigation";
import Link from "next/link";
import ProviderIcon from "@/shared/components/ProviderIcon";
import QuotaPackBar from "@/shared/components/QuotaPackBar";
import QuotaToolbar from "./QuotaToolbar";
import QuotaWindowTimeline from "@/shared/components/QuotaWindowTimeline";
import { detailRows, needsPerPackDetails } from "@/shared/utils/quotaRows";
import { classifyConnectionCooldown } from "@/shared/utils/connectionCooldown";
import { hasCdSyncBadge, isCdSyncedConnection, cdSyncBadgeTitleKey } from "@/shared/utils/cdSyncBadge";
import { maskPhoneAccount } from "@/shared/utils/maskPhone";
import {
  cachedAtMs,
  connectionsCacheKey,
  createLimiter,
  fetchTimeoutSignal,
  isQuotaFresh,
  readConnectionsCache,
  readQuotaEntries,
  selectQuotaEntries,
  writeConnectionsCache,
  writeQuotaEntries,
  writeQuotaEntry,
} from "./quotaPageCache";

import QuotaTable, { translateQuotaName } from "./QuotaTable";
import Toggle from "@/shared/components/Toggle";
import Tooltip from "@/shared/components/Tooltip";
import {
  parseQuotaData,
  filterQuotasByVisibility,
  getHiddenQuotaRows,
  getQuotaVisibilityKey,
  getConnectionLabel,
  sortVisibleConnections,
  filterQuotaStateByConnections,
  getConnectionsEmptyMessage,
  getConnectionsPaginationSummary,
  getVisiblePageSummary,
  getClientPagination,
  getSafePagination,
  getSafeTotals,
  shouldResetPage,
  getPaginationPageValue,
  getProviderOptions,
  reconcileConnectionsPage,
  getInitialProviderFilter,
  buildProviderFilterUrl,
  getQuotaCache,
  isConnectionDepleted,
  QUOTA_CACHE_KEY,
  REFRESH_INTERVAL_MS,
  CLAUDE_REFRESH_INTERVAL_MS,
  DEPLETED_QUOTA_THRESHOLD,
  AUTO_REFRESH_STORAGE_KEY,
  AUTO_REFRESH_INTERVAL_KEY,
  DEFAULT_REFRESH_INTERVAL_MS,
  CONNECTIONS_PAGE_SIZE,
  ACCOUNT_PAGE_SIZE_OPTIONS,
  ACCOUNT_PAGE_SIZE_MAX,
  sortRequestFromExpiringFirst,
} from "./utils";
import Card from "@/shared/components/Card";
import { translate, onLocaleChange } from "@/i18n/runtime";
import { ConfirmModal, EditConnectionModal, Modal } from "@/shared/components";
import AutoPingScheduleModal from "@/app/(dashboard)/dashboard/providers/[id]/AutoPingScheduleModal";
import { getScheduleSlotLabels } from "@/shared/services/quotaPingSchedule";
import { USAGE_SUPPORTED_PROVIDERS, getProviderPagePath } from "@/shared/constants/providers";
import { getCompatibleNodeFaviconSrc } from "@/shared/utils/providerIcon";
import { useCopyToClipboard } from "@/shared/hooks/useCopyToClipboard";

// The auto-refresh countdown changes once per second. It lives in its own
// subscriber component so a tick does not re-render the whole quota card wall.
let countdownListeners = new Set();
let countdownValue = Math.floor(DEFAULT_REFRESH_INTERVAL_MS / 1000);
const setCountdown = (value) => {
  countdownValue = typeof value === "function" ? value(countdownValue) : value;
  for (const listener of countdownListeners) listener();
};
function subscribeCountdown(listener) {
  countdownListeners.add(listener);
  return () => countdownListeners.delete(listener);
}
function getCountdownSnapshot() {
  return countdownValue;
}
function getCountdownServerSnapshot() {
  return Math.floor(DEFAULT_REFRESH_INTERVAL_MS / 1000);
}
function RefreshCountdown({ autoRefresh, refreshIntervalMs }) {
  const seconds = useSyncExternalStore(subscribeCountdown, getCountdownSnapshot, getCountdownServerSnapshot);
  return (
    <span className="w-7 text-right text-[11px] tabular-nums text-text-muted">
      {autoRefresh ? (seconds >= 60 ? `${Math.ceil(seconds / 60)}m` : `${seconds}s`) : `${Math.ceil(refreshIntervalMs / 1000)}m`}
    </span>
  );
}

// Maps the stored providerSpecificData.authMethod to a human label for Kiro.
// Values come from the Kiro connect flows: builder-id/idc (device code),
// google/github (social), imported (refresh-token paste), api_key (headless).
const KIRO_METHOD_LABELS = {
  "builder-id": "AWS Builder ID",
  idc: "IAM Identity Center",
  google: "Google",
  github: "GitHub",
  imported: "Imported Token",
  api_key: "API Key",
};

// Shared identity for "nothing configured": a fresh `{}` per settings load
// invalidated every memoized card's autoPingCfg / connVisibility each round
// even when nothing changed.
const EMPTY_CONFIG = Object.freeze({});

const AUTO_PING_SETTINGS_KEYS = {
  claude: "claudeAutoPing",
  codex: "codexAutoPing",
};

const AUTO_PING_TOOLTIPS = {
  claude: "When your 5h quota runs out, auto-sends a request the moment it resets so a new window starts right away.",
  codex: "Auto-starts the next 5h Codex window after reset by sending a tiny gpt-5.5 request. Consumes a small amount of quota.",
};

function kiroMethodLabel(conn) {
  const m = conn.providerSpecificData?.authMethod;
  if (m && KIRO_METHOD_LABELS[m]) return KIRO_METHOD_LABELS[m];
  return conn.authType === "api_key" ? "API Key" : "OAuth";
}

function getConnectionSecondaryLabel(connection) {
  const primary = getConnectionLabel(connection);
  const name = connection.name?.trim();
  const email = connection.email?.trim();
  const displayName = connection.displayName?.trim();

  // If user configured a custom name that is distinct from email and displayName,
  // do not clutter the card with redundant raw email or usernames.
  if (name && name !== email && (!displayName || name !== displayName)) {
    return null;
  }

  // 手机号形态账号显示打码（同 getConnectionLabel 口径），比较仍用原文。
  // Qoder cards show the profile display name as the primary label (email
  // hidden for privacy); never duplicate it in the secondary slot.
  if (connection.name?.trim() && connection.email?.trim() && connection.name.trim() !== connection.email.trim()) {
    const label = maskPhoneAccount(connection.email.trim());
    if (label !== primary) return label;
  }

  if (connection.name?.trim() && connection.displayName?.trim() && connection.name.trim() !== connection.displayName.trim()) {
    const label = maskPhoneAccount(connection.displayName.trim());
    if (label !== primary) return label;
  }

  return null;
}

// Region is stored for builder-id/idc/api_key flows; social and imported flows
// omit it, so fall back to the region segment of the profileArn
// (arn:aws:codewhisperer:<region>:...).
function kiroRegion(conn) {
  const r = conn.providerSpecificData?.region;
  if (r) return r;
  const arn = conn.providerSpecificData?.profileArn;
  const seg = typeof arn === "string" ? arn.split(":")[3] : "";
  return seg || "";
}

function getCodexResetCreditCount(quota) {
  const value = quota?.raw?.resetCredits?.availableCount;
  const count = typeof value === "number" ? value : Number(value);
  return Number.isFinite(count) ? Math.max(0, count) : 0;
}

// Anthropic limit-window ids → short display names for the "refills" column
const CLAUDE_RESET_LIMIT_NAMES = {
  five_hour: "session",
  seven_day: "weekly",
  seven_day_overage_included: "weekly",
  seven_day_opus: "Opus weekly",
  seven_day_sonnet: "Sonnet weekly",
};

function formatClaudeResetClears(clears) {
  const names = [...new Set((clears || []).map((c) => CLAUDE_RESET_LIMIT_NAMES[c]).filter(Boolean))];
  return names.length ? `${names.join(" + ")} limits` : "limits";
}

function claudeGrantStatus(grant) {
  if (grant.resetsLeft <= 0) return "used";
  if (grant.paused) return "paused";
  if (grant.endsAt && new Date(grant.endsAt).getTime() <= Date.now()) return "expired";
  if (grant.usableNow) return "usable now";
  if (grant.startsAt && new Date(grant.startsAt).getTime() > Date.now()) return "not started";
  return grant.useRequiresLimit ? "at limit only" : "unavailable";
}

function formatCreditDate(value) {
  if (!value) return "N/A";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "N/A";
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function formatTimeRemaining(value) {
  if (!value) return "N/A";
  const diffMs = new Date(value).getTime() - Date.now();
  if (!Number.isFinite(diffMs)) return "N/A";
  if (diffMs <= 0) return "Expired";
  const totalHours = Math.ceil(diffMs / (60 * 60 * 1000));
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  return days > 0 ? `${days}d ${hours}h` : `${hours}h`;
}

const KNOWN_PROVIDER_NAMES = {
  "qoder-cn": "Qoder CN",
  "qoder": "Qoder",
  "codebuddy-cn": "CodeBuddy CN",
  "codebuddy-intl": "CodeBuddy Intl",
  "minimax-cn": "MiniMax CN",
  "glm-cn": "GLM CN",
  "kimi-cn": "Kimi CN",
  "lingxi": "Lingxi",
  "qwenwork": "QwenWork",
  "qwenwork-cn": "QwenWork CN",
  "crowllm": "CrowLLM",
  "autoclaw": "AutoClaw",
  "autoclaw-cn": "AutoClaw CN",
  "atomcode": "AtomCode",
  "clixad": "Clixad",
  "freepi": "FreePi",
  "lobsterai": "LobsterAI",
  "xiaohuanxiong": "商汤小浣熊",
  "orcaterm": "OrcaTerm",
  "quwork": "QuWork",
};

// A single quota read may not hold its limiter slot forever: the server-side
// upstream call can stall well past any sane wait, and with 4 slots one dead
// connection froze a quarter of the refresh queue behind an endless spinner.
const QUOTA_FETCH_TIMEOUT_MS = 45_000;

// ─── One quota card ──────────────────────────────────────────────────────────
// Extracted from the page's map body so it can be memoized: a quota landing,
// a sibling's loading flip or a toolbar tick re-renders the PAGE, but only the
// cards whose own props changed re-render here. Everything card-specific
// arrives pre-scoped (entry / error / busy flags / visibility slice / auto-ping
// cfg) so the shallow compare is exact; handlers are identity-stable
// useCallbacks on the page. The copy-feedback hook lives INSIDE the card —
// page-level `copied` state re-rendered the whole wall twice per ARN copy.
const QuotaConnectionCard = memo(function QuotaConnectionCard({
  conn,
  quota,
  isCardRefreshing,
  cardError,
  connVisibility,
  autoPingCfg,
  nestedCycle,
  isExpanded,
  quotaSortMode,
  deletingConnId,
  togglingConnId,
  resettingLimitConnId,
  observeCard,
  toggleDetails,
  refreshProvider,
  refreshExternal,
  handleDeleteConnection,
  handleToggleConnectionActive,
  handleHideQuota,
  handleShowQuota,
  handleShowAllQuotas,
  handleViewClaudeResets,
  handleViewCodexResetCredits,
  onRequestReset,
  onEdit,
  onSchedule,
}) {
  const { copied, copy } = useCopyToClipboard();
  // Memoized cards no longer follow the page's renders, so they subscribe to
  // locale changes themselves (the page's own translate() calls still re-run
  // with its render).
  const [, setLocaleTick] = useState(0);
  useEffect(() => onLocaleChange(() => setLocaleTick((t) => t + 1)), []);

  const providerPagePath = getProviderPagePath(conn.provider);
  // Spinner only while a card has NOTHING to show; with cached numbers
  // it keeps them and only the header refresh icon spins.
  const isRefreshing = Boolean(isCardRefreshing);
  const error = cardError || null;
  const isLoading = !quota && !error;

  // Use table layout for all providers
  const isInactive = conn.isActive === false;
  // Classified, not read raw: this pill used to consult conn.testStatus
  // directly, with no cooldown awareness at all, so a single model's
  // 429 painted it red and left it red for the whole lock window even
  // though the account kept serving every other model (issue #46).
  const connState = classifyConnectionCooldown(conn).state;
  const isCodex = conn.provider === "codex";
  const claudeReset = conn.provider === "claude" ? quota?.raw?.resetCredits : null;
  const resetLabel = isCodex ? "Codex reset credit" : "Claude limit reset";
  const resetCreditCount = getCodexResetCreditCount(quota);
  const isResettingLimit = resettingLimitConnId === conn.id;
  const isDeleting = deletingConnId === conn.id;
  const rowBusy = isDeleting || togglingConnId === conn.id || isResettingLimit;
  const rawQuotas = useMemo(() => quota?.quotas || [], [quota]);
  // One source of truth: rows hidden by "Only with balance" and rows
  // hidden by the per-row button are both listed in the visibility map
  // (this card's slice arrives as `connVisibility`), so both surface as
  // "Hidden:" chips and both can be restored individually.
  const visibleQuotas = useMemo(
    () => filterQuotasByVisibility(conn.id, rawQuotas, connVisibility, conn.provider),
    [conn.id, conn.provider, rawQuotas, connVisibility],
  );
  const hiddenQuotaRows = useMemo(
    () => getHiddenQuotaRows(conn.id, rawQuotas, connVisibility, conn.provider),
    [conn.id, conn.provider, rawQuotas, connVisibility],
  );
  // 逐包明细 lists packs, not the totals the card headline already shows
  // (总积分, Qoder's 资源包 sum) — see isSummaryRow.
  const detailQuotas = useMemo(() => detailRows(visibleQuotas), [visibleQuotas]);
  // Subscription cards already show every row; the toggle only appears
  // when the card collapsed something (packs summed into the headline).
  const showDetails = useMemo(() => needsPerPackDetails(visibleQuotas), [visibleQuotas]);
  // Read-only daily check-in state pushed on a quota row (#77,
  // CreditDaddy#33 方案 B). Card-level: one signed-in row lights the
  // badge. false and absent both stay dark — absent means the pusher
  // could not check, not that the account skipped today.
  // Stored-value rows render the badge inside QuotaPackBar (beside the
  // number, minimax-code style) — only badge here when no row does.
  const checkinRow = useMemo(() => rawQuotas.find((q) => q?.checkinToday === true && q?.isCreditBalance !== true), [rawQuotas]);
  // 逐包明细展开 = 原始数据（用户拍板：不筛选不改序）；顶部块的分段
  // 条/剩余总额由 QuotaPackBar 内部聚合（月度并入，作为以重置日为
  // 到期日的资源包）。

  return (
    <Card
      ref={observeCard}
      data-conn-id={conn.id}
      padding="none"
      className={`min-w-0 ${isInactive ? "opacity-60" : ""}`}
    >
      <div className="px-3 py-2 border-b border-black/10 dark:border-white/10">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            {/* 图标点击 → 仪表盘内该供应商的管理详情页(/dashboard/providers/[id]):
                账号/模型/调度都在那里管。官网/控制台外链保留在详情页头部
                (Web console / Get API Key),不在配额卡片重复出口。解析不到
                详情页的 provider(自定义推送卡)保持纯图标,不渲染链接。
                compatible 连接带官网地址 → 站点 favicon 当 logo。 */}
            {(() => {
              const favicon = getCompatibleNodeFaviconSrc(conn.providerSpecificData?.website);
              const iconEl = (
                <ProviderIcon
                  src={favicon || `/providers/${conn.provider}.png`}
                  alt={conn.provider}
                  size={32}
                  className="object-contain"
                  fallbackText={
                    conn.provider?.slice(0, 2).toUpperCase() || "PR"
                  }
                />
              );
              if (providerPagePath) {
                return (
                  <Link
                    href={providerPagePath}
                    title={translate("Open provider page")}
                    className="w-8 h-8 shrink-0 rounded-md flex items-center justify-center overflow-hidden hover:ring-2 hover:ring-brand-500/40 hover:bg-black/5 dark:hover:bg-white/5 transition-all"
                  >
                    {iconEl}
                  </Link>
                );
              }
              return (
                <div className="w-8 h-8 shrink-0 rounded-md flex items-center justify-center overflow-hidden">
                  {iconEl}
                </div>
              );
            })()}
            <div className="min-w-0">
              <h3 className="text-sm font-semibold text-text truncate">
                {KNOWN_PROVIDER_NAMES[conn.provider] || (
                  <span className="capitalize">{conn.provider}</span>
                )}
              </h3>
              {getConnectionLabel(conn) ? (
                <p className="text-xs text-text-muted truncate">
                  {getConnectionLabel(conn)}
                </p>
              ) : null}
              {getConnectionSecondaryLabel(conn) ? (
                <p className="text-[11px] text-text-muted/80 truncate">
                  {getConnectionSecondaryLabel(conn)}
                </p>
              ) : null}
              {checkinRow && (
                <div className="mt-1 flex flex-wrap items-center gap-1">
                  <span className="inline-flex items-center gap-0.5 rounded-full bg-green-500/10 px-2 py-0.5 text-[10px] font-semibold text-green-600 dark:text-green-400">
                    <span className="material-symbols-outlined text-[12px]">check_circle</span>
                    {translate("Checked in today")}
                    {Number.isInteger(checkinRow.streakDays) && checkinRow.streakDays > 1 && (
                      <span className="font-normal">
                        {" · "}{translate("{count}-day streak").replace("{count}", String(checkinRow.streakDays))}
                      </span>
                    )}
                  </span>
                </div>
              )}
              {conn.provider === "kiro" && (
                <div className="mt-1 flex flex-wrap items-center gap-1">
                  <span className="rounded-full bg-brand-500/10 px-2 py-0.5 text-[10px] font-semibold text-brand-600 dark:text-brand-300">
                    {kiroMethodLabel(conn)}
                  </span>
                  {kiroRegion(conn) && (
                    <span className="rounded-full bg-blue-500/10 px-2 py-0.5 text-[10px] font-semibold text-blue-600 dark:text-blue-400">
                      {kiroRegion(conn)}
                    </span>
                  )}
                  <span
                    className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                      isInactive
                        ? "bg-surface-2 text-text-muted"
                        : connState === "active" || connState === "success"
                          ? "bg-green-500/10 text-green-600 dark:text-green-400"
                          : connState === "partial"
                            ? "bg-yellow-500/10 text-yellow-600 dark:text-yellow-400"
                            : connState === "error" || connState === "expired" || connState === "unavailable" || connState === "needs-reauth"
                              ? "bg-red-500/10 text-red-600 dark:text-red-400"
                              : "bg-surface-2 text-text-muted"
                    }`}
                  >
                    {isInactive ? "disabled" : (connState === "needs-reauth" ? translate("Needs re-auth") : connState === "partial" ? "partial" : connState || "unknown")}
                  </span>
                  {hasCdSyncBadge(conn.provider) && !conn.external && (
                    <span
                      className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                        isCdSyncedConnection(conn) ? "bg-primary/10 text-primary" : "bg-surface-2 text-text-muted"
                      }`}
                      title={translate(cdSyncBadgeTitleKey(conn))}
                    >
                      {isCdSyncedConnection(conn) ? "CD Sync" : "Native"}
                    </span>
                  )}
                  {conn.providerSpecificData?.profileArn && (
                    <button
                      type="button"
                      onClick={() => copy(conn.providerSpecificData.profileArn, conn.id)}
                      title={conn.providerSpecificData.profileArn}
                      className="inline-flex max-w-full items-center gap-1 rounded-full border border-border-subtle px-2 py-0.5 text-[10px] text-text-muted transition-colors hover:text-primary"
                    >
                      <span className="material-symbols-outlined text-[12px]">
                        {copied === conn.id ? "check" : "content_copy"}
                      </span>
                      <code className="truncate font-mono">
                        {conn.providerSpecificData.profileArn}
                      </code>
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>

          <div className="flex items-center gap-1 shrink-0">
            {(isCodex || claudeReset) && !conn.external && (
              <>
                <Tooltip
                  text={
                    resetCreditCount > 0
                      ? claudeReset
                        ? `Use your reset now (${resetCreditCount} left, use by ${formatCreditDate(claudeReset.expiresAt)}) · refills ${formatClaudeResetClears(claudeReset.clears)}`
                        : `Use one ${resetLabel}. Available: ${resetCreditCount}`
                      : `No ${resetLabel}s available`
                  }
                >
                  <button
                    type="button"
                    onClick={() => onRequestReset(conn, resetCreditCount)}
                    disabled={resetCreditCount <= 0 || isLoading || isRefreshing || rowBusy}
                    aria-label={
                      resetCreditCount > 0
                        ? `Use one ${resetLabel}. ${resetCreditCount} available.`
                        : `No ${resetLabel}s available`
                    }
                    className={`flex h-8 min-w-10 items-center justify-center gap-1 rounded-lg border px-2 text-[11px] font-medium tabular-nums transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/60 disabled:cursor-not-allowed disabled:opacity-60 ${
                      resetCreditCount > 0
                        ? "border-primary/30 bg-primary/5 text-primary hover:bg-primary/10"
                        : "border-black/10 bg-black/[0.02] text-text-muted dark:border-white/10 dark:bg-white/[0.03]"
                    }`}
                  >
                    <span className={`material-symbols-outlined text-[15px] ${isResettingLimit ? "animate-spin" : ""}`}>
                      {isResettingLimit ? "progress_activity" : "restart_alt"}
                    </span>
                    <span>{resetCreditCount}</span>
                  </button>
                </Tooltip>
                <Tooltip text={isCodex ? "View Codex reset credit expiry" : "View Claude Code reset expiry"}>
                  <button
                    type="button"
                    onClick={() => (isCodex ? handleViewCodexResetCredits(conn) : handleViewClaudeResets(conn, claudeReset))}
                    disabled={isLoading || rowBusy}
                    aria-label={isCodex ? "View Codex reset credit expiry" : "View Claude Code reset expiry"}
                    className="flex h-8 w-8 items-center justify-center rounded-lg border border-black/10 text-text-muted transition-colors hover:bg-black/5 hover:text-primary disabled:cursor-not-allowed disabled:opacity-50 dark:border-white/10 dark:hover:bg-white/5"
                  >
                    <span className="material-symbols-outlined text-[17px]">schedule</span>
                  </button>
                </Tooltip>
              </>
            )}
            {/* Meoo 每日领积分：额度卡不再放手动按钮（与 dumate 卡对齐，
                2026-11-14 用户反馈）——领取入口在实验性页的自动领取
                开关（meooCheckin 调度器），供应商详情页连接卡保留手动触发。 */}
            {AUTO_PING_SETTINGS_KEYS[conn.provider] && conn.authType === "oauth" && (() => {
              const cfg = autoPingCfg || {};
              const isReactive = cfg.connections?.[conn.id] === true;
              const schedule = cfg.schedules?.[conn.id];
              const isSchedule = schedule?.enabled === true;
              const isActive = isReactive || isSchedule;

              const activeModes = [];
              if (isReactive) activeModes.push("On reset");
              if (isSchedule) {
                const summary = getScheduleSlotLabels(schedule).join(" / ");
                activeModes.push(`Scheduled (${summary || "active"})`);
              }
              const tooltipText = activeModes.length > 0
                ? `Auto-ping active: ${activeModes.join(" + ")}. Click to configure.`
                : conn.provider === "codex"
                  ? "Auto-starts the next 5h Codex window after reset or on schedule. Click to configure."
                  : "Auto-starts a new window on quota reset or fixed schedule. Click to configure.";

              return (
                <Tooltip text={tooltipText}>
                  <button
                    type="button"
                    onClick={() => onSchedule(conn)}
                    aria-label="Configure auto-ping"
                    className={`flex h-8 w-8 items-center justify-center rounded-lg transition-colors hover:bg-black/5 dark:hover:bg-white/5 ${isActive ? "text-primary" : "text-text-muted"}`}
                  >
                    <span className="material-symbols-outlined text-[18px]">bolt</span>
                  </button>
                </Tooltip>
              );
            })()}
            <Tooltip text="Refresh quota">
              <button
                type="button"
                onClick={() => (conn.external ? refreshExternal(conn) : refreshProvider(conn.id, conn.provider, conn.refreshUrl))}
                disabled={isRefreshing || rowBusy}
                aria-label="Refresh quota"
                className="flex h-8 w-8 items-center justify-center rounded-lg hover:bg-black/5 dark:hover:bg-white/5 transition-colors disabled:opacity-50"
              >
                <span
                  className={`material-symbols-outlined text-[18px] text-text-muted ${isRefreshing || isLoading ? "animate-spin" : ""}`}
                >
                  refresh
                </span>
              </button>
            </Tooltip>
            {!conn.external && (
            <Tooltip text="Edit connection">
              <button
                type="button"
                onClick={() => onEdit(conn)}
                disabled={rowBusy}
                aria-label="Edit connection"
                className="flex h-8 w-8 items-center justify-center rounded-lg hover:bg-black/5 dark:hover:bg-white/5 text-text-muted hover:text-primary transition-colors disabled:opacity-50"
              >
                <span className="material-symbols-outlined text-[18px]">
                  edit
                </span>
              </button>
            </Tooltip>
            )}
            <Tooltip text="Delete connection">
              <button
                type="button"
                onClick={() => handleDeleteConnection(conn.id)}
                disabled={rowBusy}
                aria-label="Delete connection"
                className="flex h-8 w-8 items-center justify-center rounded-lg hover:bg-red-500/10 text-red-500 transition-colors disabled:opacity-50"
              >
                <span
                  className={`material-symbols-outlined text-[18px] ${isDeleting ? "animate-pulse" : ""}`}
                >
                  delete
                </span>
              </button>
            </Tooltip>
            {!conn.external && (
            <div
              className="inline-flex items-center pl-0.5"
              title={
                (conn.isActive ?? true)
                  ? "Disable connection"
                  : "Enable connection"
              }
            >
              <Toggle
                size="sm"
                checked={conn.isActive ?? true}
                disabled={rowBusy}
                onChange={(nextActive) =>
                  handleToggleConnectionActive(conn.id, nextActive)
                }
              />
            </div>
            )}
          </div>
        </div>
      </div>

      {/* Multi-pack segmented bar (CreditDaddy visual language): one
          segment per quota pack, earliest-expiry first; the meta line
          carries the earliest live pack's remaining + reset date and
          the connection-wide used/total sums. */}
      {quota && visibleQuotas.length > 0 && (
        <div className="px-3 pt-2.5">
          <QuotaPackBar packs={visibleQuotas} nestedCycle={nestedCycle} />
        </div>
      )}

      <div className="px-2 py-1.5">
        {/* Qoder: a CreditDaddy web session was synced but is no longer
            usable (expired / owner mismatch). The plan row then falls
            back to the openapi aggregate, which zeroes out on some
            accounts — say so instead of showing an unexplained gap
            vs CreditDaddy (issue #44). */}
        {quota?.raw?.webSessionExpired === true && (
          <p className="flex items-center gap-1 px-1 pb-1 text-[11px] text-text-muted" title={translate(
  'Synced CreditDaddy web session expired — plan credits may read low or missing. Re-export the account from CreditDaddy after logging in to Qoder web again.',
)}>
            <span className="material-symbols-outlined shrink-0 text-[11px]">
              schedule
            </span>
            <span className="truncate">
            {translate(
              'Synced CreditDaddy web session expired — plan credits may read low or missing. Re-export the account from CreditDaddy after logging in to Qoder web again.',
            )}
            </span>
          </p>
        )}
        {/* A failed revalidation keeps the cached numbers and says so,
            instead of replacing a working card with an error. */}
        {error && quota && (
          <p className="px-1 pb-1 text-[11px] text-red-500/80">
            {translate("Update failed, showing last known")} · {error}
          </p>
        )}
        {isLoading ? (
          <div className="text-center py-5 text-text-muted">
            <span className="material-symbols-outlined text-[28px] animate-spin">
              progress_activity
            </span>
          </div>
        ) : error && !quota ? (
          <div className="text-center py-5">
            <span className="material-symbols-outlined text-[28px] text-red-500">
              error
            </span>
            <p className="mt-1.5 text-xs text-text-muted">{error}</p>
          </div>
        ) : quota?.message && visibleQuotas.length === 0 ? (
          <div className="text-center py-5">
            <p className="text-xs text-text-muted">{quota.message}</p>
          </div>
        ) : (
          <>
            {/* QuotaTable renders nothing for an empty list, so a card
                whose rows are ALL hidden collapsed to a bare "Hidden:"
                chip row with no body at all — it read as a broken card
                rather than as a filtered one. Say what happened instead.
                Every hidden row is reachable from the chips below, so
                point at them. */}
            {visibleQuotas.length === 0 && rawQuotas.length > 0 && (
              <div className="text-center py-5">
                <span className="material-symbols-outlined text-[28px] text-text-muted opacity-40">
                  visibility_off
                </span>
                <p className="mt-1.5 text-xs text-text-muted">
                  {translate("All quota rows are hidden — use the chips below to show them")}
                </p>
              </div>
            )}
            {/* 逐包明细默认收起：展开才渲染 QuotaTable（原始行不筛选
                不改序）。所有卡都保留该入口——卡片顶部呈现的是聚合与
                嵌套周期条，原始数据仍可一键查看。 */}
            {showDetails && (
              <button
                type="button"
                onClick={() => toggleDetails(conn.id)}
                className="flex w-full items-center gap-1 rounded-lg py-1.5 text-[11px] text-text-muted transition-colors hover:bg-black/5 hover:text-text dark:hover:bg-white/5"
                aria-expanded={isExpanded}
              >
                <span className="material-symbols-outlined text-[14px]">
                  {isExpanded ? "expand_less" : "expand_more"}
                </span>
                {translate("Per-pack details")}
                <span className="tabular-nums opacity-60">
                  ({detailQuotas.length})
                </span>
              </button>
            )}
            {showDetails && isExpanded && (
              <QuotaTable
                quotas={detailQuotas}
                sortMode="default"
                showSortLabel={
                  conn.provider === "codex" && quotaSortMode !== "default"
                }
                onHideQuota={(quotaRow) => handleHideQuota(conn.id, quotaRow, conn.provider)}
              />
            )}
          </>
        )}
        {quota?.message && visibleQuotas.length > 0 && (
          <p className="px-1 pb-1 text-[11px] leading-relaxed text-text-muted">
            {quota.message}
          </p>
        )}
        {hiddenQuotaRows.length > 0 && (
          // Hidden rows are left out of the card's totals too, so they
          // stay listed even while the details are collapsed. Same row
          // language as the details: 11px muted, chips restore one row,
          // "Show all" restores the lot.
          <div className="mt-1 flex min-w-0 items-center gap-1.5 border-t border-black/5 pt-1.5 text-[11px] text-text-muted dark:border-white/5">
            <span className="material-symbols-outlined shrink-0 text-[14px]">
              visibility_off
            </span>
            <span className="shrink-0">
              {translate("Hidden")}
              <span className="tabular-nums opacity-60"> ({hiddenQuotaRows.length})</span>
            </span>
            <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto whitespace-nowrap">
              {hiddenQuotaRows.map((quotaRow) => (
                <button
                  key={getQuotaVisibilityKey(quotaRow)}
                  type="button"
                  onClick={() => handleShowQuota(conn.id, quotaRow, conn.provider)}
                  className="shrink-0 rounded-[3px] bg-black/5 px-1.5 py-px transition-colors hover:bg-black/10 hover:text-text dark:bg-white/5 dark:hover:bg-white/10"
                  title={translate("Show this quota row")}
                >
                  {translateQuotaName(quotaRow.name)}
                </button>
              ))}
            </div>
            {hiddenQuotaRows.length > 1 && (
              <button
                type="button"
                onClick={() => handleShowAllQuotas(conn.id)}
                className="shrink-0 rounded-md px-1.5 py-px transition-colors hover:bg-black/5 hover:text-text dark:hover:bg-white/5"
              >
                {translate("Show all")}
              </button>
            )}
          </div>
        )}
      </div>
    </Card>
  );
});

export default function ProviderLimits() {
  const [connections, setConnections] = useState([]);
  const [quotaData, setQuotaData] = useState({});
  const [loading, setLoading] = useState({});
  const [errors, setErrors] = useState({});
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [refreshIntervalMs, setRefreshIntervalMs] = useState(DEFAULT_REFRESH_INTERVAL_MS);
  const [autoPingConfigs, setAutoPingConfigs] = useState({ claude: {}, codex: {} });
  const [scheduleConnection, setScheduleConnection] = useState(null);
  const [lastUpdated, setLastUpdated] = useState(null);
  const [hasHydratedAutoRefresh, setHasHydratedAutoRefresh] = useState(false);
  const [refreshingAll, setRefreshingAll] = useState(false);
  const [connectionsLoading, setConnectionsLoading] = useState(true);
  const [deletingId, setDeletingId] = useState(null);
  const [confirmState, setConfirmState] = useState(null);
  const [togglingId, setTogglingId] = useState(null);
  const [resettingLimitId, setResettingLimitId] = useState(null);
  const [resetConfirmState, setResetConfirmState] = useState(null);
  const [resetCreditsState, setResetCreditsState] = useState(null);
  const [showEditModal, setShowEditModal] = useState(false);
  const [selectedConnection, setSelectedConnection] = useState(null);
  const [proxyPools, setProxyPools] = useState([]);
  const searchParams = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  // 初值优先取 URL ?provider=，让过滤后的视图可以被书签化/分享；无参时保持
  // 原语义，回落 localStorage 里持久化的上次选择。
  const [providerFilter, setProviderFilterState] = useState(() => {
    const stored = typeof window === "undefined" ? null : window.localStorage.getItem("quotaProviderFilter");
    return getInitialProviderFilter(searchParams?.get("provider"), stored);
  });
  // 切换过滤器时回写 URL：replace 不产生历史记录、scroll:false 不打断滚动位置；
  // 下面的 localStorage 持久化 effect 保持不变，继续充当无 URL 参时的兜底初值。
  const setProviderFilter = useCallback((value) => {
    setProviderFilterState(value);
    router.replace(buildProviderFilterUrl(pathname, searchParams?.toString() || "", value), { scroll: false });
  }, [router, pathname, searchParams]);
  const [providerOptions, setProviderOptions] = useState([]);
  const [accountFilter, setAccountFilter] = useState(() => {
    if (typeof window === "undefined") return "all";
    return window.localStorage.getItem("quotaAccountFilter") || "all";
  });
  // Persist filter choices across visits/sessions.
  useEffect(() => {
    if (typeof window !== "undefined") window.localStorage.setItem("quotaProviderFilter", providerFilter);
  }, [providerFilter]);
  useEffect(() => {
    if (typeof window !== "undefined") window.localStorage.setItem("quotaAccountFilter", accountFilter);
  }, [accountFilter]);
  const [quotaSortMode, setQuotaSortMode] = useState("default");
  // "cards" | "windows" (配额窗口时间轴) | "credits" (积分到期视图). Session-only
  // on purpose: every visit opens on the cards, the main view — remembering a
  // secondary tab across visits left people wondering where their cards went.
  // 积分入口从 windows 内部最右侧的时间档位提到顶层 tab，一键可达；展示仍复用
  // QuotaWindowTimeline 的 credit 视图与同一套筛选，不另造积分卡。
  const [trackerView, setTrackerView] = useState("cards");
  const [windowsRefreshKey, setWindowsRefreshKey] = useState(0);
  const [quotaVisibility, setQuotaVisibility] = useState({});
  const [expiringFirst, setExpiringFirst] = useState(false);
  // Quota card view preferences (persisted in localStorage)
  const [hideNoQuota, setHideNoQuota] = useState(() => {
    if (typeof window === "undefined") return false;
    return window.localStorage.getItem("quotaHideNoQuota") === "1";
  });
  const [hideZeroBalance, setHideZeroBalance] = useState(() => {
    if (typeof window === "undefined") return false;
    return window.localStorage.getItem("quotaHideZeroBalance") === "1";
  });
  // Dedicated toggle for external companion pushed cards (CreditDaddy etc.) — default ON
  const [showExternalCards, setShowExternalCards] = useState(() => {
    if (typeof window === "undefined") return true;
    return window.localStorage.getItem("quotaShowExternalCards") !== "0";
  });
  const [nestedCycle, setNestedCycle] = useState(() => {
    if (typeof window === "undefined") return false;
    return window.localStorage.getItem("quotaNestedCycle") === "1";
  });

  // Modal to manage all quota card display preferences in one place
  const [showPreferencesModal, setShowPreferencesModal] = useState(false);

  const updatePreference = useCallback((key, value, setter) => {
    setter(value);
    if (
      key === "quotaShowExternalCards" ||
      key === "quotaHideNoQuota" ||
      key === "quotaHideZeroBalance"
    ) {
      setPage(1);
    }
    if (typeof window !== "undefined") {
      window.localStorage.setItem(key, value ? "1" : "0");
    }
  }, []);
  // "Only with balance" is NOT a separate view filter. It writes the
  // zero-balance rows into the SAME per-connection `quotaVisibility.hidden` list
  // that the per-row hide button writes, so the two stay one thing: a row hidden
  // either way shows up in the "Hidden:" chips below its card, is listed by name,
  // and can be restored individually. Implementing it as its own render-time
  // filter instead (the "hideDepleted" boolean that used to live here) dropped
  // rows with NO chips to explain them and no way to bring one back — the state
  // and the screen disagreed.
  const [bulkToggling, setBulkToggling] = useState(false);
  // 逐包明细默认收起（CreditDaddy 语言）：展开才渲染 QuotaTable。
  const [expandedDetails, setExpandedDetails] = useState(() => new Set());
  const toggleDetails = useCallback((id) => {
    setExpandedDetails((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(CONNECTIONS_PAGE_SIZE);
  // Quota-dependent view filters (hideNoQuota / hideZeroBalance) can only be
  // evaluated after reading each connection's quotas on the client. Fetching
  // the full server-filtered pool and slicing AFTER those filters prevents
  // under-filled pages and keeps total / totalPages / current page consistent.
  // When only showExternalCards is off, the server handles it via
  // excludeExternal=1 so server-side paging stays exact.
  const clientPaginationActive = hideNoQuota || hideZeroBalance;
  const excludeExternal = !showExternalCards;
  const requestPage = clientPaginationActive ? 1 : page;
  const requestPageSize = clientPaginationActive ? ACCOUNT_PAGE_SIZE_MAX : pageSize;
  const clientPaginationActiveRef = useRef(clientPaginationActive);
  useEffect(() => {
    clientPaginationActiveRef.current = clientPaginationActive;
  }, [clientPaginationActive]);
  const pagedConnectionsRef = useRef([]);
  const [customPageSizeInput, setCustomPageSizeInput] = useState(
    String(CONNECTIONS_PAGE_SIZE),
  );
  const [pagination, setPagination] = useState({
    page: 1,
    pageSize: CONNECTIONS_PAGE_SIZE,
    total: 0,
    totalPages: 1,
  });
  const [totals, setTotals] = useState({
    eligibleConnections: 0,
    providerFilteredConnections: 0,
  });

  const intervalRef = useRef(null);
  const countdownRef = useRef(null);
  const tickCountRef = useRef(0);
  // Refs, not state: the interval callback and the re-entrancy guards must read
  // the LIVE value without re-creating refreshAll (and with it the timers) on
  // every refresh round.
  const refreshingAllRef = useRef(false);
  const connectionsSeqRef = useRef(0);

  const fetchConnections = useCallback(
    async (targetPage = page) => {
      // Newest-request-wins: switching filters/pages while a fetch is in flight
      // used to let the SLOWER old response land last and paint page 1's rows
      // under page 2's pagination (and cache them under the old key).
      const seq = (connectionsSeqRef.current += 1);
      const effectivePage = clientPaginationActive ? 1 : targetPage;
      const effectivePageSize = clientPaginationActive ? ACCOUNT_PAGE_SIZE_MAX : pageSize;
      try {
        const params = new URLSearchParams({
          page: String(effectivePage),
          pageSize: String(effectivePageSize),
          accountStatus: accountFilter,
          // "Resets first" is a server-side sort (earliestPackageExpiry across
          // pages); the client-side sortVisibleConnections pass below only
          // re-ranks the current page for cards whose per-pack resetAt has
          // landed.
          sort: sortRequestFromExpiringFirst(expiringFirst),
        });

        if (providerFilter !== "all") {
          params.set("provider", providerFilter);
        }
        if (excludeExternal) {
          params.set("excludeExternal", "1");
        }

        const response = await fetch(
          `/api/providers/client?${params.toString()}`,
        );
        if (!response.ok) throw new Error("Failed to fetch connections");

        const data = await response.json();
        if (seq !== connectionsSeqRef.current) return null; // superseded — keep the newer page
        let connectionList = data.connections || [];
        // Safety net for installs with > ACCOUNT_PAGE_SIZE_MAX (500) connections
        // when client-side view filters need the full pool before slicing.
        if (clientPaginationActive && data.pagination?.totalPages > 1) {
          const extraPages = [];
          for (let p = 2; p <= data.pagination.totalPages; p += 1) {
            const nextParams = new URLSearchParams(params);
            nextParams.set("page", String(p));
            extraPages.push(
              fetch(`/api/providers/client?${nextParams.toString()}`).then((r) => (r.ok ? r.json() : null)),
            );
          }
          const rest = await Promise.all(extraPages);
          if (seq !== connectionsSeqRef.current) return null;
          for (const extra of rest) {
            if (Array.isArray(extra?.connections)) {
              connectionList = connectionList.concat(extra.connections);
            }
          }
        }
        const nextPagination = getSafePagination(data.pagination, effectivePageSize);
        const nextTotals = getSafeTotals(data.totals, connectionList.length);

        setConnections(connectionList);
        setProviderOptions(getProviderOptions(data.providerOptions));
        setPagination(nextPagination);
        setTotals(nextTotals);
        if (!clientPaginationActive) {
          setPage(getPaginationPageValue(data.pagination, targetPage));
        }
        // External-pushed cards arrive with their numbers INLINE (rows built
        // from /api/external-quota snapshots). Seed them straight into
        // quotaData — an `ext:` id has no providers-table row, so the normal
        // GET /api/usage/<id> revalidation would 404 and strand the card on a
        // permanent spinner. Persisting via writeQuotaEntry also lets the
        // cache-paint path show them before the network returns.
        const externalSeeds = connectionList.filter((c) => c.external && c.quota);
        if (externalSeeds.length > 0) {
          setQuotaData((prev) => {
            const next = { ...prev };
            for (const c of externalSeeds) next[c.id] = c.quota;
            return next;
          });
          writeQuotaEntries(externalSeeds.map((c) => [c.id, c.quota]));
        }
        writeConnectionsCache(
          connectionsCacheKey({
            page: effectivePage,
            pageSize: effectivePageSize,
            accountFilter,
            providerFilter,
            expiringFirst,
            excludeExternal,
            fullList: clientPaginationActive,
          }),
          {
            connections: connectionList,
            pagination: nextPagination,
            totals: nextTotals,
            providerOptions: data.providerOptions,
          },
        );
        return connectionList;
      } catch (error) {
        // Keep whatever is on screen (the cache-painted page, or the previous
        // one): a transient /api/providers/client failure must not blank the
        // wall the stale-while-revalidate flow just painted. Returning null —
        // not [] — tells callers to skip this round: re-filtering quota state
        // against an empty list would wipe it too.
        console.error("Error fetching connections:", error);
        return null;
      }
    },
    [accountFilter, clientPaginationActive, excludeExternal, expiringFirst, page, pageSize, providerFilter],
  );

  // Quota landings are batched: one setState + one localStorage write per
  // flush, not per card. A refresh round returns up to a page of quotas within
  // a few hundred ms; the per-card version re-rendered the whole wall (and
  // re-serialized the entire quota cache) once per landing.
  const quotaWriteBufferRef = useRef(new Map());
  const quotaFlushTimerRef = useRef(null);
  const flushQuotaWrites = useCallback(() => {
    if (quotaFlushTimerRef.current) {
      clearTimeout(quotaFlushTimerRef.current);
      quotaFlushTimerRef.current = null;
    }
    const buffered = quotaWriteBufferRef.current;
    if (buffered.size === 0) return;
    quotaWriteBufferRef.current = new Map();
    const entries = [...buffered];
    setQuotaData((prev) => {
      const next = { ...prev };
      for (const [id, entry] of entries) next[id] = entry;
      return next;
    });
    writeQuotaEntries(entries);
  }, []);
  const queueQuotaWrite = useCallback((connectionId, quotaEntry) => {
    quotaWriteBufferRef.current.set(connectionId, quotaEntry);
    if (!quotaFlushTimerRef.current) {
      quotaFlushTimerRef.current = setTimeout(flushQuotaWrites, 200);
    }
  }, [flushQuotaWrites]);
  useEffect(() => () => {
    // Unmount: persist whatever landed but never setState after unmount.
    if (quotaFlushTimerRef.current) clearTimeout(quotaFlushTimerRef.current);
    const buffered = quotaWriteBufferRef.current;
    if (buffered.size > 0) writeQuotaEntries([...buffered]);
  }, []);

  // Fetch quota for a specific connection
  const fetchQuota = useCallback(async (connectionId, provider, { force = false } = {}) => {
    setLoading((prev) => ({ ...prev, [connectionId]: true }));
    setErrors((prev) => (prev[connectionId] == null ? prev : { ...prev, [connectionId]: null }));

    const { signal, done } = fetchTimeoutSignal(QUOTA_FETCH_TIMEOUT_MS);
    try {
      const url = `/api/usage/${connectionId}${force ? "?force=1" : ""}`;
      const response = await fetch(url, { signal });

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        const errorMsg = errorData.error || response.statusText;

        // Handle different error types gracefully
        if (response.status === 404) {
          // Connection not found - skip silently
          console.warn(
            `[ProviderLimits] Connection not found for ${provider}, skipping`,
          );
          return;
        }

        if (response.status === 401) {
          // Auth error - show message instead of throwing
          console.warn(
            `[ProviderLimits] Auth error for ${provider}:`,
            errorMsg,
          );
          const quotaEntry = {
            quotas: [],
            message: errorMsg,
            cachedAt: new Date().toISOString(),
          };
          queueQuotaWrite(connectionId, quotaEntry);
          return;
        }

        throw new Error(`HTTP ${response.status}: ${errorMsg}`);
      }

      const data = await response.json();

      // Parse quota data using provider-specific parser
      const parsedQuotas = parseQuotaData(provider, data);

      const quotaEntry = {
        quotas: parsedQuotas,
        plan: data.plan || null,
        message: data.message || null,
        raw: data,
        cachedAt: new Date().toISOString(),
      };

      queueQuotaWrite(connectionId, quotaEntry);
    } catch (error) {
      console.error(
        `[ProviderLimits] Error fetching quota for ${provider} (${connectionId}):`,
        error,
      );
      const message = error?.name === "TimeoutError"
        ? "Quota request timed out"
        : error?.message || "Failed to fetch quota";
      setErrors((prev) => ({
        ...prev,
        [connectionId]: message,
      }));
    } finally {
      done();
      setLoading((prev) => (prev[connectionId] === false ? prev : { ...prev, [connectionId]: false }));
    }
  }, [queueQuotaWrite]);

  // ─── Lazy revalidation ────────────────────────────────────────────────
  // Cards paint from the browser cache (quotaPageCache.js); the network only
  // revalidates behind them. A card is refetched when it is on screen (or
  // within 200px of it); an off-screen card is parked in `pendingQuotaRef`
  // and fetched the moment it scrolls into view. At most
  // QUOTA_FETCH_CONCURRENCY upstream calls run at once.
  const [runLimited] = useState(() => createLimiter());
  const visibleIdsRef = useRef(new Set());
  const pendingQuotaRef = useRef(new Map()); // connectionId → provider
  const observerRef = useRef(null);
  const fetchQuotaRef = useRef(fetchQuota);
  useEffect(() => {
    fetchQuotaRef.current = fetchQuota;
  }, [fetchQuota]);

  const getCardObserver = useCallback(() => {
    if (observerRef.current || typeof IntersectionObserver === "undefined") return observerRef.current;
    observerRef.current = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const id = entry.target.dataset.connId;
          if (!id) continue;
          if (!entry.isIntersecting) {
            visibleIdsRef.current.delete(id);
            continue;
          }
          visibleIdsRef.current.add(id);
          if (pendingQuotaRef.current.has(id)) {
            const provider = pendingQuotaRef.current.get(id);
            pendingQuotaRef.current.delete(id);
            runLimited(() => fetchQuotaRef.current(id, provider));
          }
        }
      },
      { rootMargin: "200px 0px" },
    );
    return observerRef.current;
  }, [runLimited]);

  useEffect(() => () => observerRef.current?.disconnect(), []);

  /** Ref callback for a card: observe it, stop observing when it unmounts. */
  const observeCard = useCallback((el) => {
    const observer = getCardObserver();
    if (!el || !observer) return undefined;
    observer.observe(el);
    return () => {
      observer.unobserve(el);
      visibleIdsRef.current.delete(el.dataset.connId);
    };
  }, [getCardObserver]);

  /**
   * Revalidate these connections' quotas.
   *  - skipFreshFrom: entries younger than QUOTA_FRESH_MS are left alone
   *  - lazy: off-screen cards wait until they scroll into view (without an
   *    IntersectionObserver everything is fetched straight away)
   */
  const scheduleQuotaFetches = useCallback(
    (conns, { lazy = true, skipFreshFrom = null } = {}) => {
      const canObserve = typeof IntersectionObserver !== "undefined";
      const tasks = [];
      for (const conn of conns) {
        // Pushed cards have no upstream to revalidate against — their numbers
        // ride on the connection row and refresh with fetchConnections.
        if (conn.external) continue;
        if (skipFreshFrom && isQuotaFresh(skipFreshFrom[conn.id])) continue;
        if (lazy && canObserve && !visibleIdsRef.current.has(conn.id)) {
          pendingQuotaRef.current.set(conn.id, conn.provider);
          continue;
        }
        pendingQuotaRef.current.delete(conn.id);
        tasks.push(runLimited(() => fetchQuotaRef.current(conn.id, conn.provider)));
      }
      return Promise.all(tasks);
    },
    [runLimited],
  );

  // Refresh quota for a specific provider. When the connection claimed an
  // external push (same-name claim), the row carries the pusher's `refreshUrl`
  // mirrored at /api/providers/client — POST it first so the pusher measures
  // again and re-pushes, then the usage read below picks up the fresh numbers.
  // Without a claim (or on older pushes) this is exactly the old behavior.
  // Reads fetchQuota through the ref (not the closure) so its identity never
  // changes — every card receives it as a prop, and a new function per render
  // would defeat the card memo on exactly the renders it exists to skip.
  const refreshProvider = useCallback(
    async (connectionId, provider, refreshUrl) => {
      if (refreshUrl) {
        // Spin the button through the callback POST too — fetchQuota below
        // only owns the loading flag for its own read. A pusher on the LAN
        // can take seconds to measure-and-repush; without this the row looks
        // dead until the read starts. Bounded: an unreachable pusher must not
        // pin the spinner until the browser's own (minutes-long) TCP timeout.
        setLoading((prev) => ({ ...prev, [connectionId]: true }));
        const { signal, done } = fetchTimeoutSignal(8_000);
        try {
          await fetch(refreshUrl, { method: "POST", mode: "cors", signal });
        } catch {
          // Pusher unreachable (CD off, expired sig) — fall through and show
          // the last known snapshot instead of failing the whole refresh.
        } finally {
          done();
        }
      }
      await fetchQuotaRef.current(connectionId, provider, { force: true });
      setLastUpdated(new Date());
    },
    [],
  );

  // External pushed cards (CreditDaddy et al.): refresh = ask the pusher to
  // measure again via the snapshot's `refreshUrl`, then re-read the snapshot.
  // Guarded on the field — pushes that predate it (and connection cards, which
  // never carry it) fall back to the old re-read-only behavior, so nothing
  // here can dereference a missing URL. Connection-card refresh
  // (refreshProvider / usage API) is a separate path and stays untouched.
  const fetchConnectionsRef = useRef(fetchConnections);
  useEffect(() => {
    fetchConnectionsRef.current = fetchConnections;
  }, [fetchConnections]);
  const pageRef = useRef(page);
  useEffect(() => {
    pageRef.current = page;
  }, [page]);

  const refreshExternal = useCallback(
    async (conn) => {
      setLoading((prev) => ({ ...prev, [conn.id]: true }));
      const { signal, done } = fetchTimeoutSignal(8_000);
      try {
        if (conn.refreshUrl) {
          await fetch(conn.refreshUrl, { method: "POST", mode: "cors", signal });
        }
      } catch {
        // Pusher unreachable (CD off, expired sig, blocked mixed content) —
        // keep the last known numbers and just re-read the snapshot below.
      } finally {
        done();
        setLoading((prev) => ({ ...prev, [conn.id]: false }));
      }
      await fetchConnectionsRef.current(pageRef.current);
      setLastUpdated(new Date());
    },
    [],
  );

  const resettingLimitRef = useRef(null);
  const quotaDataRef = useRef(quotaData);
  useEffect(() => {
    quotaDataRef.current = quotaData;
  }, [quotaData]);

  const handleResetLimit = useCallback(
    async (connectionId, provider) => {
      if ((provider !== "codex" && provider !== "claude") || resettingLimitRef.current) return;

      resettingLimitRef.current = connectionId;
      setResettingLimitId(connectionId);
      setErrors((prev) => (prev[connectionId] == null ? prev : { ...prev, [connectionId]: null }));

      try {
        const response = provider === "claude"
          ? await fetch(`/api/usage/${connectionId}/claude-reset`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ grantId: quotaDataRef.current[connectionId]?.raw?.resetCredits?.nextGrantId }),
          })
          : await fetch(`/api/usage/${connectionId}/codex-reset-credits`, { method: "POST" });
        const result = await response.json().catch(() => ({}));

        if (!response.ok) {
          throw new Error(result.message || result.error || result.code || "Failed to reset limit");
        }

        await fetchQuotaRef.current(connectionId, provider, { force: true });
        setLastUpdated(new Date());
      } catch (error) {
        setErrors((prev) => ({ ...prev, [connectionId]: error.message || "Failed to reset limit" }));
      } finally {
        resettingLimitRef.current = null;
        setResettingLimitId(null);
      }
    },
    [],
  );

  // Claude grants already arrive with the usage read; no extra fetch
  const handleViewClaudeResets = useCallback((connection, resetCredits) => {
    setResetCreditsState({ connection, loading: false, error: null, data: { kind: "claude", ...resetCredits } });
  }, []);

  const handleViewCodexResetCredits = useCallback(async (connection) => {
    setResetCreditsState({ connection, loading: true, error: null, data: null });
    try {
      const response = await fetch(`/api/usage/${connection.id}/codex-reset-credits`, { cache: "no-store" });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(result.error || result.message || "Failed to load Codex reset credits");
      }
      const credits = Array.isArray(result.credits) ? [...result.credits] : [];
      credits.sort((a, b) => {
        const aTime = a.expiresAt ? new Date(a.expiresAt).getTime() : Number.POSITIVE_INFINITY;
        const bTime = b.expiresAt ? new Date(b.expiresAt).getTime() : Number.POSITIVE_INFINITY;
        return aTime - bTime;
      });
      setResetCreditsState({ connection, loading: false, error: null, data: { ...result, credits } });
    } catch (error) {
      setResetCreditsState({ connection, loading: false, error: error.message || "Failed to load Codex reset credits", data: null });
    }
  }, []);

  const handleDeleteConnection = useCallback(
    (id) => {
      // Pushed cards are _meta snapshots, not connections: the confirm says
      // what actually happens (the pusher can just re-push) and the DELETE
      // targets /api/external-quota/<source>. ConfirmModal replaces the
      // native confirm() — the Electron shell renders window.confirm as a
      // raw OS dialog (2026-11-22 用户报「太原生」).
      const isExternalId = typeof id === "string" && id.startsWith("ext:");
      setConfirmState({
        title: isExternalId ? translate("Remove pushed quota card") : translate("Delete Connection"),
        message: isExternalId
          ? translate("Remove this pushed quota card? The pushing app can re-add it with its next update.")
          : translate("Delete this connection?"),
        onConfirm: async () => {
          setConfirmState(null);
          setDeletingId(id);
          try {
            const url = isExternalId
              ? `/api/external-quota/${encodeURIComponent(id.slice(4))}`
              : `/api/providers/${id}`;
            const res = await fetch(url, { method: "DELETE" });
            if (res.ok) {
              setQuotaData((prev) => {
                const next = { ...prev };
                delete next[id];
                return next;
              });
              setLoading((prev) => {
                const next = { ...prev };
                delete next[id];
                return next;
              });
              setErrors((prev) => {
                const next = { ...prev };
                delete next[id];
                return next;
              });

              if (typeof window !== "undefined") {
                try {
                  const cache = getQuotaCache();
                  if (cache[id]) {
                    delete cache[id];
                    window.localStorage.setItem(
                      QUOTA_CACHE_KEY,
                      JSON.stringify(cache),
                    );
                  }
                } catch (e) {
                  console.error("Error deleting cache entry:", e);
                }
              }

              await reconcileConnectionsPage(fetchConnectionsRef.current, pageRef.current);
            }
          } catch (error) {
            console.error("Error deleting connection:", error);
          } finally {
            setDeletingId(null);
          }
        },
      });
    },
    [],
  );

  const handleToggleConnectionActive = useCallback(
    async (id, isActive) => {
      setTogglingId(id);
      try {
        const res = await fetch(`/api/providers/${id}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ isActive }),
        });
        if (res.ok) {
          await reconcileConnectionsPage(fetchConnectionsRef.current, pageRef.current);
        }
      } catch (error) {
        console.error("Error updating connection status:", error);
      } finally {
        setTogglingId(null);
      }
    },
    [],
  );

  const selectedConnectionRef = useRef(selectedConnection);
  useEffect(() => {
    selectedConnectionRef.current = selectedConnection;
  }, [selectedConnection]);

  const handleUpdateConnection = useCallback(
    async (formData) => {
      const selected = selectedConnectionRef.current;
      if (!selected?.id) return;
      const connectionId = selected.id;
      const provider = selected.provider;
      try {
        const res = await fetch(`/api/providers/${connectionId}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(formData),
        });
        if (res.ok) {
          await fetchConnectionsRef.current();
          setShowEditModal(false);
          setSelectedConnection(null);
          if (USAGE_SUPPORTED_PROVIDERS.includes(provider)) {
            await fetchQuotaRef.current(connectionId, provider);
          }
        }
      } catch (error) {
        console.error("Error saving connection:", error);
      }
    },
    [],
  );

  useEffect(() => {
    let cancelled = false;
    fetch("/api/proxy-pools?isActive=true", { cache: "no-store" })
      .then((res) => res.json())
      .then((data) => {
        if (!cancelled && data?.proxyPools) {
          setProxyPools(data.proxyPools);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const refreshAll = useCallback(async (force = false, targetPage = pageRef.current) => {
    // Ref guard: `refreshingAll` state in the closure went stale between the
    // interval firing and React committing, letting two rounds overlap.
    if (refreshingAllRef.current) return;
    refreshingAllRef.current = true;

    setRefreshingAll(true);
    setCountdown(60);

    // Throttle Claude: poll its quota every Nth auto-tick (manual force bypasses)
    const tick = (tickCountRef.current += 1);
    const claudeEvery = Math.round(CLAUDE_REFRESH_INTERVAL_MS / REFRESH_INTERVAL_MS);
    const shouldFetch = (conn) =>
      force || conn.provider !== "claude" || tick % claudeEvery === 0;

    try {
      const visibleConnections = await fetchConnections(targetPage);
      if (!visibleConnections) return; // fetch failed — keep the last-known page

      // Cards keep their last numbers while they refresh (the header icon
      // spins) — no more blanking every card back to a spinner each minute.
      setErrors((prev) =>
        filterQuotaStateByConnections(prev, visibleConnections),
      );
      setQuotaData((prev) =>
        filterQuotaStateByConnections(prev, visibleConnections),
      );

      // Auto-refresh only touches cards on screen; the rest refresh when
      // scrolled to. The toolbar's "refresh all" (force) refreshes the cards
      // on the active page when client-side pagination holds the full pool.
      const refreshTargets = force && clientPaginationActiveRef.current && pagedConnectionsRef.current.length > 0
        ? pagedConnectionsRef.current.filter(shouldFetch)
        : visibleConnections.filter(shouldFetch);
      await scheduleQuotaFetches(refreshTargets, { lazy: !force });

      setLastUpdated(new Date());
    } catch (error) {
      console.error("Error refreshing all providers:", error);
    } finally {
      refreshingAllRef.current = false;
      setRefreshingAll(false);
    }
    // No `refreshingAll`/`page` deps: both are read live (ref / default arg).
    // Depending on them re-created this callback — and tore down + restarted
    // the auto-refresh timers — on every refresh round and every page change.
  }, [fetchConnections, scheduleQuotaFetches]);

  useEffect(() => {
    let cancelled = false;

    // 1) Paint the last-known page + quotas from the browser cache at once.
    //    (Read in an effect, not a state initializer, so SSR markup matches.)
    const cached = readConnectionsCache(
      connectionsCacheKey({
        page: requestPage,
        pageSize: requestPageSize,
        accountFilter,
        providerFilter,
        expiringFirst,
        excludeExternal,
        fullList: clientPaginationActive,
      }),
    );
    if (cached) {
      setConnections(cached.connections);
      setProviderOptions(getProviderOptions(cached.providerOptions));
      if (cached.pagination) setPagination(cached.pagination);
      if (cached.totals) setTotals(cached.totals);
      setQuotaData((prev) => ({ ...readQuotaEntries(cached.connections), ...prev }));
      setConnectionsLoading(false);
    } else {
      setConnectionsLoading(true);
    }

    // 2) Revalidate behind it: the real list, then only the quotas that are
    //    stale — visible cards first, the rest as they scroll into view.
    const initializeData = async () => {
      const visibleConnections = await fetchConnections(requestPage);
      if (cancelled) return;
      setConnectionsLoading(false);
      if (!visibleConnections) return; // fetch failed — the painted page stands

      const stored = readQuotaEntries(visibleConnections);
      setErrors((prev) =>
        filterQuotaStateByConnections(prev, visibleConnections),
      );
      // Live entries win over the disk cache, and entries that landed DURING
      // the fetch (a batched flush) win over both. The old spread put `stored`
      // last-ish and silently reverted any fresh landing to its cached copy —
      // which also re-marked it stale for the skipFreshFrom pass below.
      setQuotaData((prev) => {
        const cached = selectQuotaEntries(stored, visibleConnections);
        const live = filterQuotaStateByConnections(prev, visibleConnections);
        const next = { ...cached };
        for (const [id, entry] of Object.entries(live)) {
          const disk = cached[id];
          if (!disk || cachedAtMs(entry) >= cachedAtMs(disk)) next[id] = entry;
        }
        return next;
      });

      await scheduleQuotaFetches(visibleConnections, { skipFreshFrom: stored });
      if (!cancelled) setLastUpdated(new Date());
    };

    initializeData();
    return () => {
      cancelled = true;
    };
    // expiringFirst 在 fetchConnections 的依赖里（sort 参数随它变），这里补上
    // 是为了切换沙漏开关时按新排序重新拉页，而不是沿用旧序的缓存页。
    // 启用客户端分页时 requestPage/requestPageSize 固定为 1/MAX，翻页不重拉。
  }, [fetchConnections, scheduleQuotaFetches, requestPage, requestPageSize, accountFilter, providerFilter, expiringFirst, excludeExternal, clientPaginationActive]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const stored = window.localStorage.getItem(AUTO_REFRESH_STORAGE_KEY);
    setAutoRefresh(stored === null ? true : stored === "true");

    const storedInterval = Number(window.localStorage.getItem(AUTO_REFRESH_INTERVAL_KEY));
    if (Number.isFinite(storedInterval) && storedInterval > 0) {
      setRefreshIntervalMs(storedInterval);
      setCountdown(Math.floor(storedInterval / 1000));
    }
    setHasHydratedAutoRefresh(true);
  }, []);

  // Persist auto-refresh preference and interval
  useEffect(() => {
    if (typeof window === "undefined" || !hasHydratedAutoRefresh) return;
    window.localStorage.setItem(AUTO_REFRESH_STORAGE_KEY, String(autoRefresh));
    window.localStorage.setItem(AUTO_REFRESH_INTERVAL_KEY, String(refreshIntervalMs));
  }, [autoRefresh, refreshIntervalMs, hasHydratedAutoRefresh]);

  const handleChangeRefreshInterval = useCallback((newMs) => {
    setRefreshIntervalMs(newMs);
    setCountdown(Math.floor(newMs / 1000));
    if (typeof window !== "undefined") {
      window.localStorage.setItem(AUTO_REFRESH_INTERVAL_KEY, String(newMs));
    }
  }, []);

  // ─── Visibility state mirror ──────────────────────────────────────────
  // Declared BEFORE the settings-load effect below: that effect depends on
  // applyVisibilityMap, and a `const` declared after it throws TDZ
  // ("Cannot access 'tY' before initialization" after minification) when
  // React evaluates the dependency array on the first render.
  const quotaVisibilityRef = useRef(quotaVisibility);
  const applyVisibilityMap = useCallback((next) => {
    quotaVisibilityRef.current = next;
    setQuotaVisibility(next);
  }, []);

  // Load auto-ping per-connection configs
  useEffect(() => {
    fetch("/api/settings", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : {}))
      .then((s) => {
        setAutoPingConfigs((prev) => {
          const claude = s?.claudeAutoPing || EMPTY_CONFIG;
          const codex = s?.codexAutoPing || EMPTY_CONFIG;
          // JSON is parsed fresh each load, so compare by VALUE — reference
          // equality would never hold and every load would still mint new
          // objects for unchanged configs.
          const same = (a, b) => a === b || JSON.stringify(a) === JSON.stringify(b);
          return same(prev.claude, claude) && same(prev.codex, codex) ? prev : { claude, codex };
        });
        const vis = s?.quotaVisibility || EMPTY_CONFIG;
        // Compare against the LIVE map (ref): an edit made between this fetch
        // and its landing must not be clobbered by the older server snapshot,
        // and an identical-by-value copy must not mint a fresh object — that
        // would re-slice every card's visibility and re-render the wall for
        // nothing on each settings load.
        const prevVis = quotaVisibilityRef.current;
        if (JSON.stringify(prevVis) !== JSON.stringify(vis)) {
          applyVisibilityMap(vis);
        }
      })
      .catch(() => {});
  }, [applyVisibilityMap]);

  const handleSaveAutoPing = useCallback(async (connectionId, provider, { reactive, schedule }) => {
    const settingsKey = AUTO_PING_SETTINGS_KEYS[provider];
    if (!settingsKey) return;

    const previous = autoPingConfigs;
    const prevCfg = autoPingConfigs[provider] || {};
    const nextProviderCfg = {
      ...prevCfg,
      connections: { ...(prevCfg.connections || {}), [connectionId]: reactive },
      schedules: { ...(prevCfg.schedules || {}), [connectionId]: schedule },
    };
    const nextConfigs = { ...autoPingConfigs, [provider]: nextProviderCfg };
    setAutoPingConfigs(nextConfigs);

    try {
      const r = await fetch("/api/settings", { cache: "no-store" });
      const s = r.ok ? await r.json() : {};
      const fullCfg = {
        ...(s[settingsKey] || {}),
        connections: nextProviderCfg.connections,
        schedules: nextProviderCfg.schedules,
      };
      await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ [settingsKey]: fullCfg }),
      });
    } catch {
      setAutoPingConfigs(previous);
    }
  }, [autoPingConfigs]);

  // ─── Visibility persistence: compute purely, PATCH in order ──────────
  // The map is mirrored in a ref so every edit computes from the LIVE map
  // (a burst of chip clicks in one tick each sees the previous edit) while the
  // setState updater stays pure — React may invoke updaters more than once,
  // and the old PATCH-inside-the-updater shape fired duplicate writes.
  // No ref-sync effect here: every writer (edits, settings load) installs
  // through applyVisibilityMap, which updates ref and state together. A sync
  // effect would run AFTER an edit's synchronous ref write and clobber it back
  // to the pre-click state — the next click would then compute from the stale
  // map and silently drop the previous edit.

  // PATCHes go through one promise chain: a burst of clicks used to fire N
  // concurrent PATCHes whose arrival order at the server was arbitrary — a
  // stale snapshot landing last silently reverted the newer edits on disk.
  const visibilityPatchChainRef = useRef(Promise.resolve());
  const enqueueVisibilityPatch = useCallback((snapshot) => {
    const send = async () => {
      const response = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ quotaVisibility: snapshot }),
      });
      if (!response.ok) throw new Error("Failed to update quota visibility");
    };
    const result = visibilityPatchChainRef.current.then(send, send);
    visibilityPatchChainRef.current = result.then(
      () => true,
      (error) => {
        console.error("Error updating quota visibility:", error);
        // Surface the failure; keep the optimistic map. Rolling back to the
        // pre-click snapshot used to wipe every click made AFTER the failed
        // one, and re-installing identical content would bail out of the
        // re-render anyway. The next successful PATCH persists the live map.
        return false;
      },
    );
    return result;
  }, []);

  /**
   * Apply a hide/show edit against the CURRENT visibility map.
   *
   * This must not read `quotaVisibility` from the render closure. The "Hidden:"
   * chip row and the per-row hide buttons are all in one card, so a burst of
   * clicks lands in the same tick — every handler would then compute its edit
   * from the same pre-click snapshot and the last PATCH would win, silently
   * discarding the rest. That is why clicking five chips only restored two rows.
   * The ref mirror makes each edit see the previous one synchronously.
   */
  const editQuotaVisibility = useCallback((connectionId, mutate) => {
    if (!connectionId) return;
    const current = quotaVisibilityRef.current;
    const entryVisibility = current[connectionId] || {};
    const nextHidden = mutate(new Set(entryVisibility.hidden || []));
    const next = {
      ...current,
      [connectionId]: { ...entryVisibility, hidden: [...nextHidden] },
    };
    applyVisibilityMap(next);
    void enqueueVisibilityPatch(next);
  }, [applyVisibilityMap, enqueueVisibilityPatch]);

  // Antigravity rows are family groups (gemini/claude); toggling the group also
  // clears stale per-model keys so the group row and its members never disagree.
  const pruneAntigravityGroup = (hidden, key) => {
    if (key === "gemini") {
      for (const k of hidden) {
        if (k.startsWith("gemini-") && !k.includes("image")) hidden.delete(k);
      }
    } else if (key === "claude") {
      for (const k of hidden) {
        if (k.startsWith("claude-") || k.startsWith("gpt-")) hidden.delete(k);
      }
    }
  };

  const handleHideQuota = useCallback((connectionId, quota, provider) => {
    const key = getQuotaVisibilityKey(quota);
    if (!connectionId || !key) return;
    editQuotaVisibility(connectionId, (hidden) => {
      hidden.add(key);
      if (provider === "antigravity") pruneAntigravityGroup(hidden, key);
      return hidden;
    });
  }, [editQuotaVisibility]);

  // "Show all" on a card's hidden strip: empty that connection's hidden list —
  // the same list the per-row hide and the bulk "only with balance" filter write.
  const handleShowAllQuotas = useCallback((connectionId) => {
    if (!connectionId) return;
    editQuotaVisibility(connectionId, () => new Set());
  }, [editQuotaVisibility]);

  const handleShowQuota = useCallback((connectionId, quota, provider) => {
    const key = getQuotaVisibilityKey(quota);
    if (!connectionId || !key) return;
    editQuotaVisibility(connectionId, (hidden) => {
      hidden.delete(key);
      if (provider === "antigravity") pruneAntigravityGroup(hidden, key);
      return hidden;
    });
  }, [editQuotaVisibility]);

  /**
   * Bulk-apply a hidden-list to every given connection, against the same live
   * ref mirror the per-row buttons use, so a bulk click and a row click in the
   * same tick cannot lose each other — and the PATCH goes through the same
   * ordered chain.
   */
  const applyVisibilityToConnections = useCallback((connectionIds, buildHidden) => {
    if (!connectionIds.length) return;
    const current = quotaVisibilityRef.current;
    const next = { ...current };
    let changed = false;
    for (const connId of connectionIds) {
      const entryVisibility = next[connId] || {};
      const hiddenList = buildHidden(connId, entryVisibility);
      if (hiddenList === null) continue; // nothing to change
      const prevHidden = entryVisibility.hidden || [];
      if (
        hiddenList.length !== prevHidden.length ||
        hiddenList.some((k, i) => k !== prevHidden[i])
      ) {
        next[connId] = { ...entryVisibility, hidden: hiddenList };
        changed = true;
      }
    }
    if (!changed) return;
    applyVisibilityMap(next);
    void enqueueVisibilityPatch(next);
  }, [applyVisibilityMap, enqueueVisibilityPatch]);

  /**
   * "Only with balance": hide every zero-balance row across the current
   * connections by writing them into `quotaVisibility.hidden` — the same list
   * the per-row hide button writes.
   *
   * This is a live re-filter, not a one-way add: a row that currently HAS balance
   * (used < total — including a fresh 0/total pack, e.g. CodeBuddy CN's daily
   * check-in bonus) is dropped from `hidden` even if a past click hid it.
   * CodeBuddy renumbers bonus packs (older ones expire and later packs shift into
   * their names), so a persistent hide-by-name would otherwise keep a brand-new
   * full pack invisible under the name of a pack that used to be depleted.
   *
   * Defined further down, next to `sortedConnections` — these need that memo,
   * and referencing it from here would be a temporal-dead-zone error.
   */

  // Auto-refresh + countdown, ONE effect owning both timers. The old split
  // (interval effect + visibilitychange listener) leaked: the listener resumed
  // intervals WITHOUT clearing whatever the effect had just (re)started, so a
  // tab hide/show around any dep change stacked a second refresh loop — two
  // round-trips per tick, drifting countdowns. Restarting now always goes
  // through the same cleanup. `refreshAll` reads live refs, so it is read
  // through a ref here too and dep churn never touches the timers.
  const refreshAllRef = useRef(refreshAll);
  useEffect(() => {
    refreshAllRef.current = refreshAll;
  }, [refreshAll]);

  useEffect(() => {
    if (!hasHydratedAutoRefresh || !autoRefresh) return undefined;

    const intervalSec = Math.floor(refreshIntervalMs / 1000);
    const stop = () => {
      if (intervalRef.current) {
        clearInterval(intervalRef.current);
        intervalRef.current = null;
      }
      if (countdownRef.current) {
        clearInterval(countdownRef.current);
        countdownRef.current = null;
      }
    };
    const start = () => {
      stop();
      setCountdown(intervalSec);
      intervalRef.current = setInterval(() => {
        refreshAllRef.current();
        setCountdown(intervalSec);
      }, refreshIntervalMs);
      countdownRef.current = setInterval(() => {
        setCountdown((prev) => (prev <= 1 ? intervalSec : prev - 1));
      }, 1000);
    };
    const onVisibility = () => {
      if (document.hidden) stop();
      else start();
    };

    // A tab hidden at mount stays paused until it is shown.
    if (!document.hidden) start();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      stop();
    };
  }, [autoRefresh, hasHydratedAutoRefresh, refreshIntervalMs]);

  // Per-connection visibility slices: `connVisibilitySlices[id]` keeps its
  // reference while THAT connection's entry (and the legacy provider entry)
  // are unchanged, so one card's hide/show click no longer invalidates every
  // other card's memo. Undefined = nothing hidden for the connection; the
  // helpers treat an absent entry exactly like an empty one.
  const connVisibilitySlices = useMemo(() => {
    const out = {};
    for (const conn of connections) {
      const own = quotaVisibility[conn.id];
      const legacy = conn.provider !== conn.id ? quotaVisibility[conn.provider] : undefined;
      if (!own && !legacy) continue;
      out[conn.id] = legacy ? { [conn.id]: own, [conn.provider]: legacy } : { [conn.id]: own };
    }
    return out;
  }, [connections, quotaVisibility]);

  // The hourglass sort must rank on the SAME rows the card prints, and the card
  // only ever counts VISIBLE rows (`QuotaPackBar packs={visibleQuotas}`). Hiding
  // a row is the user saying "that one is not my signal" — ranking by it would
  // put a card in a position its own header cannot explain, which is the exact
  // complaint this pass fixes. Built once per (page, quota, visibility) instead of
  // per card, so the sort and the render still read identical row sets.
  const visibleSortQuotaData = useMemo(() => {
    const out = {};
    for (const conn of connections) {
      const entry = quotaData[conn.id];
      if (!entry) continue;
      out[conn.id] = {
        ...entry,
        quotas: filterQuotasByVisibility(conn.id, entry.quotas || [], quotaVisibility, conn.provider),
      };
    }
    return out;
  }, [connections, quotaData, quotaVisibility]);

  const sortedConnections = useMemo(
    () =>
      sortVisibleConnections(
        connections,
        quotaData,
        expiringFirst,
        providerFilter,
        quotaSortMode,
        visibleSortQuotaData,
      ),
    [connections, quotaData, visibleSortQuotaData, expiringFirst, providerFilter, quotaSortMode],
  );

  /**
   * "Only with balance" bulk action removed (用户拍板): the pack-bar top block
   * and the collapsed details made row-level balance filtering noise. The
   * per-row hide button and the "Hidden:" chips stay for manual curation.
   */
  // Both view filters drop whole cards; each is opt-in from the Experimental
  // page and judged per-card against the same facts: kept while loading, on
  // error, or before the quota fetch returned (a real card never blinks out).
  // A message-only card (the cloud MiMo "no separate quota" note, Token Plan)
  // counts as no-quota — that is exactly what hideNoQuota is for; the SAME
  // card is NOT zero-balance, so the new toggle never hides what the old one
  // deliberately kept, and vice versa.
  const renderConnections = useMemo(() => {
    let list = sortedConnections;

    // Filter external pushed cards if user explicitly toggled them off
    if (!showExternalCards) {
      list = list.filter((conn) => !conn.external);
    }

    if (hideNoQuota) {
      list = list.filter((conn) => {
        if (loading[conn.id]) return true;
        if (errors[conn.id]) return true;
        // External pushed cards with alert messages or active cards must stay visible
        if (conn.external) return true;
        const q = quotaData[conn.id];
        if (!q) return true; // not fetched yet — decide once we know
        return (q.quotas?.length ?? 0) > 0;
      });
    }

    if (hideZeroBalance) {
      list = list.filter((conn) => {
        if (loading[conn.id]) return true;
        if (errors[conn.id]) return true;
        // External pushed cards always stay visible so users can track their companion status
        if (conn.external) return true;
        if (!quotaData[conn.id]) return true; // not fetched yet
        return !isConnectionDepleted(conn, quotaData);
      });
    }

    return list;
  }, [sortedConnections, showExternalCards, hideNoQuota, hideZeroBalance, loading, errors, quotaData]);

  const displayPagination = useMemo(
    () => (clientPaginationActive ? getClientPagination(renderConnections.length, page, pageSize) : pagination),
    [clientPaginationActive, renderConnections.length, page, pageSize, pagination],
  );
  const pagedConnections = useMemo(
    () => (clientPaginationActive
      ? renderConnections.slice(displayPagination.startIndex, displayPagination.endIndex)
      : renderConnections),
    [clientPaginationActive, renderConnections, displayPagination.startIndex, displayPagination.endIndex],
  );
  useEffect(() => {
    pagedConnectionsRef.current = pagedConnections;
  }, [pagedConnections]);
  useEffect(() => {
    if (!clientPaginationActive) return;
    if (page > displayPagination.totalPages) {
      setPage(displayPagination.totalPages);
    }
  }, [clientPaginationActive, page, displayPagination.totalPages]);

  const bulkTogglingRef = useRef(false);
  const bulkSetActive = useCallback(
    async (targetIds, isActive) => {
      if (!targetIds.length || bulkTogglingRef.current) return;
      bulkTogglingRef.current = true;
      setBulkToggling(true);
      try {
        // allSettled, not all: one rejected PUT used to abort the reconcile
        // and leave the wall showing pre-toggle state for every account.
        const results = await Promise.allSettled(
          targetIds.map((id) =>
            fetch(`/api/providers/${id}`, {
              method: "PUT",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ isActive }),
            }),
          ),
        );
        for (const r of results) {
          if (r.status === "rejected") console.error("Error bulk toggling connections:", r.reason);
        }
        await reconcileConnectionsPage(fetchConnectionsRef.current, pageRef.current);
      } finally {
        bulkTogglingRef.current = false;
        setBulkToggling(false);
      }
    },
    [],
  );

  const handleDisableDepleted = useCallback(() => {
    // External cards have no isActive to flip (PUT /api/providers/<id> would
    // 404 on an `ext:` id — the row exists only in _meta).
    const ids = sortedConnections
      .filter((c) => !c.external && (c.isActive ?? true) && isConnectionDepleted(c, quotaData))
      .map((c) => c.id);
    bulkSetActive(ids, false);
  }, [sortedConnections, quotaData, bulkSetActive]);

  const handleEnableAvailable = useCallback(() => {
    const ids = sortedConnections
      .filter((c) => !c.external && !(c.isActive ?? true) && !isConnectionDepleted(c, quotaData))
      .map((c) => c.id);
    bulkSetActive(ids, true);
  }, [sortedConnections, quotaData, bulkSetActive]);

  // ─── Stable toolbar wiring ────────────────────────────────────────────
  // QuotaToolbar is memoized; every handler it receives must be a useCallback
  // (inline arrows here re-created all of them on each quota landing and
  // defeated the memo). Filters read their live value through refs so the
  // callbacks never change identity.
  const providerFilterRef = useRef(providerFilter);
  const accountFilterRef = useRef(accountFilter);
  const trackerViewRef = useRef(trackerView);
  useEffect(() => {
    providerFilterRef.current = providerFilter;
    accountFilterRef.current = accountFilter;
    trackerViewRef.current = trackerView;
  }, [providerFilter, accountFilter, trackerView]);

  const handleProviderChange = useCallback((provider) => {
    if (shouldResetPage(providerFilterRef.current, provider)) setPage(1);
    setProviderFilter(provider);
  }, [setProviderFilter]);
  const handleAccountChange = useCallback((value) => {
    if (shouldResetPage(accountFilterRef.current, value)) setPage(1);
    setAccountFilter(value);
  }, []);
  const handleToggleExpiringFirst = useCallback(() => setExpiringFirst((prev) => !prev), []);
  const handleToggleAutoRefresh = useCallback(() => setAutoRefresh((prev) => !prev), []);
  const handleOpenPreferences = useCallback(() => setShowPreferencesModal(true), []);
  const handleRefreshAllClick = useCallback(() => {
    if (trackerViewRef.current === "cards") refreshAllRef.current(true);
    else setWindowsRefreshKey((k) => k + 1);
  }, []);
  const handleRequestReset = useCallback((connection, resetCreditCount) => {
    setResetConfirmState({ connection, resetCreditCount });
  }, []);
  const handleEditConnection = useCallback((connection) => {
    setSelectedConnection(connection);
    setShowEditModal(true);
  }, []);
  const handleShowAllAccounts = useCallback(() => {
    setPage(1);
    setProviderFilter("all");
    setAccountFilter("all");
  }, [setProviderFilter]);
  const countdownNode = useMemo(
    () => <RefreshCountdown autoRefresh={autoRefresh} refreshIntervalMs={refreshIntervalMs} />,
    [autoRefresh, refreshIntervalMs],
  );

  const selectedProviderLabel =
    providerFilter === "all" ? "All providers" : providerFilter;
  const hasEligibleConnections = totals.eligibleConnections > 0;
  const hasVisibleConnections = pagedConnections.length > 0;
  const emptyState = getConnectionsEmptyMessage(
    totals,
    providerFilter,
    accountFilter,
  );
  const showingRange = ({ start, end, total }) =>
    translate("Showing {start}-{end} of {total}")
      .replace("{start}", String(start))
      .replace("{end}", String(end))
      .replace("{total}", String(total));
  const connectionsPageSummary = getConnectionsPaginationSummary(displayPagination, showingRange);
  // When clientPaginationActive is true, displayPagination is already computed
  // from the filtered renderConnections array, so summary and Page X / Y match.
  // Keep visiblePageSummary as a safety fallback if a transient mismatch occurs
  // before a server-side excludeExternal refetch lands.
  const viewFilterActive = !clientPaginationActive && renderConnections.length !== sortedConnections.length;
  const visiblePageSummary = getVisiblePageSummary(renderConnections.length, pageSize, showingRange);
  const isCustomPageSize = !ACCOUNT_PAGE_SIZE_OPTIONS.includes(pageSize);

  const emptyStateNode = !connectionsLoading && !hasEligibleConnections ? (
    <Card padding="lg">
      <div className="text-center py-12">
        <span className="material-symbols-outlined text-[64px] text-text-muted opacity-20">
          cloud_off
        </span>
        <h3 className="mt-4 text-lg font-semibold text-text">
          No Providers Connected
        </h3>
        <p className="mt-2 text-sm text-text-muted max-w-md mx-auto">
          Connect to providers with OAuth to track your API quota limits and
          usage.
        </p>
      </div>
    </Card>
  ) : !connectionsLoading && !hasVisibleConnections ? (
    <Card padding="lg">
      <div className="text-center py-12">
        <span className="material-symbols-outlined text-[64px] text-text-muted opacity-20">
          {emptyState.icon}
        </span>
        <h3 className="mt-4 text-lg font-semibold text-text">
          {emptyState.title}
        </h3>
        <p className="mt-2 text-sm text-text-muted max-w-md mx-auto">
          {emptyState.description}
        </p>
      </div>
    </Card>
  ) : null;

  return (
    <div className="space-y-6">
      <QuotaToolbar
        view={trackerView}
        onViewChange={setTrackerView}
        providerFilter={providerFilter}
        providerOptions={providerOptions}
        providerLabel={providerFilter === "all" ? translate("All providers") : selectedProviderLabel}
        onProviderChange={handleProviderChange}
        accountFilter={accountFilter}
        onAccountChange={handleAccountChange}
        showCodexSort={providerFilter === "codex"}
        quotaSortMode={quotaSortMode}
        onQuotaSortChange={setQuotaSortMode}
        expiringFirst={expiringFirst}
        onToggleExpiringFirst={handleToggleExpiringFirst}
        onDisableDepleted={handleDisableDepleted}
        onEnableAvailable={handleEnableAvailable}
        bulkToggling={bulkToggling}
        autoRefresh={autoRefresh}
        onToggleAutoRefresh={handleToggleAutoRefresh}
        countdown={countdownNode}
        refreshIntervalMs={refreshIntervalMs}
        onChangeRefreshInterval={handleChangeRefreshInterval}
        refreshingAll={refreshingAll}
        onRefreshAll={handleRefreshAllClick}
        accountCount={displayPagination.total}
        onOpenPreferences={handleOpenPreferences}
      />

      {trackerView !== "cards" ? (
        <QuotaWindowTimeline
          providerFilter={providerFilter}
          accountFilter={accountFilter}
          refreshKey={windowsRefreshKey}
          showTrackerLink={false}
          initialView={trackerView === "credits" ? "credit" : "week"}
          onShowAllAccounts={handleShowAllAccounts}
        />
      ) : (
      <>

      {/* Empty state (filters matched nothing) — controls stay visible above */}
      {emptyStateNode && <div className="pt-2">{emptyStateNode}</div>}

      {!emptyStateNode && (
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        {pagedConnections.map((conn) => (
          <QuotaConnectionCard
            key={conn.id}
            conn={conn}
            quota={quotaData[conn.id]}
            isCardRefreshing={Boolean(loading[conn.id])}
            cardError={errors[conn.id]}
            connVisibility={connVisibilitySlices[conn.id]}
            autoPingCfg={autoPingConfigs[conn.provider]}
            nestedCycle={nestedCycle}
            isExpanded={expandedDetails.has(conn.id)}
            quotaSortMode={quotaSortMode}
            deletingConnId={deletingId}
            togglingConnId={togglingId}
            resettingLimitConnId={resettingLimitId}
            observeCard={observeCard}
            toggleDetails={toggleDetails}
            refreshProvider={refreshProvider}
            refreshExternal={refreshExternal}
            handleDeleteConnection={handleDeleteConnection}
            handleToggleConnectionActive={handleToggleConnectionActive}
            handleHideQuota={handleHideQuota}
            handleShowQuota={handleShowQuota}
            handleShowAllQuotas={handleShowAllQuotas}
            handleViewClaudeResets={handleViewClaudeResets}
            handleViewCodexResetCredits={handleViewCodexResetCredits}
            onRequestReset={handleRequestReset}
            onEdit={handleEditConnection}
            onSchedule={setScheduleConnection}
          />
        ))}
      </div>
      )}

      <div className="rounded-xl border border-black/10 bg-black/[0.02] px-3 py-2 dark:border-white/10 dark:bg-white/[0.03]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-text-muted">
              {viewFilterActive ? visiblePageSummary : connectionsPageSummary}
            </span>
            <div className="flex flex-wrap items-center gap-2">
              <select
                value={isCustomPageSize ? "custom" : String(pageSize)}
                onChange={(event) => {
                  const nextValue = event.target.value;
                  if (nextValue === "custom") return;
                  const nextPageSize = Number.parseInt(nextValue, 10);
                  if (Number.isFinite(nextPageSize)) {
                    setPage(1);
                    setPageSize(nextPageSize);
                    setCustomPageSizeInput(String(nextPageSize));
                  }
                }}
                className="h-8 rounded-lg border border-black/10 bg-black/[0.02] px-2 text-xs text-text outline-none transition-colors hover:bg-black/5 dark:border-white/10 dark:bg-white/[0.03] dark:hover:bg-white/10"
                aria-label="Accounts per page"
              >
                {ACCOUNT_PAGE_SIZE_OPTIONS.map((option) => (
                  <option key={option} value={String(option)}>
                    {translate("{count} / page").replace("{count}", String(option))}
                  </option>
                ))}
                <option value="custom">Custom</option>
              </select>
              <input
                type="number"
                min="1"
                max={String(ACCOUNT_PAGE_SIZE_MAX)}
                inputMode="numeric"
                value={customPageSizeInput}
                onChange={(event) => setCustomPageSizeInput(event.target.value)}
                onBlur={() => {
                  const parsedValue = Number.parseInt(customPageSizeInput, 10);
                  if (!Number.isFinite(parsedValue)) {
                    setCustomPageSizeInput(String(pageSize));
                    return;
                  }
                  const nextPageSize = Math.min(ACCOUNT_PAGE_SIZE_MAX, Math.max(1, parsedValue));
                  setPage(1);
                  setPageSize(nextPageSize);
                  setCustomPageSizeInput(String(nextPageSize));
                }}
                onKeyDown={(event) => {
                  if (event.key !== "Enter") return;
                  const parsedValue = Number.parseInt(customPageSizeInput, 10);
                  if (!Number.isFinite(parsedValue)) {
                    setCustomPageSizeInput(String(pageSize));
                    return;
                  }
                  const nextPageSize = Math.min(ACCOUNT_PAGE_SIZE_MAX, Math.max(1, parsedValue));
                  setPage(1);
                  setPageSize(nextPageSize);
                  setCustomPageSizeInput(String(nextPageSize));
                }}
                className="h-8 w-20 rounded-lg border border-black/10 bg-black/[0.02] px-2 text-xs text-text outline-none transition-colors hover:bg-black/5 dark:border-white/10 dark:bg-white/[0.03] dark:hover:bg-white/10"
                aria-label="Custom accounts per page"
                placeholder="Custom"
              />
              <span className="text-xs text-text-muted">
                {translate("Page {page} / {total}")
                  .replace("{page}", String(displayPagination.page))
                  .replace("{total}", String(displayPagination.totalPages))}
              </span>
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setPage(1)}
                disabled={
                  displayPagination.page <= 1 || connectionsLoading || refreshingAll
                }
                className="flex h-8 items-center rounded-lg border border-black/10 px-3 text-xs text-text transition-colors hover:bg-black/5 disabled:cursor-not-allowed disabled:opacity-40 dark:border-white/10 dark:hover:bg-white/5"
              >
                First Page
              </button>
              <button
                type="button"
                onClick={() =>
                  setPage((currentPage) =>
                    Math.max(1, Math.min(currentPage, displayPagination.totalPages) - 1),
                  )
                }
                disabled={
                  displayPagination.page <= 1 || connectionsLoading || refreshingAll
                }
                className="flex h-8 w-8 items-center justify-center rounded-lg border border-black/10 text-text transition-colors hover:bg-black/5 disabled:cursor-not-allowed disabled:opacity-40 dark:border-white/10 dark:hover:bg-white/5"
                aria-label="Previous accounts page"
              >
                <span className="material-symbols-outlined text-[16px]">
                  chevron_left
                </span>
              </button>
              <button
                type="button"
                onClick={() =>
                  setPage((currentPage) =>
                    Math.min(displayPagination.totalPages, currentPage + 1),
                  )
                }
                disabled={
                  displayPagination.page >= displayPagination.totalPages ||
                  connectionsLoading ||
                  refreshingAll
                }
                className="flex h-8 w-8 items-center justify-center rounded-lg border border-black/10 text-text transition-colors hover:bg-black/5 disabled:cursor-not-allowed disabled:opacity-40 dark:border-white/10 dark:hover:bg-white/5"
                aria-label="Next accounts page"
              >
                <span className="material-symbols-outlined text-[16px]">
                  chevron_right
                </span>
              </button>
              <button
                type="button"
                onClick={() => setPage(displayPagination.totalPages)}
                disabled={
                  displayPagination.page >= displayPagination.totalPages ||
                  connectionsLoading ||
                  refreshingAll
                }
                className="flex h-8 items-center rounded-lg border border-black/10 px-3 text-xs text-text transition-colors hover:bg-black/5 disabled:cursor-not-allowed disabled:opacity-40 dark:border-white/10 dark:hover:bg-white/5"
              >
                Last Page
              </button>
            </div>
          </div>
        </div>
      </>
      )}

      <ConfirmModal
        isOpen={Boolean(resetConfirmState)}
        onClose={() => {
          if (!resettingLimitId) setResetConfirmState(null);
        }}
        onConfirm={async () => {
          const connection = resetConfirmState?.connection;
          if (!connection) return;
          await handleResetLimit(connection.id, connection.provider);
          setResetConfirmState(null);
        }}
        title={resetConfirmState?.connection?.provider === "claude" ? "Reset Claude limits?" : "Reset Codex limit?"}
        message={resetConfirmState?.connection?.provider === "claude"
          ? `Refills your ${formatClaudeResetClears(quotaData[resetConfirmState.connection.id]?.raw?.resetCredits?.clears)} now for ${getConnectionLabel(resetConfirmState.connection) || "this account"} · your weekly reset day stays ${formatCreditDate(quotaData[resetConfirmState.connection.id]?.raw?.resetCredits?.weeklyResetsAt)}. This cannot be undone. Resets left: ${resetConfirmState.resetCreditCount ?? 0}.`
          : `Use 1 Codex reset credit for ${getConnectionLabel(resetConfirmState?.connection || {}) || "this account"}. This cannot be undone. Remaining credits: ${resetConfirmState?.resetCreditCount ?? 0}.`}
        confirmText="Reset limit"
        cancelText="Cancel"
        variant="danger"
        loading={Boolean(resettingLimitId)}
      />

      {resetCreditsState && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 px-4 backdrop-blur-sm">
          <div className="w-full max-w-2xl overflow-hidden rounded-2xl border border-black/15 bg-white shadow-2xl ring-1 ring-black/10 dark:border-white/15 dark:bg-neutral-950 dark:ring-white/10">
            <div className="flex items-start justify-between gap-3 border-b border-black/10 bg-black/[0.03] px-4 py-3 dark:border-white/10 dark:bg-white/[0.04]">
              <div className="min-w-0">
                <h3 className="text-base font-semibold text-text">
                  {resetCreditsState.data?.kind === "claude" ? "Claude Code Limit Resets" : "Codex Reset Credit Expiry"}
                </h3>
                <p className="mt-0.5 truncate text-xs text-text-muted">
                  {getConnectionLabel(resetCreditsState.connection) || (resetCreditsState.data?.kind === "claude" ? "Claude account" : "Codex account")}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setResetCreditsState(null)}
                className="flex h-8 w-8 items-center justify-center rounded-lg text-text-muted transition-colors hover:bg-black/5 hover:text-text dark:hover:bg-white/5"
                aria-label="Close reset credit expiry modal"
              >
                <span className="material-symbols-outlined text-[18px]">close</span>
              </button>
            </div>

            <div className="max-h-[70vh] overflow-auto bg-white p-4 dark:bg-neutral-950">
              {resetCreditsState.loading ? (
                <div className="flex items-center justify-center gap-2 py-10 text-sm text-text-muted">
                  <span className="material-symbols-outlined animate-spin text-[20px]">progress_activity</span>
                  Loading reset credits...
                </div>
              ) : resetCreditsState.error ? (
                <div className="rounded-xl border border-red-500/20 bg-red-500/10 px-3 py-2 text-sm text-red-600 dark:text-red-300">
                  {resetCreditsState.error}
                </div>
              ) : resetCreditsState.data?.kind === "claude" && resetCreditsState.data.grants?.length ? (
                <div className="space-y-3">
                  <div className="flex items-center justify-between rounded-xl border border-black/10 bg-black/[0.02] px-3 py-2 text-xs text-text-muted dark:border-white/10 dark:bg-white/[0.03]">
                    <span>{resetCreditsState.data.availableCount ?? 0} reset{resetCreditsState.data.availableCount === 1 ? "" : "s"} left</span>
                    <span>Weekly reset day: {formatCreditDate(resetCreditsState.data.weeklyResetsAt)}</span>
                  </div>
                  <div className="overflow-x-auto rounded-xl border border-black/10 dark:border-white/10">
                    <table className="w-full min-w-[560px] text-left text-sm">
                      <thead className="bg-black/[0.03] text-xs uppercase tracking-wide text-text-muted dark:bg-white/[0.04]">
                        <tr>
                          <th className="px-3 py-2 font-medium">Reset</th>
                          <th className="px-3 py-2 font-medium">Left</th>
                          <th className="px-3 py-2 font-medium">Refills</th>
                          <th className="px-3 py-2 font-medium">Use By</th>
                          <th className="px-3 py-2 font-medium">Remaining</th>
                        </tr>
                      </thead>
                      <tbody>
                        {(resetCreditsState.data.grants || []).map((grant) => (
                          <tr key={grant.id} className="border-t border-black/5 dark:border-white/5">
                            <td className="px-3 py-2">
                              <div className="text-text">{grant.label || grant.id}</div>
                              <span className="mt-1 inline-block rounded-full bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary">
                                {claudeGrantStatus(grant)}
                              </span>
                            </td>
                            <td className="whitespace-nowrap px-3 py-2 font-medium tabular-nums text-text">{grant.resetsLeft} / {grant.resetsTotal}</td>
                            <td className="px-3 py-2 text-text-muted">{formatClaudeResetClears(grant.clears)}</td>
                            <td className="px-3 py-2 text-text">{formatCreditDate(grant.endsAt)}</td>
                            <td className="whitespace-nowrap px-3 py-2 font-medium text-text">{formatTimeRemaining(grant.endsAt)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              ) : resetCreditsState.data?.credits?.length ? (
                <div className="space-y-3">
                  <div className="flex items-center justify-between rounded-xl border border-black/10 bg-black/[0.02] px-3 py-2 text-xs text-text-muted dark:border-white/10 dark:bg-white/[0.03]">
                    <span>{resetCreditsState.data.credits.length} reset credit{resetCreditsState.data.credits.length === 1 ? "" : "s"}</span>
                    <span>{resetCreditsState.data.availableCount ?? 0} available</span>
                  </div>
                  <div className="overflow-x-auto rounded-xl border border-black/10 dark:border-white/10">
                    <table className="w-full min-w-[560px] text-left text-sm">
                      <thead className="bg-black/[0.03] text-xs uppercase tracking-wide text-text-muted dark:bg-white/[0.04]">
                        <tr>
                          <th className="px-3 py-2 font-medium">Status</th>
                          <th className="px-3 py-2 font-medium">Granted At</th>
                          <th className="px-3 py-2 font-medium">Expires At</th>
                          <th className="px-3 py-2 font-medium">Remaining</th>
                        </tr>
                      </thead>
                      <tbody>
                        {resetCreditsState.data.credits.map((credit, index) => (
                          <tr key={`${credit.status}-${credit.expiresAt || index}`} className="border-t border-black/5 dark:border-white/5">
                            <td className="px-3 py-2">
                              <span className="rounded-full bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary">
                                {credit.status || "unknown"}
                              </span>
                            </td>
                            <td className="px-3 py-2 text-text-muted">{formatCreditDate(credit.grantedAt)}</td>
                            <td className="px-3 py-2 text-text">{formatCreditDate(credit.expiresAt)}</td>
                            <td className="px-3 py-2 font-medium text-text">{formatTimeRemaining(credit.expiresAt)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              ) : (
                <div className="rounded-xl border border-black/10 bg-black/[0.02] px-3 py-8 text-center text-sm text-text-muted dark:border-white/10 dark:bg-white/[0.03]">
                  {resetCreditsState.data?.kind === "claude" ? "No limit resets available for this account." : "No reset credit details returned for this account."}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      <EditConnectionModal
        isOpen={showEditModal}
        connection={selectedConnection}
        proxyPools={proxyPools}
        onSave={handleUpdateConnection}
        onClose={() => {
          setShowEditModal(false);
          setSelectedConnection(null);
        }}
      />

      {/* Card Display Preferences Modal */}
      <Modal
        isOpen={showPreferencesModal}
        title={translate("Card display preferences")}
        onClose={() => setShowPreferencesModal(false)}
      >
        <div className="flex flex-col gap-4 text-xs">
          <p className="text-text-muted">
            {translate("Customize which quota cards are displayed and their layout style.")}
          </p>

          {/* Toggle: External pushed cards */}
          <div className="flex items-center justify-between gap-4 py-2 border-b border-border">
            <div className="flex-1 min-w-0">
              <p className="font-medium text-sm text-text">{translate("Show external pushed cards")}</p>
              <p className="text-text-muted">
                {translate("Display companion cards (CreditDaddy free quotas & status notes)")}
              </p>
            </div>
            <Toggle
              checked={showExternalCards}
              onChange={(val) => updatePreference("quotaShowExternalCards", val, setShowExternalCards)}
            />
          </div>

          {/* Toggle: Hide no-quota provider cards */}
          <div className="flex items-center justify-between gap-4 py-2 border-b border-border">
            <div className="flex-1 min-w-0">
              <p className="font-medium text-sm text-text">{translate("Hide no-quota provider cards")}</p>
              <p className="text-text-muted">
                {translate("Hide standard connection cards that have no quota to display")}
              </p>
            </div>
            <Toggle
              checked={hideNoQuota}
              onChange={(val) => updatePreference("quotaHideNoQuota", val, setHideNoQuota)}
            />
          </div>

          {/* Toggle: Hide zero-balance provider cards */}
          <div className="flex items-center justify-between gap-4 py-2 border-b border-border">
            <div className="flex-1 min-w-0">
              <p className="font-medium text-sm text-text">{translate("Hide zero-balance provider cards")}</p>
              <p className="text-text-muted">
                {translate("Hide connection cards whose quota is fully depleted (0 balance / 0 credits)")}
              </p>
            </div>
            <Toggle
              checked={hideZeroBalance}
              onChange={(val) => updatePreference("quotaHideZeroBalance", val, setHideZeroBalance)}
            />
          </div>

          {/* Toggle: Nested cycle quota bars */}
          <div className="flex items-center justify-between gap-4 py-2">
            <div className="flex-1 min-w-0">
              <p className="font-medium text-sm text-text">{translate("Nested cycle quota bars")}</p>
              <p className="text-text-muted">
                {translate("Draw contained subscription windows as nested concentric tracks instead of flat rows")}
              </p>
            </div>
            <Toggle
              checked={nestedCycle}
              onChange={(val) => updatePreference("quotaNestedCycle", val, setNestedCycle)}
            />
          </div>
        </div>
      </Modal>

      {scheduleConnection && (
        <AutoPingScheduleModal
          isOpen={!!scheduleConnection}
          onClose={() => setScheduleConnection(null)}
          connection={scheduleConnection}
          reactive={autoPingConfigs[scheduleConnection.provider]?.connections?.[scheduleConnection.id] === true}
          schedule={autoPingConfigs[scheduleConnection.provider]?.schedules?.[scheduleConnection.id] || null}
          onSave={(result) => handleSaveAutoPing(scheduleConnection.id, scheduleConnection.provider, result)}
        />
      )}

      {/* 删除连接/推送卡的确认：样式化弹窗替代原生 confirm()（Electron 壳
          会把 window.confirm 渲染成 OS 原生框，2026-11-22 用户报「太原生」）。 */}
      <ConfirmModal
        isOpen={!!confirmState}
        onClose={() => setConfirmState(null)}
        onConfirm={confirmState?.onConfirm}
        title={confirmState?.title}
        message={confirmState?.message}
        confirmText={translate("Confirm")}
        cancelText={translate("Cancel")}
        variant="danger"
      />
    </div>
  );
}
