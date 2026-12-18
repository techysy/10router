/**
 * PhanthyCode live-catalog pricing overlay — pure and JSX-free so unit tests
 * can import it without the component tree.
 *
 * The official catalog (GET /api/phanthy_code/models) publishes a credit
 * price per model; the server turns it into the same `rateMultiplier` the
 * multiplier badges render (open-sse/config/phanthycode.js). This joins the
 * live rows onto the static roster by bare model key:
 *
 *   - live wins on `rateMultiplier` — a live 0 is a genuine free tier and
 *     must not be masked by a stale static value (and a live price must not
 *     be masked by a stale static one either);
 *   - `originalRateMultiplier` / `promotion` fall back to the static row
 *     when the live catalog publishes none;
 *   - live-only rows (upstream added a model) are appended, so the page
 *     matches the official picker without a registry release.
 *
 * Deliberately NOT qoder's overlay: PhanthyCode publishes no off-peak
 * window and no dated promo-free window, so none of qoder's promo rules
 * are inherited here.
 */
export function mergePhanthyLivePricing(staticModels, liveModels) {
  if (!Array.isArray(staticModels)) return staticModels;
  if (!Array.isArray(liveModels) || liveModels.length === 0) return staticModels;

  const keyOf = (id) => String(id ?? "").split("/").pop();
  const liveByKey = new Map();
  for (const live of liveModels) {
    const key = keyOf(live?.id);
    if (key) liveByKey.set(key, live);
  }

  const merged = staticModels.map((model) => {
    const live = liveByKey.get(keyOf(model?.id));
    if (!live) return model;
    const next = { ...model };
    // The live catalog is authoritative for the account: a published number
    // wins, an explicit null clears the stale static value (upstream has no
    // price for that model → 官网「价格暂不可用」→ no badge), and an absent
    // field leaves the static snapshot alone.
    if (typeof live.rateMultiplier === "number") next.rateMultiplier = live.rateMultiplier;
    else if (live.rateMultiplier === null) next.rateMultiplier = null;
    if (typeof live.originalRateMultiplier === "number") next.originalRateMultiplier = live.originalRateMultiplier;
    else if (live.originalRateMultiplier === null) next.originalRateMultiplier = null;
    if (live.promotion && typeof live.promotion === "object") next.promotion = live.promotion;
    else if (live.promotion === null) next.promotion = null;
    return next;
  });

  const staticKeys = new Set(staticModels.map((model) => keyOf(model?.id)));
  const extras = liveModels
    .filter((live) => live?.id && !staticKeys.has(keyOf(live.id)))
    .map((live) => ({
      id: keyOf(live.id),
      name: live.name || keyOf(live.id),
      rateMultiplier: typeof live.rateMultiplier === "number" ? live.rateMultiplier : null,
      originalRateMultiplier: live.originalRateMultiplier ?? null,
      promotion: live.promotion ?? null,
    }));

  return extras.length ? [...merged, ...extras] : merged;
}
