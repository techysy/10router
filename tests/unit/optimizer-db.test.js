// 验证优化器表迁移、记录往返、幂等动作和备份恢复。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// 保存原始数据目录，避免影响其他测试。
const originalDataDir = process.env.DATA_DIR;
// 每个测试使用独立临时目录。
let tempDir;

beforeEach(() => {
  // 创建临时数据目录。
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "10router-optimizer-db-"));
  // 将数据库指向临时目录。
  process.env.DATA_DIR = tempDir;
  // 清理数据库全局单例。
  delete global._dbAdapter;
  // 重置模块缓存以重新读取路径配置。
  vi.resetModules();
});

afterEach(() => {
  // 关闭当前数据库连接。
  try { global._dbAdapter?.instance?.close?.(); } catch {}
  // 清理全局适配器。
  delete global._dbAdapter;
  // 删除临时目录。
  fs.rmSync(tempDir, { recursive: true, force: true });
  // 恢复原始环境变量。
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

describe("optimizer database", () => {
  it("迁移创建三张表并支持运行、动作和评估往返", async () => {
    // 动态导入确保使用临时数据目录。
    const dbModule = await import("@/lib/db/index.js");
    // 初始化数据库并取得底层适配器。
    const { getAdapter } = await import("@/lib/db/driver.js");
    const db = await getAdapter();
    // 查询实际存在的新表。
    const tables = db.all(`SELECT name FROM sqlite_master WHERE type='table'`).map((row) => row.name);
    // 三张优化器表必须存在。
    expect(tables).toEqual(expect.arrayContaining(["optimizerRuns", "optimizerActions", "optimizerAssessments"]));
    // 创建一条运行摘要。
    const run = await dbModule.createOptimizerRun({ type: "analysis", summary: "测试摘要", stats: { rateLimits: 2 } });
    // 完成运行并保存清理结果。
    const finished = await dbModule.updateOptimizerRun(run.id, { status: "completed", cleanup: { removedLines: 10 } });
    // JSON 字段必须正确还原。
    expect(finished.stats).toEqual({ rateLimits: 2 });
    expect(finished.cleanup).toEqual({ removedLines: 10 });
    // 创建一个带快照和到期时间的动作。
    const action = await dbModule.createOptimizerAction({
      runId: run.id,
      idempotencyKey: "event-1|model-a",
      model: "provider/model-a",
      beforeSnapshot: { models: ["model-a"] },
      expiresAt: "2026-12-13T01:00:00.000Z",
    });
    // 相同幂等键必须返回同一动作。
    const duplicate = await dbModule.createOptimizerAction({ runId: run.id, idempotencyKey: "event-1|model-a", model: "provider/model-a" });
    expect(duplicate.id).toBe(action.id);
    // 快照必须还原为对象。
    expect((await dbModule.getOptimizerActionById(action.id)).beforeSnapshot).toEqual({ models: ["model-a"] });
    // 活动动作查询应包含该记录。
    expect(await dbModule.listActiveOptimizerActions()).toHaveLength(1);
    // 创建一条能力评估。
    await dbModule.createOptimizerAssessment({ runId: run.id, model: "provider/model-a", capability: "tool", status: "pass", latencyMs: 123 });
    // 最新评估查询应返回该维度。
    const assessments = await dbModule.getLatestOptimizerAssessments();
    expect(assessments[0]).toMatchObject({ model: "provider/model-a", capability: "tool", status: "pass", latencyMs: 123 });
    // 删除运行摘要。
    await dbModule.deleteOptimizerRun(run.id);
    // 运行应不存在。
    expect(await dbModule.getOptimizerRunById(run.id)).toBeNull();
    // 动作审计不能随摘要级联删除。
    expect(await dbModule.getOptimizerActionById(action.id)).not.toBeNull();
    // 首次迁移在高负载 CI 上可能超过默认 5 秒。
  }, 30000);

  it("动作列表支持稳定分页和 offset", async () => {
    // 初始化动作仓储。
    const { createOptimizerAction, listOptimizerActions } = await import("@/lib/db/index.js");
    // 创建三条同运行、同毫秒的记录，验证 id 次序保证分页稳定。
    for (const index of [1, 2, 3]) {
      await createOptimizerAction({ runId: "page-run", idempotencyKey: `page-${index}`, model: `p/m${index}` });
    }
    // 第一页取两条，第二页使用 offset 取剩余一条。
    const first = await listOptimizerActions({ runId: "page-run", limit: 2, offset: 0 });
    const second = await listOptimizerActions({ runId: "page-run", limit: 2, offset: 2 });
    // 两页不得重复，且第二页数量正确。
    expect(first).toHaveLength(2);
    expect(second).toHaveLength(1);
    expect(new Set([...first, ...second].map((action) => action.id)).size).toBe(3);
    expect(first.map((action) => action.idempotencyKey)).not.toContain(second[0].idempotencyKey);
  });

  it("到期动作可批量标记 expired", async () => {
    // 初始化数据库仓库。
    const { createOptimizerAction, expireOptimizerActions, listActiveOptimizerActions } = await import("@/lib/db/index.js");
    // 创建一个已经过期的动作。
    await createOptimizerAction({ idempotencyKey: "old", expiresAt: "2020-01-01T00:00:00.000Z" });
    // 创建一个尚未到期的动作。
    await createOptimizerAction({ idempotencyKey: "future", expiresAt: "2099-01-01T00:00:00.000Z" });
    // 执行过期清理。
    const result = await expireOptimizerActions("2026-12-13T00:00:00.000Z");
    // 应只有一条被标记过期。
    expect(result.expired).toBe(1);
    // 活动列表只剩未来动作。
    const active = await listActiveOptimizerActions();
    expect(active).toHaveLength(1);
    expect(active[0].idempotencyKey).toBe("future");
  });

  it("优化器规则整体更新并支持空数组删除", async () => {
    // 使用临时数据库的真实设置仓库。
    const { getSettings, updateSettings } = await import("@/lib/db/repos/settingsRepo.js");
    // 先保存一条规则和一个其他优化器字段。
    await updateSettings({ autoOptimizer: { rateLimitBaseSeconds: 45, rules: [{ id: "r1", name: "优先 A", action: "prefer", provider: "p", weight: 30 }] } });
    // 读取确认规则与其他字段均保留。
    const saved = await getSettings();
    expect(saved.autoOptimizer.rules).toHaveLength(1);
    expect(saved.autoOptimizer.rules[0]).toMatchObject({ id: "r1", weight: 30, enabled: true });
    expect(saved.autoOptimizer.rateLimitBaseSeconds).toBe(45);
    // 提交空数组表示删除全部规则，而不是合并保留旧值。
    await updateSettings({ autoOptimizer: { rules: [] } });
    const cleared = await getSettings();
    expect(cleared.autoOptimizer.rules).toEqual([]);
    expect(cleared.autoOptimizer.rateLimitBaseSeconds).toBe(45);
  });

  it("逐模型排序值可由局部更新持久化", async () => {
    // 使用临时数据库的真实设置仓库。
    const { getSettings, updateSettings } = await import("@/lib/db/repos/settingsRepo.js");
    // 模拟模型工具保存排序值：只提交 modelSortValues 子字段（a6aaa76 起免费标记已换成逐模型排序值）。
    const saved = await updateSettings({ autoOptimizer: { modelSortValues: { " p/a ": "35", "p/b": 1200, "p/c": "abc" } } });
    // 返回值应保留规范化后的映射：键去空格、数值四舍五入并夹在 0～1000、非数值被丢弃。
    expect(saved.autoOptimizer.modelSortValues).toEqual({ "p/a": 35, "p/b": 1000 });
    // 重新读取确认已真正写入数据库。
    expect((await getSettings()).autoOptimizer.modelSortValues).toEqual({ "p/a": 35, "p/b": 1000 });
  });

  it("导出再导入保留优化记录", async () => {
    // 初始化备份相关仓库。
    const dbModule = await import("@/lib/db/index.js");
    // 创建运行和评估。
    const run = await dbModule.createOptimizerRun({ summary: "备份摘要", suggestions: [{ type: "pause_model" }] });
    await dbModule.createOptimizerAssessment({ runId: run.id, model: "p/m", capability: "vision", status: "unsupported" });
    // 导出完整数据库。
    const backup = await dbModule.exportDb();
    // 备份应包含优化记录。
    expect(backup.optimizerRuns).toHaveLength(1);
    expect(backup.optimizerAssessments).toHaveLength(1);
    // 清空运行后再导入备份。
    await dbModule.clearOptimizerRuns();
    expect(await dbModule.listOptimizerRuns()).toHaveLength(0);
    await dbModule.importDb(backup);
    // 导入后运行摘要应恢复。
    const runs = await dbModule.listOptimizerRuns();
    expect(runs).toHaveLength(1);
    expect(runs[0].suggestions).toEqual([{ type: "pause_model" }]);
    // 评估记录也应恢复。
    expect(await dbModule.listOptimizerAssessments()).toHaveLength(1);
  });
});
