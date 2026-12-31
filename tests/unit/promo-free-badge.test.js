import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { isPromoFree, promoFreeUntilMs } from "../../src/shared/utils/promoFree.js";
import { promotionBadgeNote } from "../../src/shared/utils/offPeak.js";
import intl from "../../open-sse/providers/registry/codebuddy-intl.js";
import cn from "../../open-sse/providers/registry/codebuddy-cn.js";
import intlQoder from "../../open-sse/providers/registry/qoder.js";
import cnQoder from "../../open-sse/providers/registry/qoder-cn.js";

const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");
const MODEL_ROW = read("../../src/app/(dashboard)/dashboard/providers/[id]/ModelRow.js");

describe("promoFree / promoFreeUntil", () => {
  const model = { rateMultiplier: 0.03, promoFreeUntil: "2026-09-24" };

  it("is free before the window closes and not free after", () => {
    expect(isPromoFree(model, Date.parse("2026-09-10T00:00:00Z"))).toBe(true);
    expect(isPromoFree(model, Date.parse("2026-09-23T23:59:59Z"))).toBe(true);
    // the stored date is the first instant it is NO LONGER free (UTC midnight)
    expect(isPromoFree(model, Date.parse("2026-09-24T00:00:00Z"))).toBe(false);
    expect(isPromoFree(model, Date.parse("2026-09-25T12:00:00Z"))).toBe(false);
  });

  it("treats a missing or unusable value as no promo, never as free forever", () => {
    expect(promoFreeUntilMs({})).toBeNull();
    expect(promoFreeUntilMs({ promoFreeUntil: "" })).toBeNull();
    expect(promoFreeUntilMs({ promoFreeUntil: "   " })).toBeNull();
    expect(promoFreeUntilMs({ promoFreeUntil: "not-a-date" })).toBeNull();
    expect(promoFreeUntilMs({ promoFreeUntil: 20260924 })).toBeNull();
    expect(promoFreeUntilMs(undefined)).toBeNull();
    expect(isPromoFree({ promoFreeUntil: "not-a-date" })).toBe(false);
  });

  it("resolves a bare ISO date at UTC midnight", () => {
    expect(promoFreeUntilMs({ promoFreeUntil: "2026-09-24" })).toBe(Date.parse("2026-09-24T00:00:00Z"));
  });
});

describe("codebuddy intl Hy4 free-now promo", () => {
  // 2026-11-16 第四版客户端：Hy3 从清单消失（撤行，见 codebuddy-intl-models）；
  // Hy4 的 Free now 窗口续期。2026-12-09 第五版再续一期（tooltip「Nov 16-Dec 31:
  // Receive a daily free allowance」）—— intl 侧限免的现存实例。CN 侧同窗不同价
  // （0.05/0.29 原价），两侧独立。
  it("hy4-preview: carries the client's renewed window and stays rate-bearing after it", () => {
    // 2026-11-18 用户纠正（国际版截图）：Hy4 与 Hy4 flash 是两个独立模型。
    // Hy4 = 0.29x 正常计费（无 promoFreeUntil）；Free now 窗口属于 hy4-flash。
    // 2026-12-24：升级显示为 Hy4.1 flash，限免延至 1月31日（国际侧 11月16日–1月31日）。
    const hy4 = intl.models.find((m) => m.id === "hy4-preview");
    expect(hy4.promoFreeUntil).toBeUndefined();
    expect(hy4.rateMultiplier).toBeGreaterThan(0);
    const flash = intl.models.find((m) => m.id === "hy4-flash");
    expect(flash.name).toBe("Hy4.1 flash");
    expect(flash.promoFreeUntil).toBe("2027-02-01T00:00:00+08:00");
    expect(flash.promoFreeNote).toMatch(/每日赠送/);
    expect(flash.promoFreeNote).toMatch(/11月16日/);
    expect(flash.promoFreeNote).toMatch(/1月31日/);
    expect(isPromoFree(flash, Date.parse("2027-01-31T23:59:59+08:00"))).toBe(true);
    expect(isPromoFree(flash, Date.parse("2027-02-01T00:00:01+08:00"))).toBe(false);
  });

  it("intl V4.1-Flash carries the dated 12-01–12-31 limited-free window (2026-12-22)", () => {
    // 保留既有 it 标题以兼容 known-inventory.json 基线。
    // 2026-12-22 国际版曾为 12月1日–12月31日；2026-12-31 第九版截图更新为
    // 「12月31日–1月14日，每日赠送免费额度，订阅用户享更高额度」（与 CN 同窗），
    // GLM-5.3-Flash 同步挂同款限免窗（保留原价 0.08x，无 subPriority），到期自动回落。
    const m = intl.models.find((x) => x.id === "deepseek-v4.1-flash");
    expect(m).toMatchObject({ rateMultiplier: 0.11, promoFreeUntil: "2027-01-15T00:00:00+08:00" });
    expect(m.promoFreeNote).toMatch(/每日赠送/);
    expect(m.promoFreeNote).toMatch(/12月31日/);
    expect(m.promoFreeNote).toMatch(/1月14日/);
    expect(isPromoFree(m, Date.parse("2027-01-14T23:59:59+08:00"))).toBe(true);
    expect(isPromoFree(m, Date.parse("2027-01-15T00:00:01+08:00"))).toBe(false);

    const g = intl.models.find((x) => x.id === "glm-5.3-flash");
    expect(g).toMatchObject({ rateMultiplier: 0.08, promoFreeUntil: "2027-01-15T00:00:00+08:00" });
    expect(g.subPriority).toBeUndefined();
    expect(g.promoFreeNote).toMatch(/每日赠送/);
    expect(g.promoFreeNote).toMatch(/12月31日/);
    expect(g.promoFreeNote).toMatch(/1月14日/);
    expect(isPromoFree(g, Date.parse("2027-01-14T23:59:59+08:00"))).toBe(true);
    expect(isPromoFree(g, Date.parse("2027-01-15T00:00:01+08:00"))).toBe(false);
  });

  it("CN V4.1-Flash stays on the night-discount rule, not a limited-free window", () => {
    // 保留既有 it 标题以兼容 known-inventory.json 基线。
    // 2026-12-22 CN 卡面曾只有「夜间折扣」0.11x；2026-12-31 第十版截图新增
    // 「12月31日–1月14日，每日赠送免费额度，订阅用户享更高配额」限时免费窗，
    // 保留原价 0.11x 与既有工作日高峰/非高峰 discountNote，到期自动回落。
    const m = cn.models.find((x) => x.id === "deepseek-v4.1-flash");
    expect(m.rateMultiplier).toBe(0.11);
    expect(m.discountNote).toMatch(/高峰/);
    expect(m.promoFreeUntil).toBe("2027-01-15T00:00:00+08:00");
    expect(m.promoFreeNote).toMatch(/每日赠送/);
    expect(m.promoFreeNote).toMatch(/12月31日/);
    expect(m.promoFreeNote).toMatch(/1月14日/);
    expect(isPromoFree(m, Date.parse("2027-01-14T23:59:59+08:00"))).toBe(true);
    expect(isPromoFree(m, Date.parse("2027-01-15T00:00:01+08:00"))).toBe(false);

    // 2026-12-31 第十版截图：GLM-5.3-Flash 同步挂同款 12月31日–1月14日 限免窗，
    // 保留原价 0.08x；2026-12-31 补充反馈确认已取消「订阅优先」（无 subPriority）。
    const g = cn.models.find((x) => x.id === "glm-5.3-flash");
    expect(g.rateMultiplier).toBe(0.08);
    expect(g.subPriority).toBeUndefined();
    expect(g.promoFreeUntil).toBe("2027-01-15T00:00:00+08:00");
    expect(g.promoFreeNote).toMatch(/每日赠送/);
    expect(g.promoFreeNote).toMatch(/12月31日/);
    expect(g.promoFreeNote).toMatch(/1月14日/);
    expect(isPromoFree(g, Date.parse("2027-01-14T23:59:59+08:00"))).toBe(true);
    expect(isPromoFree(g, Date.parse("2027-01-15T00:00:01+08:00"))).toBe(false);
  });

  it("intl Kimi-K3.2-Flash carries the 12-23–12-26 limited-free window; CN stays 0.10x", () => {
    const intlM = intl.models.find((x) => x.id === "kimi-k3.2-flash");
    expect(intlM).toMatchObject({ rateMultiplier: 0.1, promoFreeUntil: "2026-12-27T00:00:00+08:00" });
    expect(intlM.promoFreeNote).toMatch(/限时免费/);
    expect(isPromoFree(intlM, Date.parse("2026-12-26T23:59:59+08:00"))).toBe(true);
    expect(isPromoFree(intlM, Date.parse("2026-12-27T00:00:01+08:00"))).toBe(false);
    const cnM = cn.models.find((x) => x.id === "kimi-k3.2-flash");
    expect(cnM.rateMultiplier).toBe(0.1);
    expect(cnM.promoFreeUntil).toBeUndefined();
  });

  it("CN Hy4 keeps its own renewed dated promo; Hy3 retired CN-side too (4th edition)", () => {
    // 2026-11-16 第四版：CN 客户端同样撤下 Hy3、Hy4 限免续窗——两侧同日
    // 同口径（12-09 再续到 12-31）。原价口径不变（限免结束后按 rateMultiplier 计）。
    expect(cn.models.find((x) => x.id === "hy3")).toBeUndefined();
    // 2026-11-18：Hy4 是独立模型、正常计费 0.29x（限免只属于 hy4-flash）。
    const hy4 = cn.models.find((x) => x.id === "hy4");
    expect(hy4.rateMultiplier).toBe(0.29);
    expect(hy4.promoFreeUntil).toBeUndefined();
  });

  it("CN hy4-flash: new daily-grant promo row (id spelling pending live probe)", () => {
    // 与 intl 侧同款同窗（11-16 起，12-09 续到 12-31）；rateMultiplier 0 交 promoFree
    // 表达免费窗，窗口结束前需现网复核回填原价。
    // 2026-12-22：CN 卡面 tooltip「12月1日-12月31日，每日赠送免费额度，订阅用户
    // 享更高配额」——窗口起点前移到 12-01（终点仍 12-31）。
    // 2026-12-24：升级显示为 Hy4.1 flash，限免延至 1月31日（CN 侧 12月1日–1月31日）。
    const m = cn.models.find((x) => x.id === "hy4-flash");
    expect(m.name).toBe("Hy4.1 flash");
    expect(m.rateMultiplier).toBe(0);
    expect(m.promoFreeUntil).toBe("2027-02-01T00:00:00+08:00");
    expect(m.promoFreeNote).toMatch(/每日赠送/);
    expect(m.promoFreeNote).toMatch(/12月1日/);
    expect(m.promoFreeNote).toMatch(/1月31日/);
    expect(isPromoFree(m, Date.parse("2027-01-31T23:59:59+08:00"))).toBe(true);
    expect(isPromoFree(m, Date.parse("2027-02-01T00:00:01+08:00"))).toBe(false);
  });
});

describe("promo badge rendering contract", () => {
  it("routes the badge through the promo-aware multiplier", () => {
    expect(MODEL_ROW).toContain('from "@/shared/utils/promoFree"');
    expect(MODEL_ROW).toContain("const promoFree = rateMultiplier !== null && rateMultiplier > 0 && isPromoFree(model)");
    expect(MODEL_ROW).toContain("const displayMultiplier = promoFree ? 0 : rateMultiplier");
  });

  it("uses displayMultiplier for the label and the variant, and explains the promo in the tooltip", () => {
    // nightFree (codebuddy-cn hy4-preview) joins the free condition but the
    // promo-aware multiplier chain stays intact beneath it.
    expect(MODEL_ROW).toContain("const showFreeBadge = nightFreeNow || displayMultiplier === 0");
    expect(MODEL_ROW).toContain('{showFreeBadge ? "free" : `${displayMultiplier.toFixed(2)}x`}');
    expect(MODEL_ROW).toContain("variant={rateMultiplierVariant(displayMultiplier, showFreeBadge)}");
    expect(MODEL_ROW).toContain('translate("promo free until")');
  });

  it("night-free window drives the free badge and is time-window based", () => {
    expect(MODEL_ROW).toContain('from "@/shared/utils/nightFree"');
    expect(MODEL_ROW).toContain("const nightFreeNow = isNightFreeHour(hour, model.nightFree)");
    expect(MODEL_ROW).toContain('translate("Night-free window")');
    // the pure window check lives in its own util (tests import it directly)
    const UTIL = read("../../src/shared/utils/nightFree.js");
    expect(UTIL).toContain("export function isNightFreeHour");
  });

  it("keeps the `free` label a literal (it is never translated)", () => {
    // house rule: the badge label is the literal lowercase `free` in every locale
    for (const locale of ["zh-CN", "zh-TW"]) {
      const dict = JSON.parse(read(`../../public/i18n/literals/${locale}.json`));
      expect(dict["free"]).toBeUndefined();
    }
  });

  it("has a locale entry for the promo tooltip in every shipped locale", () => {
    for (const locale of ["zh-CN", "zh-TW"]) {
      const dict = JSON.parse(read(`../../public/i18n/literals/${locale}.json`));
      expect(typeof dict["promo free until"]).toBe("string");
      expect(dict["promo free until"].length).toBeGreaterThan(0);
    }
  });
});

describe("qoder / qoder-cn 的 dfmodel（2026-11-18 live 探测）", () => {
  // 2026-11-18 live 目录探测：dfmodel 显示名已是「DeepSeek-Flash」，
  // 限免窗口已过（原 2026-10-25 到期），现按 0.1x 正常计费。
  for (const [name, entry] of [["qoder", intlQoder], ["qoder-cn", cnQoder]]) {
    it(`${name}: dfmodel 名称与计费正确`, () => {
      const m = entry.models.find((x) => x.id === "dfmodel");
      expect(m).toMatchObject({ name: "DeepSeek-Flash", rateMultiplier: 0.1 });
      expect(m.promoFreeUntil).toBeUndefined();
    });
  }
});

describe("promotionBadgeNote（2026-11-23 用户报：CN 会员限免的 free 徽章没有说明）", () => {
  // QwenWork CN 目录：price_factor 0 + promotion{badge:{zh:"会员限免"}} 的行
  // 在面板上是 green free 徽章，tooltip 此前只说「走免费额度」，不说免费从哪
  // 来（会员结余，不是长期免费）。helper 取上游促销自己的徽章文案（读者语言
  // 优先），交给 ModelRow 的倍率 tooltip。
  it("surfaces the upstream badge text, reader's language first", () => {
    const promo = { badge: { zh: "会员限免", en: "Member-exclusive free" }, active: true };
    expect(promotionBadgeNote(promo, "zh-CN")).toBe("会员限免");
    expect(promotionBadgeNote(promo, "zh-TW")).toBe("会员限免");
    expect(promotionBadgeNote(promo, "en")).toBe("Member-exclusive free");
    // zh-only payload degrades to the zh text for everyone — upstream wording
    // beats a blank note.
    expect(promotionBadgeNote({ badge: { zh: "限时1折" }, active: true }, "en")).toBe("限时1折");
  });

  it("stays silent without a promotion, a badge, or with an explicitly deactivated one", () => {
    expect(promotionBadgeNote(null, "zh-CN")).toBe("");
    expect(promotionBadgeNote(undefined, "zh-CN")).toBe("");
    expect(promotionBadgeNote("会员限免", "zh-CN")).toBe("");
    // active is optional (Qoder off-peak objects carry it only as fetch-time
    // state) — absence means shown; an explicit false means withdrawn.
    expect(promotionBadgeNote({ badge: { zh: "会员限免" } }, "zh-CN")).toBe("会员限免");
    expect(promotionBadgeNote({ badge: { zh: "会员限免" }, active: false }, "zh-CN")).toBe("");
    expect(promotionBadgeNote({ active: true }, "zh-CN")).toBe("");
    expect(promotionBadgeNote({ badge: "会员限免", active: true }, "zh-CN")).toBe("");
  });

  it("wires the note into both multiplier tooltip branches (0x free and Nx discounted)", () => {
    // 会员限免 → 0x「走免费额度 (会员限免)」；限时1折 → Nx 倍率徽章的 tooltip
    // 同样带上官方文案。徽章本身不动（house rule：free 是永不翻译的字面量）。
    expect(MODEL_ROW).toContain("const promoNote = promotionBadgeNote(model.promotion, getCurrentLocale())");
    expect(MODEL_ROW.split("(promoNote ? ` (${promoNote})` : \"\")").length - 1).toBe(2);
  });
});
