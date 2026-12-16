// 优化器文案守卫：空白名单≠关闭冷却、账号锁来源标签、动态状态码。
// 直接读源码与词条，避免为了几句文案去渲染整个面板。
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
const read = (rel) => readFileSync(resolve(repoRoot, rel), "utf8");

// 面板源码里用到的三个新词条。
const ALLOWLIST_ONLY_RULES = "The combo allowlist constrains AI actions and manual rules only. Clearing it means no combo is optimized by rules; real-time rate-limit cooldown still applies to every combo, so an empty allowlist is not \"cooldown off\".";
const EMPTY_ALLOWLIST_HINT = "Nothing is authorized: rules and AI actions are off for every combo, but the live rate-limit cooldown filter still applies to all combos. To stop it, turn off the combo candidate master switch or the real-time cooldown switch.";
const RATE_LIMIT_SUMMARY = "Provider {provider} received a {status} at {time}; current cooldown {seconds}s; source: {source}";

describe("optimizer cooldown copy", () => {
  it("中文/繁中/日文都覆盖新词条，且句式含动态状态码", () => {
    for (const locale of ["zh-CN", "zh-TW", "ja"]) {
      const dict = JSON.parse(read(`public/i18n/optimizer/${locale}.json`));
      expect(dict[ALLOWLIST_ONLY_RULES]).toBeTruthy();
      expect(dict[EMPTY_ALLOWLIST_HINT]).toBeTruthy();
      // 状态码不再写死 429：409/502 的并发上限信号也会走到这条摘要。
      expect(dict[RATE_LIMIT_SUMMARY]).toContain("{status}");
    }
  });

  it("面板区分“清空授权”和“冷却过滤空白名单=全开”", () => {
    // 源码里的双引号是转义写法，比较前先还原成实际字符串。
    const source = read("src/app/(dashboard)/dashboard/optimizer/OptimizerClient.js").replace(/\\"/g, '"');
    // 卡片说明与空名单提示都点名“冷却仍然生效”。
    expect(source).toContain(ALLOWLIST_ONLY_RULES);
    expect(source).toContain(EMPTY_ALLOWLIST_HINT);
    // 只有真正未授权时才提示，避免名单非空时也报警。
    expect(source).toContain("settings.applyToCombos !== false && !settings.comboNames.length");
  });

  it("账号锁来源不会显示成指数退避", () => {
    const source = read("src/app/(dashboard)/dashboard/optimizer/OptimizerClient.js");
    // 服务端摘要来源标签新增“账号锁时长”，正则必须一起接受。
    expect(source).toContain("账号锁时长");
    expect(source).toMatch(/收到\\s\+\(\\d\+\)，当前冷却/);
    // 状态码作为分组进入模板，而不是写死 429。
    expect(source).toContain(RATE_LIMIT_SUMMARY);

    const route = read("src/app/api/optimizer/issues/route.js");
    expect(route).toContain('source === "account_lock"');
    expect(route).toContain("账号锁时长");
    // 状态码取真实记录值，避免 409/502 被写成 429。
    expect(route).toContain("record.lastStatus || 429");
  });
});
