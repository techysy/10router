// 验证未知签名审计：去重计数、样本上限与列表查询（不再有出队阈值）。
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
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "10router-unknown-sig-"));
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

describe("unknown signature audit", () => {
  it("同签名重复入队只累加计数，样本最多保留 5 条", async () => {
    // 初始化数据库并读取仓储。
    const repo = await import("@/lib/db/repos/unknownSignaturesRepo.js");
    // 同一签名连续入队 7 次，每次带不同的原始行。
    for (let i = 0; i < 7; i += 1) {
      // 每次使用相同签名和不同样本行。
      await repo.upsertUnknownSignature({ signature: "loomy|429|unknown", provider: "loomy", statusCode: 429, rawLine: `line-${i}`, now: "2026-12-17T10:00:00.000Z" });
    }
    // 读取记录。
    const record = await repo.getUnknownSignature("loomy|429|unknown");
    // 计数累加到 7。
    expect(record.count).toBe(7);
    // 只保留最近 5 条样本。
    expect(record.sampleLines).toHaveLength(5);
    expect(record.sampleLines[0]).toBe("line-2");
    expect(record.sampleLines[4]).toBe("line-6");
  });

  it("列表按最后出现时间倒序返回审计记录", async () => {
    // 初始化数据库并读取仓储。
    const repo = await import("@/lib/db/repos/unknownSignaturesRepo.js");
    // 两条不同签名，后者更晚出现。
    await repo.upsertUnknownSignature({ signature: "a|500|one", provider: "a", statusCode: 500, rawLine: "a-1", now: "2026-12-17T10:00:00.000Z" });
    await repo.upsertUnknownSignature({ signature: "b|500|two", provider: "b", statusCode: 500, rawLine: "b-1", now: "2026-12-17T11:00:00.000Z" });
    // 列表按最后出现时间倒序。
    const list = await repo.listUnknownSignatures();
    expect(list.map((row) => row.signature)).toEqual(["b|500|two", "a|500|one"]);
  }, 30000);
});
