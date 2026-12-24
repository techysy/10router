// 模型级限流冷却的确定性测试，全部使用假时间，不访问网络或数据库。
import { beforeEach, describe, expect, it } from "vitest";
import {
  buildRateLimitCoolingResponse,
  clearProviderRateLimit,
  extractRateLimitHeaderMs,
  inspectModelRateLimits,
  listProviderRateLimits,
  normalizeModelRateLimitPolicy,
  MAX_CONSECUTIVE,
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

// 跨事件合并：新时长不得缩短仍在生效的窗口，窗口内重复信号不得抬高退避。
describe("model rate-limit cooldown merge rules", () => {
  // 无响应头的最小策略，基线与上限清晰。
  const base = { baseSeconds: 60, maxSeconds: 3600, backoffMultiplier: 2, respectRetryAfter: true };

  it("同模型更短明确信号可以打断长窗口（跨模型不行）", () => {
    // 评审第四轮 P0-3：截断需要同模型（模型 B 短信号不代表模型 A 恢复）。
    // 这里用同模型验证截断生效的正例。
    const first = recordModelRateLimit("p/a", { ...base, now: T0, headers: new Headers({ "retry-after": "600" }) });
    expect(first.expiresAt).toBe(T0 + 600250);
    // 30 秒后同模型收到更短的 60 秒明确信号，截断生效。
    const second = recordModelRateLimit("p/a", { ...base, now: T0 + 30000, headers: new Headers({ "retry-after": "60" }) });
    expect(second.expiresAt).toBe(T0 + 90250);
    expect(second.cooldownMs).toBe(60250);
  });

  it("跨模型更短信号不能截断长窗口（评审 P0-3）", () => {
    // 评审第四轮 P0-3：冷却键是 provider（所有模型共享一个窗口），
    // 模型 B 的短 rate_limit 不代表模型 A 的 rate_limit 已恢复。
    recordModelRateLimit("p/a", { ...base, now: T0, headers: new Headers({ "retry-after": "600" }) });
    // 跨模型 second，不截断。
    const second = recordModelRateLimit("p/b", { ...base, now: T0 + 30000, headers: new Headers({ "retry-after": "60" }) });
    // expiresAt 保持 prevUntil（T0+600250），不截断到 T0+90250。
    expect(second.expiresAt).toBe(T0 + 600250);
  });

  it("上游给出更长的重置时间时延长窗口", () => {
    // 首次无头，按基础 60 秒冷却。
    const first = recordModelRateLimit("p/a", { ...base, now: T0, headers: new Headers() });
    expect(first.expiresAt).toBe(T0 + 60000);
    // 30 秒后上游给出 900 秒，窗口必须延长到新的时间点。
    const second = recordModelRateLimit("p/b", { ...base, now: T0 + 30000, headers: new Headers({ "retry-after": "900" }) });
    expect(second.expiresAt).toBe(T0 + 30000 + 900250);
  });

  it("跨三个已过期窗口的连续 429 按 60/120/240 退避", () => {
    // 第一次：基础 60 秒。
    const first = recordModelRateLimit("p/a", { ...base, now: T0, headers: new Headers() });
    expect(first.cooldownMs).toBe(60000);
    // 窗口过期后再限流：指数从 2 开始。
    const second = recordModelRateLimit("p/a", { ...base, now: T0 + 61000, headers: new Headers() });
    expect(second.consecutive).toBe(2);
    expect(second.cooldownMs).toBe(120000);
    // 再次过期：指数到 4。
    const third = recordModelRateLimit("p/a", { ...base, now: T0 + 200000, headers: new Headers() });
    expect(third.consecutive).toBe(3);
    expect(third.cooldownMs).toBe(240000);
  });

  it("窗口内重复 429 不抬高连续次数，只保持原窗口", () => {
    // 首次 60 秒冷却。
    recordModelRateLimit("p/a", { ...base, now: T0, headers: new Headers() });
    // 10 秒后同供应商再次 429，仍处于窗口内。
    const repeat = recordModelRateLimit("p/b", { ...base, now: T0 + 10000, headers: new Headers() });
    expect(repeat.consecutive).toBe(1);
    expect(repeat.cooldownMs).toBe(60000);
    expect(repeat.expiresAt).toBe(T0 + 70000);
  });

  it("窗口结束后的新一次 429 回到基础时长", () => {
    // 先制造一次 120 秒的二级退避。
    recordModelRateLimit("p/a", { ...base, now: T0, headers: new Headers() });
    recordModelRateLimit("p/a", { ...base, now: T0 + 61000, headers: new Headers() });
    // 成功响应清零连续次数。
    recordModelRateLimitSuccess("p/b", { now: T0 + 200000 });
    // 清零后的新限流回到基础 60 秒。
    const fresh = recordModelRateLimit("p/a", { ...base, now: T0 + 300000, headers: new Headers() });
    expect(fresh.consecutive).toBe(1);
    expect(fresh.cooldownMs).toBe(60000);
  });

  it("明确 Retry-After 覆盖退避（优先级链），过长 Retry-After 仍受封顶", () => {
    // 评审 P0-1：显式 Retry-After 是上游直接的等待指令，必须覆盖退避，
    // 不能被高 consecutive 的退避盖过。上游说 5 秒就等 5 秒，
    // 退避是"完全无线索时的防御"，不是"任何时候都比上游信号硬"。
    const shorter = recordModelRateLimit("p/a", { ...base, now: T0, headers: new Headers({ "retry-after": "5" }) });
    expect(shorter.source).toBe("retry_after");
    // 5s + 250ms 抖动，不再被 60s 退避盖过。
    expect(shorter.cooldownMs).toBe(5250);
    // Retry-After 过长（1h）时先被 retryAfterMaxSeconds=900s 封顶，
    // 再被 maxSeconds=30s 收紧——双重封顶都生效。
    const capped = recordModelRateLimit("q/a", { ...base, baseSeconds: 5, maxSeconds: 30, now: T0, headers: new Headers({ "retry-after": "3600" }) });
    expect(capped.cooldownMs).toBe(30000);
    expect(capped.expiresAt).toBe(T0 + 30000);
    expect(capped.retryAfterTruncated).toBe(true);
  });

  it("记录上报上一次截止时间，便于解释窗口为何未缩短", () => {
    // 第一条没有历史窗口。
    const first = recordModelRateLimit("p/a", { ...base, now: T0, headers: new Headers({ "retry-after": "600" }) });
    expect(first.prevExpiresAt).toBeNull();
    // 第二条携带上一次截止时间。
    const second = recordModelRateLimit("p/b", { ...base, now: T0 + 1000, headers: new Headers() });
    expect(second.prevExpiresAt).toBe(T0 + 600250);
  });

  it("同模型明确信号可缩短窗口，跨模型不截断；无头退避只延长", () => {
    // 评审第四轮 P0-3：截断需要同模型。这里用同模型串验证三个阶段。
    recordModelRateLimit("p/a", { ...base, now: T0, headers: new Headers({ "retry-after": "600" }) });
    const before = listProviderRateLimits({ now: T0 + 1000 })[0].expiresAt;
    // 同模型明确信号 60s：可以打断 600s 长窗口。
    recordModelRateLimit("p/a", { ...base, now: T0 + 2000, headers: new Headers({ "retry-after": "60" }) });
    const middle = listProviderRateLimits({ now: T0 + 3000 })[0].expiresAt;
    // 无头退避没有明确来源，不截断，只延长或保持。
    recordModelRateLimit("p/a", { ...base, now: T0 + 4000, headers: new Headers() });
    const after = listProviderRateLimits({ now: T0 + 5000 })[0].expiresAt;
    // 同模型明确信号可以把窗口截短。
    expect(middle).toBeLessThan(before);
    // 无头退避没有缩短能力，只延长或保持。
    expect(after).toBeGreaterThanOrEqual(middle);
  });
  it("连续次数封顶在 MAX_CONSECUTIVE，退避不会无限翻倍", () => {
    // 每次都在窗口过期后再来一次，连续次数应一路升到上限后停住。
    let now = T0;
    for (let i = 1; i <= MAX_CONSECUTIVE + 3; i += 1) {
      const record = recordModelRateLimit("p/a", { ...base, now });
      expect(record.consecutive).toBe(Math.min(MAX_CONSECUTIVE, i));
      // 跳过本次窗口，制造“过期后的新一轮”。
      now = record.expiresAt + 1;
    }
    // 达到上限后 consecutive 不再增长，冷却时长也固定在上限对应的退避。
    const capped = recordModelRateLimit("p/a", { ...base, now });
    expect(capped.consecutive).toBe(MAX_CONSECUTIVE);
  });

  it("成功恢复后连续次数归零，下一次限流从 1 重新开始", () => {
    // 先制造两次过期后的限流（consecutive=2）。
    const first = recordModelRateLimit("p/a", { ...base, now: T0 });
    const second = recordModelRateLimit("p/a", { ...base, now: first.expiresAt + 1 });
    expect(second.consecutive).toBe(2);
    // 冷却结束后成功：计数归零。
    const success = recordModelRateLimitSuccess("p/a", { now: second.expiresAt + 1 });
    expect(success.consecutive).toBe(0);
    // 再限流时从头开始。
    const again = recordModelRateLimit("p/a", { ...base, now: second.expiresAt + 2 });
    expect(again.consecutive).toBe(1);
  });

  it("dedupeMs 内同模型同状态码的重复信号不重复计数", () => {
    // 组合层先记一次。
    const first = recordModelRateLimit("p/a", { ...base, now: T0, status: 429 });
    expect(first.total).toBe(1);
    // 账号锁紧接着对同一次 429 再记一次：总数与连续次数都不变。
    const duplicate = recordModelRateLimit("p/a", { ...base, now: T0 + 200, status: 429, dedupeMs: 5000 });
    expect(duplicate.total).toBe(1);
    expect(duplicate.consecutive).toBe(1);
    // 超出窗口后不再是同一轮事件，总数恢复递增。
    const later = recordModelRateLimit("p/a", { ...base, now: T0 + 9000, status: 429, dedupeMs: 5000 });
    expect(later.total).toBe(2);
  });

  it("账号锁时长作为退避下限，账号锁绝对时长不再被误标成 retry_after", () => {
    // 上游没有明确 reset 时用账号锁时长兜底，来源标注为账号锁而不是指数退避。
    const fromLock = recordModelRateLimit("p/a", { ...base, now: T0, status: 429, fallbackMs: 9000 });
    expect(fromLock.cooldownMs).toBe(9000);
    expect(fromLock.source).toBe("account_lock");
    // 只有账号锁绝对时长（explicitUntilMs）没有 Retry-After 头时：
    // 新逻辑 source="account_lock_until"（不再误标成 retry_after），
    // 且账号锁走 maxSeconds 封顶（不被 retryAfterMaxSeconds 夹住），不加 250ms 抖动。
    const withLockUntil = recordModelRateLimit("p/b", { ...base, now: T0, status: 429, explicitUntilMs: T0 + 30000, fallbackMs: 9000 });
    expect(withLockUntil.cooldownMs).toBe(30000);   // 精确值，无 250ms 抖动
    expect(withLockUntil.source).toBe("account_lock_until");
    // 评审第四轮 P0-2：Retry-After + explicitUntilMs 同时存在时取 Math.max，
    // 账号锁是内部强信号，不应被上游短 Retry-After 覆盖。
    const withRetryAfter = recordModelRateLimit("p/c", { ...base, now: T0, status: 429, headers: new Headers({ "retry-after": "25" }), explicitUntilMs: T0 + 30000 });
    // Retry-After 25s + 250ms = 25250 < 账号锁剩余 30000 → 取账号锁。
    expect(withRetryAfter.cooldownMs).toBe(30000);
    expect(withRetryAfter.source).toBe("account_lock_until");
    // 反方向：账号锁短、Retry-After 长 → Retry-After 赢。
    const withLockShort = recordModelRateLimit("p/d", { ...base, now: T0, status: 429, headers: new Headers({ "retry-after": "60" }), explicitUntilMs: T0 + 10000 });
    // Retry-After 60s + 250ms = 60250 > 账号锁剩余 10000 → 取 Retry-After。
    expect(withLockShort.cooldownMs).toBe(60250);
    expect(withLockShort.source).toBe("retry_after");
  });

  it("409 且无明确 reset 时来源是 account_lock，不是 backoff", () => {
    // 并发上限这类 409 没有账号锁，调用方会传一个兜底时长。
    const record = recordModelRateLimit("p/a", { ...base, now: T0, status: 409, fallbackMs: 30000 });
    expect(record.source).toBe("account_lock");
    expect(record.lastStatus).toBe(409);
    // 组合层自己按退避算出来的窗口仍然标 backoff，两种来源可区分。
    const backoff = recordModelRateLimit("q/b", { ...base, now: T0, status: 429 });
    expect(backoff.source).toBe("backoff");
  });
});
