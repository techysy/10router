import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import commandcode from "../../open-sse/providers/registry/commandcode.js";
import { getDefaultModel } from "../../open-sse/config/providerModels.js";
import {
  PLAN_TIER_BADGES,
  PLAN_TIER_ORDER,
  computePlanTierFreeToggle,
  computePlanTierToggle,
  detectMatchedPlanTier,
  getAvailablePlanTiers,
  getIncludedPlanTiers,
  getPlanTierFreeStats,
  getPlanTierStats,
  getPlanTiersFrom,
  isPlanTierFree,
  isPlanTierFreeMatched,
  isPlanTierIncluded,
  normalizePlanTier,
  planTierBadge,
  planTierRank,
} from "../../src/shared/utils/planTier.js";
import { PROVIDER_PRICING, getPricingForModel } from "../../open-sse/providers/pricing.js";

const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");
const MODEL_ROW = read("../../src/app/(dashboard)/dashboard/providers/[id]/ModelRow.js");
const PLAN_TIER_BAR = read("../../src/app/(dashboard)/dashboard/providers/[id]/PlanTierBar.js");
const PROVIDER_PAGE = read("../../src/app/(dashboard)/dashboard/providers/[id]/page.js");
const DISABLED_ROUTE = read("../../src/app/api/models/disabled/route.js");
const locales = {
  "zh-CN": JSON.parse(read("../../public/i18n/literals/zh-CN.json")),
  "zh-TW": JSON.parse(read("../../public/i18n/literals/zh-TW.json")),
};

const VALID_TIERS = new Set(Object.keys(PLAN_TIER_BADGES));

describe("commandcode registry catalog & planTier tags", () => {
  it("lists all 119 live chat models without duplicates", () => {
    const ids = commandcode.models.map((m) => m.id);
    expect(ids).toHaveLength(119);
    expect(new Set(ids).size).toBe(119);
  });

  it("keeps a Go-tier model at models[0] for API key validation pings", () => {
    const first = commandcode.models[0];
    expect(first.id).toBe("deepseek/deepseek-v4.1-flash");
    expect(first.planTier).toBe("go");
    expect(getDefaultModel("commandcode")).toBe("deepseek/deepseek-v4.1-flash");
  });

  it("tags every model with a valid official planTier and matches tier counts", () => {
    const counts = { go: 0, goat: 0, pro: 0, max: 0 };
    for (const m of commandcode.models) {
      expect([m.id, VALID_TIERS.has(m.planTier)]).toEqual([m.id, true]);
      counts[m.planTier] += 1;
    }
    expect(counts).toEqual({
      go: 70,
      goat: 16,
      pro: 19,
      max: 14,
    });
  });

  it("does not include archived models or headless-only decision models", () => {
    const ids = new Set(commandcode.models.map((m) => m.id));
    for (const removed of [
      "meta/muse-spark-1.2-contributor",
      "minimax/minimax-m2.7-free",
      "minimax/minimax-m3-free",
      "moonshotai/Kimi-K2.6",
      "poolside/laguna-s-2.1-free",
      "xiaomi/mimo-v2.5",
      "xiaomi/mimo-v2.5-pro",
      "typesafe/jev",
      "typesafe/jev-1.14.0",
      "subquadratic/subq-snap-1.3",
    ]) {
      expect(ids.has(removed)).toBe(false);
    }
  });

  it("marks the four official free deals with rateMultiplier 0 and promoFreeNote", () => {
    const freeIds = commandcode.models
      .filter((m) => m.rateMultiplier === 0)
      .map((m) => m.id)
      .sort();
    expect(freeIds).toEqual([
      "recursive/flint-v1.1:free",
      "reflection/beam-contributor:free",
      "stealth/crux-alpha:free",
      "stealth/glyph-cluster:free",
    ]);
    for (const id of freeIds) {
      const m = commandcode.models.find((x) => x.id === id);
      expect(m.planTier).toBe("go");
      expect(typeof m.promoFreeNote).toBe("string");
      expect(m.promoFreeNote.length).toBeGreaterThan(0);
    }
  });

  it("keeps planTier separate from paidTier lock flag", () => {
    expect(commandcode.models.some((m) => m.paidTier === true)).toBe(false);
  });
});

describe("planTier badge helper & ModelRow contract", () => {
  it("maps known tiers case-insensitively and returns null for unknown values", () => {
    expect(planTierBadge("go")).toEqual({ label: "Go", variant: "default" });
    expect(planTierBadge("GOAT")).toEqual({ label: "GOAT", variant: "info" });
    expect(planTierBadge(" Pro ")).toEqual({ label: "Pro", variant: "primary" });
    expect(planTierBadge("max")).toEqual({ label: "Max", variant: "warning", icon: "workspace_premium" });
    expect(planTierBadge("enterprise")).toBeNull();
    expect(planTierBadge(null)).toBeNull();
    expect(planTierBadge(undefined)).toBeNull();
  });

  it("renders planTier badge independently in ModelRow with propTypes", () => {
    expect(MODEL_ROW).toContain('import { planTierBadge } from "@/shared/utils/planTier";');
    expect(MODEL_ROW).toContain("planTierBadge(model.planTier)");
    expect(MODEL_ROW).toContain("planTier && (");
    expect(MODEL_ROW).toContain('translate("Minimum plan")');
    expect(MODEL_ROW).toContain('planTier: PropTypes.oneOf(["go", "goat", "pro", "max"])');
  });

  it("has Minimum plan translations in zh-CN and zh-TW", () => {
    expect(locales["zh-CN"]["Minimum plan"]).toBe("最低套餐");
    expect(locales["zh-TW"]["Minimum plan"]).toBe("最低方案");
    expect(locales["zh-TW"]["Minimum plan"]).not.toBe(locales["zh-CN"]["Minimum plan"]);
  });
});

describe("planTier inclusion helpers & toggle calculations", () => {
  it("defines canonical lowest-to-highest tier order and inclusion semantics", () => {
    expect(PLAN_TIER_ORDER).toEqual(["go", "goat", "pro", "max"]);
    expect(normalizePlanTier(" Pro ")).toBe("pro");
    expect(normalizePlanTier("GOAT")).toBe("goat");
    expect(normalizePlanTier("enterprise")).toBeNull();
    expect(normalizePlanTier("__proto__")).toBeNull();
    expect(planTierRank("go")).toBe(0);
    expect(planTierRank("goat")).toBe(1);
    expect(planTierRank("pro")).toBe(2);
    expect(planTierRank("max")).toBe(3);
    expect(planTierRank("unknown")).toBe(-1);

    expect(isPlanTierIncluded("go", "pro")).toBe(true);
    expect(isPlanTierIncluded("goat", "pro")).toBe(true);
    expect(isPlanTierIncluded("pro", "pro")).toBe(true);
    expect(isPlanTierIncluded("max", "pro")).toBe(false);
    expect(isPlanTierIncluded("go", "unknown")).toBe(false);
    expect(isPlanTierIncluded("unknown", "max")).toBe(false);

    expect(getIncludedPlanTiers("pro")).toEqual(["go", "goat", "pro"]);
    expect(getIncludedPlanTiers("max")).toEqual(["go", "goat", "pro", "max"]);
    expect(getIncludedPlanTiers("bad")).toEqual([]);
    expect(getPlanTiersFrom("pro")).toEqual(["pro", "max"]);
    expect(getPlanTiersFrom("go")).toEqual(["go", "goat", "pro", "max"]);
    expect(getPlanTiersFrom("bad")).toEqual([]);
  });

  it("discovers available tiers in canonical order and ignores providers without planTier", () => {
    expect(getAvailablePlanTiers(commandcode.models)).toEqual(["go", "goat", "pro", "max"]);
    expect(getAvailablePlanTiers([{ id: "m-pro", planTier: "Pro" }, { id: "m-go", planTier: "go" }])).toEqual(["go", "pro"]);
    expect(getAvailablePlanTiers([{ id: "plain-1" }, { id: "plain-2" }])).toEqual([]);
    expect(getAvailablePlanTiers([])).toEqual([]);
    expect(getPlanTierStats([{ id: "plain-1" }], [])).toEqual([]);
    expect(detectMatchedPlanTier([{ id: "plain-1" }], [])).toBeNull();
  });

  it("computes cumulative enable/only/disable deltas on the full 119-model catalog", () => {
    const allIds = commandcode.models.map((m) => m.id);

    // Starting with all models disabled, enabling Pro & below unlocks 70 + 16 + 19 = 105 models.
    const enablePro = computePlanTierToggle(commandcode.models, allIds, "pro", "enable_up_to");
    expect(enablePro.enableIds).toHaveLength(105);
    expect(enablePro.disableIds).toEqual([]);

    // Starting with all enabled, "only_up_to" Pro keeps 105 and disables 14 Max models.
    const onlyPro = computePlanTierToggle(commandcode.models, [], "pro", "only_up_to");
    expect(onlyPro.enableIds).toEqual([]);
    expect(onlyPro.disableIds).toHaveLength(14);
    expect(detectMatchedPlanTier(commandcode.models, onlyPro.disableIds)).toBe("pro");

    // "only_up_to" GOAT keeps 70 + 16 = 86 and disables 19 + 14 = 33 models.
    const onlyGoat = computePlanTierToggle(commandcode.models, [], "goat", "only_up_to");
    expect(onlyGoat.disableIds).toHaveLength(33);
    expect(detectMatchedPlanTier(commandcode.models, onlyGoat.disableIds)).toBe("goat");

    // Disabling Pro & above from all-enabled disables 19 + 14 = 33 models.
    const disableFromPro = computePlanTierToggle(commandcode.models, [], "pro", "disable_from");
    expect(disableFromPro.enableIds).toEqual([]);
    expect(disableFromPro.disableIds).toHaveLength(33);
    expect(detectMatchedPlanTier(commandcode.models, disableFromPro.disableIds)).toBe("goat");

    // Applying "only_up_to" on an already matched tier is a no-op.
    expect(computePlanTierToggle(commandcode.models, onlyPro.disableIds, "pro", "only_up_to")).toEqual({
      enableIds: [],
      disableIds: [],
    });

    // Upgrading from GOAT match to Max match enables the 33 disabled models and disables none.
    const upgradeToMax = computePlanTierToggle(commandcode.models, onlyGoat.disableIds, "max", "only_up_to");
    expect(upgradeToMax.enableIds).toHaveLength(33);
    expect(upgradeToMax.disableIds).toEqual([]);
  });

  it("leaves untagged models and unrelated manual overrides intact", () => {
    const mixed = [
      { id: "m-go-1", planTier: "go" },
      { id: "m-go-2", planTier: "go" },
      { id: "m-goat", planTier: "goat" },
      { id: "m-pro", planTier: "pro" },
      { id: "m-max", planTier: "max" },
      { id: "m-untagged" },
    ];

    // Manual override inside Go breaks exact match detection.
    const stats = getPlanTierStats(mixed, ["m-go-2", "m-pro", "m-max", "m-untagged"]);
    expect(stats.map((s) => [s.tier, s.enabled, s.disabled, s.total])).toEqual([
      ["go", 1, 1, 2],
      ["goat", 1, 0, 1],
      ["pro", 0, 1, 1],
      ["max", 0, 1, 1],
    ]);
    expect(detectMatchedPlanTier(mixed, ["m-go-2", "m-pro", "m-max"])).toBeNull();

    // enable_up_to Pro enables missing Go + Pro without touching Max or untagged.
    expect(computePlanTierToggle(mixed, ["m-go-2", "m-pro", "m-max", "m-untagged"], "pro", "enable_up_to")).toEqual({
      enableIds: ["m-go-2", "m-pro"],
      disableIds: [],
    });

    // disable_from Pro disables Pro + Max without touching Go/GOAT or untagged.
    expect(computePlanTierToggle(mixed, ["m-go-2"], "pro", "disable_from")).toEqual({
      enableIds: [],
      disableIds: ["m-pro", "m-max"],
    });

    // Invalid tier / mode safely return empty deltas.
    expect(computePlanTierToggle(mixed, [], "enterprise", "only_up_to")).toEqual({ enableIds: [], disableIds: [] });
    expect(computePlanTierToggle(mixed, [], "pro", "unknown_mode")).toEqual({ enableIds: [], disableIds: [] });
  });

  it("wires PlanTierBar, provider page, PATCH API, theme tokens, and i18n keys", () => {
    expect(PLAN_TIER_BAR).toContain("if (stats.length === 0) return null;");
    expect(PLAN_TIER_BAR).toContain("computePlanTierToggle");
    expect(PLAN_TIER_BAR).toContain("detectMatchedPlanTier");
    expect(PLAN_TIER_BAR).toContain("ui-tone-success");
    expect(PLAN_TIER_BAR).toContain("ui-btn-retry-primary");
    expect(PLAN_TIER_BAR).toContain("ui-btn-retry-danger");
    // Ensure PlanTierBar uses semantic theme tokens instead of fixed Tailwind color palettes.
    expect(PLAN_TIER_BAR).not.toMatch(/\b(?:bg|text|border)-(?:red|green|blue|amber|yellow|emerald|rose|cyan|slate|zinc|gray)-\d{2,3}\b/);

    expect(PROVIDER_PAGE).toContain('import PlanTierBar from "./PlanTierBar";');
    expect(PROVIDER_PAGE).toContain("handleApplyPlanTierToggle");
    expect(PROVIDER_PAGE).toContain('method: "PATCH"');
    expect(DISABLED_ROUTE).toContain("export async function PATCH(request)");
    expect(DISABLED_ROUTE).toContain("updateDisabledModels");

    for (const key of [
      "Plan tier",
      "Includes",
      "Current plan",
      "Enable {tier} & below",
      "Only {tier} & below",
      "Disable {tier} & above",
      "Failed to update plan tier models",
      "Free",
      "Enable {mode}",
      "Only {mode}",
      "Disable {mode}",
    ]) {
      expect(typeof locales["zh-CN"][key]).toBe("string");
      expect(locales["zh-CN"][key].length).toBeGreaterThan(0);
      expect(typeof locales["zh-TW"][key]).toBe("string");
      expect(locales["zh-TW"][key].length).toBeGreaterThan(0);
    }
  });
});

describe("planTier free filter & Command Code official pricing", () => {
  it("exposes orthogonal Free filter stats and atomic enable/only/disable deltas", () => {
    const freeIds = [
      "recursive/flint-v1.1:free",
      "reflection/beam-contributor:free",
      "stealth/crux-alpha:free",
      "stealth/glyph-cluster:free",
    ];
    const freeStats = getPlanTierFreeStats(commandcode.models, []);
    expect(freeStats).toMatchObject({
      key: "free",
      labelKey: "Free",
      icon: "redeem",
      toneClass: "ui-tone-success",
      total: 4,
      enabled: 4,
      disabled: 0,
      ids: freeIds,
    });
    expect(isPlanTierFreeMatched(commandcode.models, [])).toBe(false);

    // "only" keeps the 4 free deals enabled and disables the remaining 115 models.
    const onlyFree = computePlanTierFreeToggle(commandcode.models, [], "only");
    expect(onlyFree.enableIds).toEqual([]);
    expect(onlyFree.disableIds).toHaveLength(115);
    expect(isPlanTierFreeMatched(commandcode.models, onlyFree.disableIds)).toBe(true);
    expect(detectMatchedPlanTier(commandcode.models, onlyFree.disableIds)).toBeNull();

    // Already-matched "only" is a no-op.
    expect(computePlanTierFreeToggle(commandcode.models, onlyFree.disableIds, "only")).toEqual({
      enableIds: [],
      disableIds: [],
    });

    // "disable" turns off all 4 free models without touching paid models.
    const disableFree = computePlanTierFreeToggle(commandcode.models, [], "disable");
    expect(disableFree.enableIds).toEqual([]);
    expect(disableFree.disableIds).toEqual(freeIds);

    // "enable" turns the 4 disabled free models back on without touching others.
    const enableFree = computePlanTierFreeToggle(commandcode.models, disableFree.disableIds, "enable");
    expect(enableFree.enableIds).toEqual(freeIds);
    expect(enableFree.disableIds).toEqual([]);

    // Active promoFreeUntil window counts as free; expired window does not.
    const now = Date.parse("2026-12-30T12:00:00Z");
    const promoModel = { id: "m-promo", planTier: "go", rateMultiplier: 1, promoFreeUntil: "2027-01-05T00:00:00Z" };
    const expiredModel = { id: "m-exp", planTier: "go", rateMultiplier: 1, promoFreeUntil: "2026-12-01T00:00:00Z" };
    expect(isPlanTierFree(promoModel, now)).toBe(true);
    expect(isPlanTierFree(expiredModel, now)).toBe(false);

    // Providers without planTier or without free models return null and leave rows untouched.
    expect(getPlanTierFreeStats([{ id: "plain:free", rateMultiplier: 0 }], [])).toBeNull();
    expect(getPlanTierFreeStats([{ id: "paid", planTier: "go" }], [])).toBeNull();
    expect(computePlanTierFreeToggle(
      [{ id: "f", planTier: "go", rateMultiplier: 0 }, { id: "p", planTier: "pro" }, { id: "untagged" }],
      [],
      "only",
    )).toEqual({ enableIds: [], disableIds: ["p"] });
    expect(computePlanTierFreeToggle(commandcode.models, [], "unknown")).toEqual({ enableIds: [], disableIds: [] });
  });

  it("wires the Free pill into PlanTierBar with existing theme tokens and propTypes", () => {
    expect(PLAN_TIER_BAR).toContain("getPlanTierFreeStats");
    expect(PLAN_TIER_BAR).toContain("isPlanTierFreeMatched");
    expect(PLAN_TIER_BAR).toContain("computePlanTierFreeToggle");
    expect(PLAN_TIER_BAR).toContain("rateMultiplier: PropTypes.number");
    expect(PLAN_TIER_BAR).toContain("promoFreeUntil: PropTypes.string");
    expect(PLAN_TIER_BAR).toContain('formatModeTemplate("Enable {mode}", freeLabel)');
    expect(PLAN_TIER_BAR).toContain('formatModeTemplate("Only {mode}", freeLabel)');
    expect(PLAN_TIER_BAR).toContain('formatModeTemplate("Disable {mode}", freeLabel)');
  });

  it("provides official Command Code PROVIDER_PRICING overrides for all 119 chat models", () => {
    const table = PROVIDER_PRICING.commandcode;
    expect(table).toBeTruthy();
    expect(Object.keys(table)).toHaveLength(119);

    for (const model of commandcode.models) {
      const entry = table[model.id];
      expect(entry, `missing PROVIDER_PRICING.commandcode["${model.id}"]`).toBeTruthy();
      expect(typeof entry.input).toBe("number");
      expect(typeof entry.output).toBe("number");
      expect(getPricingForModel("commandcode", model.id)).toBe(entry);
    }

    // All 4 official free deals resolve to $0 across every token bucket.
    for (const freeId of [
      "recursive/flint-v1.1:free",
      "reflection/beam-contributor:free",
      "stealth/crux-alpha:free",
      "stealth/glyph-cluster:free",
    ]) {
      expect(getPricingForModel("commandcode", freeId)).toEqual({
        input: 0,
        output: 0,
        cached: 0,
        reasoning: 0,
        cache_creation: 0,
      });
    }

    // Spot-check key overrides that previously fell through to generic patterns or wrong rates.
    expect(getPricingForModel("commandcode", "claude-haiku-5-5")).toMatchObject({ input: 0.1, output: 0.5, cached: 0.01, cache_creation: 0.125 });
    expect(getPricingForModel("commandcode", "deepseek/deepseek-v4.1-flash")).toMatchObject({ input: 0.15, output: 0.6, cached: 0.003 });
    expect(getPricingForModel("commandcode", "deepseek/deepseek-v4.1-flash-ultrafast")).toMatchObject({ input: 1.2, output: 4.8, cached: 0.024 });
    expect(getPricingForModel("commandcode", "Qwen/Qwen3.8-Max-Prime")).toMatchObject({ input: 4, output: 12, cached: 0.5, cache_creation: 5 });
    expect(getPricingForModel("commandcode", "google/gemini-4-argon")).toMatchObject({ input: 4, output: 20, cached: 0.2 });
    expect(getPricingForModel("commandcode", "gpt-5.3-codex")).toMatchObject({ input: 2, output: 8, cached: 0.5, cache_creation: 0 });
    expect(getPricingForModel("commandcode", "MiniMaxAI/MiniMax-M3")).toMatchObject({ input: 0.3, output: 1.2, cached: 0.06 });
  });
});
