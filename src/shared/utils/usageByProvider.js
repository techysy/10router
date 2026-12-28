import { getCompatibleNodeFaviconSrc } from "./providerIcon.js";

export const UNKNOWN_PROVIDER_KEY = "__unknown__";
export const UNKNOWN_PROVIDER_LABEL = "Unknown Provider";

const UNKNOWN_TOKENS = new Set(["", "unknown", "null", "undefined"]);

/**
 * Normalize a raw provider id; empty or placeholder values collapse to "".
 */
export function normalizeProviderId(value) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (UNKNOWN_TOKENS.has(trimmed.toLowerCase())) return "";
  return trimmed;
}

function makeFallbackText(label) {
  const cleaned = String(label || "").trim();
  return cleaned ? cleaned.slice(0, 2).toUpperCase() : "?";
}

/**
 * Resolve display metadata (label, icon hints, fallback state) for one provider row.
 * Priority:
 * 1. Unknown / missing provider id -> UNKNOWN_PROVIDER_LABEL + Material fallback icon
 * 2. Custom compatible node (nodeMap) -> node name + favicon (if website configured)
 * 3. Built-in provider (providerMap / AI_PROVIDERS) -> registry name, color, textIcon
 * 4. Unrecognized / delisted provider -> raw label/id + neutral initial fallback
 */
export function resolveProviderMeta({ providerId, providerLabel, providerMap = {}, nodeMap = {} } = {}) {
  const normalizedId = normalizeProviderId(providerId);
  if (!normalizedId) {
    return {
      groupKey: UNKNOWN_PROVIDER_KEY,
      providerId: "",
      label: UNKNOWN_PROVIDER_LABEL,
      isUnknown: true,
      isKnown: false,
      isCompatible: false,
      isUnrecognized: false,
      color: "#6b7280",
      textIcon: "?",
      faviconSrc: null,
    };
  }

  const node = nodeMap[normalizedId];
  if (node) {
    const label = node.name || providerLabel || normalizedId;
    return {
      groupKey: normalizedId,
      providerId: normalizedId,
      label,
      isUnknown: false,
      isKnown: true,
      isCompatible: true,
      isUnrecognized: false,
      color: "#6b7280",
      textIcon: makeFallbackText(label),
      faviconSrc: getCompatibleNodeFaviconSrc(node.website),
    };
  }

  const builtin = providerMap[normalizedId];
  if (builtin) {
    const label = builtin.name || providerLabel || normalizedId;
    return {
      groupKey: normalizedId,
      providerId: normalizedId,
      label,
      isUnknown: false,
      isKnown: true,
      isCompatible: false,
      isUnrecognized: false,
      color: builtin.color || "#6b7280",
      textIcon: builtin.textIcon || makeFallbackText(label),
      faviconSrc: null,
    };
  }

  const label = providerLabel || normalizedId;
  return {
    groupKey: normalizedId,
    providerId: normalizedId,
    label,
    isUnknown: false,
    isKnown: false,
    isCompatible: false,
    isUnrecognized: true,
    color: "#6b7280",
    textIcon: makeFallbackText(label),
    faviconSrc: null,
  };
}

/**
 * Build a merged map for the "Usage by Provider" table.
 * - Primary source: `stats.byModel`, so each provider expands to its model rows.
 * - Fallback source: any provider present in `stats.byProvider` that has no row
 *   in `stats.byModel` is appended as a summary-only entry so nothing is lost.
 */
export function collectProviderDataMap(byModel, byProvider, providerMap = {}, nodeMap = {}) {
  const merged = {};
  const coveredGroupKeys = new Set();

  for (const [key, data] of Object.entries(byModel || {})) {
    if (!data) continue;
    const rawProvider = data.providerId !== undefined ? data.providerId : data.provider;
    const providerLabel = data.provider || "";
    const meta = resolveProviderMeta({
      providerId: rawProvider,
      providerLabel,
      providerMap,
      nodeMap,
    });
    coveredGroupKeys.add(meta.groupKey);
    merged[key] = {
      ...data,
      providerId: meta.providerId,
      providerGroupKey: meta.groupKey,
      providerMeta: meta,
      isSummaryOnly: false,
    };
  }

  for (const [key, data] of Object.entries(byProvider || {})) {
    if (!data) continue;
    const rawProvider = data.providerId !== undefined ? data.providerId : key;
    const providerLabel = data.provider || "";
    const meta = resolveProviderMeta({
      providerId: rawProvider,
      providerLabel,
      providerMap,
      nodeMap,
    });
    if (coveredGroupKeys.has(meta.groupKey)) continue;
    coveredGroupKeys.add(meta.groupKey);
    merged[`provider:${key}`] = {
      ...data,
      rawModel: "",
      modelDisplay: "",
      provider: meta.label,
      providerId: meta.providerId,
      providerGroupKey: meta.groupKey,
      providerMeta: meta,
      isSummaryOnly: true,
    };
  }

  return merged;
}
