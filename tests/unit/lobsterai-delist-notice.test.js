import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import lobsteraiRegistry from "open-sse/providers/registry/lobsterai.js";
import { EXTERNAL_APP_PROVIDERS } from "@/shared/utils/usageByProvider.js";
import { CHECKIN_ITEMS } from "@/sse/services/checkinStatus.js";
import { startLobsterAICheckin } from "@/sse/services/lobsteraiCheckin.js";
import { POST as lobsteraiCheckinPost } from "@/app/api/usage/[connectionId]/lobsterai-checkin/route.js";

const rootDir = resolve(__dirname, "../..");

describe("LobsterAI soft-delist and risk notice", () => {
  it("hides LobsterAI from provider lists and marks it deprecated with all three user notices", () => {
    expect(lobsteraiRegistry.hidden).toBe(true);
    expect(lobsteraiRegistry.display?.deprecated).toBe(true);
    const notice = lobsteraiRegistry.display?.deprecationNotice || "";
    expect(notice).toContain("封号");
    expect(notice).toContain("内置签到");
    expect(notice).toContain("LobsterAI 官方客户端内使用");
    expect(notice).toContain("CreditDaddy");
  });

  it("publishes the warning in announcements.json within the 10-item cap", () => {
    const feed = JSON.parse(readFileSync(resolve(rootDir, "announcements.json"), "utf8"));
    expect(feed.items.length).toBeLessThanOrEqual(10);
    const entry = feed.items.find((i) => i.id === "2026-12-30-lobsterai-delisted-notice");
    expect(entry).toBeTruthy();
    expect(entry.level).toBe("warning");
    expect(entry.body).toContain("封号");
    expect(entry.body).toContain("内置签到");
    expect(entry.body).toContain("LobsterAI 官方客户端内使用");
    expect(entry.body).toContain("CreditDaddy");
    expect(entry.bodyEn).toMatch(/ban/i);
    expect(entry.bodyEn).toMatch(/built-in check-in/i);
    expect(entry.bodyEn).toMatch(/official LobsterAI client/i);
    expect(entry.bodyEn).toContain("CreditDaddy");
  });

  it("documents the delist in trilingual user changelogs and root CHANGELOG", () => {
    const checks = [
      ["public/i18n/changelog/zh-CN.md", ["v1.9.1", "LobsterAI", "封号", "内置签到", "CreditDaddy"]],
      ["public/i18n/changelog/en.md", ["v1.9.1", "LobsterAI", "ban", "built-in check-in", "CreditDaddy"]],
      ["public/i18n/changelog/zh-TW.md", ["v1.9.1", "LobsterAI", "封號", "內建簽到", "CreditDaddy"]],
      ["CHANGELOG.md", ["v1.9.1", "LobsterAI", "封号", "内置签到", "CreditDaddy"]],
    ];
    for (const [rel, needles] of checks) {
      const content = readFileSync(resolve(rootDir, rel), "utf8");
      const start = content.indexOf("## v1.9.1");
      expect(start, `${rel} missing ## v1.9.1 section`).toBeGreaterThanOrEqual(0);
      const next = content.indexOf("\n## ", start + 1);
      const section = next === -1 ? content.slice(start) : content.slice(start, next);
      for (const needle of needles) {
        expect(section, `${rel} missing ${needle}`).toContain(needle);
      }
    }
  });

  it("keeps external desktop usage import mapping intact", () => {
    const entry = EXTERNAL_APP_PROVIDERS.find((p) => p.key === "lobsterai");
    expect(entry).toBeTruthy();
    expect(entry.prefix).toBe("lobsterai-");
    expect(entry.iconProviderId).toBe("lobsterai");
  });

  it("soft-delists built-in LobsterAI check-in across scheduler, UI entrypoints, and API routes", async () => {
    expect(CHECKIN_ITEMS.find((i) => i.key === "lobsterai")).toBeUndefined();
    expect(startLobsterAICheckin()).toBe(false);

    const res = await lobsteraiCheckinPost();
    expect(res.status).toBe(410);
    const body = await res.json();
    expect(body).toMatchObject({ claimed: false, outcome: "delisted" });
    expect(body.message).toContain("CreditDaddy");

    const initApp = readFileSync(resolve(rootDir, "src/shared/services/initializeApp.js"), "utf8");
    expect(initApp).not.toContain("startLobsterAICheckin()");

    const settingsRoute = readFileSync(resolve(rootDir, "src/app/api/settings/route.js"), "utf8");
    expect(settingsRoute).not.toContain("startLobsterAICheckin");

    const checkinRunRoute = readFileSync(resolve(rootDir, "src/app/api/checkin/run/route.js"), "utf8");
    expect(checkinRunRoute).not.toContain('case "lobsterai":');

    const oauthRoute = readFileSync(resolve(rootDir, "src/app/api/oauth/[provider]/[action]/route.js"), "utf8");
    expect(oauthRoute).not.toContain("runLobsterAICheckinTick");
    expect(oauthRoute).toMatch(/provider === "lobsterai"[\s\S]{0,400}status: 410/);

    const providerPage = readFileSync(resolve(rootDir, "src/app/(dashboard)/dashboard/providers/[id]/page.js"), "utf8");
    const claimLine = providerPage.match(/const hasClaimCheckin = \[[^\]]*\];/)?.[0] || "";
    expect(claimLine).not.toContain("lobsterai");

    const connRow = readFileSync(resolve(rootDir, "src/app/(dashboard)/dashboard/providers/[id]/ConnectionRow.js"), "utf8");
    expect(connRow).not.toContain("lobsterai-checkin");
    expect(connRow).toContain("lobsterai-invite");
  });
});
