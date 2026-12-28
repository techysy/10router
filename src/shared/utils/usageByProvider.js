import { getCompatibleNodeFaviconSrc } from "./providerIcon.js";

export const UNKNOWN_PROVIDER_KEY = "__unknown__";
export const UNKNOWN_PROVIDER_LABEL = "Unknown Provider";

export const CUSTOM_PROVIDER_GROUP_KEY = "__custom_compatible__";
export const CUSTOM_PROVIDER_GROUP_LABEL = "Custom Providers";

export const CUSTOM_PROVIDER_BADGE = {
  label: "Removed / Unnamed",
  badgeClass: "bg-surface-2 text-text-muted border border-border",
};

/**
 * Custom compatible node prefixes synced with src/shared/constants/providers.js
 * (OPENAI_COMPATIBLE_PREFIX, ANTHROPIC_COMPATIBLE_PREFIX, CUSTOM_EMBEDDING_PREFIX).
 * Ordered longest-prefix-first so chat/responses sub-prefixes match their specific
 * protocol labels before the generic `openai-compatible-` fallback.
 */
export const CUSTOM_COMPATIBLE_PREFIXES = [
  { prefix: "openai-compatible-responses-", protocolLabel: "OpenAI Responses Compatible" },
  { prefix: "openai-compatible-chat-", protocolLabel: "OpenAI Chat Compatible" },
  { prefix: "openai-compatible-", protocolLabel: "OpenAI Compatible" },
  { prefix: "anthropic-compatible-", protocolLabel: "Anthropic Compatible" },
  { prefix: "custom-embedding-", protocolLabel: "Custom Embedding" },
];

export const EXTERNAL_APP_BADGE = {
  label: "External App",
  badgeClass: "bg-amber-500/10 text-amber-800 border border-amber-500/20 dark:bg-amber-500/20 dark:text-amber-300 dark:border-amber-400/30",
};

/**
 * External desktop-app usage-import provider families (plus delisted ZCode
 * channels such as `zcode-free` / `zcode-cn` folded into the ZCode family).
 * Ordered longest-prefix-first so `qwenwork-cn-` matches before `qwenwork-`
 * and `autoclaw-cn-` matches before `autoclaw-`.
 * Checked AFTER custom compatible nodes (`nodeMap`) and built-in providers
 * (`providerMap` / `AI_PROVIDERS`), so native providers like `opencode-go`,
 * `opencode-zen`, `qwenwork`, `qwenwork-cn`, `mimo-desktop`, `mimo-free`,
 * `autoclaw`, `autoclaw-cn`, and `lobsterai` are never shadowed.
 */
export const EXTERNAL_APP_PROVIDERS = [
  {
    key: "qwenwork-cn",
    prefix: "qwenwork-cn-",
    label: "QwenWork CN",
    iconProviderId: "qwenwork-cn",
    color: "#E11D48",
    textIcon: "QW",
  },
  {
    key: "qwenwork",
    prefix: "qwenwork-",
    label: "QwenWork",
    iconProviderId: "qwenwork",
    color: "#FF6A00",
    textIcon: "QW",
  },
  {
    key: "mirasim",
    prefix: "mirasim-",
    matchExact: true,
    label: "mirasim",
    iconProviderId: "mirasim",
    color: "#2563EB",
    textIcon: "MI",
  },
  {
    key: "zcode",
    prefix: "zcode-",
    matchExact: true,
    label: "ZCode",
    iconProviderId: "zcode",
    color: "#111827",
    textIcon: "ZC",
  },
  {
    key: "opencode",
    prefix: "opencode-",
    label: "OpenCode",
    iconProviderId: "opencode",
    color: "#18181B",
    textIcon: "OC",
  },
  {
    key: "mimo",
    prefix: "mimo-",
    label: "MiMo Desktop",
    iconProviderId: "mimo-desktop",
    color: "#FF6900",
    textIcon: "MM",
  },
  {
    key: "catpaw",
    prefix: "catpaw-",
    matchExact: true,
    label: "CatPaw",
    iconProviderId: "catpaw",
    color: "#10B981",
    textIcon: "CP",
  },
  {
    key: "autoclaw-cn",
    prefix: "autoclaw-cn-",
    label: "AutoClaw CN",
    iconProviderId: "autoclaw-cn",
    color: "#1D4ED8",
    textIcon: "AC",
  },
  {
    key: "autoclaw",
    prefix: "autoclaw-",
    label: "AutoClaw",
    iconProviderId: "autoclaw",
    color: "#18181B",
    textIcon: "AC",
  },
  {
    key: "lobsterai",
    prefix: "lobsterai-",
    label: "LobsterAI",
    iconProviderId: "lobsterai",
    color: "#F26522",
    textIcon: "LA",
  },
];

const UNKNOWN_TOKENS = new Set(["", "unknown", "null", "undefined"]);

/**
 * Match a raw provider id against supported external app usage-import prefixes.
 * Returns the family descriptor or null.
 */
export function matchExternalAppProvider(providerId) {
  const normalizedId = normalizeProviderId(providerId);
  if (!normalizedId) return null;
  const lowerId = normalizedId.toLowerCase();
  for (const app of EXTERNAL_APP_PROVIDERS) {
    if (lowerId.startsWith(app.prefix)) return app;
    if (app.matchExact && lowerId === app.key) return app;
  }
  return null;
}

/**
 * Match a raw provider id against custom compatible node prefixes
 * (`openai-compatible-*`, `anthropic-compatible-*`, `custom-embedding-*`).
 * Returns `{ prefix, protocolLabel }` or null.
 */
export function matchCustomCompatibleProvider(providerId) {
  const normalizedId = normalizeProviderId(providerId);
  if (!normalizedId) return null;
  const lowerId = normalizedId.toLowerCase();
  for (const entry of CUSTOM_COMPATIBLE_PREFIXES) {
    if (lowerId.startsWith(entry.prefix)) return entry;
  }
  return null;
}

/**
 * Look up a custom compatible node in `nodeMap` by exact id first, falling back
 * to case-insensitive id matching so existing nodes never slip into the
 * unresolved custom-provider bucket due to casing drift.
 */
function findNodeEntry(nodeMap, normalizedId) {
  if (!nodeMap || !normalizedId) return null;
  if (nodeMap[normalizedId]) return nodeMap[normalizedId];
  const lowerId = normalizedId.toLowerCase();
  for (const [key, value] of Object.entries(nodeMap)) {
    if (value && key.toLowerCase() === lowerId) return value;
  }
  return null;
}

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
 * 4. External app family (EXTERNAL_APP_PROVIDERS) -> app name, app icon, external badge
 * 5. Custom compatible prefix without nodeMap entry:
 *    - If backend already supplied a resolved node name (`providerLabel` differs
 *      from the raw id and is not itself a compatible prefix), keep it standalone
 *      so transient `/api/provider-nodes` lag/failure never hides a live node.
 *    - Otherwise (removed / unnamed / externally imported UUID), fold into the
 *      shared CUSTOM_PROVIDER_GROUP_KEY bucket with protocol metadata preserved.
 * 6. Unrecognized / delisted provider -> raw label/id + neutral initial fallback
 */
export function resolveProviderMeta({ providerId, providerLabel, providerMap = {}, nodeMap = {} } = {}) {
  const normalizedId = normalizeProviderId(providerId);
  if (!normalizedId) {
    return {
      groupKey: UNKNOWN_PROVIDER_KEY,
      providerId: "",
      iconProviderId: "",
      label: UNKNOWN_PROVIDER_LABEL,
      isUnknown: true,
      isKnown: false,
      isCompatible: false,
      isCustomCompatibleGroup: false,
      compatibleProtocol: null,
      isExternalApp: false,
      externalAppKey: null,
      isUnrecognized: false,
      color: "#6b7280",
      textIcon: "?",
      faviconSrc: null,
    };
  }

  const compatibleMatch = matchCustomCompatibleProvider(normalizedId);
  const node = findNodeEntry(nodeMap, normalizedId);
  if (node) {
    const label = node.name || providerLabel || normalizedId;
    return {
      groupKey: normalizedId,
      providerId: normalizedId,
      iconProviderId: normalizedId,
      label,
      isUnknown: false,
      isKnown: true,
      isCompatible: true,
      isCustomCompatibleGroup: false,
      compatibleProtocol: compatibleMatch?.protocolLabel || null,
      isExternalApp: false,
      externalAppKey: null,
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
      iconProviderId: normalizedId,
      label,
      isUnknown: false,
      isKnown: true,
      isCompatible: false,
      isCustomCompatibleGroup: false,
      compatibleProtocol: null,
      isExternalApp: false,
      externalAppKey: null,
      isUnrecognized: false,
      color: builtin.color || "#6b7280",
      textIcon: builtin.textIcon || makeFallbackText(label),
      faviconSrc: null,
    };
  }

  const externalApp = matchExternalAppProvider(normalizedId);
  if (externalApp) {
    return {
      groupKey: `external:${externalApp.key}`,
      providerId: normalizedId,
      iconProviderId: externalApp.iconProviderId,
      label: externalApp.label,
      isUnknown: false,
      isKnown: true,
      isCompatible: false,
      isCustomCompatibleGroup: false,
      compatibleProtocol: null,
      isExternalApp: true,
      externalAppKey: externalApp.key,
      isUnrecognized: false,
      color: externalApp.color || "#6b7280",
      textIcon: externalApp.textIcon || makeFallbackText(externalApp.label),
      faviconSrc: null,
    };
  }

  if (compatibleMatch) {
    const trimmedLabel = typeof providerLabel === "string" ? providerLabel.trim() : "";
    const hasResolvedNodeLabel = Boolean(
      trimmedLabel &&
      trimmedLabel.toLowerCase() !== normalizedId.toLowerCase() &&
      !matchCustomCompatibleProvider(trimmedLabel)
    );
    if (hasResolvedNodeLabel) {
      return {
        groupKey: normalizedId,
        providerId: normalizedId,
        iconProviderId: normalizedId,
        label: trimmedLabel,
        isUnknown: false,
        isKnown: true,
        isCompatible: true,
        isCustomCompatibleGroup: false,
        compatibleProtocol: compatibleMatch.protocolLabel,
        isExternalApp: false,
        externalAppKey: null,
        isUnrecognized: false,
        color: "#6b7280",
        textIcon: makeFallbackText(trimmedLabel),
        faviconSrc: null,
      };
    }

    return {
      groupKey: CUSTOM_PROVIDER_GROUP_KEY,
      providerId: normalizedId,
      iconProviderId: "",
      label: CUSTOM_PROVIDER_GROUP_LABEL,
      isUnknown: false,
      isKnown: false,
      isCompatible: true,
      isCustomCompatibleGroup: true,
      compatibleProtocol: compatibleMatch.protocolLabel,
      isExternalApp: false,
      externalAppKey: null,
      isUnrecognized: false,
      color: "#6b7280",
      textIcon: "CP",
      faviconSrc: null,
    };
  }

  const label = providerLabel || normalizedId;
  return {
    groupKey: normalizedId,
    providerId: normalizedId,
    iconProviderId: normalizedId,
    label,
    isUnknown: false,
    isKnown: false,
    isCompatible: false,
    isCustomCompatibleGroup: false,
    compatibleProtocol: null,
    isExternalApp: false,
    externalAppKey: null,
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
 *   Deduplication tracks raw provider ids (not groupKey) so uncovered sibling
 *   ids within the same external-app family (e.g. `zcode-bigmodel-start-plan`
 *   when `zcode-zai-start-plan` already has a `byModel` row) are preserved.
 */
export function collectProviderDataMap(byModel, byProvider, providerMap = {}, nodeMap = {}) {
  const merged = {};
  const coveredProviderKeys = new Set();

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
    coveredProviderKeys.add(meta.isUnknown ? UNKNOWN_PROVIDER_KEY : meta.providerId);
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
    const coverageKey = meta.isUnknown ? UNKNOWN_PROVIDER_KEY : meta.providerId;
    if (coveredProviderKeys.has(coverageKey)) continue;
    coveredProviderKeys.add(coverageKey);
    merged[`provider:${key}`] = {
      ...data,
      rawModel: "",
      modelDisplay: "",
      provider: meta.providerId || meta.label,
      providerId: meta.providerId,
      providerGroupKey: meta.groupKey,
      providerMeta: meta,
      isSummaryOnly: true,
    };
  }

  return merged;
}
