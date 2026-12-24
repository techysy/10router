// 覆盖实际使用路径的可达性标记：失败分类、节流写入、成功恢复。
import { beforeEach, describe, expect, it, vi } from "vitest";

// 数据库写入与查询替身。
const dbMocks = vi.hoisted(() => ({
  createOptimizerAssessment: vi.fn(async (row) => row),
  getLatestOptimizerAssessments: vi.fn(async () => []),
}));

// mock 数据库出口，避免测试触碰真实 SQLite。
vi.mock("@/lib/db/index.js", () => ({
  createOptimizerAssessment: dbMocks.createOptimizerAssessment,
  getLatestOptimizerAssessments: dbMocks.getLatestOptimizerAssessments,
}));

// 在 mock 之后导入被测模块。
import { classifyRuntimeFailure, recordRuntimeFailure, recordRuntimeSuccess, resetRuntimeReachabilityState } from "@/lib/optimizer/runtimeReachability.js";

// 每个用例前清空 mock 与模块缓存。
beforeEach(() => {
  // 清空调用记录。
  dbMocks.createOptimizerAssessment.mockClear();
  // 清空最新评估返回。
  dbMocks.getLatestOptimizerAssessments.mockReset();
  // 默认没有历史评估。
  dbMocks.getLatestOptimizerAssessments.mockResolvedValue([]);
  // 重置节流与缓存。
  resetRuntimeReachabilityState();
});

describe("classifyRuntimeFailure", () => {
  it("429 与限流文本映射为 rate_limited", () => {
    // 429 状态码。
    expect(classifyRuntimeFailure({ status: 429 })).toEqual({ status: "rate_limited", errorCategory: "rate_limited" });
    // 文本匹配。
    expect(classifyRuntimeFailure({ status: 500, errorText: "Rate limit exceeded" })).toEqual({ status: "rate_limited", errorCategory: "rate_limited" });
  });

  it("401/403 与封禁文本映射为 fail/forbidden", () => {
    // 403 状态码。
    expect(classifyRuntimeFailure({ status: 403 })).toEqual({ status: "fail", errorCategory: "forbidden" });
    // 文本匹配账号封禁。
    expect(classifyRuntimeFailure({ status: 400, errorText: "account has been suspended" })).toEqual({ status: "fail", errorCategory: "forbidden" });
  });

  it("404、超时、5xx 与传输错误分别映射", () => {
    // 模型不存在。
    expect(classifyRuntimeFailure({ status: 404 })).toEqual({ status: "fail", errorCategory: "model_not_found" });
    // 超时文本。
    expect(classifyRuntimeFailure({ status: 504 })).toEqual({ status: "timeout", errorCategory: "timeout" });
    // 服务端错误。
    expect(classifyRuntimeFailure({ status: 500 })).toEqual({ status: "fail", errorCategory: "server_error" });
    // 传输错误。
    expect(classifyRuntimeFailure({ transport: true })).toEqual({ status: "fail", errorCategory: "transport" });
  });

  it("普通 400 不标记模型不可用", () => {
    // 400 通常是请求本身错误。
    expect(classifyRuntimeFailure({ status: 400, errorText: "invalid parameter" })).toBeNull();
  });
});

describe("recordRuntimeFailure / recordRuntimeSuccess", () => {
  it("失败按节流写入 runtime 评估", () => {
    // 首次失败写入。
    const first = recordRuntimeFailure({ model: "p/a", status: 429, nowMs: 1000 });
    // 返回写入 Promise。
    expect(first).toBeTruthy();
    // 写入字段符合预期。
    expect(dbMocks.createOptimizerAssessment).toHaveBeenCalledTimes(1);
    const row = dbMocks.createOptimizerAssessment.mock.calls[0][0];
    expect(row).toMatchObject({ model: "p/a", capability: "text", status: "rate_limited", evidenceSource: "runtime", errorCategory: "rate_limited" });
    // 节流窗口内相同失败不重复写库。
    expect(recordRuntimeFailure({ model: "p/a", status: 429, nowMs: 2000 })).toBeNull();
    expect(dbMocks.createOptimizerAssessment).toHaveBeenCalledTimes(1);
    // 超过节流窗口后允许再次写库。
    expect(recordRuntimeFailure({ model: "p/a", status: 429, nowMs: 40000 })).toBeTruthy();
    expect(dbMocks.createOptimizerAssessment).toHaveBeenCalledTimes(2);
  });

  it("最近结论非 pass 时成功写入 pass 用于恢复", async () => {
    // 模拟历史评估为 rate_limited。
    dbMocks.getLatestOptimizerAssessments.mockResolvedValue([{ model: "p/a", capability: "text", status: "rate_limited" }]);
    // 记录成功。
    await recordRuntimeSuccess({ model: "p/a", nowMs: 5000 });
    // 写入 pass 评估。
    expect(dbMocks.createOptimizerAssessment).toHaveBeenCalledTimes(1);
    expect(dbMocks.createOptimizerAssessment.mock.calls[0][0]).toMatchObject({ model: "p/a", status: "pass", evidenceSource: "runtime" });
    // 缓存已更新为 pass，再次成功不重复写库。
    await recordRuntimeSuccess({ model: "p/a", nowMs: 6000 });
    expect(dbMocks.createOptimizerAssessment).toHaveBeenCalledTimes(1);
  });
});
