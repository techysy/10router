// 2026-12-22 NAS 实测（codebuddy-intl）：
//   "usage exceeds frequency limit, but don't worry, your usage will reset at
//    2026-12-22 23:36:08 UTC+8, alternatively, you can switch to the other
//    models to continue using it."
// 三处确定漏配/边界：
//   1. extractQuotaResetMs 只认 Google 的 quotaResetDelay/Resets in，CodeBuddy
//      "will reset at <墙钟>" 不认 → markAccountUnavailable 的 cap 回落 30min
//      （日志 46 次 `locked … 1800s [429]`），锁一到期立刻再撞 429。
//   2. ERROR_RULES 没有一条文案能命中 Google 转出的 "frequency limit" 原文，
//      落进通用 { status: 429, backoff: true } 走 2s 起步的指数退避。
//   3. 裸 "UTC" 误落 +08:00、UTC-5 正号被吃（在 codebuddy-parse-error.test.js 里钉住）。
// 这里钉住 1 与 2 的引擎口径，以及共享解析器 quotaResetTime 的边界。
import { describe, expect, it } from "vitest";
import {
  checkFallbackError,
  extractQuotaResetMs,
} from "../../open-sse/services/accountFallback.js";
import {
  findResetClock,
  extractResetDelayMs,
  formatResetClock,
  parseResetTimestamp,
} from "../../open-sse/utils/quotaResetTime.js";
import { MAX_QUOTA_COOLDOWN_MS, MAX_RATE_LIMIT_COOLDOWN_MS } from "../../open-sse/config/errorConfig.js";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

// 固定「现在」= 2026-12-22 22:00 UTC+8，重置时钟 = 23:36:08 UTC+8（1h36m08s 后）。
const NOW_MS = new Date("2026-12-22T22:00:00+08:00").getTime();
const RESET_MS = new Date("2026-12-22T23:36:08+08:00").getTime();
const RESET_DELAY_MS = RESET_MS - NOW_MS;

const REAL_429 =
  "[429]: usage exceeds frequency limit, but don't worry, your usage will reset at 2026-12-22 23:36:08 UTC+8, alternatively, you can switch to the other models to continue using it.";

describe("quotaResetTime — 绝对重置墙钟解析", () => {
  it("真实 UTC+8 文案：解析出 +08:00 的 epch", () => {
    const clock = findResetClock(REAL_429);
    expect(clock).not.toBeNull();
    expect(clock.epochMs).toBe(RESET_MS);
    expect(clock.offsetMinutes).toBe(8 * 60);
    expect(clock.hasExplicitOffset).toBe(true);
  });

  it("裸 UTC 是 +00:00（不回落 +08:00），UTC-5 保持负偏移", () => {
    const utc = parseResetTimestamp("2026-12-22 23:36:08 UTC end");
    expect(utc.epochMs).toBe(new Date("2026-12-22T23:36:08Z").getTime());
    expect(utc.offsetMinutes).toBe(0);
    const neg = parseResetTimestamp("2026-12-22 23:36:08 UTC-5 end");
    expect(neg.epochMs).toBe(new Date("2026-12-22T23:36:08-05:00").getTime());
    expect(neg.offsetMinutes).toBe(-5 * 60);
    // 没写时区 → 默认 +08:00（CodeBuddy 所在地）
    const none = parseResetTimestamp("请于 2026-12-22 23:36:08 后重试");
    expect(none.epochMs).toBe(RESET_MS);
    expect(none.hasExplicitOffset).toBe(false);
  });

  it("仅当文案把时间框成重置（reset/retry/重置/重试）才认作重置时钟", () => {
    expect(findResetClock("2026-12-22 23:36:08 是一条普通日志")).toBeNull();
    expect(findResetClock("请于 2026-12-22 23:36:08 后重试")).not.toBeNull();
    expect(findResetClock("usage will reset at 2026-12-22 23:36:08 UTC+8")).not.toBeNull();
  });

  it("extractResetDelayMs：剩余 ms；已过期的时钟返回 null", () => {
    expect(extractResetDelayMs(REAL_429, { now: NOW_MS })).toBe(RESET_DELAY_MS);
    expect(extractResetDelayMs(REAL_429, { now: RESET_MS + 1000 })).toBeNull();
  });

  it("formatResetClock：默认按宿主本地时区；固定 +08:00 时当天只给 HH:mm，跨天带日期", () => {
    const clock = findResetClock(REAL_429);
    // 固定 +08:00（宿主 UTC 或 CST 都成立）：当天只给 HH:mm；前一天看它 → 带日期
    expect(formatResetClock(clock, { now: NOW_MS, offsetMinutes: 8 * 60 })).toBe("23:36");
    expect(formatResetClock(clock, { now: NOW_MS - 24 * 3600 * 1000, offsetMinutes: 8 * 60 })).toBe("12-22 23:36");
    // 不传 offsetMinutes → 与宿主本地时区的 HH:mm 一致（时区无关断言）
    const local = new Date(RESET_MS);
    const hh = String(local.getHours()).padStart(2, "0");
    const mm = String(local.getMinutes()).padStart(2, "0");
    expect(formatResetClock(clock, { now: NOW_MS })).toBe(`${hh}:${mm}`);
  });
});

describe("extractQuotaResetMs — CodeBuddy 的 'will reset at' 是真实窗口时钟", () => {
  it("真实行返回 ~1h36m（超过 30min 封顶），而非 null / 1800s", () => {
    const ms = extractQuotaResetMs(REAL_429, { now: NOW_MS });
    expect(ms).toBe(RESET_DELAY_MS);
    expect(ms).toBeGreaterThan(MAX_RATE_LIMIT_COOLDOWN_MS);
    expect(ms).toBeLessThan(MAX_QUOTA_COOLDOWN_MS);
  });

  it("超过 24h 的墙钟由调用方按 MAX_QUOTA_COOLDOWN_MS 截（不溢出）", () => {
    const far = "usage exceeds frequency limit, your usage will reset at 2027-01-05 00:00:00 UTC+8";
    const ms = extractQuotaResetMs(far, { now: NOW_MS });
    expect(ms).toBeGreaterThan(MAX_QUOTA_COOLDOWN_MS);
  });

  it("CN 6004 中文 '请于 … 后重试' 也按重置墙钟处理", () => {
    const ms = extractQuotaResetMs("当前模型超出频率限制，请于 2026-12-22 23:36:08 后重试", { now: NOW_MS });
    expect(ms).toBe(RESET_DELAY_MS);
  });

  it("不带重置判词的裸时间戳不算数（不动无关错误的 429 退避口径）", () => {
    expect(extractQuotaResetMs("request started at 2026-12-22 23:36:08", { now: NOW_MS })).toBeNull();
  });
});

describe("checkFallbackError — CodeBuddy frequency-limit 原文不再跌进 2s 退避", () => {
  // 先把时钟固定到 NOW_MS 再跑（源码直接用的 Date.now）。
  const withNow = (fn) => {
    const realNow = Date.now;
    Date.now = () => NOW_MS;
    try { return fn(); } finally { Date.now = realNow; }
  };

  it("CodeBuddy 'usage exceeds frequency limit … will reset at …' 冷却按重置墙钟（1h36m，超 30min）", () => {
    const res = withNow(() => checkFallbackError(429, REAL_429, 0, "codebuddy-intl"));
    expect(res.shouldFallback).toBe(true);
    expect(res.channelScope).toBe(false);
    expect(res.newBackoffLevel).toBe(1);
    // 旧行为：落进 { status: 429, backoff: true } → 2000ms
    expect(res.cooldownMs).toBe(RESET_DELAY_MS);
    expect(res.cooldownMs).toBeGreaterThan(MAX_RATE_LIMIT_COOLDOWN_MS);
  });

  it("保留原有 30min 硬帽语义：只有『请 N 秒后重试』的普通限流仍按 30min 帽", () => {
    const huge = withNow(() => checkFallbackError(429, "please retry after 3600 seconds", 0));
    expect(huge.cooldownMs).toBe(MAX_RATE_LIMIT_COOLDOWN_MS);
  });

  it("无重置时钟的 CodeBuddy 6004 文案仍走指数退避（不误锁长时）", () => {
    const res = withNow(() => checkFallbackError(429, '{"code":6004,"msg":"您的使用量已超出频率限制"}', 0));
    expect(res.cooldownMs).toBe(2000);
    expect(res.newBackoffLevel).toBe(1);
  });
});

describe("i18n — CodeBuddy 频率限流模板（zh-CN / zh-TW）", () => {
  const zhCN = JSON.parse(readFileSync(resolve(__dirname, "../../public/i18n/literals/zh-CN.json"), "utf8"));
  const zhTW = JSON.parse(readFileSync(resolve(__dirname, "../../public/i18n/literals/zh-TW.json"), "utf8"));

  it("两套字典都有带 {time} 的模板，且不含原始英文文案", () => {
    for (const [dict, name] of [[zhCN, "zh-CN"], [zhTW, "zh-TW"]]) {
      const msg = dict["Frequency limit reached. Resets at {time}."];
      expect(msg, name).toBeTruthy();
      expect(msg, name).toContain("{time}");
      expect(msg, name).not.toMatch(/frequency limit reached/i);
    }
  });

  it("无时钟模板也存在", () => {
    for (const dict of [zhCN, zhTW]) {
      expect(dict["Frequency limit reached. Please try another model for now."]).toBeTruthy();
    }
  });
});
