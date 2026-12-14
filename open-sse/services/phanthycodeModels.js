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
 * dropped. Per-credential 1h cache + in-flight coalescing, same shape as
 * deepaiModels.js; any failure degrades to the static catalogue with
 * fetched: false (failures are not cached).
 */

import { createHash } from "crypto";

import { PHANTHYCODE_CONFIG, PHANTHYCODE_MODELS } from "../config/phanthycode.js";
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
    });
  }
  return models.length ? models : null;
}

const staticResult = () => ({ models: PHANTHYCODE_MODELS.map((model) => ({ ...model })), fetched: false });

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
      const { status, body } = await phanthyDataRequest(credentials, {
        path: PHANTHYCODE_CONFIG.modelsPath,
        fetchImpl: options.fetchImpl,
        proxyOptions: options.proxyOptions ?? null,
      });
      const models = status === 200 ? normalizePhanthyCodeModels(body) : null;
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
