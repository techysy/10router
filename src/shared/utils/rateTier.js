/**
 * Credit-multiplier badge tiering — pure and JSX-free so unit tests can import
 * it without the component tree (same posture as creditLevel.js / promoFree.js).
 *
 * Four-tier scale anchored at the repo median (~0.53x):
 *   - `0` / free (incl. active promoFree & nightFree) -> "success" (green)
 *   - `(0, 0.5)` low cost                              -> "sky" (sky blue, distinct from `info` subPriority)
 *   - `[0.5, 1.0]` standard                            -> "default" (neutral surface)
 *   - `> 1.0` high cost                                -> "warning" (amber)
 *
 * All variants are supported in light warm, dark warm, and .brutal themes
 * (globals.css already maps bg-green-500/, bg-sky-500/, and bg-amber-500/).
 */
export function rateMultiplierVariant(multiplier, isFree = false) {
  if (isFree) return "success";
  if (typeof multiplier !== "number" || !Number.isFinite(multiplier)) return "default";
  if (multiplier === 0) return "success";
  if (multiplier > 0 && multiplier < 0.5) return "sky";
  if (multiplier > 1) return "warning";
  return "default";
}
