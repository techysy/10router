import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import REGISTRY from "../../open-sse/providers/registry/index.js";
import tokenharbor from "../../open-sse/providers/registry/tokenharbor.js";
import commandcode from "../../open-sse/providers/registry/commandcode.js";
import {
  computeModelModeToggle,
  detectMatchedModelMode,
  getAvailableModelModes,
  getModelModeStats,
  hasBillingTierSplit,
  hasModelModeTags,
  pickDefaultModelMode,
} from "../../src/shared/utils/modelModes.js";

const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");
const MODEL_MODE_BAR = read("../../src/app/(dashboard)/dashboard/providers/[id]/ModelModeBar.js");
const MODEL_ROW = read("../../src/app/(dashboard)/dashboard/providers/[id]/ModelRow.js");
const locales = {
  "zh-CN": JSON.parse(read("../../public/i18n/literals/zh-CN.json")),
  "zh-TW": JSON.parse(read("../../public/i18n/literals/zh-TW.json")),
};

const NOW_DEC_29 = Date.parse("2026-12-29T18:00:00+08:00");

describe("Token Harbor billingTier & ModelModeBar integration", () => {
  it("activates billingTier split only when both free and paid rows exist", () => {
    expect(hasBillingTierSplit(tokenharbor.models)).toBe(true);
    expect(hasBillingTierSplit([])).toBe(false);
    expect(hasBillingTierSplit([{ id: "only-free", billingTier: "free" }])).toBe(false);
    expect(hasBillingTierSplit([{ id: "only-paid", billingTier: "paid" }])).toBe(false);
    expect(hasBillingTierSplit([{ id: "plain-1" }, { id: "plain-2:free", rateMultiplier: 0 }])).toBe(false);
    expect(hasBillingTierSplit(commandcode.models)).toBe(false);
  });

  it("limits ModelModeBar activation across the full registry to explicitly tagged providers", () => {
    const activeIds = REGISTRY
      .filter((entry) => hasModelModeTags(entry.models || []))
      .map((entry) => entry.id)
      .sort();

    expect(activeIds).toEqual([
      "codebuddy-cn",
      "codebuddy-intl",
      "gemini",
      "lobsterai",
      "tokenharbor",
      "trae",
      "trae-cn",
    ]);
  });

  it("keeps Token Harbor metadata honest against the official model catalog", () => {
    expect(tokenharbor.models).toHaveLength(31);
    expect(tokenharbor.models[0]).toMatchObject({
      id: "deepseek-v4.1-flash:free",
      billingTier: "free",
      rateMultiplier: 0,
    });
    expect(tokenharbor.models[1]).toMatchObject({
      id: "mimo-v2.6-flash:free",
      billingTier: "free",
      rateMultiplier: 0,
    });

    const freeRows = tokenharbor.models.filter((m) => m.billingTier === "free");
    const paidRows = tokenharbor.models.filter((m) => m.billingTier === "paid");
    expect(freeRows).toHaveLength(2);
    expect(paidRows).toHaveLength(29);

    // Only qwen4-max carries the stricter paidOnly lock flag from the official site.
    const lockedRows = tokenharbor.models.filter((m) => m.paidTier === true);
    expect(lockedRows.map((m) => m.id)).toEqual(["qwen4-max"]);

    // Official off-peak 50% discount rows.
    const discountedRows = tokenharbor.models.filter((m) => Boolean(m.discountNote));
    expect(discountedRows.map((m) => m.id)).toEqual([
      "deepseek-v4-pro",
      "deepseek-v4.1-flash-1214",
    ]);
  });

  it("classifies Token Harbor into promo_free (2), discount (2), and paid (29) without a redundant standard pill", () => {
    expect(getAvailableModelModes(tokenharbor.models, NOW_DEC_29)).toEqual([
      "promo_free",
      "discount",
      "paid",
    ]);

    const stats = getModelModeStats(tokenharbor.models, [], NOW_DEC_29);
    expect(stats.map((s) => [s.mode, s.enabled, s.total])).toEqual([
      ["promo_free", 2, 2],
      ["discount", 2, 2],
      ["paid", 29, 29],
    ]);
    expect(stats.find((s) => s.mode === "promo_free").ids).toEqual([
      "deepseek-v4.1-flash:free",
      "mimo-v2.6-flash:free",
    ]);
    expect(stats.find((s) => s.mode === "discount").ids).toEqual([
      "deepseek-v4-pro",
      "deepseek-v4.1-flash-1214",
    ]);
    expect(pickDefaultModelMode(stats, null)).toBe("paid");
  });

  it("computes atomic enable/only/disable deltas cleanly for Token Harbor", () => {
    const disablePaid = computeModelModeToggle(tokenharbor.models, [], "paid", "disable", NOW_DEC_29);
    expect(disablePaid.enableIds).toEqual([]);
    expect(disablePaid.disableIds).toHaveLength(29);
    expect(detectMatchedModelMode(tokenharbor.models, disablePaid.disableIds, NOW_DEC_29)).toBe("promo_free");

    const onlyFree = computeModelModeToggle(tokenharbor.models, [], "promo_free", "only", NOW_DEC_29);
    expect(onlyFree).toEqual(disablePaid);

    const onlyDiscount = computeModelModeToggle(tokenharbor.models, [], "discount", "only", NOW_DEC_29);
    expect(onlyDiscount.enableIds).toEqual([]);
    expect(onlyDiscount.disableIds).toHaveLength(29);
    expect(detectMatchedModelMode(tokenharbor.models, onlyDiscount.disableIds, NOW_DEC_29)).toBe("discount");

    const enablePaid = computeModelModeToggle(tokenharbor.models, disablePaid.disableIds, "paid", "enable", NOW_DEC_29);
    expect(enablePaid.enableIds).toEqual(disablePaid.disableIds);
    expect(enablePaid.disableIds).toEqual([]);

    const switchFreeToPaid = computeModelModeToggle(tokenharbor.models, disablePaid.disableIds, "paid", "only", NOW_DEC_29);
    expect(switchFreeToPaid.enableIds).toHaveLength(29);
    expect(switchFreeToPaid.disableIds).toEqual([
      "deepseek-v4.1-flash:free",
      "mimo-v2.6-flash:free",
    ]);
    expect(detectMatchedModelMode(tokenharbor.models, switchFreeToPaid.disableIds, NOW_DEC_29)).toBe("paid");
  });

  it("places unannotated dynamically fetched rows under standard without losing them", () => {
    const withLive = [
      ...tokenharbor.models,
      { id: "live-untagged-model", name: "Live Untagged" },
    ];
    expect(getAvailableModelModes(withLive, NOW_DEC_29)).toEqual([
      "standard",
      "promo_free",
      "discount",
      "paid",
    ]);
    const stats = getModelModeStats(withLive, [], NOW_DEC_29);
    expect(stats.find((s) => s.mode === "standard").ids).toEqual(["live-untagged-model"]);
  });

  it("wires ModelRow, ModelModeBar, semantic theme classes, and existing i18n literals", () => {
    expect(MODEL_MODE_BAR).toContain('billingTier: PropTypes.oneOf(["free", "paid"])');
    expect(MODEL_MODE_BAR).not.toMatch(/\b(?:bg|text|border)-(?:red|green|blue|amber|yellow|emerald|rose|cyan|slate|zinc|gray)-\d{2,3}\b/);

    expect(MODEL_ROW).toContain('model.billingTier === "paid" && !model.paidTier');
    expect(MODEL_ROW).toContain('translate("Paid")');
    expect(MODEL_ROW).toContain("model.discountNote && displayMultiplier === null && !nightFreeNow");
    expect(MODEL_ROW).toContain('billingTier: PropTypes.oneOf(["free", "paid"])');

    for (const key of ["Paid", "Paid tier", "Free / Promo", "Discount", "Model mode"]) {
      expect(typeof locales["zh-CN"][key], `zh-CN missing ${key}`).toBe("string");
      expect(typeof locales["zh-TW"][key], `zh-TW missing ${key}`).toBe("string");
    }
    expect(locales["zh-CN"]["Paid"]).toBe("付费");
    expect(locales["zh-TW"]["Paid"]).toBe("付費");
  });
});
