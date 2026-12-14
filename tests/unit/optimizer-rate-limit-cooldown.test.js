// 模型级限流冷却的确定性测试，全部使用假时间，不访问网络或数据库。
import { beforeEach, describe, expect, it } from "vitest";
import {
  buildRateLimitCoolingResponse,
  clearProviderRateLimit,
  extractRateLimitHeaderMs,
  inspectModelRateLimits,
  listProviderRateLimits,
  normalizeModelRateLimitPolicy,
  parseRetryAfterMs,
  recordModelRateLimit,
  recordModelRateLimitSuccess,
} from "../../open-sse/services/modelRateLimitCooldown.js";

// 固定当前时间，便于断言精确的截止时间和间隔。
const T0 = Date.parse("2026-12-14T00:00:00.000Z");

// 每个用例前清空全局内存表，避免模型记录互相影响。
beforeEach(() => clearProviderRateLimit());

describe("model rate-limit cooldown", () => {
  it("解析 Retry-After 秒数、HTTP 日期和常见 reset 头", () => {
    // 数字秒按当前时间转换。
    expect(parseRetryAfterMs("23", T0)).toBe(23000);
    // HTTP 日期按绝对时间计算。
    expect(parseRetryAfterMs("Mon, 14 Dec 2026 00:01:00 GMT", T0)).toBe(60000);
    // Headers 中标准头优先，并与其他重置头取最大值。
    const headers = new Headers({ "retry-after": "12", "x-ratelimit-reset-after": "30" });
    expect(extractRateLimitHeaderMs(headers, T0)).toBe(30000);
    // Unix 秒时间戳与相对秒可以区分。
    expect(extractRateLimitHeaderMs(new Headers({ "x-ratelimit-reset": String(T0 / 1000 + 60) }), T0)).toBe(60000);
  });

  it("同一供应商的不同模型共享间隔和退避，不同供应商独立计时", () => {
    // 基础冷却 10 秒、倍数 2，便于观察。
    const policy = { baseSeconds: 10, maxSeconds: 100, backoffMultiplier: 2 };
    // p/a 第一次限流没有上一次间隔，冷却 10 秒。
    const first = recordModelRateLimit("p/a", { ...policy, now: T0, headers: new Headers() });
    expect(first.provider).toBe("p");
    expect(first.lastModel).toBe("p/a");
    expect(first.lastIntervalMs).toBeNull();
    expect(first.cooldownMs).toBe(10000);
    expect(first.consecutive).toBe(1);
    // 30 秒后同供应商的 p/b 限流，仍累计到 p 的记录并退避到 20 秒。
    const second = recordModelRateLimit("p/b", { ...policy, now: T0 + 30000, headers: new Headers() });
    expect(second.provider).toBe("p");
    expect(second.lastModel).toBe("p/b");
    expect(second.lastIntervalMs).toBe(30000);
    expect(second.cooldownMs).toBe(20000);
    expect(second.consecutive).toBe(2);
    expect(second.total).toBe(2);
    // 其他供应商独立计时，不受 p 的连续次数影响。
    const other = recordModelRateLimit("q/a", { ...policy, now: T0 + 30000, headers: new Headers() });
    expect(other.provider).toBe("q");
    expect(other.consecutive).toBe(1);
  });

  it("上游明确等待时间优先于退避，并受最大冷却限制", () => {
    // 上游要求 120 秒，基础退避只有 5 秒。
    const record = recordModelRateLimit("p/a", {
      baseSeconds: 5,
      maxSeconds: 600,
      now: T0,
      headers: new Headers({ "retry-after": "120" }),
    });
    // 额外 250ms 防止边界时刻提前请求。
    expect(record.source).toBe("retry_after");
    expect(record.cooldownMs).toBe(120250);
    expect(record.expiresAt).toBe(T0 + 120250);
    // 超过上限的重置时间被截断，避免永久冷却。
    const capped = recordModelRateLimit("q/a", {
      baseSeconds: 5,
      maxSeconds: 30,
      now: T0,
      headers: new Headers({ "retry-after": "3600" }),
    });
    expect(capped.cooldownMs).toBe(30000);
  });

  it("冷却时移除该供应商所有模型，保留其他供应商，到期自动恢复", () => {
    // p/a 触发供应商级 60 秒冷却。
    recordModelRateLimit("p/a", { baseSeconds: 60, now: T0, headers: new Headers() });
    // p/b 即使没有单独收到 429 也必须跳过，q/a 仍可请求。
    const during = inspectModelRateLimits(["p/a", "p/b", "q/a"], { now: T0 + 1000 });
    expect(during.available).toEqual(["q/a"]);
    expect(during.effectiveModels).toEqual(["q/a"]);
    expect(during.skippedModels).toEqual(["p/a", "p/b"]);
    expect(during.cooling).toHaveLength(1);
    expect(during.cooling[0].provider).toBe("p");
    expect(during.cooling[0].models).toEqual(["p/a", "p/b"]);
    expect(during.allCooling).toBe(false);
    // 只剩同供应商候选时标记全部冷却，默认不允许兜底。
    const only = inspectModelRateLimits(["p/a", "p/b"], { now: T0 + 1000 });
    expect(only.allCooling).toBe(true);
    expect(only.effectiveModels).toEqual([]);
    expect(only.fallbackAllowed).toBe(false);
    expect(only.earliestExpiresAt).toBe(T0 + 60000);
    // 允许最后兜底时保留原模型，但仍标记 allCooling。
    const fallback = inspectModelRateLimits(["p/a", "p/b"], { now: T0 + 1000, allowAllCoolingFallback: true });
    expect(fallback.effectiveModels).toEqual(["p/a", "p/b"]);
    expect(fallback.fallbackAllowed).toBe(true);
    // 到期后该供应商所有模型自动恢复。
    const after = inspectModelRateLimits(["p/a", "p/b"], { now: T0 + 60001 });
    expect(after.available).toEqual(["p/a", "p/b"]);
    expect(after.allCooling).toBe(false);
    // 同供应商任一模型成功都会清零连续次数，但保留累计总数和最近间隔。
    recordModelRateLimit("p/a", { baseSeconds: 10, now: T0 + 70000, headers: new Headers() });
    const success = recordModelRateLimitSuccess("p/b", { now: T0 + 91000 });
    expect(success.consecutive).toBe(0);
    expect(success.total).toBe(2);
    expect(success.lastSuccessModel).toBe("p/b");
    expect(success.lastSuccessAt).toBe(T0 + 91000);
    expect(success.lastRecoveryMs).toBe(21000);
  });

  it("状态列表展示间隔和剩余时间，手动清除后立即可用", () => {
    // 产生一次限流记录。
    recordModelRateLimit("p/a", { baseSeconds: 30, now: T0, headers: new Headers() });
    // 列表包含活跃状态、剩余秒数和恢复时间。
    const rows = listProviderRateLimits({ now: T0 + 5000 });
    expect(rows[0]).toMatchObject({ provider: "p", lastModel: "p/a", active: true, remainingSeconds: 25, total: 1 });
    // 传供应商或完整模型 ID 都能解除整个供应商的冷却。
    clearProviderRateLimit("p");
    expect(inspectModelRateLimits(["p/a", "p/b"], { now: T0 + 6000 }).available).toEqual(["p/a", "p/b"]);
  });

  it("全部冷却响应包含 Retry-After，且策略输入被限制在安全范围", async () => {
    // 生成一条冷却记录和检查结果。
    recordModelRateLimit("p/a", { baseSeconds: 30, now: T0, headers: new Headers() });
    const inspection = inspectModelRateLimits(["p/a"], { now: T0 });
    // 构造快速失败响应。
    const response = buildRateLimitCoolingResponse(inspection);
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("30");
    // 响应体说明没有发送上游请求。
    const body = await response.json();
    expect(body.error.code).toBe("model_rate_limit_cooling");
    expect(body.error.message).toContain("no upstream request was sent");
    // 非法配置使用安全默认值，最大冷却不小于基础冷却。
    const policy = normalizeModelRateLimitPolicy({ baseSeconds: -5, maxSeconds: 1, backoffMultiplier: 99 });
    expect(policy.baseSeconds).toBe(1);
    expect(policy.maxSeconds).toBe(1);
    expect(policy.backoffMultiplier).toBe(4);
  });
});
