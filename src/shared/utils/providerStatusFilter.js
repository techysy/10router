/**
 * Browser persistence for the providers wall connection-status filter.
 *
 * Kept separate from page.js because Next.js App Router pages forbid arbitrary
 * named exports, and so the normalization / storage-safety rules can be
 * unit-tested directly under vitest (node environment).
 */
export const PROVIDER_STATUS_FILTER_STORAGE_KEY = "providersStatusFilter";
export const PROVIDER_STATUS_FILTER_VALUES = ["all", "active", "error", "disabled", "none"];

const ALLOWED_PROVIDER_STATUS_FILTERS = new Set(PROVIDER_STATUS_FILTER_VALUES);

export function normalizeProviderStatusFilter(value) {
  if (typeof value !== "string") return "all";
  return ALLOWED_PROVIDER_STATUS_FILTERS.has(value) ? value : "all";
}

export function readProviderStatusFilter(storage) {
  try {
    const target = storage ?? (typeof window !== "undefined" ? window.localStorage : null);
    if (!target || typeof target.getItem !== "function") return "all";
    return normalizeProviderStatusFilter(target.getItem(PROVIDER_STATUS_FILTER_STORAGE_KEY));
  } catch {
    return "all";
  }
}

export function writeProviderStatusFilter(value, storage) {
  const normalized = normalizeProviderStatusFilter(value);
  try {
    const target = storage ?? (typeof window !== "undefined" ? window.localStorage : null);
    if (!target || typeof target.setItem !== "function") return normalized;
    target.setItem(PROVIDER_STATUS_FILTER_STORAGE_KEY, normalized);
  } catch {
    // Private mode / blocked storage / quota exceeded — keep working in memory.
  }
  return normalized;
}
