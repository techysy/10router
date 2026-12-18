// 分析记录仓储：逐条写入、按来源/job/签名/结果查询、计数与聚合。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// 临时数据目录与原始环境。
let tempDir;
let originalDataDir;

// 每个用例使用独立数据库，避免记录串场。
beforeEach(() => {
  originalDataDir = process.env.DATA_DIR;
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "10router-analysis-records-"));
  process.env.DATA_DIR = tempDir;
  delete global._dbAdapter;
  vi.resetModules();
});

// 清理数据库连接与临时目录。
afterEach(() => {
  try { global._dbAdapter?.instance?.close?.(); } catch {}
  delete global._dbAdapter;
  fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

// 构造一条记录。
function record(overrides = {}) {
  return {
    source: "realtime",
    provider: "loomy",
    model: "gpt-4o",
    statusCode: 500,
    signature: "loomy|500|mystery failure",
    rawLine: "upstream mystery failure",
    stage: "ai",
    result: "rule_created",
    reason: null,
    ruleId: "rule-1",
    category: "server_error",
    action: "avoid",
    aiModel: "analysis/model",
    promptTokens: 40,
    completionTokens: 20,
    durationMs: 120,
    ...overrides,
  };
}

describe("analysisRecordRepository", () => {
  it("批量写入后可按来源、job、签名、结果查询并统计", async () => {
    // 导入仓储。
    const repo = await import("@/lib/optimizer/analysisRecordRepository.js");
    // 写入 4 条记录：2 条实时、2 条历史。
    const count = await repo.insertAnalysisRecords([
      record(),
      record({ signature: "loomy|429|rate limit", statusCode: 429, result: "skipped_rate_limit", category: "short_rate_limit", action: "cooldown" }),
      record({ source: "history", jobId: "job-1", signature: "qoder|401|unauthorized", statusCode: 401, result: "skipped_existing_rule", ruleId: "rule-2" }),
      record({ source: "history", jobId: "job-1", signature: "qoder|500|teapot", statusCode: 500, result: "skipped_duplicate" }),
    ]);
    expect(count).toBe(4);
    // 按来源过滤。
    expect(await repo.listAnalysisRecords({ source: "history" })).toHaveLength(2);
    // 按 job 过滤。
    expect(await repo.listAnalysisRecords({ jobId: "job-1" })).toHaveLength(2);
    // 按签名查询单条日志链路。
    expect(await repo.listAnalysisRecords({ signature: "loomy|500|mystery failure" })).toHaveLength(1);
    // 按结果过滤。
    expect(await repo.listAnalysisRecords({ result: "skipped_duplicate" })).toHaveLength(1);
    // 总数与结果聚合。
    expect(await repo.countAnalysisRecords({ source: "history" })).toBe(2);
    expect(await repo.summarizeAnalysisRecords({ source: "history" })).toEqual({ skipped_existing_rule: 1, skipped_duplicate: 1 });
    // 数字字段恢复为 Number。
    const [first] = await repo.listAnalysisRecords({ signature: "loomy|500|mystery failure" });
    expect(first.statusCode).toBe(500);
    expect(first.promptTokens).toBe(40);
  }, 30000);

  it("rawLine 超长时截断到 1000 字符，limit 上限夹取", async () => {
    // 导入仓储。
    const repo = await import("@/lib/optimizer/analysisRecordRepository.js");
    // 写入超长日志。
    await repo.insertAnalysisRecord(record({ rawLine: "x".repeat(3000) }));
    // 查询记录。
    const [row] = await repo.listAnalysisRecords({ limit: 5000 });
    // 截断生效。
    expect(row.rawLine).toHaveLength(1000);
  }, 30000);

  it("aiTarget 与 attemptsJson 可写入并反序列化，旧记录保持空数组", async () => {
    const repo = await import("@/lib/optimizer/analysisRecordRepository.js");
    // 带尝试明细的新记录。
    await repo.insertAnalysisRecord(record({
      aiTarget: "analysis-combo",
      attempts: [
        { model: "p/a", ok: false, status: 429, durationMs: 1200, promptTokens: null, completionTokens: null, error: "http_429" },
        { model: "p/b", ok: true, status: 200, durationMs: 9000, promptTokens: 30, completionTokens: 12, error: null },
      ],
    }));
    // 不带尝试明细的旧记录。
    await repo.insertAnalysisRecord(record({ signature: "old|500|legacy", aiTarget: null }));
    const [fresh] = await repo.listAnalysisRecords({ signature: "loomy|500|mystery failure" });
    expect(fresh.aiTarget).toBe("analysis-combo");
    expect(fresh.attempts).toHaveLength(2);
    expect(fresh.attempts[0]).toMatchObject({ model: "p/a", status: 429, promptTokens: null, error: "http_429" });
    const [legacy] = await repo.listAnalysisRecords({ signature: "old|500|legacy" });
    expect(legacy.aiTarget).toBeNull();
    expect(legacy.attempts).toEqual([]);
  }, 30000);

  it("results 多值过滤与 clearAnalysisRecords 只删分析记录", async () => {
    const repo = await import("@/lib/optimizer/analysisRecordRepository.js");
    await repo.insertAnalysisRecords([
      record({ signature: "a", result: "rule_created" }),
      record({ signature: "b", result: "skipped_duplicate" }),
      record({ signature: "c", result: "skipped_not_error", source: "history" }),
      record({ signature: "d", result: "skipped_existing_rule", source: "history" }),
    ]);
    // 汇总 chip 对应的多值过滤。
    expect(await repo.listAnalysisRecords({ results: ["rule_created", "skipped_duplicate"] })).toHaveLength(2);
    expect(await repo.countAnalysisRecords({ results: ["rule_created", "skipped_duplicate"] })).toBe(2);
    // 按筛选清空：只删 source=history 的两条。
    expect(await repo.clearAnalysisRecords({ source: "history" })).toBe(2);
    expect(await repo.countAnalysisRecords({})).toBe(2);
    // 无筛选清空剩余记录。
    expect(await repo.clearAnalysisRecords({})).toBe(2);
    expect(await repo.countAnalysisRecords({})).toBe(0);
  }, 30000);

  it("无记录时返回空数组与 0", async () => {
    // 导入仓储。
    const repo = await import("@/lib/optimizer/analysisRecordRepository.js");
    // 空查询。
    expect(await repo.listAnalysisRecords({ jobId: "missing" })).toEqual([]);
    expect(await repo.countAnalysisRecords({ jobId: "missing" })).toBe(0);
    expect(await repo.summarizeAnalysisRecords({ jobId: "missing" })).toEqual({});
  }, 30000);
});
