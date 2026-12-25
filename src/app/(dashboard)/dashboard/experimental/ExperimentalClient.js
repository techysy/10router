"use client";

import { useState, useEffect, useCallback } from "react";
import { Card, Toggle } from "@/shared/components";
import ProviderIcon from "@/shared/components/ProviderIcon";
import { onLocaleChange, translate } from "@/i18n/runtime";
import useCapsuleStore from "@/store/capsuleStore";
import CheckinStatusCard, {
  AccountRow,
  ATTENTION_STATUSES,
  DONE_STATUSES,
  SegmentedProgressBar,
  formatClock,
  itemHasAttention,
  summarizeIssues,
} from "./CheckinStatusCard";
import SecurityCard from "./SecurityCard";

// A group header (icon + title + one-line description). The page is split by
// *what the switch does*, not by provider, so the reader can find the kind of
// toggle they are after without scanning every card.
function GroupHeader({ icon, tone, title, subtitle, summary }) {
  const tones = {
    amber: "bg-amber-500/10 text-amber-500",
    cyan: "bg-cyan-500/10 text-cyan-500",
  };
  return (
    <div className="mb-4">
      <div className="flex items-center gap-3">
        <div
          className={`size-11 rounded-[14px] flex items-center justify-center shrink-0 ${tones[tone]}`}
        >
          <span className="material-symbols-outlined text-[20px]">{icon}</span>
        </div>
        <h3 className="text-base sm:text-lg font-semibold">{title}</h3>
        {summary && (
          <span className="ml-auto text-xs text-text-muted tabular-nums shrink-0">
            {summary}
          </span>
        )}
      </div>
      {subtitle && <p className="text-xs text-text-muted mt-2">{subtitle}</p>}
    </div>
  );
}

// A small tag on a standalone row, so a mixed list still says what each
// switch is about.
function Chip({ children, tone = "default" }) {
  const tones = {
    default: "bg-bg-alt text-text-muted border-border/60",
    cyan: "bg-cyan-500/10 text-cyan-600 dark:text-cyan-400 border-cyan-500/20",
    amber: "bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/20",
    rose: "bg-rose-500/10 text-rose-500 border-rose-500/20",
  };
  return (
    <span
      className={`text-[10px] uppercase tracking-wide rounded-full px-2 py-0.5 border whitespace-nowrap ${tones[tone]}`}
    >
      {children}
    </span>
  );
}

function resolveStandaloneIcon(item, fallbackProvider) {
  const accounts = Array.isArray(item?.accounts) ? item.accounts : [];
  if (accounts.length > 0 && accounts[0]?.provider) return accounts[0].provider;
  if (Array.isArray(item?.providers) && item.providers[0]) return item.providers[0];
  return fallbackProvider || "codebuddy-cn";
}

// Embedded campaign/activity switch panel: keeps the toggle together with its
// live status summary, progress bar, single manual claim action, and collapsed-
// by-default account details so nothing is duplicated in the daily check-in grid.
function StandaloneCampaignPanel({
  title,
  description,
  providerId,
  checked,
  toggling,
  disabledToggle,
  onToggle,
  statusItem,
  runningKey,
  onRun,
  expanded,
  onToggleExpand,
}) {
  const accounts = Array.isArray(statusItem?.accounts) ? statusItem.accounts : [];
  const total = statusItem?.counts?.total || 0;
  const doneCount = accounts.filter((a) => DONE_STATUSES.has(a.status)).length;
  const attentionCount = accounts.filter((a) => ATTENTION_STATUSES.has(a.status)).length;
  const pendingCount = statusItem?.counts?.pending || 0;
  const attention = statusItem ? itemHasAttention(statusItem) : false;
  const lastRunClock = formatClock(statusItem?.lastRunAt);
  const runningThis = Boolean(statusItem?.key && runningKey === statusItem.key);
  const canExpand = accounts.length > 0;
  const iconProvider = resolveStandaloneIcon(statusItem, providerId);
  const fallbackText = String(title || "?").trim().slice(0, 2).toUpperCase();

  let panelTone = "border-border-subtle bg-bg";
  if (attention && checked) panelTone = "border-red-500/30 bg-bg";
  else if (pendingCount > 0 && checked) panelTone = "border-amber-500/25 bg-bg";

  let statusLabel = translate("All done");
  let statusClass = "text-green-600 dark:text-green-400 font-medium";
  if (!statusItem) {
    statusLabel = "";
    statusClass = "text-text-muted";
  } else if (attentionCount > 0) {
    const compactIssues = summarizeIssues(statusItem.counts);
    statusLabel = compactIssues || translate("{count} need attention").replace("{count}", String(attentionCount));
    statusClass = "text-red-600 dark:text-red-400 font-medium";
  } else if (total === 0) {
    statusLabel = translate("No accounts tracked yet");
    statusClass = "text-text-muted";
  } else if (pendingCount > 0) {
    statusLabel = translate("Pending {count}").replace("{count}", String(pendingCount));
    statusClass = "text-amber-600 dark:text-amber-400 font-medium";
  }

  return (
    <div className={`rounded-[var(--radius-pill)] border p-3.5 flex flex-col gap-3 transition-colors min-w-0 ${panelTone}`}>
      <div className="flex items-start sm:items-center justify-between gap-4 min-w-0">
        <div className="flex items-start gap-3 flex-1 min-w-0">
          <div className="size-9 rounded-[10px] border border-border-subtle bg-surface flex items-center justify-center shrink-0 overflow-hidden mt-0.5 sm:mt-0">
            <ProviderIcon
              providerId={iconProvider}
              alt={title}
              size={22}
              fallbackText={fallbackText}
              fallbackColor="var(--color-primary)"
              className="size-[22px] object-contain"
            />
          </div>
          <div className="flex-1 min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <p className="font-medium text-sm sm:text-base text-text-main leading-snug">
                {title}
              </p>
              <Chip tone="amber">{translate("Campaign reward")}</Chip>
              <span
                className={`text-[10px] font-medium rounded-full px-1.5 py-0.5 border whitespace-nowrap ${
                  checked
                    ? "border-primary/30 bg-primary/10 text-primary"
                    : "border-border bg-bg-alt text-text-muted"
                }`}
              >
                {checked ? translate("Auto ON") : translate("Auto OFF")}
              </span>
            </div>
            <p className="text-xs sm:text-sm text-text-muted mt-1 leading-relaxed">
              {description}
            </p>
          </div>
        </div>
        <div aria-busy={toggling} className="shrink-0 inline-flex items-center gap-1.5 pt-1 sm:pt-0">
          {toggling && (
            <span className="material-symbols-outlined text-[14px] text-primary animate-spin">
              progress_activity
            </span>
          )}
          <Toggle
            checked={checked}
            disabled={disabledToggle}
            onChange={onToggle}
            aria-label={title}
          />
        </div>
      </div>

      {statusItem && (
        <div className="pt-2.5 border-t border-border-subtle flex flex-col gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="flex-1 min-w-[200px] flex flex-col gap-1.5">
              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] tabular-nums">
                <span className={`font-semibold ${attention ? "text-red-600 dark:text-red-400" : "text-text-main"}`}>
                  {`${doneCount} / ${total}`}
                </span>
                {statusLabel && (
                  <span className={statusClass}>{statusLabel}</span>
                )}
                {lastRunClock && (
                  <span className="text-text-muted">
                    {`${translate("Last run")} ${lastRunClock}`}
                  </span>
                )}
              </div>
              <SegmentedProgressBar
                done={doneCount}
                pending={pendingCount}
                attention={attentionCount}
                total={total}
                muted={!checked}
              />
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={() => onRun(statusItem.key)}
                disabled={Boolean(runningKey) || total === 0}
                title={translate("Run pending accounts for this provider")}
                className="inline-flex items-center gap-1 rounded-[8px] border border-border bg-surface px-2.5 py-1 text-[11px] font-medium text-text-muted hover:text-primary hover:border-primary/40 hover:bg-primary/5 transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed whitespace-nowrap"
              >
                <span className={`material-symbols-outlined text-[14px] ${runningThis ? "animate-spin" : ""}`}>
                  {runningThis ? "progress_activity" : "play_arrow"}
                </span>
                <span>{runningThis ? translate("Running...") : translate("Claim")}</span>
              </button>
              {canExpand && (
                <button
                  type="button"
                  aria-expanded={expanded}
                  onClick={onToggleExpand}
                  title={expanded ? translate("Collapse accounts") : translate("Expand accounts")}
                  className="inline-flex items-center gap-0.5 rounded-[8px] px-2 py-1 text-[11px] font-medium text-text-muted hover:text-text-main hover:bg-surface-2 transition-colors cursor-pointer whitespace-nowrap"
                >
                  <span>{expanded ? translate("Collapse") : translate("View details")}</span>
                  <span className="material-symbols-outlined text-[15px]">
                    {expanded ? "expand_less" : "expand_more"}
                  </span>
                </button>
              )}
            </div>
          </div>

          {expanded && canExpand && (
            <div className="mt-1 rounded-[10px] border border-border-subtle bg-surface px-3 py-1.5">
              {accounts.map((acc) => (
                <AccountRow key={`${statusItem.key}-${acc.id}`} acc={acc} itemKey={statusItem.key} />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// Beta toggles lifted out of Settings. They all act on provider *accounts*
// rather than on request routing (credential transfer, daily check-in and
// activity-credit probes), so they live on their own page instead of sharing
// the general Settings card stack. Auto-compaction moved to Token Saver.
//
// The page is grouped by kind of switch:
//   * unified check-in status & toggles — CheckinStatusCard merges today's
//     live status board with the 11 daily check-in / credit-claim toggles
//     (minimaxCheckin, traeCheckin, autoclawCheckin, lingxiCheckin,
//     quworkCheckin, lobsteraiCheckin, codeBuddyCheckin, codeBuddyIntlCheckin,
//     meooCheckin, qoderCheckin, xiaohuanxiongCheckin);
//   * standalone switches — everything that is not a daily check-in
//     (credential import/export, campaign compensation/rewards with inline
//     live status & details, request diagnostics, capsule appearance);
//   * security — dashboard exposure + local-only lockdown (issue #9).
export default function ExperimentalClient() {
  const [settings, setSettings] = useState({});
  const [settingsVersion, setSettingsVersion] = useState(0);
  const [checkinSnapshot, setCheckinSnapshot] = useState(null);
  const [runningStandaloneKey, setRunningStandaloneKey] = useState(null);
  const [togglingStandaloneKey, setTogglingStandaloneKey] = useState(null);
  const [standaloneError, setStandaloneError] = useState("");
  const [standaloneExpanded, setStandaloneExpanded] = useState({});
  // A locale tick, so this component re-renders when the language changes.
  // The runtime walker can re-translate a *literal* it already holds, but the
  // "{on} of {total} enabled" summary is computed here — without a re-render
  // it would keep the old language's numbers and wording.
  const [, setLocaleTick] = useState(0);

  // 胶囊风格开关（显示偏好，存浏览器本地，不走服务端 settings）。
  // 关闭即整站回到改造前的经典风格。
  const capsule = useCapsuleStore((s) => s.capsule);
  const setCapsule = useCapsuleStore((s) => s.setCapsule);

  useEffect(() => {
    fetch("/api/settings")
      .then((res) => res.json())
      .then((data) => setSettings(data || {}))
      .catch((err) => console.error("Failed to fetch settings:", err));
  }, []);

  useEffect(() => onLocaleChange(() => setLocaleTick((t) => t + 1)), []);

  const patch = async (body, label) => {
    const keys = Object.keys(body || {});
    const primaryKey = keys.length === 1 ? keys[0] : null;
    if (primaryKey && (primaryKey === "codeBuddyCompensation" || primaryKey === "zcodeCampaignClaim")) {
      if (togglingStandaloneKey) return;
      setTogglingStandaloneKey(primaryKey);
    }
    setStandaloneError("");
    try {
      const res = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        setSettings((prev) => ({ ...prev, ...data }));
        if (primaryKey && typeof body[primaryKey] === "boolean") {
          setCheckinSnapshot((prev) => {
            if (!prev || !Array.isArray(prev.items)) return prev;
            return {
              ...prev,
              items: prev.items.map((it) =>
                it.settingKey === primaryKey ? { ...it, enabled: body[primaryKey] } : it
              ),
            };
          });
        }
        setSettingsVersion((v) => v + 1);
      } else {
        setStandaloneError(data?.error || `HTTP ${res.status}`);
      }
    } catch (error) {
      console.log(label, error);
      setStandaloneError(error?.message || translate("Failed to update auto check-in setting"));
    } finally {
      if (primaryKey && (primaryKey === "codeBuddyCompensation" || primaryKey === "zcodeCampaignClaim")) {
        setTogglingStandaloneKey(null);
      }
    }
  };

  const runStandalone = useCallback(
    async (itemKey) => {
      if (!itemKey || runningStandaloneKey) return;
      setRunningStandaloneKey(itemKey);
      setStandaloneError("");
      try {
        const res = await fetch("/api/checkin/run", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ itemKey, force: false }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
        if (data?.snapshot) setCheckinSnapshot(data.snapshot);
      } catch (err) {
        setStandaloneError(err?.message || translate("Failed to run check-in"));
      } finally {
        setRunningStandaloneKey(null);
      }
    },
    [runningStandaloneKey]
  );

  const toggleStandaloneExpand = useCallback((key) => {
    setStandaloneExpanded((prev) => ({ ...prev, [key]: !prev[key] }));
  }, []);

  // "已开启 3 / 3 项" — count of enabled standalone switches.
  const countSummary = (on, total) =>
    translate("{on} of {total} enabled")
      .replace("{on}", String(on))
      .replace("{total}", String(total));

  const STANDALONE_KEYS = [
    "codeBuddyOAuthImport",
    "codeBuddyCompensation",
    "zcodeCampaignClaim",
    "debugCbRequestShape",
  ];

  const standaloneOn = STANDALONE_KEYS.filter((k) => settings[k] === true).length;

  const standaloneItems = Array.isArray(checkinSnapshot?.items)
    ? checkinSnapshot.items.filter((i) => i.slice === "standalone")
    : [];
  const standaloneBySetting = new Map(standaloneItems.map((i) => [i.settingKey, i]));
  const extraStandaloneItems = standaloneItems.filter(
    (i) => i.settingKey !== "codeBuddyCompensation" && i.settingKey !== "zcodeCampaignClaim"
  );

  return (
    <div className="mx-auto w-full max-w-6xl px-4 sm:px-0">
      <div className="flex flex-col gap-6">
        {/* Unified daily check-in status & auto toggles card (replaces the
            former duplicated 11-card ToggleCard stack). */}
        <CheckinStatusCard
          settingsVersion={settingsVersion}
          onSnapshotChange={setCheckinSnapshot}
          onSettingChange={(patchData) =>
            setSettings((prev) => ({ ...prev, ...patchData }))
          }
        />

        {/* Standalone switches — everything that is not a daily check-in. */}
        <Card>
          <GroupHeader
            icon="tune"
            tone="cyan"
            title={translate("Standalone switches")}
            subtitle={translate("Independent switches that are not tied to a daily check-in")}
            summary={countSummary(standaloneOn, STANDALONE_KEYS.length)}
          />
          {standaloneError && (
            <div className="mb-3 rounded-[var(--radius-pill)] border border-red-500/30 bg-red-500/5 px-3 py-2 text-xs text-red-600 dark:text-red-400">
              {standaloneError}
            </div>
          )}
          <div className="flex flex-col gap-4">
            {/* OAuth account import/export (provider detail pages, all OAuth providers) */}
            <div className="flex items-start sm:items-center justify-between gap-4">
              <div className="flex-1 min-w-0">
                <p className="font-medium text-sm sm:text-base flex items-center gap-2">
                  {translate("OAuth import / export")}
                  <Chip tone="cyan">{translate("Credentials")}</Chip>
                </p>
                <p className="text-xs sm:text-sm text-text-muted">
                  {translate("Show Import / Export buttons on OAuth provider pages (encrypted transfer, experimental)")}
                </p>
              </div>
              <Toggle
                checked={settings.codeBuddyOAuthImport === true}
                onChange={() =>
                  patch(
                    { codeBuddyOAuthImport: !(settings.codeBuddyOAuthImport === true) },
                    "Error toggling codebuddy OAuth import:"
                  )
                }
              />
            </div>

            {/* CodeBuddy CN auto compensation & gift claim — unified toggle + live status & details. */}
            <StandaloneCampaignPanel
              title={translate("CodeBuddy CN auto compensation claim")}
              description={translate("Automatically claim temporary campaign compensation and gifts for CodeBuddy CN accounts")}
              providerId="codebuddy-cn"
              checked={settings.codeBuddyCompensation === true}
              toggling={togglingStandaloneKey === "codeBuddyCompensation"}
              disabledToggle={Boolean(togglingStandaloneKey)}
              onToggle={() =>
                patch(
                  { codeBuddyCompensation: !(settings.codeBuddyCompensation === true) },
                  "Error toggling codebuddy auto compensation:"
                )
              }
              statusItem={standaloneBySetting.get("codeBuddyCompensation") || null}
              runningKey={runningStandaloneKey}
              onRun={runStandalone}
              expanded={standaloneExpanded["codebuddy-cn-compensation"] === true}
              onToggleExpand={() => toggleStandaloneExpand("codebuddy-cn-compensation")}
            />

            {/* ZCode CN campaign reward auto-claim — unified toggle + live status & details. */}
            <StandaloneCampaignPanel
              title={translate("ZCode CN auto campaign claim")}
              description={translate("Discover and direct-claim ZCode CN campaign packages without CAPTCHA (marks need_captcha when verification is required; finish manually in ZCode client or CreditDaddy). ZCode Free proxy lines are excluded.")}
              providerId="zcode-cn"
              checked={settings.zcodeCampaignClaim === true}
              toggling={togglingStandaloneKey === "zcodeCampaignClaim"}
              disabledToggle={Boolean(togglingStandaloneKey)}
              onToggle={() =>
                patch(
                  { zcodeCampaignClaim: !(settings.zcodeCampaignClaim === true) },
                  "Error toggling ZCode CN campaign claim:"
                )
              }
              statusItem={standaloneBySetting.get("zcodeCampaignClaim") || null}
              runningKey={runningStandaloneKey}
              onRun={runStandalone}
              expanded={standaloneExpanded["zcode-cn-campaign"] === true}
              onToggleExpand={() => toggleStandaloneExpand("zcode-cn-campaign")}
            />

            {/* Forward compatibility: render any future standalone campaign item automatically. */}
            {extraStandaloneItems.map((item) => (
              <StandaloneCampaignPanel
                key={item.key}
                title={translate(item.label)}
                description=""
                providerId={item.providers?.[0] || item.key}
                checked={item.settingKey ? settings[item.settingKey] === true : item.enabled}
                toggling={Boolean(item.settingKey && togglingStandaloneKey === item.settingKey)}
                disabledToggle={Boolean(togglingStandaloneKey)}
                onToggle={() =>
                  item.settingKey &&
                  patch(
                    { [item.settingKey]: !(settings[item.settingKey] === true) },
                    `Error toggling ${item.key}:`
                  )
                }
                statusItem={item}
                runningKey={runningStandaloneKey}
                onRun={runStandalone}
                expanded={standaloneExpanded[item.key] === true}
                onToggleExpand={() => toggleStandaloneExpand(item.key)}
              />
            ))}

            {/* CodeBuddy 11128 diagnostic — redacted request-shape log, hot-switchable */}
            <div className="flex items-start sm:items-center justify-between gap-4">
              <div className="flex-1 min-w-0">
                <p className="font-medium text-sm sm:text-base flex items-center gap-2">
                  {translate("CodeBuddy 11128 request-shape log")}
                  <Chip tone="rose">{translate("Diagnostics")}</Chip>
                </p>
                <p className="text-xs sm:text-sm text-text-muted">
                  {translate("When a CodeBuddy 11128 (unapproved channel) hits, log one redacted shape line — counts, field names and a structural hash; never message text, tool schemas, headers or credentials. Hot-switchable, no restart needed.")}
                </p>
                {settings.debugCbRequestShapeEnv === true && settings.debugCbRequestShape !== true && (
                  <p className="text-xs text-amber-600 dark:text-amber-400 mt-1">
                    {translate("Currently ON via environment variable DEBUG_CB_REQUEST_SHAPE — turning the toggle off here won't disable it until the env var is removed.")}
                  </p>
                )}
              </div>
              <Toggle
                checked={settings.debugCbRequestShape === true}
                onChange={() =>
                  patch(
                    { debugCbRequestShape: !(settings.debugCbRequestShape === true) },
                    "Error toggling CodeBuddy 11128 request-shape log:"
                  )
                }
              />
            </div>

            <p className="text-xs text-primary/80 pt-1 flex items-center gap-1.5">
              <span className="material-symbols-outlined text-[14px]">tune</span>
              {translate("Quota card display preferences have moved to the Quota Tracker toolbar.")}
            </p>

            {/* 胶囊风格回退 —— 纯显示偏好，存浏览器本地（不是服务端设置）。
                放在这一组是因为它同样是"与每日签到无关的独立开关"。 */}
            <div className="flex items-start sm:items-center justify-between gap-4">
              <div className="flex-1 min-w-0">
                <p className="font-medium text-sm sm:text-base flex items-center gap-2">
                  {translate("Capsule-style dashboard")}
                  <Chip tone="cyan">{translate("Appearance")}</Chip>
                </p>
                <p className="text-xs sm:text-sm text-text-muted">
                  {translate("Use the floating capsule layout — rounded floating sidebar, pill-shaped navigation, soft canvas. Turn this off to go back to the classic layout.")}
                </p>
              </div>
              <Toggle
                checked={capsule}
                onChange={() => setCapsule(!capsule)}
              />
            </div>
          </div>
        </Card>

        {/* Security — dashboard exposure + local-only lockdown (issue #9) */}
        <SecurityCard settings={settings} patch={patch} />
      </div>
    </div>
  );
}
