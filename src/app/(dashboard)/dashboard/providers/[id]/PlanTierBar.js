"use client";

import PropTypes from "prop-types";
import { useMemo, useState } from "react";
import { translate } from "@/i18n/runtime";
import { cn } from "@/shared/utils/cn";
import {
  PLAN_TIER_BADGES,
  computePlanTierFreeToggle,
  computePlanTierToggle,
  detectMatchedPlanTier,
  getIncludedPlanTiers,
  getPlanTierFreeStats,
  getPlanTierStats,
  getPlanTiersFrom,
  isPlanTierFreeMatched,
  isPlanTierIncluded,
} from "@/shared/utils/planTier";

const FOCUS_CLASSES =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/35 focus-visible:ring-offset-1 focus-visible:ring-offset-surface";

function formatTierLabelList(tiers) {
  return tiers.map((tier) => PLAN_TIER_BADGES[tier]?.label || tier).join(" · ");
}

function formatTierTemplate(templateKey, tierLabel) {
  return translate(templateKey).replace("{tier}", tierLabel);
}

function formatModeTemplate(templateKey, modeLabel) {
  return translate(templateKey).replace("{mode}", modeLabel);
}

/**
 * Cumulative subscription plan-tier bulk enable/disable bar.
 *
 * Higher plans strictly include lower plans (`go < goat < pro < max`).
 * When tagged rows also include free/promo-free deals (`rateMultiplier: 0`
 * or active `promoFreeUntil`), surfaces an orthogonal `Free` filter pill
 * alongside the tier ladder. Renders nothing when no model declares `planTier`.
 */
export default function PlanTierBar({ models, disabledModelIds, onApplyToggle, busy = false }) {
  const [userSelectedKey, setUserSelectedKey] = useState(null);

  const stats = useMemo(
    () => getPlanTierStats(models, disabledModelIds),
    [models, disabledModelIds],
  );
  const freeStats = useMemo(
    () => getPlanTierFreeStats(models, disabledModelIds),
    [models, disabledModelIds],
  );
  const matchedTier = useMemo(
    () => detectMatchedPlanTier(models, disabledModelIds),
    [models, disabledModelIds],
  );
  const freeMatched = useMemo(
    () => isPlanTierFreeMatched(models, disabledModelIds),
    [models, disabledModelIds],
  );

  if (stats.length === 0) return null;

  const availableTierSet = new Set(stats.map((entry) => entry.tier));
  const isFreeAvailable = Boolean(freeStats);
  const selectedKey =
    (userSelectedKey === "free" && isFreeAvailable) || (userSelectedKey && availableTierSet.has(userSelectedKey))
      ? userSelectedKey
      : freeMatched
        ? "free"
        : matchedTier || stats[0].tier;
  const isFreeSelected = selectedKey === "free" && isFreeAvailable;

  const selectedTier = isFreeSelected ? stats[0].tier : selectedKey;
  const freeLabel = freeStats ? translate(freeStats.labelKey) : "";
  const selectedLabel = isFreeSelected ? freeLabel : PLAN_TIER_BADGES[selectedTier]?.label || selectedTier;

  const includedTiers = getIncludedPlanTiers(selectedTier).filter((tier) => availableTierSet.has(tier));
  const upperTiers = getPlanTiersFrom(selectedTier).filter((tier) => availableTierSet.has(tier));
  const includedLabelText = formatTierLabelList(includedTiers);
  const upperLabelText = formatTierLabelList(upperTiers);

  const includedTotals = stats.reduce(
    (acc, entry) => {
      if (isPlanTierIncluded(entry.tier, selectedTier)) {
        acc.total += entry.total;
        acc.enabled += entry.enabled;
      }
      return acc;
    },
    { total: 0, enabled: 0 },
  );

  const enableDelta = isFreeSelected
    ? computePlanTierFreeToggle(models, disabledModelIds, "enable")
    : computePlanTierToggle(models, disabledModelIds, selectedTier, "enable_up_to");
  const onlyDelta = isFreeSelected
    ? computePlanTierFreeToggle(models, disabledModelIds, "only")
    : computePlanTierToggle(models, disabledModelIds, selectedTier, "only_up_to");
  const disableDelta = isFreeSelected
    ? computePlanTierFreeToggle(models, disabledModelIds, "disable")
    : computePlanTierToggle(models, disabledModelIds, selectedTier, "disable_from");

  const enableCount = enableDelta.enableIds.length;
  const onlyEnableCount = onlyDelta.enableIds.length;
  const onlyDisableCount = onlyDelta.disableIds.length;
  const onlyHasChanges = onlyEnableCount > 0 || onlyDisableCount > 0;
  const disableCount = disableDelta.disableIds.length;

  const isExactMatch = isFreeSelected ? freeMatched : matchedTier === selectedTier;
  const enableLabelText = isFreeSelected
    ? formatModeTemplate("Enable {mode}", freeLabel)
    : formatTierTemplate("Enable {tier} & below", selectedLabel);
  const onlyLabelText = isFreeSelected
    ? formatModeTemplate("Only {mode}", freeLabel)
    : formatTierTemplate("Only {tier} & below", selectedLabel);
  const disableLabelText = isFreeSelected
    ? formatModeTemplate("Disable {mode}", freeLabel)
    : formatTierTemplate("Disable {tier} & above", selectedLabel);

  const enableTitle = isFreeSelected
    ? `${enableLabelText}${enableCount > 0 ? ` (+${enableCount})` : ""}`
    : `${enableLabelText}: ${includedLabelText}${enableCount > 0 ? ` (+${enableCount})` : ""}`;
  const onlySummary = [
    onlyEnableCount > 0 ? `+${onlyEnableCount}` : "",
    onlyDisableCount > 0 ? `-${onlyDisableCount}` : "",
  ].filter(Boolean).join(" / ");
  const onlyTitle = isFreeSelected
    ? `${onlyLabelText}${onlySummary ? ` (${onlySummary})` : ""}`
    : `${onlyLabelText}: ${includedLabelText}${onlySummary ? ` (${onlySummary})` : ""}`;
  const disableTitle = isFreeSelected
    ? `${disableLabelText}${disableCount > 0 ? ` (-${disableCount})` : ""}`
    : `${disableLabelText}: ${upperLabelText}${disableCount > 0 ? ` (-${disableCount})` : ""}`;

  return (
    <div className="w-full rounded-[var(--radius-pill)] border border-border bg-bg-alt/60 px-3 py-2.5 text-xs">
      <div className="flex flex-col gap-2 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="mr-1 inline-flex shrink-0 items-center gap-1 font-medium text-text-muted">
            <span className="material-symbols-outlined text-sm text-primary" aria-hidden="true">layers</span>
            {translate("Plan tier")}
          </span>
          {freeStats && (
            <>
              <button
                type="button"
                aria-pressed={isFreeSelected}
                disabled={busy}
                title={`${freeLabel} (${freeStats.enabled}/${freeStats.total})`}
                onClick={() => setUserSelectedKey("free")}
                className={cn(
                  "inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50",
                  FOCUS_CLASSES,
                  isFreeSelected
                    ? cn(freeStats.toneClass, "ring-1 ring-primary/30")
                    : "border-border bg-surface text-text-muted hover:border-primary/40 hover:text-text-main",
                )}
              >
                {freeMatched && (
                  <span
                    className="size-1.5 shrink-0 rounded-full bg-success"
                    aria-hidden="true"
                  />
                )}
                <span className="material-symbols-outlined text-[13px]" aria-hidden="true">{freeStats.icon}</span>
                <span>{freeLabel}</span>
                <span className="font-mono text-[10px] opacity-80">
                  {freeStats.enabled}/{freeStats.total}
                </span>
              </button>
              <span className="mx-0.5 h-3.5 w-px bg-border" aria-hidden="true" />
            </>
          )}
          {stats.map((entry) => {
            const isSelected = !isFreeSelected && entry.tier === selectedTier;
            const isIncluded = !isFreeSelected && isPlanTierIncluded(entry.tier, selectedTier);
            const isMatched = entry.tier === matchedTier;
            const pillIncludedTiers = getIncludedPlanTiers(entry.tier).filter((t) => availableTierSet.has(t));
            const pillTitle = `${entry.label} · ${translate("Includes")}: ${formatTierLabelList(pillIncludedTiers)} (${entry.enabled}/${entry.total})`;

            return (
              <button
                key={entry.tier}
                type="button"
                aria-pressed={isSelected}
                disabled={busy}
                title={pillTitle}
                onClick={() => setUserSelectedKey(entry.tier)}
                className={cn(
                  "inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50",
                  FOCUS_CLASSES,
                  isSelected
                    ? "border-primary bg-primary/15 text-text-main ring-1 ring-primary/30"
                    : isIncluded
                      ? "border-primary/35 bg-primary/10 text-text-main hover:border-primary/60"
                      : "border-border bg-surface text-text-muted hover:border-primary/40 hover:text-text-main",
                )}
              >
                {isMatched && (
                  <span
                    className="size-1.5 shrink-0 rounded-full bg-success"
                    aria-hidden="true"
                  />
                )}
                <span>{entry.label}</span>
                <span className="font-mono text-[10px] text-text-muted">
                  {entry.enabled}/{entry.total}
                </span>
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-2 text-[11px] text-text-muted">
          {isFreeSelected ? (
            <span className="inline-flex flex-wrap items-center gap-1">
              <span className="font-medium text-text-main">{freeLabel}</span>
              <span className="font-mono">({freeStats.enabled}/{freeStats.total})</span>
            </span>
          ) : (
            <span className="inline-flex flex-wrap items-center gap-1">
              <span>{translate("Includes")}:</span>
              <span className="font-medium text-text-main">{includedLabelText}</span>
              <span className="font-mono">({includedTotals.enabled}/{includedTotals.total})</span>
            </span>
          )}
          {isExactMatch && (
            <span className="ui-tone-success inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium">
              <span className="material-symbols-outlined text-[12px]" aria-hidden="true">check</span>
              {translate("Current plan")}
            </span>
          )}
        </div>
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-2 border-t border-border-subtle pt-2">
        <button
          type="button"
          disabled={busy || enableCount === 0}
          title={enableTitle}
          onClick={() => onApplyToggle(enableDelta)}
          className={cn(
            "inline-flex cursor-pointer items-center gap-1 rounded-[8px] border border-border bg-surface px-2.5 py-1 text-xs font-medium text-text-main transition-colors hover:bg-surface-2 disabled:cursor-not-allowed disabled:opacity-45",
            FOCUS_CLASSES,
          )}
        >
          <span className="material-symbols-outlined text-[14px]" aria-hidden="true">check_circle</span>
          <span>{enableLabelText}</span>
          {enableCount > 0 && <span className="font-mono text-[10px] text-text-muted">+{enableCount}</span>}
        </button>

        <button
          type="button"
          disabled={busy || !onlyHasChanges}
          title={onlyTitle}
          onClick={() => onApplyToggle(onlyDelta)}
          className={cn(
            "ui-btn-retry-primary inline-flex cursor-pointer items-center gap-1 rounded-[8px] border px-2.5 py-1 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-45",
            FOCUS_CLASSES,
          )}
        >
          <span className="material-symbols-outlined text-[14px]" aria-hidden="true">filter_alt</span>
          <span>{onlyLabelText}</span>
          {onlySummary && <span className="font-mono text-[10px] opacity-80">{onlySummary}</span>}
        </button>

        <button
          type="button"
          disabled={busy || disableCount === 0}
          title={disableTitle}
          onClick={() => onApplyToggle(disableDelta)}
          className={cn(
            "ui-btn-retry-danger inline-flex cursor-pointer items-center gap-1 rounded-[8px] border px-2.5 py-1 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-45",
            FOCUS_CLASSES,
          )}
        >
          <span className="material-symbols-outlined text-[14px]" aria-hidden="true">block</span>
          <span>{disableLabelText}</span>
          {disableCount > 0 && <span className="font-mono text-[10px] opacity-80">-{disableCount}</span>}
        </button>
      </div>
    </div>
  );
}

PlanTierBar.propTypes = {
  models: PropTypes.arrayOf(
    PropTypes.shape({
      id: PropTypes.string.isRequired,
      planTier: PropTypes.string,
      rateMultiplier: PropTypes.number,
      promoFreeUntil: PropTypes.string,
    }),
  ).isRequired,
  disabledModelIds: PropTypes.arrayOf(PropTypes.string).isRequired,
  onApplyToggle: PropTypes.func.isRequired,
  busy: PropTypes.bool,
};
