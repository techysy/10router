/**
 * Client conversation-identity propagation for OpenAI → Claude translation (#209).
 *
 * The gateway already reads session fields BEFORE translation for account
 * affinity (services/sessionAffinity.js). But openaiToClaudeRequest builds a
 * whitelisted Claude body, so the upstream never received the same identity:
 * every turn looked like a new conversation to a multi-account Claude upstream,
 * losing prompt-cache hits and making sticky routing impossible upstream.
 *
 * This module converts the client's identity into Anthropic's legal
 * `metadata.user_id` shape. We use the JSON form already emitted by
 * utils/claudeCloaking.js (`{"session_id":"..."}`) so the existing
 * extractClaudeSessionIdFromUserId() chain (and the
 * `x-claude-code-session-id` header alignment) keeps working — a bare string
 * would silently break that alignment.
 *
 * Rules (keep this fail-open like the other concerns/):
 *   · Priority: metadata.session_id → metadata.conversation_id / chat_id
 *     → top-level session_id / conversation_id / chat_id → top-level `user`
 *     → `prompt_cache_key`.
 *   · Only non-empty strings, trimmed, bounded by routingStrategies.maxIdLength
 *     (256). Objects/arrays/numbers and longer values are dropped — no dirty
 *     value reaches the upstream.
 *   · metadata.user_id supplied by the CLIENT wins over our derivation: it is
 *     already in Anthropic's shape and codebuddy/claude OAuth may depend on its
 *     exact bytes. We only fill it when absent.
 *   · Top-level session fields are forwarded verbatim (bounded) for the
 *     anthropic-compatible gateways that read them (same contract as
 *     executors/codebuddy-intl.js).
 */

import { SESSION_ROUTING as CFG } from "../../config/routingStrategies.js";

export const SESSION_IDENTITY_FIELDS = ["session_id", "conversation_id", "chat_id"];
const META_FIELDS = ["session_id", "conversation_id", "chat_id"];

function cleanId(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > CFG.maxIdLength) return null;
  return trimmed;
}

/**
 * Resolve the stable client session key. Exported for tests and for other
 * translators that need the same identity without duplicating the priority.
 */
export function resolveClientSessionKey(body) {
  const meta = body && typeof body.metadata === "object" && !Array.isArray(body.metadata)
    ? body.metadata
    : null;
  for (const key of META_FIELDS) {
    const value = cleanId(meta?.[key]);
    if (value) return value;
  }
  for (const key of SESSION_IDENTITY_FIELDS) {
    const value = cleanId(body?.[key]);
    if (value) return value;
  }
  return cleanId(body?.user) || cleanId(body?.prompt_cache_key) || null;
}

/**
 * Apply the resolved identity to a translated Claude request. Mutates `result`
 * in place and returns it, following the concerns/ fail-open convention.
 */
export function applyClientSessionIdentity(result, sourceBody) {
  if (!result || !sourceBody) return result;

  // Forward the fields the gateway itself also tracks, for the
  // anthropic-compatible upstreams that read them (codebuddy-intl precedent).
  for (const key of SESSION_IDENTITY_FIELDS) {
    if (key in result) continue;
    const value = cleanId(sourceBody[key]);
    if (value) result[key] = value;
  }
  const promptCacheKey = cleanId(sourceBody.prompt_cache_key);
  if (promptCacheKey && !("prompt_cache_key" in result)) {
    result.prompt_cache_key = promptCacheKey;
  }

  // A client-provided metadata.user_id is already Anthropic-shaped: never
  // overwrite it (Claude OAuth fingerprints may depend on its exact bytes).
  // Read BOTH sides: openaiToClaudeRequest builds a whitelisted result and
  // does not copy source metadata, so the client's value lives only here.
  const sourceUserId = sourceBody.metadata?.user_id;
  const existing = result.metadata?.user_id ?? sourceUserId;
  if (typeof existing === "string" && existing.trim()) {
    if (!result.metadata) result.metadata = {};
    if (result.metadata.user_id === undefined && typeof sourceUserId === "string") {
      result.metadata.user_id = sourceUserId;
    }
    return result;
  }

  const key = resolveClientSessionKey(sourceBody);
  if (!key) return result;

  // JSON.stringify keeps escaping correct for ids containing quotes/backslashes.
  const user_id = JSON.stringify({ session_id: key });
  result.metadata = { ...(result.metadata && typeof result.metadata === "object" ? result.metadata : {}), user_id };
  return result;
}
