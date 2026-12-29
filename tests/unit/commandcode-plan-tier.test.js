import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import commandcode from "../../open-sse/providers/registry/commandcode.js";
import { getDefaultModel } from "../../open-sse/config/providerModels.js";
import { PLAN_TIER_BADGES, planTierBadge } from "../../src/shared/utils/planTier.js";

const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");
const MODEL_ROW = read("../../src/app/(dashboard)/dashboard/providers/[id]/ModelRow.js");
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
