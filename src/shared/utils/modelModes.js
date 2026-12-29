/**
 * Model access & billing mode helpers — pure and JSX-free so unit tests can
 * import them without the component tree (same posture as planTier.js and
 * creditLevel.js).
 *
 * Unlike `planTier` (a strict linear subscription ladder like Command Code's
 * Go < GOAT < Pro < Max), providers such as CodeBuddy CN, CodeBuddy Intl,
 * LobsterAI, Trae, Gemini, and Token Harbor attach orthogonal mode flags to rows:
 *   - `standard`:     neither `paidTier`, `subPriority`, nor `billingTier`
 *   - `promo_free`:   currently 0x, inside an active `promoFreeUntil` window, or `billingTier === "free"`
 *   - `discount`:     carries a non-empty `discountNote` (night/off-peak discount)
 *   - `sub_priority`: `subPriority === true` (queued ahead for subscribers)
 *   - `paid`:         `paidTier === true` (subscription/Pro lock) or `billingTier === "paid"` (pay-as-you-go)
 *
 * Because these tags can overlap (e.g. a promo-free model is also `standard`;
 * a LobsterAI model can carry both `subPriority` and `paidTier`), bulk toggles
 * operate cleanly on exact mode membership: enable, keep-only, or disable.
 */

import { isPromoFree } from "./promoFree.js";

export const MODEL_MODE_ORDER = ["standard", "promo_free", "discount", "sub_priority", "paid"];

export const MODEL_MODE_META = {
  standard: {
    key: "standard",
    labelKey: "Standard",
    icon: "check_circle",
    toneClass: "border-primary/40 bg-primary/10 text-text-main",
  },
  promo_free: {
    key: "promo_free",
    labelKey: "Free / Promo",
    icon: "redeem",
    toneClass: "ui-tone-success",
  },
  discount: {
    key: "discount",
    labelKey: "Discount",
    icon: "schedule",
    toneClass: "ui-tone-info",
  },
  sub_priority: {
    key: "sub_priority",
    labelKey: "Sub priority",
    icon: "bolt",
    toneClass: "ui-tone-info",
  },
  paid: {
    key: "paid",
    labelKey: "Paid tier",
    icon: "lock",
    toneClass: "ui-tone-warning",
  },
};

const MODEL_MODE_SET = new Set(MODEL_MODE_ORDER);

/** Normalize a raw mode key, or null when unrecognised. */
export function normalizeModelMode(mode) {
  if (typeof mode !== "string") return null;
  const key = mode.trim().toLowerCase();
  return MODEL_MODE_SET.has(key) ? key : null;
}

/** Matches ModelRow's free-badge condition (permanent 0x or active promoFreeUntil). */
export function isModelPromoFree(model, now = Date.now()) {
  if (!model || typeof model !== "object") return false;
  const rate = typeof model.rateMultiplier === "number" ? model.rateMultiplier : null;
  if (rate === 0) return true;
  return rate !== null && rate > 0 && isPromoFree(model, now);
}

/** True when the model carries a non-empty discountNote (night/off-peak discount). */
export function isModelDiscounted(model) {
  return typeof model?.discountNote === "string" && model.discountNote.trim() !== "";
}

/** True when a provider explicitly splits rows into `billingTier: "free"` and `"paid"`. */
export function hasBillingTierSplit(models = []) {
  if (!Array.isArray(models) || models.length === 0) return false;
  let hasFree = false;
  let hasPaid = false;
  for (const model of models) {
    if (model?.billingTier === "free") hasFree = true;
    else if (model?.billingTier === "paid") hasPaid = true;
    if (hasFree && hasPaid) return true;
  }
  return false;
}

/**
 * Gate for rendering ModelModeBar: only activate when a provider declares at
 * least one access/queue flag (`paidTier` or `subPriority`), or an explicit
 * `billingTier` split containing both `"free"` and `"paid"` rows (e.g. Token
 * Harbor). Providers using `planTier` (e.g. Command Code), lone `-free` /
 * `:free` suffixes, or plain catalogs stay untouched.
 */
export function hasModelModeTags(models = []) {
  if (!Array.isArray(models) || models.length === 0) return false;
  return models.some((model) => model?.paidTier === true || model?.subPriority === true)
    || hasBillingTierSplit(models);
}

/** True when `model` belongs to the given canonical mode. */
export function isModelInMode(model, modeKey, now = Date.now()) {
  if (!model || typeof model !== "object") return false;
  const key = normalizeModelMode(modeKey);
  if (!key) return false;
  switch (key) {
    case "standard":
      return model.paidTier !== true
        && model.subPriority !== true
        && model.billingTier !== "free"
        && model.billingTier !== "paid";
    case "promo_free":
      return isModelPromoFree(model, now) || model.billingTier === "free";
    case "discount":
      return isModelDiscounted(model);
    case "sub_priority":
      return model.subPriority === true;
    case "paid":
      return model.paidTier === true || model.billingTier === "paid";
    default:
      return false;
  }
}

/**
 * Ordered list of modes with at least one matching model, or [] when the
 * provider does not declare `paidTier`/`subPriority` access tags.
 */
export function getAvailableModelModes(models = [], now = Date.now()) {
  if (!hasModelModeTags(models)) return [];
  const validModels = models.filter((m) => m && typeof m === "object" && Boolean(m.id));
  return MODEL_MODE_ORDER.filter((modeKey) =>
    validModels.some((model) => isModelInMode(model, modeKey, now)),
  );
}

/**
 * Per-mode enabled/disabled counts for providers with access/queue tags.
 * Returns [] when the provider should not render ModelModeBar.
 */
export function getModelModeStats(models = [], disabledIds = [], now = Date.now()) {
  if (!hasModelModeTags(models)) return [];
  const disabledSet = disabledIds instanceof Set ? disabledIds : new Set(Array.isArray(disabledIds) ? disabledIds : []);
  const validModels = models.filter((m) => m && typeof m === "object" && Boolean(m.id));
  const stats = [];

  for (const modeKey of MODEL_MODE_ORDER) {
    const meta = MODEL_MODE_META[modeKey];
    let total = 0;
    let enabled = 0;
    let disabled = 0;
    const ids = [];

    for (const model of validModels) {
      if (!isModelInMode(model, modeKey, now)) continue;
      total += 1;
      ids.push(model.id);
      if (disabledSet.has(model.id)) disabled += 1;
      else enabled += 1;
    }

    if (total > 0) {
      stats.push({
        mode: modeKey,
        labelKey: meta.labelKey,
        icon: meta.icon,
        toneClass: meta.toneClass,
        total,
        enabled,
        disabled,
        ids,
      });
    }
  }

  return stats;
}

/**
 * If the enabled state across all valid models exactly matches "models in M
 * enabled, all other models disabled", returns canonical mode M; else null.
 */
export function detectMatchedModelMode(models = [], disabledIds = [], now = Date.now()) {
  if (!hasModelModeTags(models)) return null;
  const disabledSet = disabledIds instanceof Set ? disabledIds : new Set(Array.isArray(disabledIds) ? disabledIds : []);
  const validModels = models.filter((m) => m && typeof m === "object" && Boolean(m.id));
  const availableModes = getAvailableModelModes(validModels, now);

  for (const modeKey of availableModes) {
    const matches = validModels.every((model) => {
      const inMode = isModelInMode(model, modeKey, now);
      const isDisabled = disabledSet.has(model.id);
      return inMode ? !isDisabled : isDisabled;
    });
    if (matches) return modeKey;
  }

  return null;
}

/**
 * Pick the most helpful default selected mode pill:
 *   1. Exact matched mode if one exists.
 *   2. "paid" if present (so free users can disable Pro-Only in one click).
 *   3. "sub_priority" if present (so users can disable Sub-priority in one click).
 *   4. First available mode.
 */
export function pickDefaultModelMode(stats = [], matchedMode = null) {
  if (!Array.isArray(stats) || stats.length === 0) return null;
  const available = new Set(stats.map((entry) => entry.mode));
  if (matchedMode && available.has(matchedMode)) return matchedMode;
  if (available.has("paid")) return "paid";
  if (available.has("sub_priority")) return "sub_priority";
  return stats[0].mode;
}

/**
 * Compute atomic { enableIds, disableIds } delta for a mode bulk action.
 *
 * Actions:
 * - "enable":  enable disabled models in `modeKey` (leave others untouched)
 * - "only":    enable models in `modeKey` and disable all models outside it
 * - "disable": disable enabled models in `modeKey` (leave others untouched)
 *
 * Returns only IDs whose state actually changes.
 */
export function computeModelModeToggle(models = [], disabledIds = [], modeKey, action = "only", now = Date.now()) {
  const key = normalizeModelMode(modeKey);
  if (!key || !hasModelModeTags(models)) return { enableIds: [], disableIds: [] };
  if (action !== "enable" && action !== "only" && action !== "disable") {
    return { enableIds: [], disableIds: [] };
  }

  const disabledSet = disabledIds instanceof Set ? disabledIds : new Set(Array.isArray(disabledIds) ? disabledIds : []);
  const enableSet = new Set();
  const disableSet = new Set();

  for (const model of models) {
    if (!model || typeof model !== "object" || !model.id) continue;
    const inMode = isModelInMode(model, key, now);
    const isDisabled = disabledSet.has(model.id);

    if (action === "enable") {
      if (inMode && isDisabled) enableSet.add(model.id);
    } else if (action === "only") {
      if (inMode && isDisabled) enableSet.add(model.id);
      if (!inMode && !isDisabled) disableSet.add(model.id);
    } else if (action === "disable") {
      if (inMode && !isDisabled) disableSet.add(model.id);
    }
  }

  return {
    enableIds: [...enableSet],
    disableIds: [...disableSet],
  };
}
