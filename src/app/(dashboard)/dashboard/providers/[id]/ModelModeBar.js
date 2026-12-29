"use client";

import PropTypes from "prop-types";
import { useMemo, useState } from "react";
import { translate } from "@/i18n/runtime";
import { cn } from "@/shared/utils/cn";
import {
  computeModelModeToggle,
  detectMatchedModelMode,
  getModelModeStats,
  pickDefaultModelMode,
} from "@/shared/utils/modelModes";

const FOCUS_CLASSES =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/35 focus-visible:ring-offset-1 focus-visible:ring-offset-surface";

function formatModeTemplate(templateKey, modeLabel) {
  return translate(templateKey).replace("{mode}", modeLabel);
}

/**
 * Orthogonal model access & billing mode bulk enable/disable bar.
 *
 * Covers providers such as CodeBuddy CN (`subPriority`, `promoFree`, `discount`),
 * CodeBuddy Intl (`paidTier` / Pro-Only, `promoFree`), LobsterAI, Trae, Gemini,
 * and Token Harbor (`billingTier: "free" | "paid"`, `paidTier`, `discountNote`).
 * Renders nothing when no model declares `paidTier` / `subPriority` or a
 * `billingTier` free+paid split.
 */
export default function ModelModeBar({ models, disabledModelIds, onApplyToggle, busy = false }) {
  const [userSelectedMode, setUserSelectedMode] = useState(null);

  const stats = useMemo(
    () => getModelModeStats(models, disabledModelIds),
    [models, disabledModelIds],
  );
  const matchedMode = useMemo(
    () => detectMatchedModelMode(models, disabledModelIds),
    [models, disabledModelIds],
  );

  if (stats.length === 0) return null;

  const availableModeSet = new Set(stats.map((entry) => entry.mode));
  const selectedMode =
    userSelectedMode && availableModeSet.has(userSelectedMode)
      ? userSelectedMode
      : pickDefaultModelMode(stats, matchedMode);
  const selectedEntry = stats.find((entry) => entry.mode === selectedMode) || stats[0];
  const selectedLabel = translate(selectedEntry.labelKey);

  const enableDelta = computeModelModeToggle(models, disabledModelIds, selectedEntry.mode, "enable");
  const onlyDelta = computeModelModeToggle(models, disabledModelIds, selectedEntry.mode, "only");
  const disableDelta = computeModelModeToggle(models, disabledModelIds, selectedEntry.mode, "disable");

  const enableCount = enableDelta.enableIds.length;
  const onlyEnableCount = onlyDelta.enableIds.length;
  const onlyDisableCount = onlyDelta.disableIds.length;
  const onlyHasChanges = onlyEnableCount > 0 || onlyDisableCount > 0;
  const disableCount = disableDelta.disableIds.length;

  const isExactMatch = matchedMode === selectedEntry.mode;
  const enableTitle = `${formatModeTemplate("Enable {mode}", selectedLabel)}${enableCount > 0 ? ` (+${enableCount})` : ""}`;
  const onlySummary = [
    onlyEnableCount > 0 ? `+${onlyEnableCount}` : "",
    onlyDisableCount > 0 ? `-${onlyDisableCount}` : "",
  ].filter(Boolean).join(" / ");
  const onlyTitle = `${formatModeTemplate("Only {mode}", selectedLabel)}${onlySummary ? ` (${onlySummary})` : ""}`;
  const disableTitle = `${formatModeTemplate("Disable {mode}", selectedLabel)}${disableCount > 0 ? ` (-${disableCount})` : ""}`;

  return (
    <div className="w-full rounded-[var(--radius-pill)] border border-border bg-bg-alt/60 px-3 py-2.5 text-xs">
      <div className="flex flex-col gap-2 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="mr-1 inline-flex shrink-0 items-center gap-1 font-medium text-text-muted">
            <span className="material-symbols-outlined text-sm text-primary" aria-hidden="true">tune</span>
            {translate("Model mode")}
          </span>
          {stats.map((entry) => {
            const isSelected = entry.mode === selectedEntry.mode;
            const isMatched = entry.mode === matchedMode;
            const label = translate(entry.labelKey);

            return (
              <button
                key={entry.mode}
                type="button"
                aria-pressed={isSelected}
                disabled={busy}
                title={`${label} (${entry.enabled}/${entry.total})`}
                onClick={() => setUserSelectedMode(entry.mode)}
                className={cn(
                  "inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50",
                  FOCUS_CLASSES,
                  isSelected
                    ? cn(entry.toneClass, "ring-1 ring-primary/30")
                    : "border-border bg-surface text-text-muted hover:border-primary/40 hover:text-text-main",
                )}
              >
                {isMatched && (
                  <span
                    className="size-1.5 shrink-0 rounded-full bg-success"
                    aria-hidden="true"
                  />
                )}
                <span className="material-symbols-outlined text-[13px]" aria-hidden="true">{entry.icon}</span>
                <span>{label}</span>
                <span className="font-mono text-[10px] opacity-80">
                  {entry.enabled}/{entry.total}
                </span>
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-2 text-[11px] text-text-muted">
          <span className="inline-flex flex-wrap items-center gap-1">
            <span className="font-medium text-text-main">{selectedLabel}</span>
            <span className="font-mono">({selectedEntry.enabled}/{selectedEntry.total})</span>
          </span>
          {isExactMatch && (
            <span className="ui-tone-success inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium">
              <span className="material-symbols-outlined text-[12px]" aria-hidden="true">check</span>
              {translate("Current mode")}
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
          <span>{formatModeTemplate("Enable {mode}", selectedLabel)}</span>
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
          <span>{formatModeTemplate("Only {mode}", selectedLabel)}</span>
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
          <span>{formatModeTemplate("Disable {mode}", selectedLabel)}</span>
          {disableCount > 0 && <span className="font-mono text-[10px] opacity-80">-{disableCount}</span>}
        </button>
      </div>
    </div>
  );
}

ModelModeBar.propTypes = {
  models: PropTypes.arrayOf(
    PropTypes.shape({
      id: PropTypes.string.isRequired,
      paidTier: PropTypes.bool,
      subPriority: PropTypes.bool,
      billingTier: PropTypes.oneOf(["free", "paid"]),
      rateMultiplier: PropTypes.number,
      promoFreeUntil: PropTypes.string,
      discountNote: PropTypes.string,
    }),
  ).isRequired,
  disabledModelIds: PropTypes.arrayOf(PropTypes.string).isRequired,
  onApplyToggle: PropTypes.func.isRequired,
  busy: PropTypes.bool,
};
