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
    // 被跳过成员带原因，供 UI 显示删除线与 title。
    expect(result.skippedMembers).toEqual([{ model: "p/c", reason: "combo_disabled" }]);
    expect(result.comboUpdatedAt).toBe("2026-12-18T10:00:00.000Z");
  });

  it("不可路由成员带独立跳过原因", () => {
    const combos = [combo("analysis", ["p/a", "p/x"])];
    const result = expandComboToCandidates({ comboName: "analysis", combos, availableModels: new Set(["p/a"]) });
    expect(result.candidates).toEqual(["p/a"]);
    expect(result.skippedMembers).toEqual([{ model: "p/x", reason: "not_routable" }]);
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
    // 上限截断单独计数，不能和“禁用/不可路由跳过”混为一谈。
    expect(result.truncated).toBe(2);
    expect(result.skipped).toBe(0);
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
    // 单模型保存时来源是 model，备用链去重去主模型；组合残留链由前端在切换时清空。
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

  it("组合成员变化但未同步时，保存无关设置保留原链与旧快照", () => {
    const savedAt = "2026-12-18T10:00:00.000Z";
    // 组合成员已从 5 个改成 [p/a, p/b]。
    const combos = [combo("analysis", ["p/a", "p/b"], { updatedAt: "2026-12-18T11:00:00.000Z" })];
    const previous = { model: "p/a", fallbackOrder: ["p/b", "p/c", "p/d", "p/e"], source: { type: "combo", comboName: "analysis", comboUpdatedAt: savedAt } };
    // 只改了预算，成员链仍是保存时的内容。
    const resolved = resolveAnalysisTarget({ analysisModel: { ...previous, maxAttempts: 2 }, previousAnalysisModel: previous, combos });
    expect(resolved.ok).toBe(true);
    // 明确标记已过期，交给页面提示“组合已更新”。
    expect(resolved.outdated).toBe(true);
    expect(resolved.analysisModel.model).toBe("p/a");
    expect(resolved.analysisModel.fallbackOrder).toEqual(["p/b", "p/c", "p/d", "p/e"]);
    // 版本快照不刷新，否则变更提示会消失。
    expect(resolved.analysisModel.source).toEqual({ type: "combo", comboName: "analysis", comboUpdatedAt: savedAt });
    // 预算照常保存。
    expect(resolved.analysisModel.maxAttempts).toBe(2);
  });

  it("快照一致且未改链时不重算；只有显式同步（快照更新）才按最新成员改链", () => {
    const savedAt = "2026-12-18T10:00:00.000Z";
    const currentAt = "2026-12-18T11:00:00.000Z";
    const combos = [combo("analysis", ["p/a", "p/b"], { updatedAt: currentAt })];
    const payload = { model: "p/a", fallbackOrder: ["p/c"], source: { type: "combo", comboName: "analysis", comboUpdatedAt: savedAt } };
    const previous = { ...payload, fallbackOrder: ["p/c", "p/d"] };
    // 快照落后但用户拖拽改了链：尊重用户链，仍标记需要同步最新成员。
    const stale = resolveAnalysisTarget({ analysisModel: payload, previousAnalysisModel: previous, combos });
    expect(stale.analysisModel.fallbackOrder).toEqual(["p/c"]);
    expect(stale.outdated).toBe(true);
    // 快照一致且链未变：可用性变化也不触发重算。
    const unchanged = resolveAnalysisTarget({ analysisModel: { ...previous, source: { ...payload.source, comboUpdatedAt: currentAt } }, previousAnalysisModel: { ...previous, source: { ...payload.source, comboUpdatedAt: currentAt } }, combos, availableModels: new Set(["p/a"]) });
    expect(unchanged.ok).toBe(true);
    expect(unchanged.outdated).toBe(false);
    expect(unchanged.analysisModel.fallbackOrder).toEqual(["p/c", "p/d"]);
    // 快照更新且链变化：用户点了“同步最新成员”，按最新成员展开。
    const synced = resolveAnalysisTarget({ analysisModel: { model: "p/a", fallbackOrder: ["p/b"], source: { type: "combo", comboName: "analysis", comboUpdatedAt: currentAt } }, previousAnalysisModel: previous, combos });
    expect(synced.outdated).toBe(false);
    expect(synced.analysisModel.model).toBe("p/a");
    expect(synced.analysisModel.fallbackOrder).toEqual(["p/b"]);
    expect(synced.analysisModel.source).toEqual({ type: "combo", comboName: "analysis", comboUpdatedAt: currentAt });
  });

  it("同步后成员与顺序未变时仍然刷新快照，避免提示循环出现", () => {
    const savedAt = "2026-12-18T10:00:00.000Z";
    const currentAt = "2026-12-18T11:00:00.000Z";
    const combos = [combo("analysis", ["p/a", "p/b"], { updatedAt: currentAt })];
    const previous = { model: "p/a", fallbackOrder: ["p/b"], source: { type: "combo", comboName: "analysis", comboUpdatedAt: savedAt } };
    // 点了“同步最新成员”：展开结果与旧链完全一致，但带来了新的组合版本快照。
    const synced = resolveAnalysisTarget({
      analysisModel: { model: "p/a", fallbackOrder: ["p/b"], source: { type: "combo", comboName: "analysis", comboUpdatedAt: currentAt } },
      previousAnalysisModel: previous,
      combos,
    });
    expect(synced.ok).toBe(true);
    expect(synced.outdated).toBe(false);
    // 快照必须刷新到最新版本，否则页面会一直提示“组合已发生变化”。
    expect(synced.analysisModel.source).toEqual({ type: "combo", comboName: "analysis", comboUpdatedAt: currentAt });
  });

  it("组合未变化时拖拽排序保存立即生效", () => {
    const at = "2026-12-18T10:00:00.000Z";
    const combos = [combo("analysis", ["p/a", "p/b"], { updatedAt: at })];
    const previous = { model: "p/a", fallbackOrder: ["p/b"], source: { type: "combo", comboName: "analysis", comboUpdatedAt: at } };
    // 用户把 p/b 拖到首位后保存。
    const dragged = resolveAnalysisTarget({
      analysisModel: { model: "p/b", fallbackOrder: ["p/a"], source: { type: "combo", comboName: "analysis", comboUpdatedAt: at } },
      previousAnalysisModel: previous,
      combos,
    });
    expect(dragged.analysisModel.model).toBe("p/b");
    expect(dragged.analysisModel.fallbackOrder).toEqual(["p/a"]);
    expect(dragged.outdated).toBe(false);
  });
});
