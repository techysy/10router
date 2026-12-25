"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import { Card, Toggle } from "@/shared/components";
import ProviderIcon from "@/shared/components/ProviderIcon";
import { onLocaleChange, translate } from "@/i18n/runtime";
import useCapsuleStore from "@/store/capsuleStore";
import CheckinStatusCard from "./CheckinStatusCard";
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

function summarizeStandaloneRunResult(itemKey, data) {
  const errMsg = data?.errors?.[itemKey];
  if (errMsg) {
    return {
      tone: "error",
      text: translate("Claim failed: {reason}").replace("{reason}", String(errMsg)),
    };
  }
  const items = Array.isArray(data?.snapshot?.items) ? data.snapshot.items : [];
  const item = items.find((i) => i.key === itemKey);
  if (!item) {
    return { tone: "green", text: translate("Claim completed") };
  }
  const counts = item.counts || {};
  if ((counts.total || 0) === 0) {
    return { tone: "muted", text: translate("No eligible accounts") };
  }
  if ((counts.needCaptcha || 0) > 0) {
    return {
      tone: "amber",
      text: translate("Verification required ({count})").replace("{count}", String(counts.needCaptcha)),
    };
  }
  if ((counts.failed || 0) > 0) {
    return {
      tone: "error",
      text: translate("Failed {count}").replace("{count}", String(counts.failed)),
    };
  }
  if ((counts.checkedIn || 0) > 0) {
    return {
      tone: "green",
      text: translate("Claimed: {count}").replace("{count}", String(counts.checkedIn)),
    };
  }
  if ((counts.already || 0) > 0) {
    return { tone: "green", text: translate("Already claimed today") };
  }
  if ((counts.noActivity || 0) > 0) {
    return { tone: "muted", text: translate("No active campaigns") };
  }
  return { tone: "green", text: translate("Claim completed") };
}

// Minimalist standalone campaign switch panel: keeps only the icon, title,
// badge, one-line description, single manual claim button (with a transient
// result toast after clicking), and the native Toggle switch.
function StandaloneCampaignPanel({
  title,
  description,
  providerId,
  itemKey,
  checked,
  toggling,
  disabledToggle,
  onToggle,
  statusItem,
  runningKey,
  onRun,
  notice,
  onDismissNotice,
}) {
  const effectiveKey = itemKey || statusItem?.key || "";
  const runningThis = Boolean(effectiveKey && runningKey === effectiveKey);
  const iconProvider = resolveStandaloneIcon(statusItem, providerId);
  const fallbackText = String(title || "?").trim().slice(0, 2).toUpperCase();

  const noticeTones = {
    green: "border-green-500/25 bg-green-500/10 text-green-600 dark:text-green-400",
    amber: "border-amber-500/25 bg-amber-500/10 text-amber-600 dark:text-amber-400",
    error: "border-red-500/30 bg-red-500/10 text-red-600 dark:text-red-400",
    muted: "border-border-subtle bg-surface-2 text-text-muted",
  };
  const noticeIcons = {
    green: "check_circle",
    amber: "verified_user",
    error: "error",
    muted: "info",
  };

  return (
    <div className="rounded-[var(--radius-pill)] border border-border-subtle bg-bg p-3.5 flex flex-col gap-2.5 min-w-0">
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
            </div>
            {description && (
              <p className="text-xs sm:text-sm text-text-muted mt-1 leading-relaxed">
                {description}
              </p>
            )}
          </div>
        </div>

        <div className="shrink-0 flex items-center gap-2.5 pt-0.5 sm:pt-0">
          <button
            type="button"
            onClick={() => effectiveKey && onRun(effectiveKey)}
            disabled={Boolean(runningKey) || !effectiveKey}
            title={translate("Run campaign claim manually")}
            className="inline-flex items-center gap-1 rounded-[8px] border border-border bg-surface px-2.5 py-1 text-xs font-medium text-text-muted hover:text-primary hover:border-primary/40 hover:bg-primary/5 transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed whitespace-nowrap"
          >
            <span className={`material-symbols-outlined text-[14px] ${runningThis ? "animate-spin" : ""}`}>
              {runningThis ? "progress_activity" : "play_arrow"}
            </span>
            <span>{runningThis ? translate("Running...") : translate("Claim")}</span>
          </button>

          <div aria-busy={toggling} className="inline-flex items-center gap-1.5">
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
      </div>

      {notice && (
        <div
          role="status"
          className={`flex items-center justify-between gap-2 rounded-[10px] border px-2.5 py-1.5 text-xs ${noticeTones[notice.tone] || noticeTones.muted}`}
        >
          <div className="flex items-center gap-1.5 min-w-0">
            <span className="material-symbols-outlined text-[15px] shrink-0">
              {noticeIcons[notice.tone] || noticeIcons.muted}
            </span>
            <span className="min-w-0 break-words">{notice.text}</span>
          </div>
          {onDismissNotice && (
            <button
              type="button"
              onClick={onDismissNotice}
              aria-label={translate("Dismiss")}
              className="shrink-0 opacity-70 hover:opacity-100 transition-opacity cursor-pointer"
            >
              <span className="material-symbols-outlined text-[14px]">close</span>
            </button>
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
  const [standaloneNotice, setStandaloneNotice] = useState({});
  const noticeTimersRef = useRef({});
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

  useEffect(() => {
    const timers = noticeTimersRef.current;
    return () => {
      for (const id of Object.values(timers)) clearTimeout(id);
    };
  }, []);

  const showStandaloneNotice = useCallback((key, notice) => {
    if (!key) return;
    if (noticeTimersRef.current[key]) {
      clearTimeout(noticeTimersRef.current[key]);
    }
    setStandaloneNotice((prev) => ({ ...prev, [key]: notice }));
    noticeTimersRef.current[key] = setTimeout(() => {
      setStandaloneNotice((prev) => {
        if (!prev[key]) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      });
      delete noticeTimersRef.current[key];
    }, 6000);
  }, []);

  const dismissStandaloneNotice = useCallback((key) => {
    if (!key) return;
    if (noticeTimersRef.current[key]) {
      clearTimeout(noticeTimersRef.current[key]);
      delete noticeTimersRef.current[key];
    }
    setStandaloneNotice((prev) => {
      if (!prev[key]) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }, []);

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
      dismissStandaloneNotice(itemKey);
      try {
        const res = await fetch("/api/checkin/run", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ itemKey, force: false }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
        if (data?.snapshot) setCheckinSnapshot(data.snapshot);
        showStandaloneNotice(itemKey, summarizeStandaloneRunResult(itemKey, data));
      } catch (err) {
        const msg = err?.message || translate("Failed to run check-in");
        showStandaloneNotice(itemKey, {
          tone: "error",
          text: translate("Claim failed: {reason}").replace("{reason}", msg),
        });
      } finally {
        setRunningStandaloneKey(null);
      }
    },
    [runningStandaloneKey, dismissStandaloneNotice, showStandaloneNotice]
  );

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

            {/* CodeBuddy CN auto compensation & gift claim — minimalist toggle + manual claim. */}
            <StandaloneCampaignPanel
              title={translate("CodeBuddy CN auto compensation claim")}
              description={translate("Automatically claim temporary campaign compensation and gifts for CodeBuddy CN accounts")}
              providerId="codebuddy-cn"
              itemKey="codebuddy-cn-compensation"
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
              notice={standaloneNotice["codebuddy-cn-compensation"] || null}
              onDismissNotice={() => dismissStandaloneNotice("codebuddy-cn-compensation")}
            />

            {/* ZCode campaign reward auto-claim — minimalist toggle + manual claim (CN + intl glm with JWT). */}
            <StandaloneCampaignPanel
              title={translate("ZCode auto campaign claim")}
              description={translate("Discover and direct-claim ZCode campaign packages without CAPTCHA (covers CN and international accounts with a ZCode JWT; marks need_captcha when verification is required — finish manually in ZCode client or CreditDaddy). ZCode Free proxy lines are excluded.")}
              providerId="zcode-cn"
              itemKey="zcode-cn-campaign"
              checked={settings.zcodeCampaignClaim === true}
              toggling={togglingStandaloneKey === "zcodeCampaignClaim"}
              disabledToggle={Boolean(togglingStandaloneKey)}
              onToggle={() =>
                patch(
                  { zcodeCampaignClaim: !(settings.zcodeCampaignClaim === true) },
                  "Error toggling ZCode campaign claim:"
                )
              }
              statusItem={standaloneBySetting.get("zcodeCampaignClaim") || null}
              runningKey={runningStandaloneKey}
              onRun={runStandalone}
              notice={standaloneNotice["zcode-cn-campaign"] || null}
              onDismissNotice={() => dismissStandaloneNotice("zcode-cn-campaign")}
            />

            {/* Forward compatibility: render any future standalone campaign item automatically. */}
            {extraStandaloneItems.map((item) => (
              <StandaloneCampaignPanel
                key={item.key}
                title={translate(item.label)}
                description=""
                providerId={item.providers?.[0] || item.key}
                itemKey={item.key}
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
                notice={standaloneNotice[item.key] || null}
                onDismissNotice={() => dismissStandaloneNotice(item.key)}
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
