import { getProviderNameOwner, getProviderNames } from "./providerNames";

/**
 * Collect every identifier (id, alias, uiAlias and aliases[]) of the built-in
 * provider registry, normalized to lowercase. A custom-provider node prefix
 * must not collide with any of these (case-insensitively), or model routing
 * would resolve to the built-in provider instead of the user's node.
 *
 * The set comes from the shared registry walk (see ./providerNames) rather
 * than from AI_PROVIDERS: AI_PROVIDERS carries only `id` + `alias`, so the
 * `aliases[]` entries were never reserved — a node built with prefix `gweb`
 * (gemini-web's aliases[] entry) came up 201, listed its models, and then
 * every request 404'd with "No active credentials for provider: gemini-web"
 * (issue #227 / #228).
 */
export function getReservedProviderPrefixes() {
  return new Set(getProviderNames().names);
}

/**
 * Check whether a candidate prefix is usable for a custom provider node.
 *
 * Prefix comparison is case-insensitive: "CF" collides with reserved "cf" and
 * "MyAPI" collides with an existing "myapi", so a prefix can't silently route
 * to a built-in provider or shadow another node.
 *
 * @param {string} prefix        - The user-supplied prefix (trimmed).
 * @param {Array}  existingNodes - All provider nodes (from getProviderNodes()).
 * @param {string} [excludeNodeId] - Node id to ignore (for PUT, i.e. the node being edited).
 * @returns {{ error: string } | null} null when the prefix is usable, else a 400 error body.
 */
export function checkPrefixConflict(prefix, existingNodes, excludeNodeId = null) {
  const trimmed = (prefix || "").trim();
  if (!trimmed) return { error: "Prefix is required" };
  const lower = trimmed.toLowerCase();

  // Must not collide (case-insensitively) with a built-in provider id/alias.
  const reserved = getReservedProviderPrefixes();
  if (reserved.has(lower)) {
    // Editing a node that ALREADY carries this prefix must not be blocked:
    // the node was created before the guard knew about this name (or the
    // built-in provider claimed the name afterwards), and rejecting every
    // edit would lock the user out of renaming it from the dashboard. The
    // conflict is surfaced in the providers list instead (red badge), so the
    // fix ("rename the node") stays reachable.
    const self = excludeNodeId
      ? (existingNodes || []).find((n) => n.id === excludeNodeId)
      : null;
    const selfPrefix = String(self?.prefix || "").trim().toLowerCase();
    if (selfPrefix !== lower) {
      const owner = getProviderNameOwner(lower);
      return {
        error: owner
          ? `Prefix "${trimmed}" conflicts with a built-in provider (${owner})`
          : `Prefix "${trimmed}" conflicts with a built-in provider`,
      };
    }
  }

  // Must not collide (case-insensitively) with another custom node's prefix.
  const dup = (existingNodes || []).find(
    (n) => n.id !== excludeNodeId && String(n.prefix || "").trim().toLowerCase() === lower
  );
  if (dup) {
    return { error: `Prefix "${trimmed}" is already used by another custom provider` };
  }

  return null;
}
