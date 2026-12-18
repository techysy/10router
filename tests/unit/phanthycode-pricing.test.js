/**
 * PhanthyCode credit multiplier (积分倍率).
 *
 * Source of truth: GET /api/phanthy_code/models on a real account
 * (2026-12-15) publishes `pricing.input_credits_per_million_tokens`; the
 * official model picker renders a 倍率 column = 输入积分 ÷ 3000 (3000 credits
 * = the 1.00x reference, kimi-k3's catalogue price). Every row below was
 * cross-checked against the live payload AND the official picker's column.
 *
 * The three states the upstream UI distinguishes must stay distinguishable
 * here:
 *   - a published price   → the multiplier badge (0.04x … 1.67x),
 *   - a zero price        → the green `free` badge (tier "free"),
 *   - no published price  → NO badge (官网「价格暂不可用」).
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  PHANTHYCODE_MODELS,
  PHANTHYCODE_MULTIPLIER_BASE_CREDITS,
  phanthyCodeRateMultiplier,
} from "../../open-sse/config/phanthycode.js";
import { normalizePhanthyCodeModels } from "../../open-sse/services/phanthycodeModels.js";
import { mergePhanthyLivePricing } from "../../src/shared/utils/phanthyLivePricing.js";

const abs = (rel) => fileURLToPath(new URL(`../../${rel}`, import.meta.url));
const modalSrc = readFileSync(abs("src/shared/components/ModelSelectModal.js"), "utf8");
const pageSrc = readFileSync(abs("src/app/(dashboard)/dashboard/providers/[id]/page.js"), "utf8");

// 官网「倍率」列（2026-12-15 真号目录逐行核对 + 官网截图同值）
const OFFICIAL_MULTIPLIERS = {
  "deepseek-v4.1-flash-1017": 0.1,
  "glm-5.3": 0.38,
  "glm-5.3-flash": 0.04,
  "glm-5.4": 0.38,
  "kimi-k2.7-code": 0.31,
  "kimi-k3": 1,
  "kimi-k3.1-pro": 0.67,
  "Phai-A1": 0,
  "Phana-5.2f": 1.33,
  "Phana-5.5o": 0.67,
  "Phana-5.5s": 0.33,
  "Phano-6.1s": 0.33,
  "Phano-6.2a": 1.33,
  "Phano-6.2s": 0.33,
  "Phano-6.3a": 1.33,
  "Phano-6a": 1.67,
  "Phanthy-fast": 0,
  "Phanthy-pro": 0.33,
  "Phanthy-ultra": 0.67,
};

describe("PhanthyCode multiplier table", () => {
  it("covers every catalogue row with the officially published 倍率", () => {
    const table = Object.fromEntries(PHANTHYCODE_MODELS.map((m) => [m.id, m.rateMultiplier]));
    expect(table).toEqual(OFFICIAL_MULTIPLIERS);
  });

  it("converts credits to a two-decimal multiplier, never inventing a price", () => {
    expect(PHANTHYCODE_MULTIPLIER_BASE_CREDITS).toBe(3000);
    expect(phanthyCodeRateMultiplier(3000)).toBe(1);
    expect(phanthyCodeRateMultiplier(920)).toBe(0.31);
    expect(phanthyCodeRateMultiplier(5000)).toBe(1.67);
    expect(phanthyCodeRateMultiplier(0)).toBe(0);
    // No published price → null, NOT 0: a 0 badge would claim the model is free.
    expect(phanthyCodeRateMultiplier(null)).toBeNull();
    expect(phanthyCodeRateMultiplier(undefined)).toBeNull();
    expect(phanthyCodeRateMultiplier("")).toBeNull();
    expect(phanthyCodeRateMultiplier(-1)).toBeNull();
    expect(phanthyCodeRateMultiplier(Number.NaN)).toBeNull();
  });

  it("marks the limited-time free row apart from the standing free tier", () => {
    const byId = Object.fromEntries(PHANTHYCODE_MODELS.map((m) => [m.id, m]));
    // Phanthy-fast is 限时免费 upstream (pricing_version "limited_time_free")
    // → a promotion badge explains where the free ride comes from.
    expect(byId["Phanthy-fast"].rateMultiplier).toBe(0);
    expect(byId["Phanthy-fast"].promotion?.badge?.zh).toBe("限时免费");
    // Phai-A1 is the standing free tier (same pricing_version hash as the
    // paid rows) → no promotion badge.
    expect(byId["Phai-A1"].rateMultiplier).toBe(0);
    expect(byId["Phai-A1"].promotion).toBeUndefined();
  });
});

describe("PhanthyCode live catalog pricing", () => {
  const withPricing = (id, pricing) => ({
    schema_version: 1,
    models: [{ id, pricing, context_window: 1000000, limits: { max_output_tokens: 128000 } }],
  });

  it("maps published credits onto the multiplier", () => {
    const models = normalizePhanthyCodeModels(withPricing("glm-5.3", {
      unit: "points_per_1m_tokens",
      input_credits_per_million_tokens: 1140,
      output_credits_per_million_tokens: 3990,
      pricing_version: "a42d372ccf0b5dd13ecf71203521f9d2",
    }));
    expect(models[0].rateMultiplier).toBe(0.38);
    // Upstream publishes no pre-discount price → null, never invented.
    expect(models[0].originalRateMultiplier).toBeNull();
    expect(models[0].promotion).toBeNull();
  });

  it("keeps a zero price as a genuine free tier", () => {
    const models = normalizePhanthyCodeModels(withPricing("Phai-A1", {
      unit: "points_per_1m_tokens",
      input_credits_per_million_tokens: 0,
      output_credits_per_million_tokens: 0,
      pricing_version: "a42d372ccf0b5dd13ecf71203521f9d2",
    }));
    expect(models[0].rateMultiplier).toBe(0);
    expect(models[0].promotion).toBeNull();
  });

  it("flags the limited-time free marker with a promotion badge", () => {
    const models = normalizePhanthyCodeModels(withPricing("Phanthy-fast", {
      unit: "points_per_1m_tokens",
      input_credits_per_million_tokens: 0,
      output_credits_per_million_tokens: 0,
      pricing_version: "limited_time_free",
    }));
    expect(models[0].rateMultiplier).toBe(0);
    expect(models[0].promotion?.badge?.en).toBe("Limited-time free");
    expect(models[0].promotion?.badge?.zh).toBe("限时免费");
    expect(models[0].promotion?.active).toBe(true);
  });

  it("leaves an unpublished price null instead of claiming the model is free", () => {
    const models = normalizePhanthyCodeModels(withPricing("mystery", {
      unit: "points_per_1m_tokens",
      pricing_version: "a42d372ccf0b5dd13ecf71203521f9d2",
    }));
    expect(models[0].rateMultiplier).toBeNull();
    expect(models[0].originalRateMultiplier).toBeNull();
    expect(models[0].promotion).toBeNull();

    const noPricing = normalizePhanthyCodeModels(withPricing("mystery2", undefined));
    expect(noPricing[0].rateMultiplier).toBeNull();
  });
});

describe("PhanthyCode live overlay", () => {
  const staticRows = [
    { id: "glm-5.3", name: "glm-5.3", rateMultiplier: 0.38 },
    { id: "Phai-A1", name: "Phai-A1", rateMultiplier: 0 },
  ];

  it("lets the live catalogue win over the static snapshot", () => {
    const merged = mergePhanthyLivePricing(staticRows, [
      { id: "glm-5.3", name: "glm-5.3", rateMultiplier: 0.42, originalRateMultiplier: null, promotion: null },
    ]);
    expect(merged[0].rateMultiplier).toBe(0.42);
    expect(merged[1].rateMultiplier).toBe(0);
  });

  it("clears a stale static multiplier when the catalogue publishes no price", () => {
    const merged = mergePhanthyLivePricing(staticRows, [
      { id: "glm-5.3", rateMultiplier: null, originalRateMultiplier: null, promotion: null },
    ]);
    expect(merged[0].rateMultiplier).toBeNull();
  });

  it("keeps the static snapshot when there is no live catalogue", () => {
    expect(mergePhanthyLivePricing(staticRows, [])).toBe(staticRows);
    expect(mergePhanthyLivePricing(staticRows, null)).toBe(staticRows);
  });

  it("appends models the upstream added after the static snapshot", () => {
    const merged = mergePhanthyLivePricing(staticRows, [
      { id: "Phano-6.3a", name: "Phano-6.3a", rateMultiplier: 1.33, originalRateMultiplier: null, promotion: null },
    ]);
    expect(merged).toHaveLength(3);
    expect(merged[2]).toMatchObject({ id: "Phano-6.3a", rateMultiplier: 1.33 });
  });

  it("joins by bare model key even when the catalogue carries a provider prefix", () => {
    const merged = mergePhanthyLivePricing(staticRows, [
      { id: "phanthycode/glm-5.3", rateMultiplier: 0.42, originalRateMultiplier: null, promotion: null },
    ]);
    expect(merged[0].rateMultiplier).toBe(0.42);
  });
});

describe("PhanthyCode surfaces render the multiplier", () => {
  it("detail page overlays the live catalogue and keeps the static snapshot", () => {
    expect(pageSrc).toContain("mergePhanthyLivePricing(staticModels, liveModels)");
    // The live fetch must run for PhanthyCode too — otherwise the overlay
    // never sees a live row.
    expect(pageSrc).toMatch(/providerId !== "cursor" && !isQoderFamily && !isPhanthyFamily/);
  });

  it("model picker fetches the live catalogue and merges it into existing rows", () => {
    const live = modalSrc.match(/const LIVE_CATALOG_PROVIDERS\s*=\s*\[([^\]]+)\]/);
    expect(live).toBeTruthy();
    expect(live[1]).toContain('"phanthycode"');
    // The passthrough branch used to append live rows only, so every live
    // row whose id matched the static roster was dropped by the dedupe —
    // and with it the multiplier badge (the static roster and the live
    // catalogue carry the same ids). The merge must land ON the row.
    expect(modalSrc).toContain("const liveByValue = new Map(liveRows.map((m) => [m.value, m]));");
    expect(modalSrc).toMatch(/next\.isLive = true;/);
  });
});
