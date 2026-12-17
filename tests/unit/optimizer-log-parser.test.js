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

  it("账号级短锁保留裸模型名，并与同一次请求的 ERROR 429 合并计数", () => {
    // 真实归档格式：请求级 ERROR 行带 provider/model，随后 auth 打账号锁行。
    const lines = [
      "2026-12-17T04:15:23.000Z [log] [12:15:23] ✗ ERROR 429 · loomy/spark-x2.6 · 306ms",
      "    [429] 模型服务当前繁忙，请稍候",
      "2026-12-17T04:15:23.000Z [warn] [12:15:23] ⚠️  [AUTH] Loomy-18784012064 locked modelLock_spark-x2.6 for 2s [429]",
    ];
    const parsed = parseLogSnapshot(lines, { explicitTimestampsOnly: true });
    // 同一次 429 只能算一次，否则短锁次数会翻倍。
    expect(parsed.events.filter((event) => event.key === "loomy/spark-x2.6")).toHaveLength(1);
    const merged = parsed.events.find((event) => event.key === "loomy/spark-x2.6");
    // 账号级锁事实和 2 秒锁定时长必须并入请求级事件。
    expect(merged.accountsLocked).toBe(true);
    expect(merged.retryAfterSeconds).toBe(2);
    // 独立账号锁行只有裸模型名：保留模型，但不按连接名猜 provider。
    const standalone = parseConsoleLine("2026-12-17T04:16:53.000Z [warn] [12:16:53] ⚠️  [AUTH] Loomy-18784012064 locked modelLock_spark-x2.6 for 2s [429]");
    expect(standalone.model).toBe("spark-x2.6");
    expect(standalone.provider).toBeNull();
    expect(standalone.key).toBeNull();
    expect(standalone.category).toBe("short_rate_limit");
    expect(standalone.accountsLocked).toBe(true);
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
