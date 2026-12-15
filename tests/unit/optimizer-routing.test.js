// 验证请求前过滤、稳定排序、到期恢复和全冷却兜底。
import { describe, expect, it } from "vitest";
import { applyOptimizerPolicy } from "open-sse/services/optimizerPolicy.js";
import { getOptimizerRequestCapability } from "@/lib/optimizer/requestCapability.js";

// 构造固定时间的暂停动作。
function pause(model, expiresAt, status = "active") {
  return { id: model, type: "pause_model", model, status, startsAt: "2026-12-13T00:00:00.000Z", expiresAt, reason: "429" };
}

describe("optimizer request capability", () => {
  it("按明确请求特征分组，且不根据提示词猜测代码", () => {
    // 工具和结构化输出使用独立分组。
    expect(getOptimizerRequestCapability(new Set(), { tools: [{ type: "function" }] })).toBe("tool");
    expect(getOptimizerRequestCapability(new Set(), { response_format: { type: "json_schema" } })).toBe("structured");
    expect(getOptimizerRequestCapability(new Set(), { messages: [{ role: "user", content: "write code" }] })).toBe("text");
    // 多模态优先于工具，音频和视频保持独立标识。
    expect(getOptimizerRequestCapability(new Set(["vision"]), { tools: [] })).toBe("vision");
    expect(getOptimizerRequestCapability(new Set(["audioInput"]), {})).toBe("audioInput");
    expect(getOptimizerRequestCapability(new Set(["videoInput"]), {})).toBe("videoInput");
    expect(getOptimizerRequestCapability(new Set(["pdf"]), {})).toBe("pdf");
  });
});

describe("optimizer routing policy", () => {
  it("活动限流模型不进入首选，但完整 fallback 仍保留", () => {
    const result = applyOptimizerPolicy(["p/a", "p/b", "p/c"], {
      enabled: true,
      now: "2026-12-13T01:00:00.000Z",
      actions: [pause("p/a", "2026-12-13T02:00:00.000Z")],
    });
    expect(result.primary).not.toContain("p/a");
    expect(result.fallback).toEqual(expect.arrayContaining(["p/a", "p/b", "p/c"]));
    expect(result.models).toHaveLength(3);
    // 普通 fallback 使用完整 models，因此暂停模型还必须后置而不是仅从 router 首选排除。
    expect(result.models.slice(-1)).toEqual(["p/a"]);
  });

  it("全部冷却时恢复完整候选而不是返回空集", () => {
    const result = applyOptimizerPolicy(["p/a", "p/b"], {
      enabled: true,
      now: "2026-12-13T01:00:00.000Z",
      actions: [pause("p/a", "2026-12-13T02:00:00.000Z"), pause("p/b", "2026-12-13T02:00:00.000Z")],
    });
    expect(result.primary).toHaveLength(2);
    expect(result.allCooling).toBe(true);
    expect(result.reason).toContain("restore");
  });

  it("到期和已撤销动作不再排除模型", () => {
    const result = applyOptimizerPolicy(["p/a", "p/b"], {
      enabled: true,
      now: "2026-12-13T03:00:00.000Z",
      actions: [pause("p/a", "2026-12-13T02:00:00.000Z"), pause("p/b", "2026-12-13T02:00:00.000Z", "undone")],
    });
    expect(result.excluded).toHaveLength(0);
    expect(result.primary).toEqual(["p/a", "p/b"]);
  });

  it("无评估数据不扣分，实测通过仅带来有限优先", () => {
    const withoutData = applyOptimizerPolicy(["p/a", "p/b"], { enabled: true, now: "2026-12-13T01:00:00Z" });
    expect(withoutData.models).toEqual(["p/a", "p/b"]);
    const withEvidence = applyOptimizerPolicy(["p/a", "p/b"], {
      enabled: true,
      targetCapability: "tool",
      now: "2026-12-13T01:00:00Z",
      assessments: [{ model: "p/b", capability: "tool", status: "pass", evidenceSource: "probe", assessedAt: "2026-12-13T00:30:00Z" }],
    });
    expect(withEvidence.models[0]).toBe("p/b");
  });

  it("组合和适配器动作只在各自授权作用域生效", () => {
    const action = { ...pause("p/a", "2026-12-13T02:00:00.000Z"), scope: "combo", comboName: "main" };
    const inScope = applyOptimizerPolicy(["p/a", "p/b"], { enabled: true, kind: "combo", comboName: "main", now: "2026-12-13T01:00:00Z", actions: [action] });
    const otherCombo = applyOptimizerPolicy(["p/a", "p/b"], { enabled: true, kind: "combo", comboName: "other", now: "2026-12-13T01:00:00Z", actions: [action] });
    const adapter = applyOptimizerPolicy(["p/a", "p/b"], { enabled: true, kind: "adapter", now: "2026-12-13T01:00:00Z", actions: [action] });
    expect(inScope.primary).not.toContain("p/a");
    expect(otherCombo.primary).toEqual(["p/a", "p/b"]);
    expect(adapter.primary).toEqual(["p/a", "p/b"]);
  });

  it("组合追加的适配器模型不接受组合暂停，但接受适配器暂停", () => {
    const comboPause = { ...pause("p/vision", "2026-12-13T02:00:00.000Z"), scope: "combo", comboName: "main" };
    const adapterPause = { ...pause("p/vision", "2026-12-13T02:00:00.000Z"), scope: "adapter" };
    const options = { enabled: true, kind: "combo", comboName: "main", adapterModels: ["p/vision"], now: "2026-12-13T01:00:00Z" };
    const comboResult = applyOptimizerPolicy(["p/a", "p/vision"], { ...options, actions: [comboPause] });
    const adapterResult = applyOptimizerPolicy(["p/a", "p/vision"], { ...options, actions: [adapterPause] });
    expect(comboResult.primary).toEqual(["p/a", "p/vision"]);
    expect(adapterResult.primary).toEqual(["p/a"]);
  });

  it("关闭自动暂停后已有动作立即退出首选过滤", () => {
    const action = { ...pause("p/a", "2026-12-13T02:00:00.000Z"), scope: "adapter" };
    const result = applyOptimizerPolicy(["p/a", "p/b"], { enabled: true, kind: "adapter", autoDisable: false, now: "2026-12-13T01:00:00Z", actions: [action] });
    expect(result.primary).toEqual(["p/a", "p/b"]);
  });

  it("用户 prefer/avoid 独立调整顺序，关闭 AI 重排也保留规则分", () => {
    // 准备一正一反两条模型规则。
    const rules = [
      { id: "r1", name: "优先 B", enabled: true, action: "prefer", models: ["p/b"], capabilities: [], scope: "all", comboNames: [], weight: 40, priority: 100 },
      { id: "r2", name: "回避 A", enabled: true, action: "avoid", models: ["p/a"], capabilities: [], scope: "all", comboNames: [], weight: 30, priority: 90 },
    ];
    // 即使关闭 AI 重排，用户规则仍应改变顺序。
    const result = applyOptimizerPolicy(["p/a", "p/b", "p/c"], { enabled: true, autoReorder: false, rules, now: "2026-12-13T01:00:00Z" });
    expect(result.models[0]).toBe("p/b");
    expect(result.models[1]).toBe("p/c");
    expect(result.models[2]).toBe("p/a");
    expect(result.reason).toBe("optimized");
  });

  it("exclude 只移出首选，全部排除后仍恢复完整 fallback", () => {
    // 排除第一个模型。
    const excludeA = [{ id: "r1", name: "排除 A", enabled: true, action: "exclude", models: ["p/a"], capabilities: ["tool"], scope: "all", comboNames: [], weight: 20, priority: 100 }];
    const result = applyOptimizerPolicy(["p/a", "p/b"], { enabled: true, targetCapability: "tool", rules: excludeA, now: "2026-12-13T01:00:00Z" });
    expect(result.primary).toEqual(["p/b"]);
    expect(result.models).toEqual(["p/b", "p/a"]);
    // 能力不匹配时规则不生效。
    const otherCapability = applyOptimizerPolicy(["p/a", "p/b"], { enabled: true, targetCapability: "text", rules: excludeA, now: "2026-12-13T01:00:00Z" });
    expect(otherCapability.primary).toEqual(["p/a", "p/b"]);
    // 全部排除时不能返回空首选。
    const excludeAll = ["p/a", "p/b"].map((model, index) => ({ ...excludeA[0], id: `r${index}`, models: [model], capabilities: [] }));
    const all = applyOptimizerPolicy(["p/a", "p/b"], { enabled: true, rules: excludeAll, now: "2026-12-13T01:00:00Z" });
    expect(all.primary).toHaveLength(2);
    expect(all.allCooling).toBe(true);
  });

  it("observe 只记录命中，不改变顺序；停用规则不参与", () => {
    // 一条观察规则和一条停用的优先规则。
    const rules = [
      { id: "r1", name: "观察 A", enabled: true, action: "observe", models: ["p/a"], capabilities: [], scope: "all", comboNames: [], weight: 80, priority: 100 },
      { id: "r2", name: "停用优先 B", enabled: false, action: "prefer", models: ["p/b"], capabilities: [], scope: "all", comboNames: [], weight: 80, priority: 100 },
    ];
    const result = applyOptimizerPolicy(["p/a", "p/b"], { enabled: true, rules, now: "2026-12-13T01:00:00Z" });
    expect(result.models).toEqual(["p/a", "p/b"]);
    expect(result.reason).toBe("unchanged");
  });

  it("组合名和适配器作用域精确限制用户规则", () => {
    // 仅允许 main 组合原成员的规则。
    const comboRule = { id: "r1", name: "main 优先 B", enabled: true, action: "prefer", models: ["p/b"], capabilities: [], scope: "combo", comboNames: ["main"], weight: 50, priority: 100 };
    const inScope = applyOptimizerPolicy(["p/a", "p/b"], { enabled: true, kind: "combo", comboName: "main", rules: [comboRule], now: "2026-12-13T01:00:00Z" });
    const otherCombo = applyOptimizerPolicy(["p/a", "p/b"], { enabled: true, kind: "combo", comboName: "other", rules: [comboRule], now: "2026-12-13T01:00:00Z" });
    const adapter = applyOptimizerPolicy(["p/a", "p/b"], { enabled: true, kind: "adapter", rules: [comboRule], now: "2026-12-13T01:00:00Z" });
    expect(inScope.models[0]).toBe("p/b");
    expect(otherCombo.models).toEqual(["p/a", "p/b"]);
    expect(adapter.models).toEqual(["p/a", "p/b"]);
    // 混合组合中追加的视觉候选只接受适配器规则。
    const adapterRule = { ...comboRule, id: "r2", scope: "adapter", models: ["p/vision"], comboNames: [] };
    const mixed = applyOptimizerPolicy(["p/a", "p/vision"], { enabled: true, kind: "combo", comboName: "main", adapterModels: ["p/vision"], rules: [adapterRule], now: "2026-12-13T01:00:00Z" });
    expect(mixed.models[0]).toBe("p/vision");
  });

  it("关闭适配器优化时忽略追加候选的适配器动作和评估加分", () => {
    // 视觉探针通过本应优先。
    const assessment = { model: "p/vision", capability: "vision", status: "pass", evidenceSource: "probe", assessedAt: "2026-12-13T00:30:00Z" };
    const action = { ...pause("p/vision", "2026-12-13T02:00:00Z"), scope: "adapter" };
    const options = { enabled: true, kind: "combo", comboName: "main", adapterModels: ["p/vision"], targetCapability: "vision", now: "2026-12-13T01:00:00Z", assessments: [assessment], actions: [action] };
    const enabled = applyOptimizerPolicy(["p/a", "p/vision"], { ...options, applyToAdapters: true });
    const disabled = applyOptimizerPolicy(["p/a", "p/vision"], { ...options, applyToAdapters: false });
    expect(enabled.primary).toEqual(["p/a"]);
    expect(disabled.models).toEqual(["p/a", "p/vision"]);
    expect(disabled.primary).toEqual(["p/a", "p/vision"]);
  });

  it("关闭或异常输入保持原候选", () => {
    const candidates = ["p/a", "p/b"];
    expect(applyOptimizerPolicy(candidates, { enabled: false }).models).toBe(candidates);
    expect(applyOptimizerPolicy([], { enabled: true }).models).toEqual([]);
  });
});
