"use client";

import PropTypes from "prop-types";
import { useMemo, useState } from "react";
import { translate } from "@/i18n/runtime";
import { cn } from "@/shared/utils/cn";
import {
  PLAN_TIER_BADGES,
  computePlanTierToggle,
  detectMatchedPlanTier,
  getIncludedPlanTiers,
  getPlanTierStats,
  getPlanTiersFrom,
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

/**
 * Cumulative subscription plan-tier bulk enable/disable bar.
 *
 * Higher plans strictly include lower plans (`go < goat < pro < max`).
 * Renders nothing for providers whose models do not declare `planTier`.
 */
export default function PlanTierBar({ models, disabledModelIds, onApplyToggle, busy = false }) {
  const [userSelectedTier, setUserSelectedTier] = useState(null);

  const stats = useMemo(
    () => getPlanTierStats(models, disabledModelIds),
    [models, disabledModelIds],
  );
  const matchedTier = useMemo(
    () => detectMatchedPlanTier(models, disabledModelIds),
    [models, disabledModelIds],
  );

  if (stats.length === 0) return null;

  const availableTierSet = new Set(stats.map((entry) => entry.tier));
  const selectedTier =
    userSelectedTier && availableTierSet.has(userSelectedTier)
      ? userSelectedTier
      : matchedTier || stats[0].tier;
  const selectedLabel = PLAN_TIER_BADGES[selectedTier]?.label || selectedTier;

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

  const enableDelta = computePlanTierToggle(models, disabledModelIds, selectedTier, "enable_up_to");
  const onlyDelta = computePlanTierToggle(models, disabledModelIds, selectedTier, "only_up_to");
  const disableDelta = computePlanTierToggle(models, disabledModelIds, selectedTier, "disable_from");

  const enableCount = enableDelta.enableIds.length;
  const onlyEnableCount = onlyDelta.enableIds.length;
  const onlyDisableCount = onlyDelta.disableIds.length;
  const onlyHasChanges = onlyEnableCount > 0 || onlyDisableCount > 0;
  const disableCount = disableDelta.disableIds.length;

  const isExactMatch = matchedTier === selectedTier;
  const enableTitle = `${formatTierTemplate("Enable {tier} & below", selectedLabel)}: ${includedLabelText}${enableCount > 0 ? ` (+${enableCount})` : ""}`;
  const onlySummary = [
    onlyEnableCount > 0 ? `+${onlyEnableCount}` : "",
    onlyDisableCount > 0 ? `-${onlyDisableCount}` : "",
  ].filter(Boolean).join(" / ");
  const onlyTitle = `${formatTierTemplate("Only {tier} & below", selectedLabel)}: ${includedLabelText}${onlySummary ? ` (${onlySummary})` : ""}`;
  const disableTitle = `${formatTierTemplate("Disable {tier} & above", selectedLabel)}: ${upperLabelText}${disableCount > 0 ? ` (-${disableCount})` : ""}`;

  return (
    <div className="w-full rounded-[var(--radius-pill)] border border-border bg-bg-alt/60 px-3 py-2.5 text-xs">
      <div className="flex flex-col gap-2 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="mr-1 inline-flex shrink-0 items-center gap-1 font-medium text-text-muted">
            <span className="material-symbols-outlined text-sm text-primary" aria-hidden="true">layers</span>
            {translate("Plan tier")}
          </span>
          {stats.map((entry) => {
            const isSelected = entry.tier === selectedTier;
            const isIncluded = isPlanTierIncluded(entry.tier, selectedTier);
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
                onClick={() => setUserSelectedTier(entry.tier)}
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
          <span className="inline-flex flex-wrap items-center gap-1">
            <span>{translate("Includes")}:</span>
            <span className="font-medium text-text-main">{includedLabelText}</span>
            <span className="font-mono">({includedTotals.enabled}/{includedTotals.total})</span>
          </span>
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
          <span>{formatTierTemplate("Enable {tier} & below", selectedLabel)}</span>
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
          <span>{formatTierTemplate("Only {tier} & below", selectedLabel)}</span>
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
          <span>{formatTierTemplate("Disable {tier} & above", selectedLabel)}</span>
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
    }),
  ).isRequired,
  disabledModelIds: PropTypes.arrayOf(PropTypes.string).isRequired,
  onApplyToggle: PropTypes.func.isRequired,
  busy: PropTypes.bool,
};
