"use client";

import { useState, useEffect } from "react";
import { Card, Toggle } from "@/shared/components";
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
      className={`text-[10px] uppercase tracking-wide rounded-full px-2 py-0.5 border ${tones[tone]}`}
    >
      {children}
    </span>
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
//     (credential import/export, campaign compensation, request diagnostics,
//     capsule appearance);
//   * security — dashboard exposure + local-only lockdown (issue #9).
export default function ExperimentalClient() {
  const [settings, setSettings] = useState({});
  const [settingsVersion, setSettingsVersion] = useState(0);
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
    try {
      const res = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (res.ok) {
        setSettings((prev) => ({ ...prev, ...data }));
        setSettingsVersion((v) => v + 1);
      }
    } catch (error) {
      console.log(label, error);
    }
  };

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

  return (
    <div className="mx-auto w-full max-w-6xl px-4 sm:px-0">
      <div className="flex flex-col gap-6">
        {/* Unified daily check-in status & auto toggles card (replaces the
            former duplicated 11-card ToggleCard stack). */}
        <CheckinStatusCard
          settingsVersion={settingsVersion}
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

            {/* CodeBuddy CN auto compensation & gift claim — a campaign reward,
                not a daily sign-in, so it belongs with the standalone switches. */}
            <div className="flex items-start sm:items-center justify-between gap-4">
              <div className="flex-1 min-w-0">
                <p className="font-medium text-sm sm:text-base flex items-center gap-2">
                  {translate("CodeBuddy CN auto compensation claim")}
                  <Chip tone="amber">{translate("Campaign reward")}</Chip>
                </p>
                <p className="text-xs sm:text-sm text-text-muted">
                  {translate("Automatically claim temporary campaign compensation and gifts for CodeBuddy CN accounts")}
                </p>
              </div>
              <Toggle
                checked={settings.codeBuddyCompensation === true}
                onChange={() =>
                  patch(
                    { codeBuddyCompensation: !(settings.codeBuddyCompensation === true) },
                    "Error toggling codebuddy auto compensation:"
                  )
                }
              />
            </div>

            {/* ZCode CN campaign reward auto-claim — standalone switch, no-CAPTCHA
                direct path only; accounts requiring CAPTCHA are marked need_captcha. */}
            <div className="flex items-start sm:items-center justify-between gap-4">
              <div className="flex-1 min-w-0">
                <p className="font-medium text-sm sm:text-base flex items-center gap-2">
                  {translate("ZCode CN auto campaign claim")}
                  <Chip tone="amber">{translate("Campaign reward")}</Chip>
                </p>
                <p className="text-xs sm:text-sm text-text-muted">
                  {translate("Discover and direct-claim ZCode CN campaign packages without CAPTCHA (marks need_captcha when verification is required; finish manually in ZCode client or CreditDaddy). ZCode Free proxy lines are excluded.")}
                </p>
              </div>
              <Toggle
                checked={settings.zcodeCampaignClaim === true}
                onChange={() =>
                  patch(
                    { zcodeCampaignClaim: !(settings.zcodeCampaignClaim === true) },
                    "Error toggling ZCode CN campaign claim:"
                  )
                }
              />
            </div>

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
