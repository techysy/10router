/**
 * Quota tracker browser persistence (stale-while-revalidate). The page paints
 * from these entries before any network call, so what they keep — and what
 * they must NOT keep — is pinned here.
 */
import { describe, it, expect, beforeEach } from "vitest";
import {
  compactQuotaEntry,
  connectionsCacheKey,
  createLimiter,
  fetchTimeoutSignal,
  insertQuotaEntry,
  isQuotaFresh,
  readConnectionsCache,
  readQuotaEntries,
  selectQuotaEntries,
  writeConnectionsCache,
  writeQuotaEntries,
  writeQuotaEntry,
  QUOTA_CACHE_MAX_AGE_MS,
} from "../../src/app/(dashboard)/dashboard/usage/components/ProviderLimits/quotaPageCache.js";

function installStorage() {
  const store = new Map();
  globalThis.window = {
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    },
  };
  return store;
}

describe("quota page cache", () => {
  beforeEach(() => installStorage());

  it("never persists proxy credentials from the connection list", () => {
    const key = connectionsCacheKey({ page: 1, pageSize: 20, accountFilter: "all", providerFilter: "all" });
    writeConnectionsCache(key, {
      connections: [{ id: "a", provider: "qoder", providerSpecificData: { connectionProxyUrl: "http://u:secret@h:1", region: "cn" } }],
      pagination: { page: 1 },
      totals: {},
      providerOptions: ["qoder"],
    });
    const back = readConnectionsCache(key);
    expect(back.connections[0].providerSpecificData).toEqual({ region: "cn" });
    expect(JSON.stringify(back)).not.toContain("secret");
  });

  it("a different filter/page is a cache miss", () => {
    const k1 = connectionsCacheKey({ page: 1, pageSize: 20, accountFilter: "all", providerFilter: "all" });
    const k2 = connectionsCacheKey({ page: 1, pageSize: 20, accountFilter: "all", providerFilter: "qoder" });
    writeConnectionsCache(k1, { connections: [] });
    expect(readConnectionsCache(k2)).toBeNull();
    expect(readConnectionsCache(k1)).not.toBeNull();
  });

  it("keeps only what the card renders from a quota entry", () => {
    expect(compactQuotaEntry({ quotas: [1], raw: { huge: "x".repeat(50) } })).toEqual({ quotas: [1] });
    // Codex reads raw.resetCredits — that one field survives.
    expect(compactQuotaEntry({ quotas: [], raw: { resetCredits: { availableCount: 2 }, other: 1 } }))
      .toEqual({ quotas: [], raw: { resetCredits: { availableCount: 2 } } });
    // Qoder's issue #44 notice reads raw.webSessionExpired — it must survive
    // the cache round-trip too, or a cached card silently drops the warning.
    expect(compactQuotaEntry({ quotas: [], raw: { webSessionExpired: true, packs: "x".repeat(50) } }))
      .toEqual({ quotas: [], raw: { webSessionExpired: true } });
    expect(compactQuotaEntry({ quotas: [], raw: { webSessionExpired: false } })).toEqual({ quotas: [] });
  });

  it("batch write lands every entry with one storage round-trip", () => {
    const store = installStorage();
    let writes = 0;
    const inner = window.localStorage.setItem;
    window.localStorage.setItem = (k, v) => { writes += 1; inner(k, v); };
    writeQuotaEntries([
      ["a", { quotas: [{ name: "A" }] }],
      ["b", { quotas: [{ name: "B" }], raw: { junk: 1 } }],
    ]);
    expect(writes).toBe(1);
    const got = readQuotaEntries([{ id: "a" }, { id: "b" }]);
    expect(got.a.quotas[0].name).toBe("A");
    expect(got.b.raw).toBeUndefined();
    // Empty batch is a no-op, not a wipe.
    writeQuotaEntries([]);
    expect(readQuotaEntries([{ id: "a" }]).a).toBeTruthy();
    expect(store.size).toBeGreaterThan(0);
  });

  it("selectQuotaEntries / insertQuotaEntry work on a parsed cache without storage", () => {
    const cache = {};
    const now = Date.parse("2026-09-30T12:00:00Z");
    insertQuotaEntry(cache, "old", { quotas: [] }, now - QUOTA_CACHE_MAX_AGE_MS - 1);
    insertQuotaEntry(cache, "new", { quotas: [{ name: "N" }] }, now);
    expect(cache.old).toBeUndefined(); // age sweep ran inside insert
    const got = selectQuotaEntries(cache, [{ id: "new" }, { id: "missing" }]);
    expect(Object.keys(got)).toEqual(["new"]);
  });

  it("fetchTimeoutSignal aborts a hung request and releases its slot", async () => {
    const { signal, done } = fetchTimeoutSignal(20);
    expect(signal.aborted).toBe(false);
    await new Promise((r) => setTimeout(r, 40));
    expect(signal.aborted).toBe(true);
    done();
    // The limiter must keep draining after a timed-out task rejects.
    const run = createLimiter(1);
    const hung = run(() => new Promise((_, reject) => {
      const t = fetchTimeoutSignal(10);
      setTimeout(() => { t.done(); reject(new Error("timeout")); }, 15);
    })).catch(() => "timed-out");
    const next = run(async () => "ran");
    expect(await hung).toBe("timed-out");
    expect(await next).toBe("ran");
  });

  it("round-trips entries by connection and expires old ones", () => {
    const now = Date.parse("2026-09-30T12:00:00Z");
    writeQuotaEntry("old", { quotas: [] }, now - QUOTA_CACHE_MAX_AGE_MS - 1000);
    writeQuotaEntry("new", { quotas: [{ name: "Weekly" }] }, now);
    const got = readQuotaEntries([{ id: "old" }, { id: "new" }]);
    expect(Object.keys(got)).toEqual(["new"]);
    expect(got.new.quotas[0].name).toBe("Weekly");
  });

  it("freshness decides whether opening the page refetches", () => {
    const now = Date.parse("2026-09-30T12:00:00Z");
    expect(isQuotaFresh({ cachedAt: new Date(now - 10_000).toISOString() }, now)).toBe(true);
    expect(isQuotaFresh({ cachedAt: new Date(now - 120_000).toISOString() }, now)).toBe(false);
    expect(isQuotaFresh(undefined, now)).toBe(false);
  });

  it("limits concurrent fetches", async () => {
    const run = createLimiter(2);
    let active = 0;
    let peak = 0;
    const task = () => run(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 5));
      active -= 1;
    });
    await Promise.all([task(), task(), task(), task(), task()]);
    expect(peak).toBe(2);
  });
});
