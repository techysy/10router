// 验证实时解析：模板优先、未命中调 AI、限流写 cooldown 规则、单飞并发合并、配额与非法输出不写规则。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetRealtimeParserState, triggerRealtimeParse } from "@/lib/optimizer/realtimeRuleParser.js";
import { resetAiQuotaStore } from "@/lib/optimizer/aiInductionQuota.js";
import { buildAutoRuleInput } from "@/lib/optimizer/autoRuleWriter.js";

// 构造一个合法的 AI 归纳输出。
function aiRule(text = "mystery failure") {
  return {
    ok: true,
    model: "test/analysis",
    content: JSON.stringify({
      category: "server_error",
      action: "avoid",
      match: { status: [500], bodyContains: [text], bodyNotContains: [], headerContains: [] },
      extract: { retryAfterFrom: "auto" },
      confidence: 0.8,
      reason: "未知服务端错误",
    }),
    usage: { prompt_tokens: 40, completion_tokens: 20 },
  };
}

// 构造可注入依赖。
function makeDeps(overrides = {}) {
  return {
    settings: { enabled: true, analysisModel: { model: "test/analysis" }, aiDailyLimit: 100 },
    callModel: vi.fn(async () => aiRule()),
    persistRule: vi.fn(async () => ({ ok: true, action: "created", rule: { ruleId: "rule-1" } })),
    recordAnalysis: vi.fn(async () => ({})),
    quotaStore: new Map(),
    ...overrides,
  };
}

beforeEach(() => {
  resetRealtimeParserState();
  resetAiQuotaStore();
  vi.spyOn(console, "log").mockImplementation(() => {});
});

describe("realtimeRuleParser", () => {
  it("模板命中直接写规则，不调用 AI", async () => {
    const deps = makeDeps();
    const result = await triggerRealtimeParse({
      provider: "loomy",
      status: 500,
      rawText: "Internal Server Error",
      signature: "loomy|500|internal server error",
    }, deps);
    expect(result.ok).toBe(true);
    expect(result.result).toBe("rule_created");
    expect(result.source).toBe("template");
    expect(deps.callModel).not.toHaveBeenCalled();
    expect(deps.persistRule).toHaveBeenCalledTimes(1);
  });

  it("限流类模板写入带 TTL 的 cooldown 规则并立即刷新", async () => {
    const deps = makeDeps();
    const result = await triggerRealtimeParse({
      provider: "loomy",
      status: 429,
      rawText: "Too Many Requests rate limit",
      signature: "loomy|429|rate limit",
    }, deps);
    expect(result.result).toBe("rule_created");
    expect(result.action).toBe("cooldown");
    expect(deps.persistRule).toHaveBeenCalledTimes(1);
    expect(deps.persistRule.mock.calls[0][0]).toEqual(expect.objectContaining({ provider: "loomy", category: "short_rate_limit", action: "cooldown" }));
    expect(deps.callModel).not.toHaveBeenCalled();
  });

  it("模板未命中时调用 AI 并写入规则", async () => {
    const deps = makeDeps();
    const result = await triggerRealtimeParse({
      provider: "loomy",
      status: 500,
      rawText: "upstream mystery failure occurred",
      signature: "loomy|500|upstream mystery failure",
    }, deps);
    expect(result.ok).toBe(true);
    expect(result.source).toBe("auto");
    expect(result.result).toBe("rule_created");
    expect(result.promptTokens).toBe(40);
    expect(deps.callModel).toHaveBeenCalledTimes(1);
    expect(deps.persistRule).toHaveBeenCalledWith(expect.objectContaining({ category: "server_error", action: "avoid", provider: "loomy" }), expect.any(Object));
    // 终态写一条可查询的分析记录。
    expect(deps.recordAnalysis).toHaveBeenCalledWith(expect.objectContaining({ source: "realtime", stage: "ai", result: "rule_created" }));
    expect(deps.recordAnalysis.mock.calls[0][0].signature).toContain("loomy|500|upstream mystery failure");
  });

  it("同签名并发只调用一次 AI", async () => {
    const deps = makeDeps({
      callModel: vi.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        return aiRule();
      }),
    });
    const input = {
      provider: "loomy",
      status: 500,
      rawText: "upstream mystery failure occurred",
      signature: "loomy|500|upstream mystery failure",
    };
    const results = await Promise.all(Array.from({ length: 10 }, () => triggerRealtimeParse(input, deps)));
    expect(deps.callModel).toHaveBeenCalledTimes(1);
    expect(deps.persistRule).toHaveBeenCalledTimes(1);
    expect(results.every((item) => item.ok)).toBe(true);
  });

  it("AI 输出含裸正则时拒绝写规则", async () => {
    const deps = makeDeps({
      callModel: vi.fn(async () => ({
        ok: true,
        model: "test/analysis",
        content: JSON.stringify({ category: "server_error", action: "avoid", match: { status: [500], bodyRegex: "mystery.*" }, confidence: 0.8 }),
      })),
    });
    const result = await triggerRealtimeParse({
      provider: "loomy",
      status: 500,
      rawText: "upstream mystery failure occurred",
      signature: "loomy|500|upstream mystery failure",
    }, deps);
    expect(result.ok).toBe(false);
    expect(result.result).toBe("invalid_ai_output");
    expect(deps.persistRule).not.toHaveBeenCalled();
  });

  it("每日配额耗尽时不调用 AI", async () => {
    const deps = makeDeps({ settings: { enabled: true, analysisModel: { model: "test/analysis" }, aiDailyLimit: 0 } });
    const result = await triggerRealtimeParse({
      provider: "loomy",
      status: 500,
      rawText: "upstream mystery failure occurred",
      signature: "loomy|500|upstream mystery failure",
    }, deps);
    expect(result.result).toBe("skipped_quota");
    expect(deps.callModel).not.toHaveBeenCalled();
    expect(deps.persistRule).not.toHaveBeenCalled();
  });

  it("总开关关闭时不解析", async () => {
    const deps = makeDeps({ settings: { enabled: false } });
    const result = await triggerRealtimeParse({
      provider: "loomy",
      status: 500,
      rawText: "upstream mystery failure occurred",
      signature: "loomy|500|upstream mystery failure",
    }, deps);
    expect(result.skipped).toBe("disabled");
    expect(deps.callModel).not.toHaveBeenCalled();
  });

  it("限流类别默认 TTL 受类别上限约束，并重新起算激活时间", () => {
    const minute = 60 * 1000;
    // 短时限流默认 15 分钟，上游给出更长窗口也夹到 15 分钟。
    const short = buildAutoRuleInput({ provider: "p", category: "short_rate_limit", action: "cooldown", ttlMs: 60 * minute }, { now: "2026-12-18T00:00:00.000Z" });
    expect(short.ttlMs).toBe(15 * minute);
    expect(short.maxTtlMs).toBe(15 * minute);
    expect(short.activatedAt).toBe("2026-12-18T00:00:00.000Z");
    // 配额默认 24 小时，超长窗口被夹到 24 小时。
    const quota = buildAutoRuleInput({ provider: "p", category: "quota_exhausted", action: "cooldown", ttlMs: 30 * 24 * 60 * minute });
    expect(quota.ttlMs).toBe(24 * 60 * minute);
    expect(quota.maxTtlMs).toBe(24 * 60 * minute);
  });
});
