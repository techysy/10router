import REGISTRY from "open-sse/providers/registry/index.js";

/**
 * Single source of truth for "which names belong to a built-in provider".
 *
 * A provider publishes its spelling in FOUR places in the registry, and each
 * one used to reach a different map:
 *
 *   id, alias, aliases[]  -> ALIAS_TO_PROVIDER_ID (request routing, parseModel)
 *   alias || id           -> PROVIDER_MODELS key     (which catalogue a lookup hits)
 *   uiAlias || alias || id-> loadKeyGroups canonical (disabled-models / modelCaps)
 *   uiAlias || alias      -> validProviderIds        (/api/models custom-model owner)
 *
 * The node-prefix guard was the odd one out: it collected `p.id + p.alias`
 * off AI_PROVIDERS, which never carries `aliases[]` at all — so a prefix like
 * `gweb` (gemini-web's aliases[] entry) passed node creation and was then
 * hijacked at request time (issue #227/#228: 201 + model listed, request 404s
 * with "No active credentials for provider: gemini-web").
 *
 * Everything that has to know "is this name taken by a built-in provider"
 * reads the SAME set from here, so the guard can never drift from the router
 * again. The set is the union of all four spellings — the router resolves
 * `id`, `alias` and `aliases[]` (uiAlias is a UI badge token, but it is also
 * published by the same provider, so reserving it is harmless and keeps the
 * dashboard's display names un-shadowable too).
 */

let cached = null;

/**
 * @returns {{
 *   names: Set<string>,          // every spelling, lowercased
 *   ownerOf: Map<string, string> // spelling -> provider id (first claim wins)
 * }}
 */
export function getProviderNames() {
  if (cached) return cached;

  const names = new Set();
  const ownerOf = new Map();
  const claim = (providerId, value) => {
    if (typeof value !== "string" || !value) return;
    const key = value.toLowerCase();
    names.add(key);
    // First claim wins: the registry walk order is the same order
    // ALIAS_TO_PROVIDER_ID is built with (last writer wins), so a name owned
    // by two providers is reported as its FIRST owner here. The registry
    // forbids such collisions (tests/unit/provider-alias-uniqueness.test.js),
    // so this only matters as a tie-break.
    if (!ownerOf.has(key)) ownerOf.set(key, providerId);
  };

  for (const entry of REGISTRY) {
    if (!entry) continue;
    claim(entry.id, entry.id);
    claim(entry.id, entry.alias);
    claim(entry.id, entry.uiAlias);
    for (const alias of Array.isArray(entry.aliases) ? entry.aliases : []) {
      claim(entry.id, alias);
    }
  }

  // Local provider alias overrides (see src/sse/services/model.js). They map
  // onto an existing provider id, so they only ever shadow their own provider.
  claim("xiaomi-tokenplan", "xmtp");
  claim("xiaomi-tokenplan", "xiaomi-tokenplan");

  cached = { names, ownerOf };
  return cached;
}

/**
 * The provider id that owns a given name, or null when the name is free.
 * Used to name the conflicting provider in the node-prefix 400.
 */
export function getProviderNameOwner(name) {
  if (typeof name !== "string" || !name) return null;
  return getProviderNames().ownerOf.get(name.trim().toLowerCase()) || null;
}
