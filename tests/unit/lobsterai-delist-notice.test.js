import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import lobsteraiRegistry from "open-sse/providers/registry/lobsterai.js";
import { EXTERNAL_APP_PROVIDERS } from "@/shared/utils/usageByProvider.js";

const rootDir = resolve(__dirname, "../..");

describe("LobsterAI soft-delist and risk notice", () => {
  it("hides LobsterAI from provider lists and marks it deprecated with all three user notices", () => {
    expect(lobsteraiRegistry.hidden).toBe(true);
    expect(lobsteraiRegistry.display?.deprecated).toBe(true);
    const notice = lobsteraiRegistry.display?.deprecationNotice || "";
    expect(notice).toContain("封号");
    expect(notice).toContain("LobsterAI 官方客户端内使用");
    expect(notice).toContain("CreditDaddy");
  });

  it("publishes the warning in announcements.json within the 10-item cap", () => {
    const feed = JSON.parse(readFileSync(resolve(rootDir, "announcements.json"), "utf8"));
    expect(feed.items.length).toBeLessThanOrEqual(10);
    const top = feed.items[0];
    expect(top.id).toBe("2026-12-30-lobsterai-delisted-notice");
    expect(top.level).toBe("warning");
    expect(top.body).toContain("封号");
    expect(top.body).toContain("LobsterAI 官方客户端内使用");
    expect(top.body).toContain("CreditDaddy");
    expect(top.bodyEn).toMatch(/ban/i);
    expect(top.bodyEn).toMatch(/official LobsterAI client/i);
    expect(top.bodyEn).toContain("CreditDaddy");
  });

  it("documents the delist in trilingual user changelogs and root CHANGELOG", () => {
    const checks = [
      ["public/i18n/changelog/zh-CN.md", ["Unreleased", "LobsterAI", "封号", "CreditDaddy"]],
      ["public/i18n/changelog/en.md", ["Unreleased", "LobsterAI", "ban", "CreditDaddy"]],
      ["public/i18n/changelog/zh-TW.md", ["Unreleased", "LobsterAI", "封號", "CreditDaddy"]],
      ["CHANGELOG.md", ["Unreleased", "LobsterAI", "封号", "CreditDaddy"]],
    ];
    for (const [rel, needles] of checks) {
      const content = readFileSync(resolve(rootDir, rel), "utf8");
      const head = content.slice(0, 1200);
      for (const needle of needles) {
        expect(head, `${rel} missing ${needle}`).toContain(needle);
      }
    }
  });

  it("keeps external desktop usage import mapping intact", () => {
    const entry = EXTERNAL_APP_PROVIDERS.find((p) => p.key === "lobsterai");
    expect(entry).toBeTruthy();
    expect(entry.prefix).toBe("lobsterai-");
    expect(entry.iconProviderId).toBe("lobsterai");
  });
});
