// 验证按分数生成组合的排序值兜底、列头切换、同分稳定和生成顺序。
import { describe, expect, it } from "vitest";
import { DEFAULT_SORT_VALUE, nextSortState, resolveSortValue, sortCandidateReasons, withCandidateSortValue } from "@/lib/optimizer/comboSort.js";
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

describe("candidate sort value", () => {
  it("缺失分数时用默认分补齐，不再返回空值", () => {
    expect(resolveSortValue(null)).toBe(DEFAULT_SORT_VALUE);
    expect(resolveSortValue({ score: null })).toBe(DEFAULT_SORT_VALUE);
    expect(resolveSortValue({ score: "82" })).toBe(82);
    expect(resolveSortValue({ sortValue: 0, score: 90 })).toBe(0);
    expect(resolveSortValue({ sortValue: null, score: 90 })).toBe(90);
  });

  it("UI 候选数据也补齐非空 sortValue：无评估分 60，有评估分真实分", () => {
    expect(withCandidateSortValue({ id: "p/no-score", compositeScore: null }).sortValue).toBe(DEFAULT_SORT_VALUE);
    expect(withCandidateSortValue({ id: "p/scored", compositeScore: 86 }).sortValue).toBe(86);
    // 模型选择表只有 compositeScore 时，统一读取函数也能拿到真实分或默认分。
    expect(resolveSortValue({ compositeScore: null })).toBe(DEFAULT_SORT_VALUE);
    expect(resolveSortValue({ compositeScore: 73 })).toBe(73);
  });

  it("生成预览给每个候选补齐 sortValue，但保留原始 score 的缺失语义", () => {
    const preview = generateComboPreview(scoreInput(["p/none", "p/mid"], { "p/mid": 75 }));
    const none = preview.reasons.find((reason) => reason.model === "p/none");
    const mid = preview.reasons.find((reason) => reason.model === "p/mid");
    expect(none.score).toBeNull();
    expect(none.sortValue).toBe(DEFAULT_SORT_VALUE);
    expect(mid.sortValue).toBe(75);
    expect(preview.reasons.every((reason) => Number.isFinite(reason.sortValue))).toBe(true);
  });
});

describe("sort header toggling", () => {
  it("同一列切换升降序，新列使用默认方向", () => {
    const initial = { key: "score", direction: "desc" };
    expect(nextSortState(initial, "score")).toEqual({ key: "score", direction: "asc" });
    expect(nextSortState({ key: "score", direction: "asc" }, "score")).toEqual({ key: "score", direction: "desc" });
    expect(nextSortState(initial, "provider")).toEqual({ key: "provider", direction: "asc" });
    expect(nextSortState(initial, "model")).toEqual({ key: "model", direction: "asc" });
  });

  it("按分数/供应商/模型排序，并支持升降序", () => {
    const reasons = [
      { model: "q/b", provider: "q", score: 70 },
      { model: "p/a", provider: "p", score: 90 },
      { model: "p/c", provider: "p", score: 80 },
    ];
    expect(sortCandidateReasons(reasons, "score", "desc").map((reason) => reason.model)).toEqual(["p/a", "p/c", "q/b"]);
    expect(sortCandidateReasons(reasons, "score", "asc").map((reason) => reason.model)).toEqual(["q/b", "p/c", "p/a"]);
    expect(sortCandidateReasons(reasons, "model", "asc").map((reason) => reason.model)).toEqual(["p/a", "p/c", "q/b"]);
    expect(sortCandidateReasons(reasons, "model", "desc").map((reason) => reason.model)).toEqual(["q/b", "p/c", "p/a"]);
    expect(sortCandidateReasons(reasons, "provider", "asc").map((reason) => reason.model)).toEqual(["p/a", "p/c", "q/b"]);
  });

  it("同分按原索引稳定排序，手动序号只作为次要比对", () => {
    const reasons = [
      { model: "b", score: 80 },
      { model: "a", score: 80 },
      { model: "c", score: 80 },
    ];
    expect(sortCandidateReasons(reasons, "score", "desc").map((reason) => reason.model)).toEqual(["b", "a", "c"]);
    expect(sortCandidateReasons(reasons, "score", "desc", { c: 1 }).map((reason) => reason.model)).toEqual(["c", "b", "a"]);
  });
});

describe("generated combo order", () => {
  it("预览 models 按 sortValue 从高到低，且与排序后的候选顺序一致", () => {
    const preview = generateComboPreview(scoreInput(["p/low", "p/high", "p/mid"], { "p/low": 65, "p/high": 85, "p/mid": 75 }));
    expect(preview.models).toEqual(["p/high", "p/mid", "p/low"]);
    const selectedBySort = sortCandidateReasons(preview.reasons.filter((reason) => reason.selected), "score", "desc")
      .map((reason) => reason.model);
    expect(preview.models).toEqual(selectedBySort);
  });

  it("同分保持输入原始顺序", () => {
    const preview = generateComboPreview(scoreInput(["p/b", "p/a", "p/c"], { "p/b": 80, "p/a": 80, "p/c": 80 }));
    expect(preview.models).toEqual(["p/b", "p/a", "p/c"]);
  });

  it("默认分兜底后仍按排序值排在已评分低分模型之前", () => {
    // p/none 没有分数，使用默认分 60；p/low 明确 30 分，应排在默认分之后。
    const preview = generateComboPreview(scoreInput(["p/low", "p/none"], { "p/low": 30 }));
    expect(preview.models).toEqual(["p/none", "p/low"]);
  });
});
