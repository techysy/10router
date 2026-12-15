// 验证分析编排的字段兼容、AI 降级和“先持久化后清日志”顺序。
import { describe, expect, it, vi } from "vitest";
import { runOptimizerAnalysis } from "@/lib/optimizer/analysisService.js";
import { DEFAULT_AUTO_OPTIMIZER } from "@/lib/db/repos/settingsRepo.js";

// 创建内存仓储，记录更新顺序且不依赖真实数据库。
function createDb() {
  // 保存运行副本和事件顺序。
  const state = { run: { id: "run-1" }, updates: [], events: [] };
  return {
    state,
    // 创建固定运行。
    createOptimizerRun: vi.fn(async () => state.run),
    // 合并补丁并记录顺序。
    updateOptimizerRun: vi.fn(async (id, patch) => {
      state.events.push(patch.status === "completed" && patch.cleanup?.status === "pending" ? "analysis-saved" : "cleanup-saved");
      state.run = { ...state.run, ...patch };
      state.updates.push(patch);
      return state.run;
    }),
    // 摘要清理在测试中不做实际操作。
    pruneOptimizerRuns: vi.fn(async () => ({ deleted: 0 })),
    // 默认没有用量记录。
    getOptimizerUsageMetadata: vi.fn(async () => []),
  };
}

// 构造包含一条明确限流事件的快照。
function snapshot() {
  return {
    lines: ["[2026-12-13T00:00:00.000Z] [ERROR] 429 [p/a] retry after 60 seconds rate limited"],
    ids: ["line-1"],
  };
}

describe("optimizer analysis service", () => {
  it("合并模型聚合并生成供应商级暂停建议，再持久化和清理", async () => {
    const db = createDb();
    const cleanup = vi.fn(() => ({ status: "removed", removed: 1 }));
    const result = await runOptimizerAnalysis({
      settings: { ...DEFAULT_AUTO_OPTIMIZER, routerModel: "" },
      snapshot: snapshot(),
      db,
      logOps: { cleanupAnalyzedSnapshot: cleanup },
      usageRows: [{ provider: "p", model: "a", status: "success" }],
    });
    // 同一供应商只产生一条建议，目标是供应商而不是具体模型。
    expect(result.suggestions).toHaveLength(1);
    expect(result.suggestions[0]).toMatchObject({ type: "pause_model", model: "p", durationSeconds: 60 });
    expect(result.suggestions[0].evidence.models).toEqual(["p/a"]);
    expect(result.stats.models[0].requests).toBe(1);
    expect(result.stats.models[0].successes).toBe(1);
    expect(db.state.events).toEqual(["analysis-saved", "cleanup-saved"]);
    expect(cleanup).toHaveBeenCalledOnce();
  });

  it("AI 超时或返回非法建议时保留规则结果并记录降级", async () => {
    const db = createDb();
    const result = await runOptimizerAnalysis({
      settings: { ...DEFAULT_AUTO_OPTIMIZER, routerModel: "p/decision" },
      snapshot: snapshot(),
      db,
      logOps: { cleanupAnalyzedSnapshot: vi.fn(() => ({ status: "removed" })) },
      callAi: vi.fn(async () => { throw new Error("timeout"); }),
    });
    expect(result.suggestions).toHaveLength(1);
    expect(result.run.degradation.some((item) => item.code === "ai_unavailable")).toBe(true);
  });

  it("AI 越界模型建议被拒绝，合法建议可合并", async () => {
    const db = createDb();
    const result = await runOptimizerAnalysis({
      settings: { ...DEFAULT_AUTO_OPTIMIZER, routerModel: "p/decision" },
      snapshot: snapshot(),
      db,
      logOps: { cleanupAnalyzedSnapshot: vi.fn(() => ({ status: "removed" })) },
      callAi: vi.fn(async () => ({
        suggestions: [
          { type: "pause_model", model: "other/model", durationSeconds: 999999 },
          { type: "reorder_model", model: "p/a", reason: "AI 判断" },
        ],
      })),
    });
    expect(result.suggestions.some((item) => item.source === "ai" && item.type === "reorder_model")).toBe(true);
    expect(result.run.suggestions.rejected[0].reason).toBe("model_out_of_scope");
  });

  it("候选范围按供应商别名匹配，qoder-cn 日志可命中 qdc 组合模型", async () => {
    const db = createDb();
    const result = await runOptimizerAnalysis({
      settings: { ...DEFAULT_AUTO_OPTIMIZER, routerModel: "" },
      snapshot: {
        lines: ["[2026-12-13T00:00:00.000Z] [ERROR] 429 [qoder-cn/qmodel_latest] retry after 60 seconds rate limited"],
        ids: ["line-alias"],
      },
      allowedModels: new Set(["qdc/qmodel_latest"]),
      db,
      logOps: { cleanupAnalyzedSnapshot: vi.fn(() => ({ status: "removed" })) },
    });
    expect(result.suggestions).toHaveLength(1);
    // 别名归一化后建议目标是 registry 正式 id，而不是日志里的 uiAlias。
    expect(result.suggestions[0]).toMatchObject({ type: "pause_model", model: "qoder-cn" });
    expect(result.suggestions[0].evidence.models).toEqual(["qoder-cn/qmodel_latest"]);
    expect(result.run.stats.diagnostics.ignoredByScope).toBe(0);
  });

  it("分析失败时不清理日志，失败运行落库", async () => {
    const db = createDb();
    const cleanup = vi.fn();
    await expect(runOptimizerAnalysis({
      settings: DEFAULT_AUTO_OPTIMIZER,
      snapshot: null,
      db,
      logOps: { captureConsoleSnapshot: () => { throw new Error("buffer unavailable"); }, cleanupAnalyzedSnapshot: cleanup },
    })).rejects.toThrow("buffer unavailable");
    expect(cleanup).not.toHaveBeenCalled();
    expect(db.state.run.status).toBe("failed");
    expect(db.state.run.cleanup.status).toBe("skipped_analysis_failed");
  });

  it("清理异常不把已完成分析改成失败", async () => {
    const db = createDb();
    const result = await runOptimizerAnalysis({
      settings: DEFAULT_AUTO_OPTIMIZER,
      snapshot: snapshot(),
      db,
      logOps: { cleanupAnalyzedSnapshot: () => { throw new Error("remove failed"); } },
    });
    expect(result.run.status).toBe("completed");
    expect(result.cleanup).toMatchObject({ status: "failed", removed: 0 });
  });
});
