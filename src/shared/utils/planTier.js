/**
 * Minimum subscription plan tier badge & inclusion helpers — pure and JSX-free
 * so unit tests can import them without the component tree (same posture as
 * creditLevel.js).
 *
 * Some providers gate individual models behind named subscription tiers
 * (e.g. Command Code: Go / GOAT / Pro / Max). Unlike the boolean `paidTier`
 * lock (which only says "behind some subscription or rollout"), `planTier`
 * names the lowest plan that unlocks the model.
 *
 * Tiers are ordered lowest → highest (`go < goat < pro < max`), where higher
 * plans strictly include every lower tier.
 *
 * Registry rows carry the lowercase canonical key (`planTier: "go"` / "goat" /
 * "pro" / "max"); the displayed label is the vendor's proper plan name.
 */

export const PLAN_TIER_ORDER = ["go", "goat", "pro", "max"];

const PLAN_TIER_RANK = Object.fromEntries(PLAN_TIER_ORDER.map((tier, index) => [tier, index]));

export const PLAN_TIER_BADGES = {
  go: { label: "Go", variant: "default" },
  goat: { label: "GOAT", variant: "info" },
  pro: { label: "Pro", variant: "primary" },
  max: { label: "Max", variant: "warning", icon: "workspace_premium" },
};

/** Normalize a raw tier string (" Pro ") → canonical key ("pro"), or null if unrecognised. */
export function normalizePlanTier(tier) {
  if (typeof tier !== "string") return null;
  const key = tier.trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(PLAN_TIER_RANK, key) ? key : null;
}

/** "pro" → the badge spec; anything unrecognised → null (no badge, never a guess). */
export function planTierBadge(tier) {
  const key = normalizePlanTier(tier);
  return key ? PLAN_TIER_BADGES[key] : null;
}

/** Numeric rank (0 = lowest) or -1 if unrecognised. */
export function planTierRank(tier) {
  const key = normalizePlanTier(tier);
  return key === null ? -1 : PLAN_TIER_RANK[key];
}

/** True when `candidateTier` is included in `targetTier` (higher tier includes lower). */
export function isPlanTierIncluded(candidateTier, targetTier) {
  const candidateRank = planTierRank(candidateTier);
  const targetRank = planTierRank(targetTier);
  return candidateRank !== -1 && targetRank !== -1 && candidateRank <= targetRank;
}

/** Canonical tiers <= targetTier (ascending order), or [] if unrecognised. */
export function getIncludedPlanTiers(targetTier) {
  const targetRank = planTierRank(targetTier);
  if (targetRank === -1) return [];
  return PLAN_TIER_ORDER.slice(0, targetRank + 1);
}

/** Canonical tiers >= targetTier (ascending order), or [] if unrecognised. */
export function getPlanTiersFrom(targetTier) {
  const targetRank = planTierRank(targetTier);
  if (targetRank === -1) return [];
  return PLAN_TIER_ORDER.slice(targetRank);
}

/**
 * Distinct canonical tiers present in `models`, sorted lowest → highest.
 * Returns [] when no model declares a valid `planTier`.
 */
export function getAvailablePlanTiers(models = []) {
  if (!Array.isArray(models) || models.length === 0) return [];
  const present = new Set();
  for (const model of models) {
    const tier = normalizePlanTier(model?.planTier);
    if (tier) present.add(tier);
  }
  return PLAN_TIER_ORDER.filter((tier) => present.has(tier));
}

/**
 * Per-tier enabled/disabled counts for models carrying a valid `planTier`.
 * Untagged models are intentionally ignored so tier controls stay scoped.
 */
export function getPlanTierStats(models = [], disabledIds = []) {
  const disabledSet = disabledIds instanceof Set ? disabledIds : new Set(Array.isArray(disabledIds) ? disabledIds : []);
  const tiers = getAvailablePlanTiers(models);
  const buckets = new Map(
    tiers.map((tier) => [tier, { tier, label: PLAN_TIER_BADGES[tier].label, total: 0, enabled: 0, disabled: 0, ids: [] }])
  );
  if (Array.isArray(models)) {
    for (const model of models) {
      const tier = normalizePlanTier(model?.planTier);
      if (!tier || !model?.id) continue;
      const bucket = buckets.get(tier);
      if (!bucket) continue;
      bucket.total += 1;
      bucket.ids.push(model.id);
      if (disabledSet.has(model.id)) bucket.disabled += 1;
      else bucket.enabled += 1;
    }
  }
  return tiers.map((tier) => buckets.get(tier));
}

/**
 * If the enabled state of tagged models exactly matches "<= T enabled, > T disabled",
 * returns canonical tier T; otherwise returns null (e.g. mixed manual overrides or all disabled).
 */
export function detectMatchedPlanTier(models = [], disabledIds = []) {
  const stats = getPlanTierStats(models, disabledIds);
  if (stats.length === 0) return null;
  for (const candidate of stats) {
    const candidateRank = PLAN_TIER_RANK[candidate.tier];
    const matches = stats.every((entry) => {
      const included = PLAN_TIER_RANK[entry.tier] <= candidateRank;
      return included ? entry.disabled === 0 : entry.enabled === 0;
    });
    if (matches) return candidate.tier;
  }
  return null;
}

/**
 * Compute atomic { enableIds, disableIds } delta for a plan-tier bulk action.
 *
 * Modes (all preserve "higher tier includes lower"):
 * - "enable_up_to": enable tagged models with tier <= targetTier (leave higher untouched)
 * - "only_up_to":   enable tagged models with tier <= targetTier and disable tier > targetTier
 * - "disable_from": disable tagged models with tier >= targetTier (leave lower untouched)
 *
 * Returns only IDs whose state actually changes. Untagged models are never touched.
 */
export function computePlanTierToggle(models = [], disabledIds = [], targetTier, mode = "only_up_to") {
  const targetRank = planTierRank(targetTier);
  if (targetRank === -1 || !Array.isArray(models) || models.length === 0) {
    return { enableIds: [], disableIds: [] };
  }
  if (mode !== "enable_up_to" && mode !== "only_up_to" && mode !== "disable_from") {
    return { enableIds: [], disableIds: [] };
  }
  const disabledSet = disabledIds instanceof Set ? disabledIds : new Set(Array.isArray(disabledIds) ? disabledIds : []);
  const enableSet = new Set();
  const disableSet = new Set();

  for (const model of models) {
    const rank = planTierRank(model?.planTier);
    if (rank === -1 || !model?.id) continue;
    const isDisabled = disabledSet.has(model.id);

    if (mode === "enable_up_to") {
      if (rank <= targetRank && isDisabled) enableSet.add(model.id);
    } else if (mode === "only_up_to") {
      if (rank <= targetRank && isDisabled) enableSet.add(model.id);
      if (rank > targetRank && !isDisabled) disableSet.add(model.id);
    } else if (mode === "disable_from") {
      if (rank >= targetRank && !isDisabled) disableSet.add(model.id);
    }
  }

  return {
    enableIds: [...enableSet],
    disableIds: [...disableSet],
  };
}
