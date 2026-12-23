// CodeBuddy（INTL 转发 Google 模型）频率限流 429 的连接行文案：
// 原文 200+ 字符，落到 ConnectionRow 的 sm:max-w-[380px] truncate 红字里
// 只剩 "usage exceeds frequency limit, but don't worry, your usage …"——最
// 关键的重置时间被 CSS 截掉。translateQuotaError 需要给一句本地化短句、
// 把重置时间钉在句子里（UTC+8 墙钟 → 本地时；跨天带日期）。
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { translateQuotaError } from "../../src/shared/utils/quotaError.js";
import { findResetClock, formatResetClock } from "../../open-sse/utils/quotaResetTime.js";

const rootDir = resolve(__dirname, "../..");
const zhCN = JSON.parse(readFileSync(resolve(rootDir, "public/i18n/literals/zh-CN.json"), "utf8"));
const zhTW = JSON.parse(readFileSync(resolve(rootDir, "public/i18n/literals/zh-TW.json"), "utf8"));

const REAL_429 = (when) =>
  `[429]: usage exceeds frequency limit, but don't worry, your usage will reset at ${when}, alternatively, you can switch to the other models to continue using it.`;

// 固定「现在」= 2026-12-22 22:00 UTC+8。
const NOW_MS = new Date("2026-12-22T22:00:00+08:00").getTime();
const withNow = async (fn) => {
  const realNow = Date.now;
  Date.now = () => NOW_MS;
  try { return await fn(); } finally { Date.now = realNow; }
};

describe("translateQuotaError — CodeBuddy frequency-limit 文案", () => {
  // 输出按时区无关的方式断言（容器 TZ 不确定：UTC 或 +08:00 都要绿）：
  // 时间取「宿主本地时区」的 HH:mm / MM-DD HH:mm。
  const expectClock = (out) => {
    for (const m of out.matchAll(/(\d{2}-\d{2} \d{2}:\d{2}|\b\d{2}:\d{2}\b)/g)) return m[0];
    return null;
  };

  it("英文模板（测试环境字典为空时的回退）：带本地化时间、无占位符残留", async () => {
    const out = await withNow(() => translateQuotaError(REAL_429("2026-12-22 23:36:08 UTC+8")));
    expect(out).toContain("Frequency limit reached. Resets at ");
    expect(expectClock(out)).not.toBeNull();
    expect(out).not.toContain("{time}");
    // 原文关键词/长尾巴不许漏进连接行（否则又被截断）
    expect(out).not.toContain("alternatively");
  });

  it("跨天重置带日期（不能只给 05:12 让人误读成今天）", async () => {
    // 2026-12-23 05:12 UTC+8 相对于「现在」(2026-12-22 22:00 UTC+8)：在
    // +08:00 与 UTC 两种宿主时区下都落到了次日，必然带日期；若宿主是其它时区
    // 只断言「与 formatResetClock 同源」。
    const out = await withNow(() => translateQuotaError(REAL_429("2026-12-23 05:12:00 UTC+8")));
    const clock = findResetClock(REAL_429("2026-12-23 05:12:00 UTC+8"));
    const localHhmm = formatResetClock(clock, { now: NOW_MS });
    expect(localHhmm).toBe(expectClock(out));
    expect(formatResetClock(clock, { now: NOW_MS, offsetMinutes: 8 * 60 })).toBe("12-23 05:12");
  });

  it("同一个绝对时刻的三种时区写法给同一个墙钟（裸 UTC / UTC-5 / UTC+8）", async () => {
    // 三者指向同一瞬间：UTC 23:36 = UTC-5 18:36 = UTC+8 次日 07:36
    const a = await withNow(() => translateQuotaError(REAL_429("2026-12-22 23:36:08 UTC")));
    const b = await withNow(() => translateQuotaError(REAL_429("2026-12-22 18:36:08 UTC-5")));
    const c = await withNow(() => translateQuotaError(REAL_429("2026-12-23 07:36:08 UTC+8")));
    expect(expectClock(a)).toBe(expectClock(b));
    expect(expectClock(b)).toBe(expectClock(c));
  });

  it("重置时间已过 → 不再打印死时间，给换模型提示", async () => {
    const out = await withNow(() => translateQuotaError(REAL_429("2020-01-01 00:00:00 UTC+8")));
    expect(out).toBe("Frequency limit reached. Please try another model for now.");
  });

  it("无时钟的同类文案也走短句（不把原文塞回连接行）", async () => {
    const out = translateQuotaError("[429]: usage exceeds frequency limit");
    expect(out).toBe("Frequency limit reached. Please try another model for now.");
  });

  it("不误伤 Google 的 RESOURCE_EXHAUSTED/QUOTA_EXHAUSTED 分支", async () => {
    const google =
      '{"error":{"code":429,"message":"Individual quota reached. Resets in 1h27m36s.","status":"RESOURCE_EXHAUSTED"}}';
    const out = translateQuotaError(google);
    expect(out).toMatch(/Resets at/);
    expect(out).not.toMatch(/Frequency limit reached/);
  });

  it("zh-CN / zh-TW 字典含模板且时间占位保留", () => {
    for (const [dict, name] of [[zhCN, "zh-CN"], [zhTW, "zh-TW"]]) {
      const msg = dict["Frequency limit reached. Resets at {time}."];
      expect(msg, name).toBeTruthy();
      expect(msg, name).toContain("{time}");
      expect(msg, name).not.toMatch(/frequency limit reached/i);
      expect(dict["Frequency limit reached. Please try another model for now."], name).toBeTruthy();
    }
  });

  it("模板长度能整句塞进连接行的 380px（原文 200+ 字符放不下）", () => {
    // 中文模板：触发频率限制，将于 23:36 重置。
    const renderedZh = zhCN["Frequency limit reached. Resets at {time}."].replace("{time}", "23:36");
    expect([...renderedZh].length).toBeLessThan(24);
    expect(renderedZh.length).toBeLessThan(REAL_429("2026-12-22 23:36:08 UTC+8").length / 2);
    // 模板渲染结果一定带时间
    expect(renderedZh).toContain("23:36");
  });
});

describe("formatResetClock 与 translateQuotaError 的时间来源一致", () => {
  it("模板里的时间 = findResetClock → formatResetClock（宿主本地时区）", async () => {
    const text = REAL_429("2026-12-22 23:36:08 UTC+8");
    const clock = findResetClock(text);
    const expected = formatResetClock(clock, { now: NOW_MS });
    const out = await withNow(() => translateQuotaError(text));
    expect(out).toContain(expected);
  });
});
