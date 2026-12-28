// AI 归纳退避接线：1 小时内不重复尝试，单签名最多 3 次。
import { afterEach, describe, expect, it, vi } from "vitest";

const HOUR = 60 * 60 * 1000;

afterEach(() => {
  vi.restoreAllMocks();
});

// 合法 AI 输出。
function aiOutput(text) {
  return {
    ok: true,
    model: "test/analysis",
    content: JSON.stringify({
      category: "server_error",
      action: "avoid",
      match: { status: [418], bodyContains: [text], bodyNotContains: [], headerContains: [] },
      extract: { retryAfterFrom: "auto" },
      confidence: 0.9,
      reason: "review gate",
    }),
    usage: { prompt_tokens: 1, completion_tokens: 1 },
  };
}

describe("AI 归纳退避接入实时链路", () => {
  it("同一签名第二次立即重试被 1 小时退避挡住，单签名 3 次后不再调 AI", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const parser = await import("@/lib/optimizer/realtimeRuleParser.js");
    parser.resetRealtimeParserState();
    const attempts = new Map();
    const callModel = vi.fn(async () => aiOutput("teapot alpha"));
    const deps = {
      settings: { enabled: true, analysisModel: { model: "test/analysis" } },
      callModel,
      aiAttempts: attempts,
      consumeQuota: () => ({ allowed: true }),
      persistRule: async () => ({ ok: true, action: "created", rule: { ruleId: "r-gate" } }),
      recordAnalysis: async () => {},
      refreshRuntime: async () => {},
    };
    const input = { provider: "openai", status: 418, rawText: "teapot alpha", nowMs: Date.now() };
    const first = await parser.triggerRealtimeParse(input, deps);
    expect(first.ok, JSON.stringify(first)).toBe(true);
    expect(callModel).toHaveBeenCalledTimes(1);
    // 清缓存但保留注入的尝试记录，模拟同一签名紧接着再次报错。
    parser.resetRealtimeParserState();
    const second = await parser.triggerRealtimeParse({ ...input, nowMs: Date.now() + 1000 }, deps);
    expect(second.skipped).toBe("ai_backoff");
    expect(second.reason).toBe("backoff");
    expect(callModel).toHaveBeenCalledTimes(1);
    // 单签名累计 3 次后停止（进程内）。
    parser.resetRealtimeParserState();
    const signature = [...attempts.keys()][0];
    attempts.set(signature, { aiAttemptCount: 3, lastAiAttemptAt: new Date(Date.now() - 2 * HOUR).toISOString() });
    const third = await parser.triggerRealtimeParse(input, deps);
    expect(third.reason).toBe("max_attempts");
    expect(third.skipped).toBe("ai_backoff");
    expect(callModel).toHaveBeenCalledTimes(1);
    // 首次 import realtimeRuleParser（含规则引擎依赖）在并发满载下可能超过默认 5s，放宽超时避免假失败。
  }, 20000);
});
