// 验证真实限流日志格式、聚合和未知行处理。
import { describe, expect, it } from "vitest";
import { parseConsoleLine, parseLogSnapshot } from "@/lib/optimizer/logParser.js";

describe("optimizer log parser", () => {
  it("提取 qoder 的 429、Retry-After 和模型锁", () => {
    // 构造脱敏合成日志，避免把真实账号写入测试。
    const line = `[2026-12-13T00:00:00.000Z] [ERROR] 429 [qoder-cn/auto] channel failed: retryAfterSeconds:60 {"isQueued":true,"global":true}`;
    const event = parseConsoleLine(line);
    // 必须识别出完整模型。
    expect(event.key).toBe("qoder-cn/auto");
    // 状态和重试时间正确。
    expect(event.status).toBe(429);
    expect(event.retryAfterSeconds).toBe(60);
    // 队列和全局标记不能丢失。
    expect(event.queue).toBe(true);
    expect(event.global).toBe(true);
  });

  it("识别免费额度耗尽而不是普通短限流", () => {
    const line = `2026-12-13T00:00:00Z [opencode/deepseek-v4-free] Free usage limit reached. Try again later.`;
    const event = parseConsoleLine(line);
    expect(event.key).toBe("opencode/deepseek-v4-free");
    expect(event.category).toBe("quota_exhausted");
  });

  it("统计全部账号锁定并保留安全计数", () => {
    const line = `2026-12-13T00:00:00Z [qoder-cn/auto] All 3 accounts locked: modelLock_auto`;
    const event = parseConsoleLine(line);
    expect(event.accountsLocked).toBe(true);
    expect(event.accountCount).toBe(3);
  });

  it("未知普通行不伪造模型事件", () => {
    const result = parseLogSnapshot(["这是一条普通启动日志", "another unrelated line"]);
    expect(result.events).toHaveLength(0);
    expect(result.unparsedLines).toBeGreaterThan(0);
    expect(result.stats.totalLines).toBe(2);
  });

  it("聚合结果包含类别计数和最大 Retry-After", () => {
    const lines = [
      `2026-12-13T00:00:00Z [qoder-cn/auto] ERROR 429 retryAfterSeconds:60`,
      `2026-12-13T00:01:00Z [qoder-cn/auto] ERROR 429 retryAfterSeconds:120`,
    ];
    const result = parseLogSnapshot(lines);
    const bucket = result.models["qoder-cn/auto"];
    expect(bucket.count).toBe(2);
    expect(bucket.maxRetryAfterSeconds).toBe(120);
    expect(bucket.categoryCounts.short_rate_limit).toBeGreaterThan(0);
  });
});
