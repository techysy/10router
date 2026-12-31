/**
 * PhanthyCode live model catalog.
 *
 * GET /api/phanthy_code/models (data-plane headers, plain Bearer) returns
 * { schema_version: 1, default_model, models: [{ id, alias, label,
 * context_window_tokens, pricing, capabilities }] }. A schema_version other
 * than 1 means the field meanings moved — treat the whole response as a
 * failure rather than guessing. Context window falls back
 * context_window → context_window_tokens → contextWindow (integers in
 * 16000..10000000 only), then to the static spec. Rows without an id are
 * dropped. `pricing` becomes the credit multiplier the dashboard badges
 * render (see pricingFieldsOf below). Per-credential 1h cache + in-flight
 * coalescing, same shape as deepaiModels.js; any failure degrades to the
 * static catalogue with fetched: false (failures are not cached).
 */

import { createHash } from "crypto";

import {
  PHANTHYCODE_CONFIG,
  PHANTHYCODE_LIMITED_TIME_FREE_VERSION,
  PHANTHYCODE_MODELS,
  phanthyCodeLimitedTimeFreePromotion,
  phanthyCodeRateMultiplier,
} from "../config/phanthycode.js";
import { phanthyDataRequest } from "../shared/phanthycode/auth.js";

const CACHE_TTL_MS = 60 * 60 * 1000; // 1h
const CONTEXT_KEYS = ["context_window", "context_window_tokens", "contextWindow"];
const CONTEXT_MIN = 16_000;
const CONTEXT_MAX = 10_000_000;

const staticById = new Map(PHANTHYCODE_MODELS.map((model) => [model.id, model]));

/** @type {Map<string, { expiresAt: number, models: any[], fetched: boolean }>} */
const catalogCache = new Map();

/** @type {Map<string, Promise<object>>} */
const inflight = new Map();

function cacheKey(credentials) {
  const seed = credentials?.connectionId
    || credentials?.id
    || credentials?.providerSpecificData?.phanthyInstallationId
    || credentials?.accessToken
    || credentials?.apiKey
    || "anonymous";
  return createHash("sha256").update(`phanthycode:${seed}`).digest("hex");
}

function contextWindowOf(row) {
  for (const key of CONTEXT_KEYS) {
    const value = Number(row?.[key]);
    if (Number.isInteger(value) && value >= CONTEXT_MIN && value <= CONTEXT_MAX) return value;
  }
  return undefined;
}

function maxOutputOf(row) {
  for (const key of ["max_output_tokens", "maxOutput", "max_tokens"]) {
    const value = Number(row?.[key]);
    if (Number.isInteger(value) && value > 0) return value;
  }
  return undefined;
}

export function normalizePhanthyCodeModels(body) {
  if (!body || typeof body !== "object" || Number(body.schema_version) !== 1 || !Array.isArray(body.models)) {
    return null;
  }
  const models = [];
  const seen = new Set();
  for (const row of body.models) {
    const id = typeof row?.id === "string" ? row.id.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const fallback = staticById.get(id);
    models.push({
      id,
      name: row.label || row.alias || row.name || fallback?.name || id,
      contextWindow: contextWindowOf(row) ?? fallback?.contextWindow,
      maxOutput: maxOutputOf(row) ?? fallback?.maxOutput ?? 128000,
      ...pricingFieldsOf(row),
    });
  }
  return models.length ? models : null;
}

/**
 * Pricing → badge fields.
 *
 * Upstream publishes credits, not multipliers: the official picker divides
 * the input credits by 3000 (see config/phanthycode.js). The dashboard
 * shows that ratio as the `rateMultiplier` badge.
 *
 *   - no pricing object  → rateMultiplier null (官网「价格暂不可用」) — the
 *     row gets NO badge; inventing a 0 here would claim the model is free.
 *   - input credits 0    → rateMultiplier 0 = a genuine free tier (upstream
 *     tier "free"), the green `free` badge.
 *   - pricing_version === "limited_time_free" → the free ride is temporary
 *     (官网「限时免费」); it carries a promotion badge so the tooltip says
 *     so instead of reading as a lasting property.
 *
 * `originalRateMultiplier` stays null: PhanthyCode publishes no original
 * (pre-discount) price, so there is nothing to show.
 */
function pricingFieldsOf(row) {
  const pricing = row?.pricing && typeof row.pricing === "object" ? row.pricing : null;
  if (!pricing) {
    return { rateMultiplier: null, originalRateMultiplier: null, promotion: null };
  }
  const limitedTimeFree = pricing.pricing_version === PHANTHYCODE_LIMITED_TIME_FREE_VERSION;
  return {
    rateMultiplier: phanthyCodeRateMultiplier(pricing.input_credits_per_million_tokens),
    originalRateMultiplier: null,
    promotion: limitedTimeFree ? phanthyCodeLimitedTimeFreePromotion() : null,
  };
}

const staticResult = () => ({ models: PHANTHYCODE_MODELS.map((model) => ({ ...model })), fetched: false });

// Connection tests need the upstream status and must never accept cached or static rows.
export async function fetchPhanthyCodeModels(credentials, { fetchImpl, proxyOptions = null } = {}) {
  const { status, body } = await phanthyDataRequest(credentials, {
    path: PHANTHYCODE_CONFIG.modelsPath,
    fetchImpl,
    proxyOptions,
  });
  return { status, models: status === 200 ? normalizePhanthyCodeModels(body) : null };
}

/**
 * Resolve the catalog for a credential. Returns { models: [{id, name,
 * contextWindow, maxOutput}], fetched } — fetched false means the static
 * list is being served because the live fetch failed.
 */
export async function resolvePhanthyCodeModels(credentials, options = {}) {
  const key = cacheKey(credentials);
  if (!options.forceRefresh) {
    const cached = catalogCache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached;
    const existing = inflight.get(key);
    if (existing) return existing;
  }

  const fetchPromise = (async () => {
    if (!credentials?.accessToken && !credentials?.apiKey) return staticResult();
    try {
      const { models } = await fetchPhanthyCodeModels(credentials, options);
      if (!models) return staticResult();
      const entry = { models, fetched: true, expiresAt: Date.now() + CACHE_TTL_MS };
      catalogCache.set(key, entry);
      return entry;
    } catch {
      return staticResult();
    }
  })();

  inflight.set(key, fetchPromise);
  try {
    return await fetchPromise;
  } finally {
    if (inflight.get(key) === fetchPromise) inflight.delete(key);
  }
}

export function invalidatePhanthyCodeModels(credentials) {
  if (!credentials) return;
  catalogCache.delete(cacheKey(credentials));
}

export function clearPhanthyCodeModels() {
  catalogCache.clear();
  inflight.clear();
}

export const invalidatePhanthyCatalog = invalidatePhanthyCodeModels;
export const clearPhanthyCatalog = clearPhanthyCodeModels;
