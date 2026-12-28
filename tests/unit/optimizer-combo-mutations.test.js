// 验证组合修改权限、幂等计划和三方撤销冲突。
import { describe, expect, it } from "vitest";
import { planComboMutation, planComboUndo } from "@/lib/optimizer/comboMutations.js";

describe("optimizer combo mutations", () => {
  it("只允许授权组合，且不删除原成员", () => {
    const combo = { name: "main", models: ["p/a", "p/b"], disabledModels: [] };
    const denied = planComboMutation(combo, { type: "reorder_model", model: "p/a" }, { allowedCombos: new Set(["other"]) });
    expect(denied.ok).toBe(false);
    expect(denied.error).toBe("combo_not_authorized");
    const planned = planComboMutation(combo, { type: "reorder_model", model: "p/b" }, { allowedCombos: new Set(["main"]) });
    expect(planned.next.models).toEqual(["p/b", "p/a"]);
    expect(planned.before.models).toEqual(["p/a", "p/b"]);
  });

  it("默认暂停不写手动禁用，保留最终兜底", () => {
    const combo = { name: "main", models: ["p/a"], disabledModels: [] };
    const planned = planComboMutation(combo, { type: "pause_model", model: "p/a" }, { allowedCombos: new Set(["main"]) });
    expect(planned.ok).toBe(true);
    expect(planned.changedFields).toEqual([]);
    expect(planned.next.disabledModels).toEqual([]);
  });

  it("用户未再修改时可撤销，修改同字段时拒绝覆盖", () => {
    const before = { models: ["p/a", "p/b"], disabledModels: [] };
    const after = { models: ["p/b", "p/a"], disabledModels: [] };
    const undone = planComboUndo(before, after, { models: ["p/b", "p/a"], disabledModels: [] });
    expect(undone.ok).toBe(true);
    expect(undone.next.models).toEqual(["p/a", "p/b"]);
    const conflict = planComboUndo(before, after, { models: ["p/c"], disabledModels: [] });
    expect(conflict.ok).toBe(false);
    expect(conflict.error).toBe("undo_conflict");
    expect(conflict.conflicts[0].field).toBe("models");
  });
});
