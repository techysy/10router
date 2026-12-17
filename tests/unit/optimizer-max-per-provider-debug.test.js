// 最小化复现：同一供应商 3 个高分模型，调 maxPerProvider 看输出是否变化。
// 直接对比不同 maxPerProvider 值的输出，验证链路是否真的生效。
import { describe, expect, it } from "vitest";
import { generateComboPreview } from "@/lib/optimizer/comboGenerator.js";

// 同一供应商 p 有 3 个 advanced 档（80+）模型。
const baseModels = ["p/a", "p/b", "p/c"];
const baseAssessments = [
  { model: "p/a", capability: "text", score: 92, assessedAt: "2026-12-13T00:00:00.000Z" },
  { model: "p/b", capability: "text", score: 86, assessedAt: "2026-12-13T00:00:00.000Z" },
  { model: "p/c", capability: "text", score: 81, assessedAt: "2026-12-13T00:00:00.000Z" },
];

function tierInput(maxPerProvider) {
  return {
    targetCapability: "text",
    scoreDimension: "composite",
    scoreTier: "advanced",   // 档位模式，之前会自动放大 maxPerProvider=2（仅 undefined 时）
    models: baseModels,
    assessments: baseAssessments,
    // 不传 maxTotalModels，让联动自动放开
    maxPerProvider,
    extraMembers: "all",
  };
}

describe("maxPerProvider really takes effect", () => {
  it("single provider, per-provider cap must cut results", () => {
    const cap1 = generateComboPreview(tierInput(1));
    const cap2 = generateComboPreview(tierInput(2));
    const cap3 = generateComboPreview(tierInput(3));
    // 三个输入是同一组 80+ 模型，档位筛选全保留。
    console.log("maxPerProvider=1 models:", cap1.models, "len:", cap1.models.length);
    console.log("maxPerProvider=2 models:", cap2.models, "len:", cap2.models.length);
    console.log("maxPerProvider=3 models:", cap3.models, "len:", cap3.models.length);
    // 期望：1 时只出 1 个，2 时出 2 个，3 时出 3 个。
    expect(cap1.models.length).toBe(1);
    expect(cap2.models.length).toBe(2);
    expect(cap3.models.length).toBe(3);
  });

  it("two providers each capped independently", () => {
    const models = ["p/a", "p/b", "q/a", "q/b", "q/c"];
    const assessments = [
      { model: "p/a", capability: "text", score: 90, assessedAt: "2026-12-13T00:00:00.000Z" },
      { model: "p/b", capability: "text", score: 85, assessedAt: "2026-12-13T00:00:00.000Z" },
      { model: "q/a", capability: "text", score: 91, assessedAt: "2026-12-13T00:00:00.000Z" },
      { model: "q/b", capability: "text", score: 84, assessedAt: "2026-12-13T00:00:00.000Z" },
      { model: "q/c", capability: "text", score: 82, assessedAt: "2026-12-13T00:00:00.000Z" },
    ];
    const run = (maxPerProvider) => generateComboPreview({
      targetCapability: "text",
      scoreDimension: "composite",
      scoreTier: "advanced",
      models,
      assessments,
      maxPerProvider,
      extraMembers: "all",
    });
    const cap1 = run(1);
    const cap2 = run(2);
    console.log("2 providers maxPerProvider=1:", cap1.models);
    console.log("2 providers maxPerProvider=2:", cap2.models);
    // cap1: 每供应商 1 个 → 共 2 个
    expect(cap1.models.length).toBe(2);
    // cap2: 每供应商 2 个 → p 出 2 个，q 出 2 个 → 共 4 个
    expect(cap2.models.length).toBe(4);
  });
});
