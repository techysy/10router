import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import cn from "../../open-sse/providers/registry/codebuddy-cn.js";
import intl from "../../open-sse/providers/registry/codebuddy-intl.js";
import commandcode from "../../open-sse/providers/registry/commandcode.js";
import lobsterai from "../../open-sse/providers/registry/lobsterai.js";
import {
  MODEL_MODE_ORDER,
  computeModelModeToggle,
  detectMatchedModelMode,
  getAvailableModelModes,
  getModelModeStats,
  hasModelModeTags,
  isModelDiscounted,
  isModelInMode,
  isModelPromoFree,
  normalizeModelMode,
  pickDefaultModelMode,
} from "../../src/shared/utils/modelModes.js";

const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");
const MODEL_MODE_BAR = read("../../src/app/(dashboard)/dashboard/providers/[id]/ModelModeBar.js");
const PROVIDER_PAGE = read("../../src/app/(dashboard)/dashboard/providers/[id]/page.js");
const locales = {
  "zh-CN": JSON.parse(read("../../public/i18n/literals/zh-CN.json")),
  "zh-TW": JSON.parse(read("../../public/i18n/literals/zh-TW.json")),
};

// Frozen timestamps so dated promo tests never drift with wall-clock time.
const NOW_DEC_25 = Date.parse("2026-12-25T12:00:00+08:00");
const NOW_DEC_29 = Date.parse("2026-12-29T12:00:00+08:00");
const NOW_JAN_02 = Date.parse("2027-01-02T12:00:00+08:00");

describe("modelModes helpers & CodeBuddy CN/Intl catalogs", () => {
  it("normalizes known mode keys safely and rejects unknown values", () => {
    expect(MODEL_MODE_ORDER).toEqual(["standard", "promo_free", "discount", "sub_priority", "paid"]);
    expect(normalizeModelMode(" Paid ")).toBe("paid");
    expect(normalizeModelMode("SUB_PRIORITY")).toBe("sub_priority");
    expect(normalizeModelMode("enterprise")).toBeNull();
    expect(normalizeModelMode("__proto__")).toBeNull();
    expect(normalizeModelMode(null)).toBeNull();
  });

  it("activates only for providers carrying paidTier or subPriority flags", () => {
    expect(hasModelModeTags(cn.models)).toBe(true);
    expect(hasModelModeTags(intl.models)).toBe(true);
    expect(hasModelModeTags(lobsterai.models)).toBe(true);
    // Command Code uses cumulative planTier, not paidTier/subPriority.
    expect(hasModelModeTags(commandcode.models)).toBe(false);
    expect(getAvailableModelModes(commandcode.models, NOW_DEC_29)).toEqual([]);
    expect(getModelModeStats(commandcode.models, [], NOW_DEC_29)).toEqual([]);
    expect(hasModelModeTags([{ id: "plain-1" }, { id: "plain-2", rateMultiplier: 0 }])).toBe(false);
    expect(hasModelModeTags([])).toBe(false);
  });

  it("classifies CodeBuddy CN modes accurately", () => {
    expect(getAvailableModelModes(cn.models, NOW_DEC_29)).toEqual([
      "standard",
      "promo_free",
      "discount",
      "sub_priority",
    ]);

    const stats = getModelModeStats(cn.models, [], NOW_DEC_29);
    expect(stats.map((s) => [s.mode, s.enabled, s.total])).toEqual([
      ["standard", 15, 15],
      ["promo_free", 3, 3],
      ["discount", 3, 3],
      ["sub_priority", 5, 5],
    ]);

    // promoFree 只存截止时间 promoFreeUntil（不存起点），故 12-29 起算时
    // 2026-12-31–2027-01-14 的限免行均在有效窗内；1月15日后自动回落至仅剩 hy4-flash。
    expect(stats.find((s) => s.mode === "promo_free").ids).toEqual([
      "hy4-flash",
      "glm-5.3-flash",
      "deepseek-v4.1-flash",
    ]);
    const jan16Stats = getModelModeStats(cn.models, [], Date.parse("2027-01-16T12:00:00+08:00"));
    expect(jan16Stats.find((s) => s.mode === "promo_free").ids).toEqual(["hy4-flash"]);
    expect(stats.find((s) => s.mode === "discount").ids).toEqual([
      "glm-5.2",
      "deepseek-v4.1-flash",
      "deepseek-v4-pro",
    ]);
    expect(stats.find((s) => s.mode === "sub_priority").ids).toEqual([
      "glm-5.3",
      "glm-5.3-flash",
      "glm-5.4",
      "kimi-k3.1-pro",
      "kimi-k2.8-preview",
    ]);
    expect(pickDefaultModelMode(stats, null)).toBe("sub_priority");
  });

  it("classifies CodeBuddy Intl modes accurately across promo expiration dates", () => {
    expect(getAvailableModelModes(intl.models, NOW_DEC_29)).toEqual([
      "standard",
      "promo_free",
      "paid",
    ]);

    const dec25Stats = getModelModeStats(intl.models, [], NOW_DEC_25);
    expect(dec25Stats.find((s) => s.mode === "promo_free").ids).toEqual([
      "hy4-flash",
      "deepseek-v4.1-flash",
      "glm-5.3-flash",
      "kimi-k3.2-flash",
    ]);

    const dec29Stats = getModelModeStats(intl.models, [], NOW_DEC_29);
    expect(dec29Stats.map((s) => [s.mode, s.enabled, s.total])).toEqual([
      ["standard", 14, 14],
      ["promo_free", 3, 3],
      ["paid", 16, 16],
    ]);
    // promoFree 只存截止时间 promoFreeUntil（不存起点），故 12-29 起算时
    // 2026-12-31–2027-01-14 的限免行均在有效窗内；1月15日后自动回落至仅剩 hy4-flash。
    expect(dec29Stats.find((s) => s.mode === "promo_free").ids).toEqual([
      "hy4-flash",
      "deepseek-v4.1-flash",
      "glm-5.3-flash",
    ]);
    expect(dec29Stats.find((s) => s.mode === "paid").total).toBe(16);
    expect(pickDefaultModelMode(dec29Stats, null)).toBe("paid");

    const jan02Stats = getModelModeStats(intl.models, [], NOW_JAN_02);
    expect(jan02Stats.find((s) => s.mode === "promo_free").ids).toEqual([
      "hy4-flash",
      "deepseek-v4.1-flash",
      "glm-5.3-flash",
    ]);

    const jan16Stats = getModelModeStats(intl.models, [], Date.parse("2027-01-16T12:00:00+08:00"));
    expect(jan16Stats.find((s) => s.mode === "promo_free").ids).toEqual(["hy4-flash"]);
  });

  it("computes enable/only/disable deltas cleanly for both CodeBuddy lines", () => {
    // CodeBuddy CN: disabling sub_priority leaves standard (15/15) matched.
    const cnDisableSub = computeModelModeToggle(cn.models, [], "sub_priority", "disable", NOW_DEC_29);
    expect(cnDisableSub.enableIds).toEqual([]);
    expect(cnDisableSub.disableIds).toHaveLength(5);
    expect(detectMatchedModelMode(cn.models, cnDisableSub.disableIds, NOW_DEC_29)).toBe("standard");

    // CodeBuddy CN: re-enabling sub_priority turns all 5 back on.
    const cnEnableSub = computeModelModeToggle(cn.models, cnDisableSub.disableIds, "sub_priority", "enable", NOW_DEC_29);
    expect(cnEnableSub.enableIds).toEqual(cnDisableSub.disableIds);
    expect(cnEnableSub.disableIds).toEqual([]);

    // CodeBuddy CN: keeping only discount retains the 3 discounted models.
    const cnOnlyDiscount = computeModelModeToggle(cn.models, [], "discount", "only", NOW_DEC_29);
    expect(cnOnlyDiscount.enableIds).toEqual([]);
    expect(cnOnlyDiscount.disableIds).toHaveLength(17);
    expect(detectMatchedModelMode(cn.models, cnOnlyDiscount.disableIds, NOW_DEC_29)).toBe("discount");

    // CodeBuddy CN: keeping only promo_free retains the 3 active promo-free models.
    const cnOnlyFree = computeModelModeToggle(cn.models, [], "promo_free", "only", NOW_DEC_29);
    expect(cnOnlyFree.disableIds).toHaveLength(17);
    expect(detectMatchedModelMode(cn.models, cnOnlyFree.disableIds, NOW_DEC_29)).toBe("promo_free");

    // CodeBuddy Intl: disabling paid tier matches standard (14/14).
    const intlDisablePaid = computeModelModeToggle(intl.models, [], "paid", "disable", NOW_DEC_29);
    expect(intlDisablePaid.enableIds).toEqual([]);
    expect(intlDisablePaid.disableIds).toHaveLength(16);
    expect(detectMatchedModelMode(intl.models, intlDisablePaid.disableIds, NOW_DEC_29)).toBe("standard");
    expect(pickDefaultModelMode(getModelModeStats(intl.models, intlDisablePaid.disableIds, NOW_DEC_29), "standard")).toBe("standard");

    // CodeBuddy Intl: "only standard" from all-enabled produces the same delta as "disable paid".
    const intlOnlyStandard = computeModelModeToggle(intl.models, [], "standard", "only", NOW_DEC_29);
    expect(intlOnlyStandard).toEqual(intlDisablePaid);

    // CodeBuddy Intl: already-matched mode "only" is a no-op.
    expect(computeModelModeToggle(intl.models, intlDisablePaid.disableIds, "standard", "only", NOW_DEC_29)).toEqual({
      enableIds: [],
      disableIds: [],
    });

    // CodeBuddy Intl: "only promo_free" keeps only the 3 active promo-free models.
    const intlOnlyFree = computeModelModeToggle(intl.models, [], "promo_free", "only", NOW_DEC_29);
    expect(intlOnlyFree.disableIds).toHaveLength(27);
    expect(detectMatchedModelMode(intl.models, intlOnlyFree.disableIds, NOW_DEC_29)).toBe("promo_free");

    // CodeBuddy Intl: switching directly from standard match to paid match swaps sets atomically.
    const intlSwitchToPaid = computeModelModeToggle(intl.models, intlDisablePaid.disableIds, "paid", "only", NOW_DEC_29);
    expect(intlSwitchToPaid.enableIds).toHaveLength(16);
    expect(intlSwitchToPaid.disableIds).toHaveLength(14);
  });

  it("handles overlapping mode flags and invalid inputs safely", () => {
    const mixed = [
      { id: "m-free", rateMultiplier: 0 },
      { id: "m-both", paidTier: true, subPriority: true, discountNote: "限时85折" },
      { id: "m-paid", paidTier: true },
    ];
    expect(isModelPromoFree(mixed[0], NOW_DEC_29)).toBe(true);
    expect(isModelDiscounted(mixed[1])).toBe(true);
    expect(isModelInMode(mixed[1], "paid", NOW_DEC_29)).toBe(true);
    expect(isModelInMode(mixed[1], "sub_priority", NOW_DEC_29)).toBe(true);
    expect(isModelInMode(mixed[1], "standard", NOW_DEC_29)).toBe(false);
    expect(detectMatchedModelMode(mixed, ["m-paid"], NOW_DEC_29)).toBeNull();
    expect(computeModelModeToggle(mixed, [], "sub_priority", "only", NOW_DEC_29)).toEqual({
      enableIds: [],
      disableIds: ["m-free", "m-paid"],
    });
    expect(computeModelModeToggle(mixed, [], "unknown", "only", NOW_DEC_29)).toEqual({ enableIds: [], disableIds: [] });
    expect(computeModelModeToggle(mixed, [], "paid", "unknown", NOW_DEC_29)).toEqual({ enableIds: [], disableIds: [] });
  });

  it("wires ModelModeBar, provider page, semantic theme tokens, and i18n keys", () => {
    expect(MODEL_MODE_BAR).toContain("if (stats.length === 0) return null;");
    expect(MODEL_MODE_BAR).toContain("computeModelModeToggle");
    expect(MODEL_MODE_BAR).toContain("detectMatchedModelMode");
    expect(MODEL_MODE_BAR).toContain("pickDefaultModelMode");
    expect(MODEL_MODE_BAR).toContain("ui-tone-success");
    expect(MODEL_MODE_BAR).toContain("ui-btn-retry-primary");
    expect(MODEL_MODE_BAR).toContain("ui-btn-retry-danger");
    expect(MODEL_MODE_BAR).not.toMatch(/\b(?:bg|text|border)-(?:red|green|blue|amber|yellow|emerald|rose|cyan|slate|zinc|gray)-\d{2,3}\b/);

    expect(PROVIDER_PAGE).toContain('import ModelModeBar from "./ModelModeBar";');
    expect(PROVIDER_PAGE).toContain("<ModelModeBar");

    for (const key of [
      "Model mode",
      "Standard",
      "Free / Promo",
      "Discount",
      "Current mode",
      "Enable {mode}",
      "Only {mode}",
      "Disable {mode}",
      "Paid tier",
      "Sub priority",
    ]) {
      expect(typeof locales["zh-CN"][key], `zh-CN missing ${key}`).toBe("string");
      expect(locales["zh-CN"][key].length).toBeGreaterThan(0);
      expect(typeof locales["zh-TW"][key], `zh-TW missing ${key}`).toBe("string");
      expect(locales["zh-TW"][key].length).toBeGreaterThan(0);
    }
    expect(locales["zh-TW"]["Standard"]).toBe("常規");
    expect(locales["zh-TW"]["Free / Promo"]).toBe("免費/限免");
    expect(locales["zh-TW"]["Enable {mode}"]).toBe("啟用 {mode}");
    expect(locales["zh-TW"]["Disable {mode}"]).toBe("停用 {mode}");
  });
});
