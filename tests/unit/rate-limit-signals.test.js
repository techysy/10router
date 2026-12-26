// 限流信号归一化：头字段、错误体、账号额度与来源记录。
import { describe, expect, it } from "vitest";
import {
  RATE_LIMIT_DIMENSIONS,
  extractRateLimitObservations,
  parseDurationMs,
  parseResetAtMs,
} from "../../src/lib/optimizer/rateLimitSignals.js";

const NOW = Date.parse("2026-12-20T08:00:00.000Z");

describe("rate-limit-signals — 响应头", () => {
  it("解析标准 x-ratelimit 三件套与 Retry-After", () => {
    const observations = extractRateLimitObservations({
      provider: "openai",
      accountId: "conn-1",
      model: "gpt-x",
      status: 200,
      headers: new Headers({
        "retry-after": "30",
        "x-ratelimit-limit": "100",
        "x-ratelimit-remaining": "3",
        "x-ratelimit-reset": "60",
      }),
      now: NOW,
    });
    expect(observations).toHaveLength(1);
    const [window] = observations;
    expect(window.provider).toBe("openai");
    expect(window.accountId).toBe("conn-1");
    expect(window.model).toBe("gpt-x");
    expect(window.dimension).toBe(RATE_LIMIT_DIMENSIONS.REQUESTS);
    expect(window.limit).toBe(100);
    expect(window.remaining).toBe(3);
    expect(window.resetAtMs).toBe(NOW + 60000);
    expect(window.retryAfterMs).toBe(30000);
    expect(window.observedAt).toBe(NOW);
    // 来源逐个记录，便于面板解释信号从哪来。
    expect(window.source).toContain("header:x-ratelimit-remaining");
    expect(window.source).toContain("header:retry-after");
  });

  it("解析 anthropic-ratelimit-* 的请求与 token 维度", () => {
    const observations = extractRateLimitObservations({
      provider: "anthropic",
      model: "claude-x",
      headers: new Headers({
        "anthropic-ratelimit-requests-limit": "50",
        "anthropic-ratelimit-requests-remaining": "7",
        "anthropic-ratelimit-requests-reset": "1m30s",
        "anthropic-ratelimit-input-tokens-remaining": "1200",
        "anthropic-ratelimit-output-tokens-remaining": "300",
      }),
      now: NOW,
    });
    const requests = observations.find((item) => item.dimension === RATE_LIMIT_DIMENSIONS.REQUESTS);
    expect(requests.limit).toBe(50);
    expect(requests.remaining).toBe(7);
    // 时长串按毫秒换算。
    expect(requests.resetAtMs).toBe(NOW + 90000);
    expect(observations.some((item) => item.dimension === RATE_LIMIT_DIMENSIONS.INPUT_TOKENS)).toBe(true);
    expect(observations.some((item) => item.dimension === RATE_LIMIT_DIMENSIONS.OUTPUT_TOKENS)).toBe(true);
  });

  it("普通对象形式的响应头同样可用，且大小写不敏感", () => {
    const observations = extractRateLimitObservations({
      provider: "loomy",
      model: "loomy-1",
      headers: { "X-RateLimit-Remaining": "0", "X-RateLimit-Limit": "10" },
      now: NOW,
    });
    expect(observations).toHaveLength(1);
    expect(observations[0].remaining).toBe(0);
    expect(observations[0].limit).toBe(10);
  });
});

describe("rate-limit-signals — 错误体与账号额度", () => {
  it("读取 body 里的 retryAfterSeconds 与 quotaResetAt", () => {
    const resetAt = new Date(NOW + 10 * 60000).toISOString();
    const observations = extractRateLimitObservations({
      provider: "codebuddy",
      model: "cb-1",
      status: 429,
      body: { retryAfterSeconds: 20, quotaResetAt: resetAt },
      now: NOW,
    });
    expect(observations).toHaveLength(1);
    expect(observations[0].retryAfterMs).toBe(20000);
    expect(observations[0].resetAtMs).toBe(Date.parse(resetAt));
    expect(observations[0].source).toContain("body:retryAfterSeconds");
    expect(observations[0].source).toContain("body:quotaResetAt");
  });

  it("错误文本里的等待提示也会归一成请求窗口", () => {
    const observations = extractRateLimitObservations({
      provider: "mimo",
      model: "mimo-1",
      status: 429,
      errorText: "用户 每人 触发 TPM 限流（上限 5000000），请约 23 秒后重试",
      now: NOW,
    });
    expect(observations).toHaveLength(1);
    expect(observations[0].retryAfterMs).toBe(23000);
    expect(observations[0].source).toContain("text:retry_hint");
  });

  it("账号额度字段按 account_quota/credit/daily 维度归一", () => {
    const observations = extractRateLimitObservations({
      provider: "loomy",
      accountId: "conn-2",
      model: "loomy-1",
      accountQuota: {
        aggregateRemainingRatio: 0.42,
        creditBalance: 1234.9,
        dailyGrantRemaining: 5,
        dailyGrantTotal: 10,
        earliestPackageExpiry: new Date(NOW + 86400000).toISOString(),
      },
      now: NOW,
    });
    const quota = observations.find((item) => item.dimension === RATE_LIMIT_DIMENSIONS.ACCOUNT_QUOTA);
    const credit = observations.find((item) => item.dimension === RATE_LIMIT_DIMENSIONS.ACCOUNT_CREDIT);
    const daily = observations.find((item) => item.dimension === RATE_LIMIT_DIMENSIONS.ACCOUNT_DAILY);
    expect(quota.remaining).toBe(42);
    expect(quota.limit).toBe(100);
    expect(credit.remaining).toBe(1234);
    expect(daily.remaining).toBe(5);
    expect(daily.limit).toBe(10);
  });

  it("上游明确 resetsAtMs 会补进请求窗口", () => {
    const observations = extractRateLimitObservations({
      provider: "qoder",
      model: "q1",
      status: 429,
      resetsAtMs: NOW + 45000,
      now: NOW,
    });
    expect(observations[0].resetAtMs).toBe(NOW + 45000);
    expect(observations[0].source).toContain("upstream:resetsAtMs");
  });

  it("没有任何可用信号时不产生观测，供应商不可识别时同样为空", () => {
    expect(extractRateLimitObservations({ provider: "openai", model: "m", now: NOW })).toEqual([]);
    expect(extractRateLimitObservations({ provider: "", headers: { "retry-after": "5" }, now: NOW })).toEqual([]);
  });
});

describe("rate-limit-signals — 时间解析", () => {
  it("parseDurationMs 支持组合时长与毫秒", () => {
    expect(parseDurationMs("1s")).toBe(1000);
    expect(parseDurationMs("6m0s")).toBe(360000);
    expect(parseDurationMs("1h2m3s")).toBe(3723000);
    expect(parseDurationMs("250ms")).toBe(250);
    expect(parseDurationMs("abc")).toBeNull();
  });

  it("parseResetAtMs 区分相对秒、Unix 秒、Unix 毫秒与 ISO", () => {
    expect(parseResetAtMs("60", NOW)).toBe(NOW + 60000);
    expect(parseResetAtMs(String(Math.floor(NOW / 1000)), NOW)).toBe(Math.floor(NOW / 1000) * 1000);
    expect(parseResetAtMs(String(NOW + 5000), NOW)).toBe(NOW + 5000);
    expect(parseResetAtMs(new Date(NOW).toISOString(), NOW)).toBe(NOW);
    expect(parseResetAtMs("", NOW)).toBeNull();
  });
});
