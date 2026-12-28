/**
 * Providers page connection-status filter persistence.
 *
 * Pure helper behavior runs directly under vitest (node env); component wiring
 * is guarded via source assertions matching the repo convention for JSX-in-.js
 * pages.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  PROVIDER_STATUS_FILTER_STORAGE_KEY,
  PROVIDER_STATUS_FILTER_VALUES,
  normalizeProviderStatusFilter,
  readProviderStatusFilter,
  writeProviderStatusFilter,
} from "../../src/shared/utils/providerStatusFilter.js";

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    _map: map,
  };
}

describe("providerStatusFilter helpers", () => {
  it("accepts every known status bucket and rejects unknown/stale values", () => {
    for (const value of PROVIDER_STATUS_FILTER_VALUES) {
      expect(normalizeProviderStatusFilter(value)).toBe(value);
    }
    expect(normalizeProviderStatusFilter("connected")).toBe("all");
    expect(normalizeProviderStatusFilter("invalid")).toBe("all");
    expect(normalizeProviderStatusFilter("")).toBe("all");
    expect(normalizeProviderStatusFilter(null)).toBe("all");
    expect(normalizeProviderStatusFilter(undefined)).toBe("all");
    expect(normalizeProviderStatusFilter(123)).toBe("all");
  });

  it("round-trips valid selections through storage", () => {
    const storage = createMemoryStorage();
    expect(readProviderStatusFilter(storage)).toBe("all");

    expect(writeProviderStatusFilter("active", storage)).toBe("active");
    expect(storage.getItem(PROVIDER_STATUS_FILTER_STORAGE_KEY)).toBe("active");
    expect(readProviderStatusFilter(storage)).toBe("active");

    expect(writeProviderStatusFilter("error", storage)).toBe("error");
    expect(readProviderStatusFilter(storage)).toBe("error");

    expect(writeProviderStatusFilter("disabled", storage)).toBe("disabled");
    expect(readProviderStatusFilter(storage)).toBe("disabled");

    expect(writeProviderStatusFilter("none", storage)).toBe("none");
    expect(readProviderStatusFilter(storage)).toBe("none");

    expect(writeProviderStatusFilter("all", storage)).toBe("all");
    expect(readProviderStatusFilter(storage)).toBe("all");
  });

  it("falls back to 'all' when stored data is invalid or stale", () => {
    const storage = createMemoryStorage({
      [PROVIDER_STATUS_FILTER_STORAGE_KEY]: "connected",
    });
    expect(readProviderStatusFilter(storage)).toBe("all");
  });

  it("normalizes invalid writes to 'all'", () => {
    const storage = createMemoryStorage();
    expect(writeProviderStatusFilter("bogus", storage)).toBe("all");
    expect(storage.getItem(PROVIDER_STATUS_FILTER_STORAGE_KEY)).toBe("all");
  });

  it("is SSR-safe and tolerates throwing storage implementations", () => {
    expect(readProviderStatusFilter(null)).toBe("all");
    expect(writeProviderStatusFilter("active", null)).toBe("active");

    const broken = {
      getItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    };
    expect(readProviderStatusFilter(broken)).toBe("all");
    expect(writeProviderStatusFilter("error", broken)).toBe("error");
  });
});

describe("providers/page.js wiring (source guards)", () => {
  const src = readFileSync(
    fileURLToPath(
      new URL("../../src/app/(dashboard)/dashboard/providers/page.js", import.meta.url),
    ),
    "utf8",
  );

  it("uses useSyncExternalStore with an SSR 'all' snapshot and localStorage hydration", () => {
    expect(src).toContain("useSyncExternalStore(");
    expect(src).toContain("getProviderStatusFilterServerSnapshot");
    expect(src).toContain("return readProviderStatusFilter();");
    expect(src).toContain('return "all";');
  });

  it("persists changes through persistProviderStatusFilter on selection", () => {
    expect(src).toContain("const next = writeProviderStatusFilter(value);");
    expect(src).toContain("onClick={() => handleSelectStatusFilter(option.value)}");
    expect(src).toContain("persistProviderStatusFilter(value);");
  });
});
