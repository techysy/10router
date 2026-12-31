/**
 * The quota timeline's "积分" view must count points, not cash, and only
 * one-shot packs that really expire in the next seven days.
 */
import { describe, it, expect } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ConnectionCreditsBadge from "../../src/shared/components/ConnectionCreditsBadge.js";
import { readFileSync, readdirSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  isCashRow,
  isCreditRow,
  isExpiringCreditRow,
  readCreditWindowsCache,
  summarizeCreditWindows,
  withCreditLanes,
} from "../../src/shared/utils/creditWindows.js";
import { buildTimelineRows, viewRange, windowStart, VIEWS } from "../../src/shared/utils/quotaWindows.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const locales = readdirSync(resolve(root, "public/i18n/literals")).filter((f) => f.endsWith(".json"));
const CREDIT_KEYS = [
  "Next 7 days",
  "Credit windows",
  "Total credits",
  "Remaining credits",
  "Expiring in 7 days",
  "Credits",
  "Credit account",
  "No credits expiring in the next 7 days",
  "No credit expiry data yet — open the quota tracker once to cache it",
  "Current filter",
  "View all accounts",
  "No credits expiring in the next 7 days for the current filter",
  "All accounts",
];

const NOW = new Date(2026, 11, 5, 12, 0).getTime();
const inDays = (n) => new Date(NOW + n * 24 * 60 * 60 * 1000).toISOString();

describe("connection credits badge", () => {
  const render = (remaining) => renderToStaticMarkup(createElement(ConnectionCreditsBadge, { remaining }));

  it("shows zero or a fractional balance and uses a dash when unavailable", () => {
    expect(render(0)).toContain("Remaining credits 0");
    expect(render(12.5)).toContain(`Remaining credits ${(12.5).toLocaleString()}`);
    for (const value of [undefined, null, NaN, Infinity]) {
      expect(render(value)).toContain("Remaining credits —");
    }
  });
});

describe("credit row classification", () => {
  it("does not turn a missing amount, a percentage or money into zero credits during normalization", async () => {
    const { parseQuotaData } = await import("@/app/(dashboard)/dashboard/usage/components/ProviderLimits/utils.js");
    const connections = [{ remaining: null }, { remainingPercentage: 30 }, { currency: "USD", total: 30 }, { total: 0 }]
      .map((data, id) => ({
        id: String(id),
        quotas: parseQuotaData("quwork", { quotas: { Credits: data } }),
      }));
    expect(summarizeCreditWindows({ connections }).byConnection).toEqual({ 3: 0 });
  });

  it("survives /api/usage/quotas normalization via parseQuotaData", async () => {
    const { parseQuotaData } = await import("@/app/(dashboard)/dashboard/usage/components/ProviderLimits/utils.js");
    const rows = parseQuotaData("loomy", {
      quotas: {
        永久积分: { used: 0, total: 22107, isCreditBalance: true },
        每日赠送积分: {
          used: 4, total: 5000, recurring: true,
          resetAt: "2026-12-08T15:59:59.000Z", creditGrantExpiresToday: true,
        },
      },
    });
    const daily = rows.find((r) => r.name === "每日赠送积分");
    expect(daily).toMatchObject({ creditGrantExpiresToday: true, recurring: true });
    expect(isExpiringCreditRow(daily, new Date("2026-12-08T03:00:00Z").getTime())).toBe(true);
  });

  it("lets a Loomy same-day grant into the credit view without opening the door to other recurring rows", () => {
    const loomy = {
      name: "每日赠送积分", recurring: true, used: 4, total: 5000,
      resetAt: "2026-12-08T23:59:59+08:00", creditGrantExpiresToday: true,
    };
    const now = new Date("2026-12-08T03:00:00Z").getTime();
    expect(isExpiringCreditRow(loomy, now)).toBe(true);
    // Same shape without the explicit flag stays excluded — the credit view
    // must not start charting every daily/weekly quota window as a pack.
    expect(isExpiringCreditRow({ ...loomy, creditGrantExpiresToday: false }, now)).toBe(false);
    expect(isExpiringCreditRow({ ...loomy, resetAt: null }, now)).toBe(false);
  });

  it("keeps points rows and rejects cash/currency wallets", () => {
    expect(isCreditRow({ name: "Balance （积分）" })).toBe(true);
    expect(isCreditRow({ name: "Total Points", remaining: 100 })).toBe(true);
    expect(isCreditRow({ name: "永久积分", isCreditBalance: true })).toBe(true);
    expect(isCashRow({ name: "Balance (CNY)", remaining: 100 })).toBe(true);
    expect(isCashRow({ name: "余额 (USD)" })).toBe(true);
    expect(isCreditRow({ name: "Balance (USD)" })).toBe(false);
    expect(isCreditRow({ name: "Balance (USD)", isCreditBalance: true })).toBe(false);
  });

  it("only counts one-shot credit packs with a future expiry inside 7 days", () => {
    const pack = { name: "加油包积分", detailOnly: true, resetAt: inDays(3), remaining: 500 };
    expect(isExpiringCreditRow(pack, NOW)).toBe(true);
    expect(isExpiringCreditRow({ ...pack, resetAt: inDays(8) }, NOW)).toBe(false);
    expect(isExpiringCreditRow({ ...pack, resetAt: inDays(-1) }, NOW)).toBe(false);
    expect(isExpiringCreditRow({ ...pack, recurring: true }, NOW)).toBe(false);
    expect(isExpiringCreditRow({ name: "每日赠送积分", detailOnly: true, resetAt: inDays(1) }, NOW)).toBe(false);
  });
});

describe("summarizeCreditWindows", () => {
  it("keeps measured zero distinct from unavailable and scopes totals by connection", () => {
    const connections = [
      { id: "a", quotas: [{ name: "Credits", remaining: 12.5 }, { name: "永久积分", total: 50, used: 20 }] },
      { id: "b", quotas: [{ name: "Credits", total: 100, used: 100 }] },
      { id: "c", quotas: [{ name: "Balance (USD)", isCreditBalance: true, remaining: 25 }] },
      { id: "d", quotas: [{ name: "Weekly", remainingPercentage: 90 }] },
      { id: "e", quotas: [{ name: "Credits", remaining: null }, { name: "Points", total: NaN }] },
      { id: "f", quotas: [{ name: "Credits", percentScale: true, total: 100 }] },
      { id: "g", quotas: [{ name: "Credits", unlimited: true, total: 0 }] },
      { id: "h", error: "timeout", quotas: [] },
      { id: "other", quotas: [{ name: "Credits", remaining: 500 }] },
    ].map((c) => ({ ...c, provider: "one" }));
    const summary = summarizeCreditWindows({ connections, connectionIds: [..."abcdefgh"], now: NOW });
    expect(summary.byConnection).toEqual({ a: 42.5, b: 0 });
    expect(summary.total).toBe(42.5);
    for (const [id, credits] of Object.entries(summary.byConnection)) {
      expect(summarizeCreditWindows({ connections, connectionIds: [id], now: NOW }).total).toBe(credits);
    }
  });

  it("uses the newer dated snapshot for each account, even when its balance reached zero", () => {
    const quota = (remaining) => [{ name: "Credits", remaining }];
    const summary = summarizeCreditWindows({
      quotaCache: {
        a: { cachedAt: inDays(-1), quotas: quota(500) },
        b: { cachedAt: inDays(0), quotas: quota(0) },
      },
      connections: [
        { id: "a", checkedAt: inDays(0), quotas: quota(450) },
        { id: "b", checkedAt: inDays(-1), quotas: quota(50) },
      ],
      now: NOW,
    });
    expect(summary.byConnection).toEqual({ a: 450, b: 0 });
    expect(summary.total).toBe(450);
  });

  it("deduplicates cache + timeline and separates total from 7-day expiry", () => {
    const row = { name: "到期积分", detailOnly: true, resetAt: inDays(2), remaining: 120, total: 200 };
    const summary = summarizeCreditWindows({
      quotaCache: {
        c1: {
          provider: "autoclaw",
          quotas: [
            { name: "Balance （积分）", isCreditBalance: true, remaining: 1000 },
            { name: "Balance (CNY)", remaining: 88 },
            { name: "每日赠送积分", recurring: true, resetAt: inDays(1), remaining: 100 },
            row,
          ],
        },
      },
      connections: [{ id: "c1", provider: "autoclaw", quotas: [row] }],
      now: NOW,
    });
    expect(summary.total).toBe(1120);
    expect(summary.byConnection).toEqual({ c1: 1120 });
    expect(summary.expiringTotal).toBe(120);
    expect(summary.expiringCount).toBe(1);
    expect(summary.providers).toBe(1);
  });

  it("returns an empty summary when neither cache has data", () => {
    const summary = summarizeCreditWindows({ now: NOW });
    expect(summary.total).toBe(0);
    expect(summary.expiringTotal).toBe(0);
    expect(summary.rows).toEqual([]);
  });

  it("narrows both the headline and the expiry lanes to the selected connections", () => {
    const pack = { name: "到期积分", detailOnly: true, resetAt: inDays(2), remaining: 500, total: 500 };
    const args = {
      quotaCache: {
        c1: { provider: "codebuddy-cn", quotas: [{ name: "Total Points", isCreditBalance: true, remaining: 6000 }] },
        c2: { provider: "autoclaw", quotas: [{ name: "Balance （积分）", isCreditBalance: true, remaining: 1000 }, pack] },
      },
      connections: [
        { id: "c1", provider: "codebuddy-cn", quotas: [] },
        { id: "c2", provider: "autoclaw", quotas: [pack] },
      ],
      now: NOW,
    };
    const all = summarizeCreditWindows(args);
    const one = summarizeCreditWindows({ ...args, connectionIds: ["c1"] });
    // Total Points is a derived summary of the same account's packs — never
    // add it on top of them (that was the 6000 + 6000 double count).
    expect(all.total).toBe(1500);
    expect(all.expiringTotal).toBe(500);
    expect(one.total).toBe(0);
    expect(one.expiringTotal).toBe(0);
    expect(one.rows).toEqual([]);
    expect(one.byProvider).toEqual({});
  });
});

describe("credit timeline view", () => {
  it("reads both caches and only persists credit lanes onto their own account", () => {
    const row = { name: "到期积分", detailOnly: true, resetAt: inDays(2), remaining: 120, total: 200 };
    const storage = {
      getItem: (k) => (k === "quotaCacheData"
        ? JSON.stringify({ c1: { provider: "autoclaw", quotas: [row] } })
        : k === "quotaWindowsCache"
          ? JSON.stringify({ connections: [{ id: "c1", provider: "autoclaw", quotas: [row] }] })
          : null),
    };
    const cached = readCreditWindowsCache(storage);
    const summary = summarizeCreditWindows({ ...cached, now: NOW });
    const conns = withCreditLanes([
      { id: "c1", provider: "autoclaw", quotas: [row] },
      { id: "c2", provider: "qoder", quotas: [] },
    ], summary);
    expect(conns[1].quotas).toEqual([]);
    expect(conns[0].quotas.length).toBe(1); // already carried the row, no duplicate
    expect(readCreditWindowsCache({ getItem: () => null })).toBeNull();
  });

  it("draws only expiring credit packs as credit lanes", () => {
    const pack = { name: "到期积分", detailOnly: true, credit: true, resetAt: inDays(3), remaining: 500, total: 500 };
    const { start, end } = viewRange("credit", NOW);
    const rows = buildTimelineRows(
      [{ id: "c1", provider: "autoclaw", quotas: [pack, { name: "Balance （积分）", isCreditBalance: true, remaining: 1000 }] }],
      { view: "credit", rangeStart: start, rangeEnd: end, now: NOW },
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].lanes).toHaveLength(1);
    expect(rows[0].lanes[0].kind).toBe("credit");
    expect(rows[0].lanes[0].remaining).toBe(500);
    expect(rows[0].chips[0].remaining).toBe(500);
    expect(VIEWS.credit.kinds).toEqual(["credit"]);
    expect(windowStart("credit", new Date(inDays(3)).getTime())).toBeLessThan(new Date(inDays(3)).getTime());
  });

  it("drops non-expiring balance chips when the 7-day filter is on", () => {
    // CodeBuddy: the account has a "Total Points" aggregate row with no expiry
    // plus real expiring Bonus Packs. With the filter on, showing the aggregate
    // chip makes it look like the account has no expiry (user screenshot).
    const quotas = [
      { name: "Total Points", isCreditBalance: true, summarizesDetail: true, remaining: 2091 },
      { name: "Bonus Pack 1", used: 0, total: 100, resetAt: inDays(3), recurring: false },
    ];
    const { start, end } = viewRange("credit", NOW);
    const filtered = buildTimelineRows([{ id: "c1", provider: "codebuddy-cn", quotas }], {
      view: "credit", rangeStart: start, rangeEnd: end, now: NOW, creditOnlyExpiring: true,
    });
    expect(filtered).toHaveLength(1);
    expect(filtered[0].chips.map((c) => c.name)).not.toContain("Total Points");
    expect(filtered[0].chips.map((c) => c.name)).toEqual(["Bonus Pack 1"]);
    expect(filtered[0].lanes).toHaveLength(1);
  });
});

describe("CodeBuddy credit rows", () => {
  it("counts plain Bonus Pack rows as credits and draws their hard expiries", () => {
    const pack = { name: "Bonus Pack 1", used: 0, total: 100, resetAt: inDays(3), recurring: false };
    expect(isExpiringCreditRow(pack, NOW)).toBe(false); // no parent context yet
    const summary = summarizeCreditWindows({
      quotaCache: {
        c1: {
          provider: "codebuddy-cn",
          // Real CodeBuddy shape: Total Points aggregate (a sum, not a separate
          // balance), recurring Monthly grant, and plain one-shot Bonus Packs.
          quotas: [
            { name: "Total Points", used: 100, total: 500, resetAt: null, recurring: false },
            { name: "Monthly", used: 0, total: 500, resetAt: inDays(25), recurring: true, giftPack: true },
            { name: "Bonus Pack 1", used: 0, total: 100, resetAt: inDays(3), recurring: false },
            { name: "Bonus Pack 2", used: 50, total: 100, resetAt: inDays(9), recurring: false },
          ],
        },
      },
      now: NOW,
    });
    // Total Points is NOT added on top of its packs; only the two bonus packs
    // (50 + 100) are real balances, and only the 3-day one expires in 7 days.
    expect(summary.total).toBe(150);
    expect(summary.byConnection).toEqual({ c1: 150 });
    expect(summary.expiringTotal).toBe(100);
    expect(summary.rows.map((r) => r.name)).toEqual(["Bonus Pack 1"]);
    // The recurring Monthly grant is a reset window, never an expiry lane.
    expect(isExpiringCreditRow({ ...pack, recurring: true }, NOW)).toBe(false);
  });
});

describe("CodeBuddy credit rows", () => {
  it("lists a credit account with no 7-day expiry, not an empty timeline", () => {
    const pack = { name: "Bonus Pack 16", used: 50, total: 100, resetAt: inDays(13), recurring: false };
    const summary = summarizeCreditWindows({
      quotaCache: {
        c1: {
          provider: "codebuddy-cn",
          quotas: [
            { name: "Total Points", used: 50, total: 200, resetAt: null, recurring: false },
            { name: "Monthly", used: 0, total: 500, resetAt: inDays(25), recurring: true, giftPack: true },
            pack,
          ],
        },
      },
      now: NOW,
    });
    // Only the one-shot pack is a real balance; the aggregate is its sum.
    expect(summary.total).toBe(50);
    expect(summary.rows).toEqual([]);
    const rows = buildTimelineRows(
      [{ id: "c1", provider: "codebuddy-cn", name: "余师洋", quotas: [
        { name: "Total Points", used: 50, total: 200, resetAt: null, recurring: false },
        { name: "Monthly", used: 0, total: 500, resetAt: inDays(25), recurring: true, giftPack: true },
        pack,
      ] }],
      { view: "credit", rangeStart: NOW - 24 * 60 * 60 * 1000, rangeEnd: NOW + 7 * 24 * 60 * 60 * 1000, now: NOW },
    );
    expect(rows).toHaveLength(1);
    // The account's real balance comes from the Total Points aggregate; burnt
    // or out-of-window packs must not fill the row with 0-credit chips.
    expect(rows[0].chips).toHaveLength(1);
    expect(rows[0].chips[0].name).toBe("Total Points");
    expect(rows[0].chips[0].remaining).toBe(150);
    expect(rows[0].lanes).toEqual([]);
  });
});

describe("credit window i18n", () => {
  it.each(locales.map((f) => [f]))("%s parses and translates the credit view", (file) => {
    const table = JSON.parse(readFileSync(resolve(root, `public/i18n/literals/${file}`), "utf8"));
    if (file === "zh-CN.json" || file === "zh-TW.json") {
      for (const key of CREDIT_KEYS) expect(table[key], `${file} ${key}`).toBeTruthy();
      expect(table["Credit windows"]).not.toBe("Credit windows");
      expect(table["Credits"]).not.toBe("Credits");
      expect(table["Current filter"]).not.toBe("Current filter");
      expect(table["View all accounts"]).not.toBe("View all accounts");
      expect(table["No credits expiring in the next 7 days for the current filter"]).not.toBe("No credits expiring in the next 7 days for the current filter");
    }
  });
});

describe("real-world credit pack shape", () => {
  it("counts a points headline and its dated one-shot lanes without double counting", () => {
    const summary = summarizeCreditWindows({
      quotaCache: {
        lingxi: {
          provider: "lingxi",
          quotas: [
            {
              name: "智点余额",
              used: 0,
              total: 6000,
              resetAt: inDays(3),
              recurring: false,
              displayRemaining: true,
              isCreditBalance: true,
              summarizesDetail: true,
              expiringBatch: { remaining: 900, resetAt: inDays(3) },
            },
            { name: "12-08 到期 · 2 包", used: 0, total: 900, resetAt: inDays(3), giftPack: true, detailOnly: true },
            { name: "12-09 到期", used: 0, total: 100, resetAt: inDays(4), giftPack: true, detailOnly: true },
            { name: "更远到期 · 10 包", used: 0, total: 2000, resetAt: inDays(20), giftPack: true, detailOnly: true },
          ],
        },
      },
      now: NOW,
    });
    expect(summary.total).toBe(6000);
    expect(summary.byConnection).toEqual({ lingxi: 6000 });
    expect(summary.expiringTotal).toBe(1000);
    expect(summary.expiringCount).toBe(2);
  });

  it("does not double-count dated detailOnly packs under a summarizesDetail headline (xiaohuanxiong / autoclaw)", () => {
    const summary = summarizeCreditWindows({
      quotaCache: {
        xhx: {
          provider: "xiaohuanxiong",
          quotas: [
            { name: "可用积分", used: 0, total: 6289, remaining: 6289, isCreditBalance: true, summarizesDetail: true },
            { name: "日常积分", used: 0, total: 200, remaining: 200, resetAt: inDays(1), detailOnly: true },
            { name: "奖励积分", used: 0, total: 1000, remaining: 1000, resetAt: inDays(3), detailOnly: true },
          ],
        },
        meoo: {
          provider: "meoo",
          quotas: [
            { name: "Balance （积分）", used: 0, total: 2000, isCreditBalance: true, unlimited: true, summarizesDetail: true },
            { name: "12-08 到期", used: 0, total: 500, resetAt: inDays(3), detailOnly: true, recurring: false },
          ],
        },
      },
      now: NOW,
    });
    expect(summary.byConnection.xhx).toBe(6289);
    // meoo's summary row is skipped (unlimited: true), so its expiring lane still counts into balance.
    expect(summary.byConnection.meoo).toBe(500);
    expect(summary.expiringTotal).toBe(1700);
  });
});

describe("credit view scope and empty states", () => {
  const read = (rel) => readFileSync(resolve(root, rel), "utf8");
  const timeline = read("src/shared/components/QuotaWindowTimeline.js");
  const tracker = read("src/app/(dashboard)/dashboard/usage/components/ProviderLimits/index.js");

  it("scopes the credit headline to the same filtered accounts as the chart", () => {
    expect(timeline).toContain("connectionIds: filteredIds");
    expect(timeline).toContain("data-credit-scope={creditScopeLabel}");
    expect(timeline).toMatch(/providerFilter === "all" && accountFilter === "all"[\s\S]{0,120}translate\("All accounts"\)/);
    // A filter change must re-scope the cached summary without a refetch.
    expect(timeline).toContain("}, [filteredIds, connections]);");
  });

  it("distinguishes a missing cache from a filter with no expiring packs", () => {
    expect(timeline).toContain("creditCacheMissing");
    expect(timeline).toContain(': translate("No credits expiring in the next 7 days for the current filter")');
    expect(timeline).toContain(': translate("No accounts with recurring quota windows")');
    expect(timeline).not.toContain('translate(creditView ? "No credit expiry data yet — open the quota tracker once to cache it"');
  });

  it("offers a one-click reset to all accounts when the filter has no expiring packs", () => {
    expect(timeline).toMatch(/providerFilter !== "all" && onShowAllAccounts && \(/);
    expect(timeline).toContain('translate("View all accounts")');
    // The handler is a stable useCallback now (memoized toolbar/timeline).
    expect(tracker).toContain("onShowAllAccounts={handleShowAllAccounts}");
    expect(tracker).toContain("const handleShowAllAccounts = useCallback(() => {");
    expect(tracker).toMatch(/setProviderFilter\("all"\);[\s\S]{0,80}setAccountFilter\("all"\)/);
  });

  it("resolves each account row icon through the provider icon registry", () => {
    // The old src-only path bypassed ICON_ALIASES / Lobe SVGs, so icon-less
    // providers fell back to two-letter text such as MI / ME / LI.
    expect(timeline).toMatch(/<ProviderIcon[\s\S]{0,240}providerId=\{row\.provider\}/);
  });

  it("does not refetch the whole quota overview on every parent render", () => {
    // filteredIds is a fresh array on each render; keying the load effect by
    // its joined value keeps filter changes local to the scoping effect while
    // the refresh button (refreshKey) still forces a reload.
    expect(timeline).toMatch(/const filteredIdsKey = useMemo\(\(\) => filteredIds\.join\(/);
    expect(timeline).toMatch(/\}, \[refreshKey, filteredIdsKey\]\);/);
    expect(timeline).not.toMatch(/\}, \[refreshKey, filteredIds\]\);/);
  });
});
