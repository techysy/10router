// Shared decision-combo expansion & per-call round-robin helper for:
//   - combo `router` strategy decision slot (#266)
//   - POST /v1/systemone decision endpoint (#268)
//
// Kept as a leaf module (with lazy DB imports) so both comboRouter.js and
// systemone.js can share one implementation without introducing circular
// imports against comboDispatch.js or forcing unrelated unit tests to mock DB.

import { filterDisabledComboModels } from "open-sse/services/combo.js";

export const MAX_DECISION_COMBO_DEPTH = 4;

// Per-combo round-robin cursor: comboName -> next starting index.
// Decision combos default to per-call round-robin (no sticky window) so every
// healthy member shares load and stays warm instead of idling behind one seat.
const decisionRotationCursor = new Map();

export function isDecisionComboRef(modelStr) {
  return typeof modelStr === "string" && modelStr.trim().length > 0 && !modelStr.includes("/");
}

/**
 * Determine effective scheduling strategy for a decision combo.
 * Defaults to per-call round-robin; honors explicit per-combo `fallback`.
 */
export function resolveDecisionComboStrategy(comboName, settings = {}) {
  const entry = settings?.comboStrategies?.[comboName];
  if (entry?.fallbackStrategy === "fallback") return "fallback";
  return "round-robin";
}

/**
 * Rotate decision combo members by one seat per call (no sticky window).
 * When `strategy === "fallback"`, returns members in their original order.
 */
export function rotateDecisionComboMembers(comboName, members, strategy = "round-robin") {
  if (!Array.isArray(members)) return [];
  if (members.length <= 1 || strategy === "fallback") return [...members];
  const key = String(comboName || "__default__");
  const start = (decisionRotationCursor.get(key) || 0) % members.length;
  decisionRotationCursor.set(key, (start + 1) % members.length);
  return start === 0 ? [...members] : [...members.slice(start), ...members.slice(0, start)];
}

/**
 * Clear stored rotation cursor for one combo, or all combos when omitted.
 */
export function resetDecisionComboRotation(comboName = null) {
  if (comboName == null) {
    decisionRotationCursor.clear();
  } else {
    decisionRotationCursor.delete(String(comboName));
  }
}

async function defaultGetComboByName(name) {
  const { getComboByName } = await import("@/lib/localDb");
  return getComboByName(name);
}

async function defaultGetDisabledModels() {
  const { getDisabledModels } = await import("@/lib/disabledModelsDb");
  return getDisabledModels();
}

export async function loadDecisionComboSettingsSafe(getSettingsFn = null) {
  try {
    if (typeof getSettingsFn === "function") return (await getSettingsFn()) || {};
    const { getSettings } = await import("@/lib/localDb");
    return (await getSettings()) || {};
  } catch {
    return {};
  }
}

/**
 * Resolve a combo name to its eligible, deduplicated `provider/model` members.
 *
 * Returns:
 *   - `null`     when `comboName` is not a combo (contains `/`, blank, or missing/deleted)
 *   - `[]`       when the combo exists but has zero eligible `provider/model` members
 *   - `string[]` when eligible members remain (in declaration order)
 *
 * Guards against self-reference/cycles via `visited` and bounds recursion by
 * `MAX_DECISION_COMBO_DEPTH`. Applies both combo-level `disabledModels`
 * (outer + nested) and global provider-level `disabledModels`.
 */
export async function resolveDecisionComboMembers(
  comboName,
  {
    getComboByNameFn = defaultGetComboByName,
    getDisabledModelsFn = defaultGetDisabledModels,
    maxDepth = MAX_DECISION_COMBO_DEPTH,
    log = null,
    logTag = "COMBO",
  } = {},
) {
  if (!isDecisionComboRef(comboName)) return null;
  const trimmedName = comboName.trim();

  let rootRow = null;
  try {
    rootRow = await getComboByNameFn(trimmedName);
  } catch {
    return null;
  }
  if (!rootRow || !Array.isArray(rootRow.models)) return null;

  let globalDisabledByProvider = null;
  try {
    globalDisabledByProvider = await getDisabledModelsFn();
  } catch {
    // Fail-open when global disabled store is unavailable.
    globalDisabledByProvider = null;
  }

  const visited = new Set();
  const disabledSet = new Set();
  const resolved = [];
  const seenMembers = new Set();

  async function walk(name, preloadedRow, depth) {
    if (visited.has(name)) {
      log?.warn?.(logTag, `decision combo cycle skipped: "${name}"`);
      return;
    }
    if (depth > maxDepth) {
      log?.warn?.(logTag, `decision combo max depth (${maxDepth}) exceeded at "${name}"`);
      return;
    }
    visited.add(name);

    let row = preloadedRow;
    if (!row) {
      try {
        row = await getComboByNameFn(name);
      } catch {
        row = null;
      }
    }
    if (!row || !Array.isArray(row.models)) return;

    if (Array.isArray(row.disabledModels)) {
      for (const d of row.disabledModels) {
        if (typeof d === "string" && d.trim()) disabledSet.add(d.trim());
      }
    }

    const active = filterDisabledComboModels(row.models, row.disabledModels, globalDisabledByProvider);
    for (const rawEntry of active) {
      if (typeof rawEntry !== "string") continue;
      const entry = rawEntry.trim();
      if (!entry) continue;
      if (entry.includes("/")) {
        if (!seenMembers.has(entry)) {
          seenMembers.add(entry);
          resolved.push(entry);
        }
      } else {
        await walk(entry, null, depth + 1);
      }
    }
    // Allow diamond references (A -> B -> D and A -> C -> D) without false cycle warnings.
    visited.delete(name);
  }

  await walk(trimmedName, rootRow, 0);

  if (resolved.length === 0) return [];
  // Re-apply merged combo-level disabledModels so an outer combo disabling a
  // concrete member also blocks it when pulled in via a nested combo.
  return filterDisabledComboModels(resolved, [...disabledSet], globalDisabledByProvider);
}
