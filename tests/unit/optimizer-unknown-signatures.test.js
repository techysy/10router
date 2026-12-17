// 验证未知签名队列去重计数、样本上限与三条出队路径（Phase 0 0.5）。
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

describe("unknown signature queue", () => {
  it("同签名重复入队只累加计数，样本最多保留 5 条", async () => {
    // 初始化数据库并读取队列仓储。
    const repo = await import("@/lib/db/repos/unknownSignaturesRepo.js");
    // 同一签名连续入队 7 次，每次带不同的原始行。
    for (let i = 0; i < 7; i += 1) {
      // 每次使用相同签名和不同样本行。
      await repo.upsertUnknownSignature({ signature: "loomy|429|unknown", provider: "loomy", statusCode: 429, rawLine: `line-${i}`, now: "2026-12-17T10:00:00.000Z" });
    }
    // 读取队列记录。
    const record = await repo.getUnknownSignature("loomy|429|unknown");
    // 计数累加到 7。
    expect(record.count).toBe(7);
    // 只保留最近 5 条样本。
    expect(record.sampleLines).toHaveLength(5);
    expect(record.sampleLines[0]).toBe("line-2");
    expect(record.sampleLines[4]).toBe("line-6");
    // 同一分钟桶累计 7 次。
    expect(record.windowCount["2026-12-17T10:00"]).toBe(7);
    // 新记录默认处于 collecting。
    expect(record.queueStatus).toBe("collecting");
  });

  it("纯函数判定三条出队路径与负例", async () => {
    // 导入纯函数与阈值。
    const { isDequeueReady, UNKNOWN_DEQUEUE_RULES } = await import("@/lib/db/repos/unknownSignaturesRepo.js");
    // 基准时间（毫秒）。
    const nowMs = Date.parse("2026-12-17T10:00:00.000Z");
    // 当前分钟桶。
    const bucket = "2026-12-17T10:00";
    // 路径 1：10 分钟窗口内出现 5 次。
    expect(isDequeueReady({ queueStatus: "collecting", count: 3, firstSeen: "2026-12-17T09:59:00.000Z", lastSeen: "2026-12-17T09:59:30.000Z", windowCount: { [bucket]: 5 } }, nowMs)).toBe(true);
    // 路径 2：累计达到 10 次。
    expect(isDequeueReady({ queueStatus: "collecting", count: 10, firstSeen: "2026-12-17T09:00:00.000Z", lastSeen: "2026-12-17T09:59:00.000Z", windowCount: {} }, nowMs)).toBe(true);
    // 路径 3：跨 24 小时且累计 20 次（窗口密度不达标）。
    expect(isDequeueReady({ queueStatus: "collecting", count: 20, firstSeen: "2026-12-16T08:00:00.000Z", lastSeen: "2026-12-17T09:59:00.000Z", windowCount: { [bucket]: 1 } }, nowMs)).toBe(true);
    // 负例：各项都低于阈值时不就绪。
    expect(isDequeueReady({ queueStatus: "collecting", count: 4, firstSeen: "2026-12-17T09:59:00.000Z", lastSeen: "2026-12-17T09:59:30.000Z", windowCount: { [bucket]: 2 } }, nowMs)).toBe(false);
    // 负例：超过 7 天未出现不再出队，即使累计很高。
    expect(isDequeueReady({ queueStatus: "collecting", count: 99, firstSeen: "2026-11-01T00:00:00.000Z", lastSeen: "2026-12-01T00:00:00.000Z", windowCount: {} }, nowMs)).toBe(false);
    // 负例：非 collecting 状态不参与出队。
    expect(isDequeueReady({ queueStatus: "ready_for_ai", count: 99, firstSeen: "2026-12-17T09:00:00.000Z", lastSeen: "2026-12-17T09:59:00.000Z" }, nowMs)).toBe(false);
    // 配置存在样本上限与阈值。
    expect(UNKNOWN_DEQUEUE_RULES.sampleMaxLines).toBe(5);
  });

  it("数据库查询只返回满足条件的 collecting 记录", async () => {
    // 初始化数据库并读取队列仓储。
    const repo = await import("@/lib/db/repos/unknownSignaturesRepo.js");
    // 基准时间（毫秒）。
    const nowMs = Date.parse("2026-12-17T10:00:00.000Z");
    const now = new Date(nowMs).toISOString();
    // 就绪记录：累计 10 次。
    for (let i = 0; i < 10; i += 1) {
      // 累加到 10 次。
      await repo.upsertUnknownSignature({ signature: "ready|429|busy", provider: "ready", statusCode: 429, rawLine: `r-${i}`, now });
    }
    // 未就绪记录：仅 2 次。
    for (let i = 0; i < 2; i += 1) {
      // 计数不足。
      await repo.upsertUnknownSignature({ signature: "quiet|429|odd", provider: "quiet", statusCode: 429, rawLine: `q-${i}`, now });
    }
    // 手动标记为 ready_for_ai 的记录不再重复出队。
    await repo.upsertUnknownSignature({ signature: "done|429|handled", provider: "done", statusCode: 429, rawLine: "d-1", now });
    for (let i = 0; i < 9; i += 1) {
      // 补足计数但状态改为 ready_for_ai。
      await repo.upsertUnknownSignature({ signature: "done|429|handled", provider: "done", statusCode: 429, rawLine: "d-1", now });
    }
    await repo.markUnknownSignatureStatus("done|429|handled", "ready_for_ai", now);
    // 查询满足出队条件的记录。
    const ready = await repo.listDequeueReadySignatures({ nowMs });
    // 只剩 ready 签名。
    expect(ready.map((row) => row.signature)).toEqual(["ready|429|busy"]);
    // 按状态列表查询可看到已出队记录。
    const queued = await repo.listUnknownSignatures({ queueStatus: "ready_for_ai" });
    expect(queued.map((row) => row.signature)).toEqual(["done|429|handled"]);
  }, 30000);
});
