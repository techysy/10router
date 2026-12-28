/**
 * Quota tracker pagination consistency after filtering.
 *
 * Regression for ShiYanG Yu report:
 * - Pagination footer showed "第 1-8 个，共 8 个" alongside "10 个/页" and "第 1 / 6 页".
 * - Filtered-out cards still counted toward the server page slots, so every page
 *   had fewer items than the configured page size.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  getClientPagination,
  getConnectionsPaginationSummary,
} from "../../src/app/(dashboard)/dashboard/usage/components/ProviderLimits/utils.js";
import { connectionsCacheKey } from "../../src/app/(dashboard)/dashboard/usage/components/ProviderLimits/quotaPageCache.js";

const mocks = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  backfillCodexEmails: vi.fn(async () => {}),
  buildExternalConnectionRows: vi.fn(async () => []),
  filterClaimedExternalRows: vi.fn((_, ext) => ext || []),
  attachClaimRefreshUrls: vi.fn(),
  isUsageEligible: vi.fn(() => true),
}));

vi.mock("next/server", () => ({
  NextResponse: {
    json: (body) => ({ json: async () => body }),
  },
}));
vi.mock("@/lib/localDb", () => ({ getProviderConnections: mocks.getProviderConnections }));
vi.mock("@/lib/oauth/providers", () => ({ backfillCodexEmails: mocks.backfillCodexEmails }));
vi.mock("@/lib/externalQuota", () => ({
  buildExternalConnectionRows: mocks.buildExternalConnectionRows,
  filterClaimedExternalRows: mocks.filterClaimedExternalRows,
  attachClaimRefreshUrls: mocks.attachClaimRefreshUrls,
}));
vi.mock("@/shared/constants/providers", () => ({ USAGE_SUPPORTED_PROVIDERS: [] }));
vi.mock("@/shared/utils/usageEligibility", () => ({ isUsageEligible: mocks.isUsageEligible }));

const { GET } = await import("../../src/app/api/providers/client/route.js");

beforeEach(() => {
  vi.clearAllMocks();
});

describe("getClientPagination", () => {
  it("slices filtered items into full pages with consistent total and totalPages", () => {
    const items = Array.from({ length: 23 }, (_, i) => `item-${i + 1}`);
    const p1 = getClientPagination(items.length, 1, 10);
    expect(p1).toEqual({
      page: 1,
      pageSize: 10,
      total: 23,
      totalPages: 3,
      startIndex: 0,
      endIndex: 10,
    });
    expect(items.slice(p1.startIndex, p1.endIndex)).toHaveLength(10);
    expect(getConnectionsPaginationSummary(p1)).toBe("Showing 1-10 of 23");

    const p2 = getClientPagination(items.length, 2, 10);
    expect(items.slice(p2.startIndex, p2.endIndex)).toHaveLength(10);
    expect(getConnectionsPaginationSummary(p2)).toBe("Showing 11-20 of 23");

    const p3 = getClientPagination(items.length, 3, 10);
    expect(items.slice(p3.startIndex, p3.endIndex)).toHaveLength(3);
    expect(getConnectionsPaginationSummary(p3)).toBe("Showing 21-23 of 23");
  });

  it("clamps out-of-range pages to [1, totalPages]", () => {
    expect(getClientPagination(8, 6, 10)).toEqual({
      page: 1,
      pageSize: 10,
      total: 8,
      totalPages: 1,
      startIndex: 0,
      endIndex: 10,
    });
    expect(getClientPagination(25, 0, 10).page).toBe(1);
    expect(getClientPagination(25, -3, 10).page).toBe(1);
    expect(getClientPagination(25, 99, 10).page).toBe(3);
  });

  it("handles empty and degenerate inputs gracefully", () => {
    const empty = getClientPagination(0, 3, 10);
    expect(empty).toEqual({
      page: 1,
      pageSize: 10,
      total: 0,
      totalPages: 1,
      startIndex: 0,
      endIndex: 10,
    });
    expect(getConnectionsPaginationSummary(empty)).toBe("Showing 0 of 0");
    expect(getClientPagination(5, "abc", 0)).toEqual({
      page: 1,
      pageSize: 1,
      total: 5,
      totalPages: 5,
      startIndex: 0,
      endIndex: 1,
    });
  });
});

describe("connectionsCacheKey", () => {
  it("keeps backward-compatible keys when optional flags are omitted or false", () => {
    const legacy = connectionsCacheKey({
      page: 1,
      pageSize: 20,
      accountFilter: "all",
      providerFilter: "all",
      expiringFirst: false,
    });
    expect(legacy).toBe("1|20|all|all|0");
    expect(
      connectionsCacheKey({
        page: 1,
        pageSize: 20,
        accountFilter: "all",
        providerFilter: "all",
        expiringFirst: false,
        excludeExternal: false,
        fullList: false,
      }),
    ).toBe(legacy);
  });

  it("separates excludeExternal and fullList cache entries", () => {
    const base = { page: 1, pageSize: 10, accountFilter: "all", providerFilter: "all", expiringFirst: false };
    const kBase = connectionsCacheKey(base);
    const kNoExt = connectionsCacheKey({ ...base, excludeExternal: true });
    const kFull = connectionsCacheKey({ ...base, fullList: true });
    const kBoth = connectionsCacheKey({ ...base, excludeExternal: true, fullList: true });
    expect(new Set([kBase, kNoExt, kFull, kBoth]).size).toBe(4);
  });
});

describe("GET /api/providers/client — excludeExternal", () => {
  it("excludes external pushed cards before counting and paginating", async () => {
    const real = Array.from({ length: 12 }, (_, i) => ({
      id: `real-${i + 1}`,
      provider: "codex",
      name: `acc-${String(i + 1).padStart(2, "0")}`,
      isActive: true,
    }));
    const external = Array.from({ length: 4 }, (_, i) => ({
      id: `ext:cd-${i + 1}`,
      provider: "AAA-ext",
      name: `ext-${i + 1}`,
      external: true,
      isActive: true,
    }));
    mocks.getProviderConnections.mockResolvedValue(real);
    mocks.buildExternalConnectionRows.mockResolvedValue(external);

    // Default: external rows are included (16 total, 2 pages at 10/page).
    const resDefault = await GET(new Request("http://localhost/api/providers/client?page=1&pageSize=10"));
    const bodyDefault = await resDefault.json();
    expect(bodyDefault.pagination).toEqual({ page: 1, pageSize: 10, total: 16, totalPages: 2 });
    expect(bodyDefault.connections).toHaveLength(10);
    expect(bodyDefault.connections.some((c) => c.external)).toBe(true);

    // excludeExternal=1: external rows are removed BEFORE paging, so page 1 is
    // filled with 10 real connections and total/totalPages reflect only 12.
    const resFiltered = await GET(
      new Request("http://localhost/api/providers/client?page=1&pageSize=10&excludeExternal=1"),
    );
    const bodyFiltered = await resFiltered.json();
    expect(bodyFiltered.pagination).toEqual({ page: 1, pageSize: 10, total: 12, totalPages: 2 });
    expect(bodyFiltered.connections).toHaveLength(10);
    expect(bodyFiltered.connections.every((c) => !c.external)).toBe(true);
    // eligibleConnections keeps the full merged count so external-only installs
    // see a filter empty state instead of "No Providers Connected".
    expect(bodyFiltered.totals.eligibleConnections).toBe(16);
    expect(bodyFiltered.totals.providerFilteredConnections).toBe(12);
  });
});

describe("ProviderLimits pagination wiring (source guards)", () => {
  const src = readFileSync(
    fileURLToPath(
      new URL(
        "../../src/app/(dashboard)/dashboard/usage/components/ProviderLimits/index.js",
        import.meta.url,
      ),
    ),
    "utf8",
  ).replace(/\r\n/g, "\n");

  it("derives displayPagination and pagedConnections from renderConnections when quota filters are on", () => {
    expect(src).toContain("const clientPaginationActive = hideNoQuota || hideZeroBalance;");
    expect(src).toContain("const excludeExternal = !showExternalCards;");
    expect(src).toContain(
      "const displayPagination = useMemo(\n    () => (clientPaginationActive ? getClientPagination(renderConnections.length, page, pageSize) : pagination),",
    );
    expect(src).toContain("renderConnections.slice(displayPagination.startIndex, displayPagination.endIndex)");
    expect(src).toContain("const connectionsPageSummary = getConnectionsPaginationSummary(displayPagination, showingRange);");
    expect(src).toContain("accountCount={displayPagination.total}");
    expect(src).toContain("{pagedConnections.map((conn) => (");
  });

  it("resets page on view filter toggles and clamps page when totalPages shrinks", () => {
    expect(src).toContain('key === "quotaShowExternalCards" ||');
    expect(src).toContain('key === "quotaHideNoQuota" ||');
    expect(src).toContain('key === "quotaHideZeroBalance"');
    expect(src).toContain("if (page > displayPagination.totalPages) {");
    expect(src).toContain("setPage(displayPagination.totalPages);");
  });

  it("uses displayPagination for page indicator and all navigation buttons", () => {
    expect(src).toContain('.replace("{page}", String(displayPagination.page))');
    expect(src).toContain('.replace("{total}", String(displayPagination.totalPages))');
    expect(src).not.toMatch(/pagination\.page\s*<=\s*1/);
    expect(src).not.toMatch(/pagination\.page\s*>=\s*pagination\.totalPages/);
  });

  it("does not clobber client page when refetching the full pool", () => {
    expect(src).toMatch(/if \(!clientPaginationActive\) \{\s*setPage\(getPaginationPageValue\(data\.pagination, targetPage\)\);/);
    expect(src).toContain('if (excludeExternal) {\n          params.set("excludeExternal", "1");');
  });
});
