// AIMD 持久化序列化：getAimdSnapshot / applyAimdSnapshot 往返（纯逻辑，不触库）。
// 真实 SQLite 往返由仓储层验证（rateLimitAimdRepo + hydrateRateLimitWindows），
// 此处聚焦序列化字段、键拆分、越界夹取与事件裁剪。
import { beforeEach, describe, expect, it, vi } from "vitest";

let prediction;

beforeEach(async () => {
  vi.resetModules();
  prediction = await import("@/lib/optimizer/rateLimitPrediction.js");
  prediction.resetRateLimitPredictionState();
});

describe("AIMD 持久化序列化", () => {
  it("429 后 cwnd 减半；跨采样窗口的 2xx 加性增长一次", () => {
    const now = Date.parse("2026-12-20T08:00:00.000Z");
    prediction.noteRateLimitOutcome({ provider: "p", model: "flash", status: 429, now });
    // 同一窗口内再成功不增长（cwnd 保持 2）。
    prediction.noteRateLimitOutcome({ provider: "p", model: "flash", status: 200, now: now + 2000 });
    let entry = prediction.getAimdSnapshot().find((row) => row.provider === "p" && row.model === "flash");
    expect(entry.cwnd).toBe(2);
    expect(entry.events).toHaveLength(2);
    // 跨过 300s 采样窗口后成功 → 加性增长到 3。
    prediction.noteRateLimitOutcome({ provider: "p", model: "flash", status: 200, now: now + 301000 });
    entry = prediction.getAimdSnapshot().find((row) => row.provider === "p" && row.model === "flash");
    expect(entry.cwnd).toBe(3);
  });

  it("快照→清内存→恢复 完整保留 cwnd 与事件", () => {
    const now = Date.parse("2026-12-20T08:00:00.000Z");
    prediction.noteRateLimitOutcome({ provider: "p", model: "flash", status: 429, now, retryAfterMs: 5000 });
    prediction.noteRateLimitOutcome({ provider: "p", model: "flash", status: 200, now: now + 301000 });
    const snapshot = prediction.getAimdSnapshot();
    prediction.clearAimdMemory();
    expect(prediction.getAimdSnapshot()).toHaveLength(0);
    const restored = prediction.applyAimdSnapshot(snapshot);
    expect(restored).toBe(1);
    const entry = prediction.getAimdSnapshot().find((row) => row.provider === "p" && row.model === "flash");
    expect(entry.cwnd).toBe(3);
    expect(entry.events).toHaveLength(2);
    // 429 事件的 retryAfterMs 被保留。
    const failed = entry.events.find((event) => event.rateLimited);
    expect(failed.retryAfterMs).toBe(5000);
  });

  it("恢复时越界 cwnd 被夹取到 [1,64]", () => {
    prediction.applyAimdSnapshot([
      { provider: "p", model: "a", cwnd: 999, events: [{ at: 1, ok: true, rateLimited: false }] },
      { provider: "p", model: "b", cwnd: 0, events: [] },
    ]);
    const rows = prediction.getAimdSnapshot();
    expect(rows.find((row) => row.model === "a").cwnd).toBe(64);
    expect(rows.find((row) => row.model === "b").cwnd).toBe(1);
  });

  it("键含供应商前缀：只按第一个 | 拆分", () => {
    prediction.applyAimdSnapshot([
      { provider: "deepseek", model: "deepseek-v4.1-flash", cwnd: 8, events: [] },
    ]);
    const rows = prediction.getAimdSnapshot();
    expect(rows).toHaveLength(1);
    expect(rows[0].provider).toBe("deepseek");
    expect(rows[0].model).toBe("deepseek-v4.1-flash");
  });
});
