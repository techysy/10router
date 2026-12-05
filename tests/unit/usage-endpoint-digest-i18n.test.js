// 端点摘要卡片是给智能体侧看的，文案必须三语齐全，且卡片必须接服务端摘要。
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (rel) => readFileSync(resolve(root, rel), "utf8");
const KEYS = ["Active endpoints today", "Top endpoint today", "Most used model"];
const locales = readdirSync(resolve(root, "public/i18n/literals")).filter((f) => f.endsWith(".json"));

describe("endpoint digest i18n", () => {
  it.each(locales.map((f) => [f]))("%s registers all three card labels", (file) => {
    const table = JSON.parse(read(`public/i18n/literals/${file}`));
    for (const key of KEYS) expect(table[key], `${file}: ${key}`).toBeTruthy();
  });

  it("zh-CN and zh-TW are actually translated", () => {
    for (const file of ["zh-CN", "zh-TW"]) {
      const table = JSON.parse(read(`public/i18n/literals/${file}.json`));
      for (const key of KEYS) expect(table[key]).not.toBe(key);
    }
  });
});

describe("endpoint digest card wiring", () => {
  const src = read("src/shared/components/UsageStats.js");
  const api = read("src/app/api/usage/stats/route.js");
  const card = read("src/app/(dashboard)/dashboard/usage/components/EndpointDigestCards.js");

  it("stats API returns the daily digest", () => {
    expect(api).toContain("getDailyEndpointDigest");
    expect(api).toContain("endpointDigest");
  });

  it("usage page renders the digest card", () => {
    expect(src).toContain("EndpointDigestCards");
    expect(src).toContain("stats.endpointDigest");
  });

  it("labels go through translate()", () => {
    for (const key of KEYS) expect(card).toContain(`translate("${key}")`);
  });
});
