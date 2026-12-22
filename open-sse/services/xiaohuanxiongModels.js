/**
 * 商汤小浣熊 (SenseTime Raccoon) live model catalog.
 *
 * GET https://xiaohuanxiong.com/api/web/llm/v2/model_catalog with the IAM
 * OAuth Bearer token returns `{ code, data: { categories: [{ models }] } }`
 * (or the root itself when `data` is absent). Entries carry the model name,
 * tags (vision/reasoning), optional context/output limits and the effective
 * billing multiplier; context/output are often omitted upstream, so they are
 * left unset instead of guessed.
 *
 * URL and browser-fingerprint headers come from the provider registry entry
 * (single source of truth); the account's token is attached as Bearer.
 */

import { createHash } from "crypto";

import xiaohuanxiongProvider from "../providers/registry/xiaohuanxiong.js";
import { proxyAwareFetch } from "../utils/proxyFetch.js";

const FETCH_TIMEOUT_MS = 15_000;
const CACHE_TTL_MS = 60 * 60 * 1000;

const CATALOG_URL = xiaohuanxiongProvider.transport.validateUrl;
const FINGERPRINT_HEADERS = xiaohuanxiongProvider.transport.headers || {};

/** @type {Map<string, { expiresAt: number, models: any[], fetched: boolean }>} */
const catalogCache = new Map();

/** @type {Map<string, Promise<object|null>>} */
const inflight = new Map();

function cacheKey(credentials) {
  const owner = credentials?.connectionId || credentials?.id || "anonymous";
  const token = credentials?.accessToken || "";
  return createHash("sha256").update(`xiaohuanxiong:${owner}:${token}`).digest("hex");
}

function trimString(value) {
  return typeof value === "string" ? value.trim() : "";
}

function finiteNumber(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function positiveInteger(value) {
  const parsed = finiteNumber(value);
  if (parsed === undefined || parsed <= 0) return undefined;
  return Math.floor(parsed);
}

function catalogRows(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return [];
  const code = body.code;
  if (code !== undefined && code !== null && code !== "" && Number.isFinite(Number(code)) && Number(code) !== 0) {
    return [];
  }
  const root = body.data && typeof body.data === "object" && !Array.isArray(body.data)
    ? body.data
    : body;
  if (!Array.isArray(root.categories)) return [];
  const rows = [];
  for (const category of root.categories) {
    if (!category || typeof category !== "object" || !Array.isArray(category.models)) continue;
    for (const item of category.models) {
      if (item && typeof item === "object" && !Array.isArray(item)) rows.push(item);
    }
  }
  return rows;
}

export function normalizeXiaohuanxiongModels(body) {
  const models = [];
  const seen = new Set();
  for (const item of catalogRows(body)) {
    const id = trimString(item.name) || trimString(item.model_name);
    if (!id) continue;
    const idKey = id.toLowerCase();
    if (seen.has(idKey)) continue;
    seen.add(idKey);

    const tags = Array.isArray(item.tags)
      ? Array.from(new Set(
          item.tags
            .map((tag) => (typeof tag === "string" ? tag.trim().toLowerCase() : ""))
            .filter(Boolean),
        ))
      : [];
    const params = item.params && typeof item.params === "object" ? item.params : null;
    const contextLength = positiveInteger(item.context_window)
      ?? positiveInteger(params?.context_window);
    const maxOutputTokens = positiveInteger(item.max_tokens)
      ?? positiveInteger(params?.max_tokens);
    const description = trimString(item.display_description) || trimString(item.description);
    const name = Array.from(description || id).slice(0, 64).join("");
    const rateMultiplier = finiteNumber(item.billing_effective_multiplier)
      ?? finiteNumber(item.billing_multiplier)
      ?? null;

    models.push({
      id,
      name,
      description,
      contextLength,
      maxOutputTokens,
      isVL: tags.includes("vision"),
      isReasoning: tags.includes("reasoning"),
      tags,
      rateMultiplier,
    });
  }
  return models;
}

async function fetchCatalogRaw(accessToken, { proxyOptions = null, signal = null, fetchImpl = proxyAwareFetch } = {}) {
  const headers = {
    Accept: "application/json",
    ...FINGERPRINT_HEADERS,
    Authorization: `Bearer ${accessToken}`,
  };
  let response;
  try {
    response = await fetchImpl(
      CATALOG_URL,
      {
        method: "GET",
        headers,
        signal: signal || AbortSignal.timeout(FETCH_TIMEOUT_MS),
      },
      proxyOptions,
    );
  } catch {
    return null;
  }
  if (!response?.ok) return null;
  const body = await response.json().catch(() => null);
  if (!body) return null;
  const models = normalizeXiaohuanxiongModels(body);
  return models.length ? models : null;
}

/**
 * Resolve the live catalog for a Xiaohuanxiong connection.
 * Returns `{ models, fetched: true, expiresAt }` or null when the catalog
 * cannot be fetched (callers fall back to the static registry list).
 */
export async function resolveXiaohuanxiongModels(credentials, options = {}) {
  const accessToken = trimString(credentials?.accessToken);
  if (!accessToken) return null;

  const key = cacheKey(credentials);
  const now = Date.now();
  if (!options.forceRefresh) {
    const cached = catalogCache.get(key);
    if (cached && cached.expiresAt > now) return cached;
    const existing = inflight.get(key);
    if (existing) return existing;
  }

  const fetchPromise = (async () => {
    const models = await fetchCatalogRaw(accessToken, options);
    if (!models) return null;
    const entry = { expiresAt: Date.now() + CACHE_TTL_MS, models, fetched: true };
    catalogCache.set(key, entry);
    return entry;
  })();

  inflight.set(key, fetchPromise);
  try {
    return await fetchPromise;
  } finally {
    if (inflight.get(key) === fetchPromise) inflight.delete(key);
  }
}

export function invalidateXiaohuanxiongCatalog(credentials) {
  if (!credentials) return;
  catalogCache.delete(cacheKey(credentials));
}

export function clearXiaohuanxiongCatalog() {
  catalogCache.clear();
}
