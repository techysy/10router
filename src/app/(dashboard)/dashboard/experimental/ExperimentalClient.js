"use client";

import { useState, useEffect } from "react";
import { Card, Toggle } from "@/shared/components";
import { onLocaleChange, translate } from "@/i18n/runtime";
import useCapsuleStore from "@/store/capsuleStore";
import SecurityCard from "./SecurityCard";

// One automation = one card. Keeps the Experimental page's check-in/claim
// section scannable as the number of provider lines grows (the grid reflows
// 1 → 2 → 3 columns as the page widens).
//
// The card is a rounded tile in the same family as the rest of the app: the
// radius / border / shadow come from the shared capsule tokens, so this page
// reads as part of the same surface language as the CLI tool cards.
function ToggleCard({ title, desc, checked, onToggle }) {
  return (
    <div
      className={`flex flex-col gap-2 rounded-[var(--radius-card)] border p-4 transition-colors ${
        checked
          ? "border-primary/40 bg-primary/5"
          : "border-border-subtle bg-surface"
      }`}
    >
      <div className="flex items-start justify-between gap-2">
        <p className="font-medium text-sm leading-snug min-w-0">{title}</p>
        <Toggle checked={checked} onChange={onToggle} />
      </div>
      <p className="text-xs leading-relaxed text-text-muted">{desc}</p>
    </div>
  );
}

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

// A sub-group label inside a card. Ten check-in automations in one
// undifferentiated grid is a list, not a taxonomy — this names what each
// slice actually does.
function SubGroup({ title, hint, children }) {
  return (
    <div>
      <div className="flex items-baseline gap-2 mb-2">
        <h4 className="text-xs font-semibold uppercase tracking-wide text-text-muted">
          {title}
        </h4>
        {hint && <span className="text-[11px] text-text-muted/80">{hint}</span>}
      </div>
      {children}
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
//   * daily check-in / credit claim — one card per provider automation, split
//     into "the account signs in" vs "the provider simply grants it";
//   * standalone switches — everything that is not a daily check-in
//     (credential import/export, campaign compensation, request diagnostics);
//   * security — dashboard exposure + local-only lockdown (issue #9).
export default function ExperimentalClient() {
  const [settings, setSettings] = useState({});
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
      }
    } catch (error) {
      console.log(label, error);
    }
  };

  // "已开启 3 / 10 项" — the count is what a reader wants from a list of ten
  // toggles, and it is the one number that changes by itself.
  const countSummary = (on, total) =>
    translate("{on} of {total} enabled")
      .replace("{on}", String(on))
      .replace("{total}", String(total));

  // The settings key of every card, per slice. The counts are derived from
  // these lists, so adding a card cannot leave a stale total behind — the
  // number a reader sees has to match the cards they can see.
  const SIGN_IN_KEYS = [
    "minimaxCheckin",
    "traeCheckin",
    "autoclawCheckin",
    "lingxiCheckin",
    "quworkCheckin",
    "lobsteraiCheckin",
    "codeBuddyCheckin",
    "codeBuddyIntlCheckin",
  ];
  const GRANTED_KEYS = [
    "meooCheckin",
    "qoderCheckin",
    "xiaohuanxiongCheckin",
  ];
  const STANDALONE_KEYS = [
    "codeBuddyOAuthImport",
    "codeBuddyCompensation",
    "debugCbRequestShape",
  ];

  const signInOn = SIGN_IN_KEYS.filter((k) => settings[k] === true).length;
  const grantedOn = GRANTED_KEYS.filter((k) => settings[k] === true).length;
  const standaloneOn = STANDALONE_KEYS.filter((k) => settings[k] === true).length;

  return (
    <div className="mx-auto w-full max-w-6xl px-4 sm:px-0">
      <div className="flex flex-col gap-6">
        {/* Daily check-in / credit claim — one card per provider automation.
            The grid reflows as more claim/check-in lines land (Meoo joined
            2026-11-14), instead of a long toggle stack. The column count is a
            *container* query, not a viewport one: the dashboard sidebar eats
            ~300px, so a viewport breakpoint would show three cramped columns
            while the cards themselves are still narrow. */}
        <Card>
          <GroupHeader
            icon="science"
            tone="amber"
            title={translate("Daily check-in / credit claim")}
            subtitle={translate(
              "Daily check-in / credit-claim automations, one card per provider line"
            )}
            summary={countSummary(signInOn + grantedOn, SIGN_IN_KEYS.length + GRANTED_KEYS.length)}
          />

          <div className="@container flex flex-col gap-5">
            {/* Slice 1 — the account itself signs in. */}
            <SubGroup
              title={translate("Daily sign-in")}
              hint={translate("the account checks in; the scheduler posts the sign-in endpoint")}
            >
              <div className="grid grid-cols-1 @min-[640px]:grid-cols-2 @min-[1020px]:grid-cols-3 gap-3">
                {/* MiniMax Code auto daily check-in — subscriptions only (issue #75).
                    minimax-free is the no-auth CreditDaddy gateway line; its check-in
                    lives inside CreditDaddy, so it is deliberately out of scope. */}
                <ToggleCard
                  title={translate("MiniMax Code auto daily check-in")}
                  desc={translate("Automatically check in daily for MiniMax Code subscription accounts to earn free-pack credits (MiniMax Code Free is not covered — its check-in runs inside CreditDaddy)")}
                  checked={settings.minimaxCheckin === true}
                  onToggle={() =>
                    patch(
                      { minimaxCheckin: !(settings.minimaxCheckin === true) },
                      "Error toggling MiniMax auto check-in:"
                    )
                  }
                />

                {/* Trae CN auto daily check-in — ug/checkin_credits (ported from
                    CreditDaddy traeClient). Only site=cn connections participate;
                    the intl trae line has no check-in product on the upstream. */}
                <ToggleCard
                  title={translate("Trae auto daily check-in")}
                  desc={translate("Automatically check in Trae CN connections daily to claim the free daily credits — international trae.ai connections are not covered (the upstream registers this endpoint on the CN site only)")}
                  checked={settings.traeCheckin === true}
                  onToggle={() =>
                    patch(
                      { traeCheckin: !(settings.traeCheckin === true) },
                      "Error toggling Trae auto check-in:"
                    )
                  }
                />

                {/* AutoClaw（智谱澳龙）auto daily sign-in — task-center daily_signin
                    (idempotent), on each connection's own region (intl / CN). */}
                <ToggleCard
                  title={translate("AutoClaw auto daily sign-in")}
                  desc={translate("Automatically claim the daily sign-in points for AutoClaw and AutoClaw CN connections — idempotent, retried every ~2 hours until today's claim is confirmed")}
                  checked={settings.autoclawCheckin === true}
                  onToggle={() =>
                    patch(
                      { autoclawCheckin: !(settings.autoclawCheckin === true) },
                      "Error toggling AutoClaw auto check-in:"
                    )
                  }
                />

                {/* Lingxi auto daily check-in — daily_check_in claim (ported from
                    CreditDaddy lingxiClient). The tasks-state gate never blind-fires
                    the claim; checked-in/already accounts are memoized for the day. */}
                <ToggleCard
                  title={translate("Lingxi auto daily check-in")}
                  desc={translate("Automatically claim the daily check-in credits for Lingxi connections (100 a day, 200 on the seventh) — retries all day until today's claim is confirmed")}
                  checked={settings.lingxiCheckin === true}
                  onToggle={() =>
                    patch(
                      { lingxiCheckin: !(settings.lingxiCheckin === true) },
                      "Error toggling Lingxi auto check-in:"
                    )
                  }
                />

                {/* QuWork daily reward auto-claim — status-gated (claim only when
                    daily-reward/status says can_claim). */}
                <ToggleCard
                  title={translate("QuWork auto daily reward")}
                  desc={translate("Automatically claim the QuWork daily sign-in points for every QuWork connection with an account token (checks status first, never blind-claims)")}
                  checked={settings.quworkCheckin === true}
                  onToggle={() =>
                    patch(
                      { quworkCheckin: !(settings.quworkCheckin === true) },
                      "Error toggling QuWork auto daily reward:"
                    )
                  }
                />

                {/* LobsterAI（有道龙虾）每日积分礼 — client-activity check-in, gated on
                    context.state.claimedToday (never blind-fires check_in). */}
                <ToggleCard
                  title={translate("LobsterAI auto daily check-in")}
                  desc={translate("Automatically claim the LobsterAI daily credit gift (100 credits) for every LobsterAI connection — checks today's state first, retried every ~2 hours until confirmed")}
                  checked={settings.lobsteraiCheckin === true}
                  onToggle={() =>
                    patch(
                      { lobsteraiCheckin: !(settings.lobsteraiCheckin === true) },
                      "Error toggling LobsterAI auto check-in:"
                    )
                  }
                />

                {/* CodeBuddy CN auto daily check-in (shares the UI slot with import/export) */}
                <ToggleCard
                  title={translate("CodeBuddy CN auto daily check-in")}
                  desc={translate("Automatically check in accounts daily (retries all day until confirmed)")}
                  checked={settings.codeBuddyCheckin === true}
                  onToggle={() =>
                    patch(
                      { codeBuddyCheckin: !(settings.codeBuddyCheckin === true) },
                      "Error toggling codebuddy auto check-in:"
                    )
                  }
                />

                {/* The Import / Export note rides *inside* the grid: at three
                    columns it fills the gap next to the last card instead of
                    leaving a lone card on an otherwise empty row. It belongs
                    to the CodeBuddy check-in right before it. */}
                <p className="col-span-1 @min-[640px]:col-span-2 flex items-center text-xs text-text-muted italic rounded-xl border border-dashed border-border/60 bg-bg-alt/30 p-3">
                  {translate("Import / Export moved behind the check-in button — turn off auto check-in to show them again")}
                </p>

                {/* CodeBuddy International (codebuddy.ai) auto daily check-in —
                    the same billing-meter campaign as CN, but on the .ai side
                    with its own toggle and its own daily-done memo. */}
                <ToggleCard
                  title={translate("CodeBuddy Intl auto daily check-in")}
                  desc={translate("Automatically check in CodeBuddy international accounts daily (retries all day until confirmed)")}
                  checked={settings.codeBuddyIntlCheckin === true}
                  onToggle={() =>
                    patch(
                      { codeBuddyIntlCheckin: !(settings.codeBuddyIntlCheckin === true) },
                      "Error toggling codebuddy intl auto check-in:"
                    )
                  }
                />
              </div>
            </SubGroup>

            {/* Slice 2 — nothing to press: the provider grants the points on
                login or hands them out through a daily activity claim the
                scheduler can pull directly. */}
            <SubGroup
              title={translate("Granted daily, nothing to press")}
              hint={translate("the provider grants the points on login or through a daily activity claim")}
            >
              <div className="grid grid-cols-1 @min-[640px]:grid-cols-2 @min-[1020px]:grid-cols-3 gap-3">
                {/* Meoo auto daily credit claim — the daily-login gift has no claim
                    endpoint; the scheduler fires the same login-equivalent action the
                    manual route uses and verifies the ledger delta. Replaces the
                    manual button on the quota card (2026-11-14 user feedback). */}
                <ToggleCard
                  title={translate("Meoo auto daily credit claim")}
                  desc={translate("Automatically trigger the daily login for Meoo connections and verify the 2000-point gift lands — replaces the manual button on the quota card")}
                  checked={settings.meooCheckin === true}
                  onToggle={() =>
                    patch(
                      { meooCheckin: !(settings.meooCheckin === true) },
                      "Error toggling Meoo auto check-in:"
                    )
                  }
                />

                {/* Qoder auto daily credit claim */}
                <ToggleCard
                  title={translate("Qoder auto daily credit claim")}
                  desc={translate("Automatically claim daily campaign credits for Qoder and Qoder CN accounts")}
                  checked={settings.qoderCheckin === true}
                  onToggle={() =>
                    patch(
                      { qoderCheckin: !(settings.qoderCheckin === true) },
                      "Error toggling Qoder auto check-in:"
                    )
                  }
                />

                {/* 商汤小浣熊每日积分签到 — 服务端只走无验证码直领；需滑块验证的账号在连接卡手动领取。 */}
                <ToggleCard
                  title={translate("Xiaohuanxiong auto daily points")}
                  desc={translate("Auto-claim the SenseTime Raccoon daily points (no-CAPTCHA direct path only; accounts needing the slider CAPTCHA are marked for manual claim on the connection card)")}
                  checked={settings.xiaohuanxiongCheckin === true}
                  onToggle={() =>
                    patch(
                      { xiaohuanxiongCheckin: !(settings.xiaohuanxiongCheckin === true) },
                      "Error toggling Xiaohuanxiong auto daily points:"
                    )
                  }
                />
              </div>
            </SubGroup>
          </div>
        </Card>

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
