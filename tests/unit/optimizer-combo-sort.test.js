// 验证按分数生成组合的排序值兜底、列头切换、同分稳定和生成顺序。
import { describe, expect, it } from "vitest";
import { DEFAULT_SORT_VALUE, nextSortState, resolveSortValue, sortCandidateReasons, sortModelIdsBySortValue, withCandidateSortValue, capabilityToSortValue } from "@/lib/optimizer/comboSort.js";
import { generateComboPreview } from "@/lib/optimizer/comboGenerator.js";

// 构造按分数生成组合所需的最小输入。
function scoreInput(models, scores, overrides = {}) {
  return {
    targetCapability: "text",
    scoreDimension: "composite",
    models,
    assessments: Object.entries(scores).map(([model, score]) => ({
      model,
      capability: "text",
      score,
      assessedAt: "2026-12-13T00:00:00.000Z",
    })),
    extraMembers: "all",
    ...overrides,
  };
}

// 排序值兜底：无分模型的 sortValue = 100 - DEFAULT_SORT_VALUE = 40。
const DEFAULT_SORT_FALLBACK = capabilityToSortValue(null);

describe("candidate sort value", () => {
  it("缺失分数时用默认分补齐，不再返回空值", () => {
    // 无分兜底 = 100 - 60 = 40。
    expect(resolveSortValue(null)).toBe(DEFAULT_SORT_FALLBACK);
    expect(resolveSortValue({ score: null })).toBe(DEFAULT_SORT_FALLBACK);
    // 字符串 "82" 也能解析 → 100 - 82 = 18。
    expect(resolveSortValue({ score: "82" })).toBe(100 - 82);
    // reason.sortValue 显式为 0 时直接返回（已是排序值语义）。
    expect(resolveSortValue({ sortValue: 0, score: 90 })).toBe(0);
    // reason.sortValue 为 null 时回退到 score → 100 - 90 = 10。
    expect(resolveSortValue({ sortValue: null, score: 90 })).toBe(10);
  });

  it("UI 候选数据也补齐非空 sortValue：无评估分 40，有评估分 100-score", () => {
    // 无评估分 → 40。
    expect(withCandidateSortValue({ id: "p/no-score", compositeScore: null }).sortValue).toBe(DEFAULT_SORT_FALLBACK);
    // 有评估分 86 → 100 - 86 = 14。
    expect(withCandidateSortValue({ id: "p/scored", compositeScore: 86 }).sortValue).toBe(100 - 86);
    // 模型选择表只有 compositeScore 时，统一读取函数也能拿到真实分或默认分。
    expect(resolveSortValue({ compositeScore: null })).toBe(DEFAULT_SORT_FALLBACK);
    expect(resolveSortValue({ compositeScore: 73 })).toBe(100 - 73);
  });

  it("生成预览给每个候选补齐 sortValue，但保留原始 score 的缺失语义", () => {
    const preview = generateComboPreview(scoreInput(["p/none", "p/mid"], { "p/mid": 75 }));
    const none = preview.reasons.find((reason) => reason.model === "p/none");
    const mid = preview.reasons.find((reason) => reason.model === "p/mid");
    // score 字段仍是能力分（null 或 75），sortValue 才是排序值。
    expect(none.score).toBeNull();
    // 无分模型的 sortValue = 40（100 - 默认能力分 60）。
    expect(none.sortValue).toBe(DEFAULT_SORT_FALLBACK);
    // 有分模型 score=75 → sortValue = 25。
    expect(mid.sortValue).toBe(100 - 75);
    expect(preview.reasons.every((reason) => Number.isFinite(reason.sortValue))).toBe(true);
  });

  it("手动排序值优先于评分，清空后回退默认值", () => {
    const reason = { model: "p/a", score: 72 };
    // 手动覆盖 90 直接生效（已是排序值语义，小=优先）。
    expect(resolveSortValue(reason, { "p/a": 90 })).toBe(90);
    // 空字符串表示恢复默认，回退 score → 100 - 72 = 28。
    expect(resolveSortValue(reason, { "p/a": "" })).toBe(100 - 72);
    expect(resolveSortValue({ model: "p/none" }, { "p/none": "88" })).toBe(88);
    expect(resolveSortValue({ model: "p/none" }, { "p/other": 88 })).toBe(DEFAULT_SORT_FALLBACK);
  });
});

describe("sort header toggling", () => {
  it("同一列切换升降序，新列使用默认方向", () => {
    // score 默认升序（小=优先，好的排前）。
    const initial = { key: "score", direction: "asc" };
    // 点击同一列从 asc 切成 desc。
    expect(nextSortState(initial, "score")).toEqual({ key: "score", direction: "desc" });
    expect(nextSortState({ key: "score", direction: "desc" }, "score")).toEqual({ key: "score", direction: "asc" });
    // 点击新列默认升序。
    expect(nextSortState(initial, "provider")).toEqual({ key: "provider", direction: "asc" });
    expect(nextSortState(initial, "model")).toEqual({ key: "model", direction: "asc" });
  });

  it("按分数/供应商/模型排序，并支持升降序", () => {
    // sortValue = 100 - score：score 90 → 10，score 80 → 20，score 70 → 30。
    const reasons = [
      { model: "q/b", provider: "q", score: 70 },   // sortValue = 30
      { model: "p/a", provider: "p", score: 90 },   // sortValue = 10
      { model: "p/c", provider: "p", score: 80 },   // sortValue = 20
    ];
    // desc 方向：大的 sortValue 排前 → 30, 20, 10 → q/b, p/c, p/a。
    expect(sortCandidateReasons(reasons, "score", "desc").map((reason) => reason.model)).toEqual(["q/b", "p/c", "p/a"]);
    // asc 方向：小的 sortValue 排前 → 10, 20, 30 → p/a, p/c, q/b。
    expect(sortCandidateReasons(reasons, "score", "asc").map((reason) => reason.model)).toEqual(["p/a", "p/c", "q/b"]);
    // model/provider 文本列方向不变。
    expect(sortCandidateReasons(reasons, "model", "asc").map((reason) => reason.model)).toEqual(["p/a", "p/c", "q/b"]);
    expect(sortCandidateReasons(reasons, "model", "desc").map((reason) => reason.model)).toEqual(["q/b", "p/c", "p/a"]);
    expect(sortCandidateReasons(reasons, "provider", "asc").map((reason) => reason.model)).toEqual(["p/a", "p/c", "q/b"]);
  });

  it("同分按原索引稳定排序，手动序号只作为次要比对", () => {
    // 同分时 sortValue 相同（因为 100 - score 也相同），按原索引。
    const reasons = [
      { model: "b", score: 80 },
      { model: "a", score: 80 },
      { model: "c", score: 80 },
    ];
    // 同分时原索引 b(0), a(1), c(2) 保持。
    expect(sortCandidateReasons(reasons, "score", "desc").map((reason) => reason.model)).toEqual(["b", "a", "c"]);
    // 手动序号只作为次要比对：c 手动提到序号 1 → 排最前。
    expect(sortCandidateReasons(reasons, "score", "desc", { c: 1 }).map((reason) => reason.model)).toEqual(["c", "b", "a"]);
  });

  it("手动排序值参与分数排序，同分保持原顺序", () => {
    // sortValue = 100 - score：p/a(85)=15, p/b(60)=40, p/c(60)=40。
    const reasons = [
      { model: "p/a", score: 85 },
      { model: "p/b", score: 60 },
      { model: "p/c", score: 60 },
    ];
    // p/b 手动覆盖为 90（比所有人都大）→ desc 时 90 排最前；
    // p/c=40 > p/a=15 → p/c 排 p/a 前。
    expect(sortCandidateReasons(reasons, "score", "desc", {}, { "p/b": 90 }).map((reason) => reason.model)).toEqual(["p/b", "p/c", "p/a"]);
    // p/b 手动覆盖为 85 → desc 时 85 排最前；其余保持 40, 15 → p/c, p/a。
    expect(sortCandidateReasons(reasons, "score", "desc", {}, { "p/b": 85 }).map((reason) => reason.model)).toEqual(["p/b", "p/c", "p/a"]);
  });

  it("保存名单按排序值升序（小=优先）且同分保持原顺序", () => {
    // p/b 手动覆盖 90（比默认都大 → 差 → 排最后）。
    // p/a 的 sortValue = 100 - 80 = 20，p/c 的 sortValue = 100 - 80 = 20。
    expect(sortModelIdsBySortValue(["p/a", "p/b", "p/c"], { "p/b": 90 })).toEqual(["p/a", "p/c", "p/b"]);
    // 三个模型 sortValue 相同时保持传入名单顺序。
    expect(sortModelIdsBySortValue(["p/b", "p/a", "p/c"], { "p/a": 80, "p/b": 80, "p/c": 80 })).toEqual(["p/b", "p/a", "p/c"]);
  });
});

describe("generated combo order", () => {
  it("预览 models 按 sortValue 从小到大（小=优先），且与排序后的候选顺序一致", () => {
    // sortValue = 100 - score：low(65)=35, mid(75)=25, high(85)=15。
    // 升序：15(high), 25(mid), 35(low) → high, mid, low。
    const preview = generateComboPreview(scoreInput(["p/low", "p/high", "p/mid"], { "p/low": 65, "p/high": 85, "p/mid": 75 }));
    expect(preview.models).toEqual(["p/high", "p/mid", "p/low"]);
    // asc 方向（默认）与后端预览顺序一致。
    const selectedBySort = sortCandidateReasons(preview.reasons.filter((reason) => reason.selected), "score", "asc")
      .map((reason) => reason.model);
    expect(preview.models).toEqual(selectedBySort);
  });

  it("同分保持输入原始顺序", () => {
    // 同分模型 sortValue 相同，后端按 evidence 排序（这里 extraMembers="all" 保持输入序）。
    const preview = generateComboPreview(scoreInput(["p/b", "p/a", "p/c"], { "p/b": 80, "p/a": 80, "p/c": 80 }));
    expect(preview.models).toEqual(["p/b", "p/a", "p/c"]);
  });

  it("默认分兜底后仍按排序值排在已评分低分模型之后", () => {
    // p/none 没有分数 → sortValue = 40（100 - 默认 60）。
    // p/low score=30 → sortValue = 70（100 - 30）。
    // 升序：40(none) < 70(low) → none 排前面。
    const preview = generateComboPreview(scoreInput(["p/low", "p/none"], { "p/low": 30 }));
    expect(preview.models).toEqual(["p/none", "p/low"]);
  });
});
