// Pure validation & normalization helpers for combo CRUD (POST/PUT /api/combos).

export const VALID_COMBO_NAME_REGEX = /^[a-zA-Z0-9_.\-]+$/;

/**
 * Normalize a combo's models array: trim strings, drop blanks, deduplicate
 * while preserving first-seen order.
 */
export function normalizeComboModels(models) {
  if (!Array.isArray(models)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of models) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/**
 * Normalize a combo's disabledModels array to be a deduplicated subset of the
 * combo's effective `models`.
 */
export function normalizeComboDisabledModels(disabledModels, effectiveModels) {
  if (!Array.isArray(disabledModels)) return [];
  const allowed = new Set(Array.isArray(effectiveModels) ? effectiveModels : []);
  const seen = new Set();
  const out = [];
  for (const raw of disabledModels) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    if (allowed.size > 0 && !allowed.has(trimmed)) continue;
    if (allowed.size === 0) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/**
 * Validate combo payload for create or update.
 * Returns `{ error: string }` on invalid input, or `{ name?, models?, disabledModels? }`
 * with normalized values ready for persistence.
 */
export function validateComboPayload(body, { existing = null, isCreate = false } = {}) {
  const out = {};

  const effectiveName = body?.name !== undefined ? String(body.name).trim() : (existing?.name || "");
  if (isCreate || body?.name !== undefined) {
    if (!effectiveName) return { error: "Name is required" };
    if (!VALID_COMBO_NAME_REGEX.test(effectiveName)) {
      return { error: "Name can only contain letters, numbers, -, _ and ." };
    }
    out.name = effectiveName;
  }

  let effectiveModels = Array.isArray(existing?.models) ? existing.models : [];
  if (body?.models !== undefined) {
    if (!Array.isArray(body.models)) return { error: "models must be an array of strings" };
    if (body.models.some((m) => typeof m !== "string")) {
      return { error: "models must be an array of strings" };
    }
    effectiveModels = normalizeComboModels(body.models);
    out.models = effectiveModels;
  } else if (isCreate) {
    effectiveModels = [];
    out.models = [];
  }

  if (effectiveName && effectiveModels.includes(effectiveName)) {
    return { error: `Combo "${effectiveName}" cannot reference itself` };
  }

  if (body?.disabledModels !== undefined) {
    if (!Array.isArray(body.disabledModels)) {
      return { error: "disabledModels must be an array of strings" };
    }
    out.disabledModels = normalizeComboDisabledModels(body.disabledModels, effectiveModels);
  } else if (isCreate) {
    out.disabledModels = [];
  } else if (body?.models !== undefined && Array.isArray(existing?.disabledModels)) {
    // Keep disabledModels consistent with updated models when caller omitted disabledModels.
    out.disabledModels = normalizeComboDisabledModels(existing.disabledModels, effectiveModels);
  }

  if (body?.kind !== undefined) {
    out.kind = body.kind || null;
  } else if (isCreate) {
    out.kind = null;
  }

  return out;
}
