/**
 * Minimum subscription plan tier badge — pure and JSX-free so unit tests can
 * import it without the component tree (same posture as creditLevel.js).
 *
 * Some providers gate individual models behind named subscription tiers
 * (e.g. Command Code: Go / GOAT / Pro / Max). Unlike the boolean `paidTier`
 * lock (which only says "behind some subscription or rollout"), `planTier`
 * names the lowest plan that unlocks the model.
 *
 * Registry rows carry the lowercase canonical key (`planTier: "go"` / "goat" /
 * "pro" / "max"); the displayed label is the vendor's proper plan name.
 */

export const PLAN_TIER_BADGES = {
  go: { label: "Go", variant: "default" },
  goat: { label: "GOAT", variant: "info" },
  pro: { label: "Pro", variant: "primary" },
  max: { label: "Max", variant: "warning", icon: "workspace_premium" },
};

/** "pro" → the badge spec; anything unrecognised → null (no badge, never a guess). */
export function planTierBadge(tier) {
  if (typeof tier !== "string") return null;
  return PLAN_TIER_BADGES[tier.trim().toLowerCase()] || null;
}
