// 验证模板匹配、AI 归纳输出校验与回放验证器（Phase 2 宿主纯逻辑）。
import { describe, expect, it } from "vitest";
import { matchTemplate } from "@/lib/optimizer/ruleTemplates.js";
import { buildInductionPrompt, parseInductionJson, validateInductionOutput } from "@/lib/optimizer/ruleInduction.js";
import { gradeRuleActivation, sampleEvents, verifyRuleReplay } from "@/lib/optimizer/replayVerifier.js";
import { canAttemptAiInduction, consumeAiDailyQuota, getAiQuotaUsed, resetAiQuotaStore } from "@/lib/optimizer/aiInductionQuota.js";

describe("ruleTemplates", () => {
  it("通用模板按 status + 关键词命中并输出结构化条件", () => {
    // 短限流 429。
    const rate = matchTemplate({ providerCanonical: "loomy", status: 429, normalizedText: "too many requests" });
    expect(rate.category).toBe("short_rate_limit");
    expect(rate.action).toBe("cooldown");
    expect(rate.source).toBe("template");
    expect(rate.match).toMatchObject({ status: [429], bodyContains: ["too many requests"] });
    // 排队限流。
    expect(matchTemplate({ providerCanonical: "qoder-cn", status: 429, normalizedText: "qoder queue throttle (10605)" }).category).toBe("queue");
    // 配额耗尽。
    expect(matchTemplate({ providerCanonical: "loomy", status: 402, normalizedText: "insufficient balance" }).category).toBe("quota_exhausted");
    // 授权失败。
    expect(matchTemplate({ providerCanonical: "loomy", status: 401, normalizedText: "invalid api key" }).category).toBe("auth_or_forbidden");
    // 服务端错误。
    expect(matchTemplate({ providerCanonical: "trae-cn", status: 500, normalizedText: "internal server error" }).category).toBe("server_error");
    // 网络层错误（status=0）。
    expect(matchTemplate({ providerCanonical: "trae-cn", status: 0, normalizedText: "fetch failed" }).category).toBe("transport");
    // 上下文超长只观察不降权。
    const context = matchTemplate({ providerCanonical: "loomy", status: 400, normalizedText: "context length exceeded" });
    expect(context.category).toBe("unknown");
    expect(context.action).toBe("observe");
    // 不命中返回 null。
    expect(matchTemplate({ providerCanonical: "loomy", status: 418, normalizedText: "i am a teapot" })).toBeNull();
  });
});

describe("ruleInduction", () => {
  it("提示词只带签名与最多 5 条样本，并要求 JSON 输出", () => {
    // 构造提示词。
    const messages = buildInductionPrompt({ signature: "loomy|429|busy", samples: ["a", "b", "c", "d", "e", "f"] });
    expect(messages).toHaveLength(2);
    expect(messages[0].role).toBe("system");
    expect(messages[0].content.toLowerCase()).toContain("json");
    // 用户消息中样本最多 5 条。
    const payload = JSON.parse(messages[1].content);
    expect(payload.samples).toHaveLength(5);
    expect(payload.signature).toBe("loomy|429|busy");
  });

  it("解析 markdown 代码块包裹的 JSON 并校验合法输出", () => {
    // 带代码块包裹的 AI 回复。
    const parsed = parseInductionJson('```json\n{"category":"short_rate_limit","action":"cooldown","match":{"status":[429],"bodyContains":["服务繁忙"]},"extract":{"retryAfterFrom":"header"},"confidence":0.9,"reason":"限流"}\n```');
    expect(parsed.category).toBe("short_rate_limit");
    // 校验通过并规范化。
    const validated = validateInductionOutput(parsed, ["模型服务繁忙 req_id=1"]);
    expect(validated.ok).toBe(true);
    expect(validated.rule.category).toBe("short_rate_limit");
    expect(validated.rule.action).toBe("cooldown");
    expect(validated.rule.extract.retryAfterFrom).toBe("header");
    // auth 类别自动归一为 auth_or_forbidden。
    const authResult = validateInductionOutput({ category: "auth", action: "cooldown", match: { status: [401], bodyContains: ["unauthorized"] }, confidence: 0.8 }, ["unauthorized"]);
    expect(authResult.ok).toBe(true);
    expect(authResult.rule.category).toBe("auth_or_forbidden");
  });

  it("拒绝裸正则、exclude 动作、低置信度、幻觉关键词与非法状态码", () => {
    // 裸正则字段被拒绝。
    const regexResult = validateInductionOutput({ category: "short_rate_limit", action: "cooldown", match: { status: [429], bodyRegex: "busy.*" }, confidence: 0.9 }, ["busy"]);
    expect(regexResult.ok).toBe(false);
    expect(regexResult.errors).toContain("body_regex_forbidden");
    // AI 不得产出 exclude/excludeAll。
    const excludeResult = validateInductionOutput({ category: "auth_or_forbidden", action: "exclude", match: { status: [401] }, confidence: 0.9 });
    expect(excludeResult.ok).toBe(false);
    expect(excludeResult.errors).toContain("action_not_allowed");
    // 低置信度拒绝。
    const lowConfidence = validateInductionOutput({ category: "unknown", action: "observe", match: { status: [500] }, confidence: 0.3 });
    expect(lowConfidence.ok).toBe(false);
    expect(lowConfidence.errors).toContain("confidence_out_of_range");
    // bodyContains 不在样本中判定为幻觉。
    const hallucinated = validateInductionOutput({ category: "short_rate_limit", action: "cooldown", match: { status: [429], bodyContains: ["服务繁忙"] }, confidence: 0.9 }, ["something else"]);
    expect(hallucinated.ok).toBe(false);
    expect(hallucinated.errors.some((item) => item.startsWith("body_contains_not_in_samples"))).toBe(true);
    // 状态码必须是 4xx/5xx。
    const badStatus = validateInductionOutput({ category: "short_rate_limit", action: "cooldown", match: { status: [200] }, confidence: 0.9 });
    expect(badStatus.ok).toBe(false);
    expect(badStatus.errors).toContain("status_invalid");
  });
});

describe("replayVerifier", () => {
  // 构造一批命中短限流规则的样本事件。
  function makeEvents(count, overrides = {}) {
    return Array.from({ length: count }, (_, index) => ({
      providerCanonical: "loomy",
      status: 429,
      normalizedText: "模型服务繁忙",
      headers: {},
      category: "short_rate_limit",
      signature: `sig-${index}`,
      ...overrides,
    }));
  }

  it("采样确定性、排除生成签名并统计误伤率，通过给出分级启用状态", () => {
    // 规则定义。
    const rule = { ruleId: "r1", provider: "loomy", category: "short_rate_limit", action: "cooldown", matchJson: { status: [429], bodyContains: ["服务繁忙"] } };
    // 20 条命中事件，其中 sig-0 是生成样本签名需排除。
    const events = makeEvents(20);
    // 全量回放并排除生成样本。
    const result = verifyRuleReplay({ rule, events, excludeSignatures: ["sig-0"], sampleRate: 1, minHits: 3 });
    expect(result.verdict).toBe("pass");
    expect(result.matched).toBe(19);
    expect(result.falsePositives).toBe(0);
    expect(result.status).toBe("active");
    // 采样按步长确定性抽取。
    const sampled = sampleEvents([...Array(100).keys()], { sampleRate: 0.1, maxEvents: 1000 });
    expect(sampled).toHaveLength(10);
    expect(sampled[0]).toBe(0);
    expect(sampled[1]).toBe(10);
  });

  it("命中不足与误伤率超标均拒绝上线；高风险动作进入人工审核", () => {
    // 规则定义。
    const rule = { ruleId: "r1", provider: "loomy", category: "short_rate_limit", action: "cooldown", matchJson: { status: [429], bodyContains: ["服务繁忙"] } };
    // 只有 2 条命中 → 命中不足拒绝。
    const few = verifyRuleReplay({ rule, events: makeEvents(2), sampleRate: 1, minHits: 3 });
    expect(few.verdict).toBe("reject");
    expect(few.reason).toBe("insufficient_hits");
    // 命中事件的真实类别都是 server_error → 误伤率 100% 拒绝。
    const mismatched = makeEvents(10, { category: "server_error" });
    const bad = verifyRuleReplay({ rule, events: mismatched, sampleRate: 1, minHits: 3 });
    expect(bad.verdict).toBe("reject");
    expect(bad.reason).toBe("false_positive_rate");
    // exclude 类动作进入 pending_review，avoid 带 24h TTL 短启用。
    expect(gradeRuleActivation("exclude")).toEqual({ status: "pending_review", ttlMs: null });
    expect(gradeRuleActivation("excludeAll")).toEqual({ status: "pending_review", ttlMs: null });
    expect(gradeRuleActivation("avoid")).toEqual({ status: "active", ttlMs: 24 * 60 * 60 * 1000 });
    expect(gradeRuleActivation("observe")).toEqual({ status: "active", ttlMs: null });
  });
});

describe("aiInductionQuota", () => {
  it("按尝试次数、退避间隔与每日配额限制 AI 归纳调用", () => {
    // 基准时间。
    const nowMs = Date.parse("2026-12-17T10:00:00.000Z");
    // 正常记录允许尝试。
    expect(canAttemptAiInduction({ record: { aiAttemptCount: 0, lastAiAttemptAt: null }, nowMs, quotaUsed: 0 })).toEqual({ allowed: true, reason: "ok" });
    // 达到最大尝试次数拒绝。
    expect(canAttemptAiInduction({ record: { aiAttemptCount: 3, lastAiAttemptAt: "2026-12-17T08:00:00.000Z" }, nowMs, quotaUsed: 0 }).reason).toBe("max_attempts");
    // 1 小时内重复尝试被退避。
    expect(canAttemptAiInduction({ record: { aiAttemptCount: 1, lastAiAttemptAt: "2026-12-17T09:30:00.000Z" }, nowMs, quotaUsed: 0 }).reason).toBe("backoff");
    // 超过 1 小时后允许。
    expect(canAttemptAiInduction({ record: { aiAttemptCount: 1, lastAiAttemptAt: "2026-12-17T08:30:00.000Z" }, nowMs, quotaUsed: 0 }).allowed).toBe(true);
    // 配额耗尽拒绝。
    expect(canAttemptAiInduction({ record: { aiAttemptCount: 0 }, nowMs, quotaUsed: 100 }).reason).toBe("daily_quota");
    // 每日配额按日期分桶，用注入 store 验证。
    const store = new Map();
    resetAiQuotaStore(store);
    expect(consumeAiDailyQuota({ nowMs, limit: 2, store })).toMatchObject({ allowed: true, used: 1 });
    expect(consumeAiDailyQuota({ nowMs, limit: 2, store })).toMatchObject({ allowed: true, used: 2 });
    expect(consumeAiDailyQuota({ nowMs, limit: 2, store })).toMatchObject({ allowed: false, used: 2 });
    expect(getAiQuotaUsed({ nowMs, store })).toBe(2);
    // 第二天重置。
    expect(consumeAiDailyQuota({ nowMs: nowMs + 24 * 3600 * 1000, limit: 2, store })).toMatchObject({ allowed: true, used: 1 });
  });
});
