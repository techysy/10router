// 验证分析目标展开：组合作为入口、具体模型链作为执行，以及预算/来源快照。
import { describe, expect, it } from "vitest";
import { describeComboSource, expandComboToCandidates, resolveAnalysisTarget } from "@/lib/optimizer/analysisTarget.js";

// 组合 fixture：显式 kind 避免依赖供应商注册表。
function combo(name, models, extra = {}) {
  return { name, kind: "llm", models, disabledModels: [], updatedAt: "2026-12-18T10:00:00.000Z", ...extra };
}

describe("analysisTarget", () => {
  it("文本组合按成员顺序展开，禁用与不可路由成员被跳过", () => {
    const combos = [combo("analysis", ["p/a", "p/b", "p/c"], { disabledModels: ["p/c"] })];
    const result = expandComboToCandidates({ comboName: "analysis", combos, availableModels: new Set(["p/a", "p/b", "p/x"]) });
    expect(result.ok).toBe(true);
    expect(result.candidates).toEqual(["p/a", "p/b"]);
    expect(result.skipped).toBe(1);
    expect(result.comboUpdatedAt).toBe("2026-12-18T10:00:00.000Z");
  });

  it("嵌套组合递归展开，循环引用不会死循环", () => {
    const combos = [
      combo("outer", ["p/a", "inner", "p/b"]),
      combo("inner", ["p/c", "outer"]),
    ];
    const result = expandComboToCandidates({ comboName: "outer", combos });
    expect(result.ok).toBe(true);
    expect(result.candidates).toEqual(["p/a", "p/c", "p/b"]);
    expect(result.expandedNested).toBe(true);
  });

  it("候选链最多保留 5 个具体模型", () => {
    const combos = [combo("big", ["p/1", "p/2", "p/3", "p/4", "p/5", "p/6", "p/7"])];
    const result = expandComboToCandidates({ comboName: "big", combos });
    expect(result.candidates).toEqual(["p/1", "p/2", "p/3", "p/4", "p/5"]);
  });

  it("媒体组合与零可用成员组合被拒绝", () => {
    expect(expandComboToCandidates({ comboName: "img", combos: [{ name: "img", kind: "image", models: ["p/a"] }] })).toMatchObject({ ok: false, reason: "combo_not_text" });
    expect(expandComboToCandidates({ comboName: "empty", combos: [combo("empty", ["p/a"])], availableModels: new Set() })).toMatchObject({ ok: false, reason: "combo_no_usable_members" });
    expect(expandComboToCandidates({ comboName: "missing", combos: [] })).toMatchObject({ ok: false, reason: "combo_not_found" });
  });

  it("保存时组合展开为主模型 + 备用链并记录来源快照", () => {
    const combos = [combo("analysis", ["p/a", "p/b", "p/c"])];
    const resolved = resolveAnalysisTarget({ analysisModel: { source: { type: "combo", comboName: "analysis" }, maxAttempts: 3 }, combos });
    expect(resolved.ok).toBe(true);
    expect(resolved.analysisModel.model).toBe("p/a");
    expect(resolved.analysisModel.fallbackOrder).toEqual(["p/b", "p/c"]);
    expect(resolved.analysisModel.source).toEqual({ type: "combo", comboName: "analysis", comboUpdatedAt: "2026-12-18T10:00:00.000Z" });
    // 单模型保存时来源是 model，备用链去重去主模型。
    const single = resolveAnalysisTarget({ analysisModel: { model: "p/x", fallbackOrder: ["p/y", "p/x", "p/z"] }, combos });
    expect(single.analysisModel).toMatchObject({ model: "p/x", fallbackOrder: ["p/y", "p/z"], source: { type: "model" } });
  });

  it("组合变更检测返回 changed / deleted / ok", () => {
    const combos = [combo("analysis", ["p/a"])];
    expect(describeComboSource({ source: { type: "combo", comboName: "analysis", comboUpdatedAt: "2026-12-18T10:00:00.000Z" }, combos }).status).toBe("ok");
    expect(describeComboSource({ source: { type: "combo", comboName: "analysis", comboUpdatedAt: "2026-12-18T09:00:00.000Z" }, combos }).status).toBe("changed");
    expect(describeComboSource({ source: { type: "combo", comboName: "gone" }, combos }).status).toBe("deleted");
    expect(describeComboSource({ source: { type: "model" }, combos }).status).toBe("none");
  });
});
