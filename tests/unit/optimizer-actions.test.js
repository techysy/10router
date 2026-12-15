// 验证运行时动作的授权、幂等、用户覆盖和“永不修改组合配置”。
import { describe, expect, it, vi } from "vitest";
import { applyOptimizerSuggestions, releaseOptimizerAction, undoOptimizerAction } from "@/lib/optimizer/actionsService.js";
import { DEFAULT_AUTO_OPTIMIZER } from "@/lib/db/repos/settingsRepo.js";

// 创建只存在于内存的组合和动作仓储。
function createHarness(combo = { id: "c1", name: "main", models: ["p/a", "p/b"], disabledModels: [] }) {
  // 深拷贝避免测试之间共享状态。
  const combos = [{ updatedAt: "2026-01-01T00:00:00.000Z", ...structuredClone(combo) }];
  // 保存动作记录。
  const actions = [];
  // 按幂等键复用动作，模拟数据库唯一索引。
  const createOptimizerAction = vi.fn(async (data) => {
    const existing = actions.find((action) => action.idempotencyKey === data.idempotencyKey);
    if (existing) return existing;
    const action = { id: `a${actions.length + 1}`, status: "active", ...data };
    actions.push(action);
    return action;
  });
  // 更新指定动作。
  const updateOptimizerAction = vi.fn(async (id, patch) => {
    const action = actions.find((item) => item.id === id);
    Object.assign(action, patch);
    return action;
  });
  // 自动优化链不应调用组合更新。
  const updateCombo = vi.fn(async () => { throw new Error("runtime optimizer must not update combo"); });
  // 返回测试依赖和状态。
  return {
    combos,
    actions,
    repos: {
      getCombos: vi.fn(async () => combos),
      updateCombo,
      createOptimizerAction,
      updateOptimizerAction,
      getOptimizerActionById: vi.fn(async (id) => actions.find((item) => item.id === id) || null),
      listOptimizerActions: vi.fn(async () => actions),
      listOptimizerUserOverrides: vi.fn(async () => actions.filter((action) => action.type === "user_override")),
    },
    refresh: vi.fn(async () => ({})),
  };
}

// 构造一条合法暂停建议。
function pauseSuggestion() {
  return { type: "pause_model", model: "p/a", durationSeconds: 60, eventKey: "entry:100" };
}

describe("optimizer actions", () => {
  it("暂停只落到授权组合和适配器，不产生无范围全局动作", async () => {
    // 创建内存环境。
    const harness = createHarness();
    // 保存执行前组合快照。
    const before = structuredClone(harness.combos[0]);
    // 执行建议。
    const result = await applyOptimizerSuggestions([pauseSuggestion()], {
      runId: "r1",
      settings: { ...DEFAULT_AUTO_OPTIMIZER, enabled: true, comboNames: ["main"] },
      repos: harness.repos,
      refreshOptimizerRuntime: harness.refresh,
    });
    // 组合和适配器各产生一条运行时动作。
    expect(result.applied).toBe(2);
    expect(harness.actions.filter((action) => action.type !== "user_override").map((action) => action.scope).sort()).toEqual(["adapter", "combo"]);
    // 手动禁用和成员数组均不改变。
    expect(harness.combos[0].disabledModels).toEqual(before.disabledModels);
    expect(harness.combos[0].models).toEqual(before.models);
    expect(harness.repos.updateCombo).not.toHaveBeenCalled();
    // 即使 AI 未提供时长，动作也使用默认期限并受最大时长约束。
    expect(harness.actions[0].expiresAt).not.toBeNull();
  });

  it("qoder-cn 日志建议可展开到 qdc 授权组合并在运行时暂停候选", async () => {
    // 组合使用 uiAlias qdc，日志使用 registry id qoder-cn。
    const harness = createHarness({ id: "c-qdc", name: "qdc-main", models: ["qdc/qmodel_latest", "qoder/jmodel"], disabledModels: [] });
    const result = await applyOptimizerSuggestions([
      { type: "pause_model", model: "qoder-cn/qmodel_latest", durationSeconds: 300, source: "rule", eventKey: "line:alias" },
    ], {
      runId: "r-alias",
      settings: { ...DEFAULT_AUTO_OPTIMIZER, enabled: true, comboNames: ["qdc-main"] },
      repos: harness.repos,
      refreshOptimizerRuntime: harness.refresh,
    });
    expect(result.applied).toBe(2);
    expect(harness.actions.some((action) => action.scope === "combo" && action.comboName === "qdc-main")).toBe(true);
    const { applyOptimizerPolicy } = await import("open-sse/services/optimizerPolicy.js");
    const policy = applyOptimizerPolicy(["qdc/qmodel_latest", "qoder/jmodel"], {
      enabled: true,
      kind: "combo",
      comboName: "qdc-main",
      actions: harness.actions,
      now: new Date(Date.now() + 60_000).toISOString(),
    });
    expect(policy.primary).not.toContain("qdc/qmodel_latest");
    expect(policy.primary).toContain("qoder/jmodel");
    expect(policy.fallback).toContain("qdc/qmodel_latest");
  });

  it("AI 重排自动展开到授权组合和适配器，默认优先级在请求策略中生效", async () => {
    // 创建授权环境，不提供 comboName 或 priority，模拟真实 AI 输出契约。
    const harness = createHarness();
    const result = await applyOptimizerSuggestions([{ type: "reorder_model", model: "p/b", eventKey: "ai:1" }], {
      runId: "r-reorder",
      settings: { ...DEFAULT_AUTO_OPTIMIZER, enabled: true, comboNames: ["main"] },
      repos: harness.repos,
      refreshOptimizerRuntime: harness.refresh,
    });
    expect(result.applied).toBe(2);
    expect(harness.actions.map((action) => action.scope).sort()).toEqual(["adapter", "combo"]);
    expect(harness.actions.every((action) => action.evidence.priority === 20 && action.expiresAt)).toBe(true);
    // 直接把已落库动作交给纯策略，验证不是“只创建记录但顺序不变”。
    const { applyOptimizerPolicy } = await import("open-sse/services/optimizerPolicy.js");
    const policy = applyOptimizerPolicy(["p/a", "p/b"], {
      enabled: true,
      kind: "combo",
      comboName: "main",
      actions: harness.actions,
      // 动作开始时间由服务端按当前时钟生成，查询时间必须晚于 startsAt。
      now: new Date(Date.now() + 60_000).toISOString(),
    });
    expect(policy.models[0]).toBe("p/b");
    expect(harness.repos.updateCombo).not.toHaveBeenCalled();
  });

  it("整运行撤销遍历超过 500 条的全部动作", async () => {
    // 构造 501 个活动动作，仓储按 offset/limit 模拟真实分页。
    const all = Array.from({ length: 501 }, (_, index) => ({ id: `a${index + 1}`, runId: "big", type: "pause_model", scope: "adapter", model: `p/m${index}`, status: "active", evidence: { eventKey: `e${index}` }, idempotencyKey: `k${index}` }));
    const updates = [];
    const repos = {
      listOptimizerActions: vi.fn(async ({ offset = 0, limit = 100 }) => all.slice(offset, offset + limit)),
      getOptimizerActionById: vi.fn(async (id) => all.find((action) => action.id === id)),
      updateOptimizerAction: vi.fn(async (id, patch) => {
        updates.push(id);
        Object.assign(all.find((action) => action.id === id), patch);
        return all.find((action) => action.id === id);
      }),
      // 模拟真实仓储把覆盖记录加入同一 run；先收集后撤销时，这些新记录不参与分页。
      createOptimizerAction: vi.fn(async (data) => {
        const created = { ...data, id: `override-${updates.length}` };
        all.push(created);
        return created;
      }),
    };
    const { undoOptimizerRun } = await import("@/lib/optimizer/actionsService.js");
    const result = await undoOptimizerRun("big", { repos, refreshOptimizerRuntime: vi.fn(async () => {}) });
    expect(result.results).toHaveLength(501);
    expect(new Set(updates).size).toBe(501);
    expect(repos.listOptimizerActions.mock.calls.some(([query]) => query.offset === 500)).toBe(true);
  });

  it("未授权组合不产生动作，独立开关分别阻止暂停和重排", async () => {
    // 无授权且关闭适配器。
    const denied = createHarness();
    const deniedResult = await applyOptimizerSuggestions([pauseSuggestion()], {
      runId: "r-denied",
      settings: { ...DEFAULT_AUTO_OPTIMIZER, enabled: true, comboNames: [], applyToAdapters: false },
      repos: denied.repos,
      refreshOptimizerRuntime: denied.refresh,
    });
    expect(deniedResult.applied).toBe(0);
    expect(denied.actions).toHaveLength(0);

    // 关闭自动暂停。
    const pausedOff = createHarness();
    const pauseResult = await applyOptimizerSuggestions([pauseSuggestion()], {
      runId: "r2",
      settings: { ...DEFAULT_AUTO_OPTIMIZER, enabled: true, autoDisable: false, comboNames: ["main"] },
      repos: pausedOff.repos,
      refreshOptimizerRuntime: pausedOff.refresh,
    });
    expect(pauseResult.results.every((item) => item.error === "auto_disable_disabled")).toBe(true);

    // 关闭自动重排。
    const reorderOff = createHarness();
    const reorderResult = await applyOptimizerSuggestions([{ type: "reorder_model", model: "p/b", comboName: "main" }], {
      runId: "r3",
      settings: { ...DEFAULT_AUTO_OPTIMIZER, enabled: true, autoReorder: false, comboNames: ["main"] },
      repos: reorderOff.repos,
      refreshOptimizerRuntime: reorderOff.refresh,
    });
    expect(reorderResult.results[0].error).toBe("auto_reorder_disabled");
  });

  it("同一运行重复执行复用动作，撤销只结束策略且不改组合", async () => {
    // 创建环境。
    const harness = createHarness();
    const options = {
      runId: "r4",
      settings: { ...DEFAULT_AUTO_OPTIMIZER, enabled: true, comboNames: ["main"], applyToAdapters: false },
      repos: harness.repos,
      refreshOptimizerRuntime: harness.refresh,
    };
    // 准备重排建议。
    const suggestion = { type: "reorder_model", model: "p/b", comboName: "main", eventKey: "entry:200" };
    // 执行两次。
    await applyOptimizerSuggestions([suggestion], options);
    await applyOptimizerSuggestions([suggestion], options);
    // 只有一条动作，且从未更新组合。
    expect(harness.actions.filter((action) => action.type === "reorder_model")).toHaveLength(1);
    expect(harness.repos.updateCombo).not.toHaveBeenCalled();
    const action = harness.actions.find((item) => item.type === "reorder_model");
    // 用户随后修改组合，撤销仍不应触碰当前成员。
    harness.combos[0].models = ["p/c"];
    const undone = await undoOptimizerAction(action.id, { repos: harness.repos, refreshOptimizerRuntime: harness.refresh });
    expect(undone.ok).toBe(true);
    expect(undone.configChanged).toBe(false);
    expect(undone.conflicts).toEqual([]);
    expect(harness.combos[0].models).toEqual(["p/c"]);
    // 撤销后写入同事件用户覆盖。
    expect(harness.actions.some((item) => item.type === "user_override" && item.evidence.eventKey === "entry:200")).toBe(true);
  });

  it("提前恢复后不同 run 的同一事件被跳过，新事件仍可执行", async () => {
    // 创建环境并执行、恢复一次暂停。
    const harness = createHarness();
    const settings = { ...DEFAULT_AUTO_OPTIMIZER, enabled: true, comboNames: ["main"], applyToAdapters: false };
    await applyOptimizerSuggestions([pauseSuggestion()], { runId: "r6", settings, repos: harness.repos, refreshOptimizerRuntime: harness.refresh });
    const action = harness.actions.find((item) => item.type === "pause_model");
    const first = await releaseOptimizerAction(action.id, { repos: harness.repos, refreshOptimizerRuntime: harness.refresh });
    const second = await releaseOptimizerAction(action.id, { repos: harness.repos, refreshOptimizerRuntime: harness.refresh });
    expect(first.ok).toBe(true);
    expect(first.configChanged).toBe(false);
    expect(second.alreadyFinished).toBe(true);
    expect(action.status).toBe("released");
    // 新 run 遇到同一日志事件必须跳过。
    const sameEvent = await applyOptimizerSuggestions([pauseSuggestion()], { runId: "r7", settings, repos: harness.repos, refreshOptimizerRuntime: harness.refresh });
    expect(sameEvent.results[0].error).toBe("user_override");
    // 新日志事件不被旧覆盖误伤。
    const newEvent = await applyOptimizerSuggestions([pauseSuggestion()].map((item) => ({ ...item, eventKey: "entry:999" })), { runId: "r8", settings, repos: harness.repos, refreshOptimizerRuntime: harness.refresh });
    expect(newEvent.applied).toBe(1);
  });

  it("AI 等待期间撤权后不继续创建动作", async () => {
    // 创建环境。
    const harness = createHarness();
    // 动态设置先开启后关闭。
    let enabled = true;
    const settings = { ...DEFAULT_AUTO_OPTIMIZER, enabled: true, comboNames: ["main"], applyToAdapters: false };
    const result = await applyOptimizerSuggestions([pauseSuggestion()], {
      runId: "r9",
      settings,
      getLatestSettings: async () => {
        // 模拟 AI 返回前用户关闭总开关。
        enabled = false;
        return { ...settings, enabled };
      },
      repos: harness.repos,
      refreshOptimizerRuntime: harness.refresh,
    });
    expect(result.applied).toBe(0);
    expect(result.results[0].error).toBe("optimizer_disabled_during_analysis");
    expect(harness.actions).toHaveLength(0);
  });
});
