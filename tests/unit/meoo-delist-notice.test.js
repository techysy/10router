import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import meooRegistry from "open-sse/providers/registry/meoo.js";
import { CHECKIN_ITEMS } from "@/sse/services/checkinStatus.js";
import { startMeooCheckin } from "@/sse/services/meooCheckin.js";
import { POST as meooDailyClaimPost } from "@/app/api/usage/[connectionId]/meoo-daily-claim/route.js";

const rootDir = resolve(__dirname, "../..");

describe("Meoo soft-delist and deprecation notice", () => {
  it("hides Meoo from provider lists and marks it deprecated with clear user notices", () => {
    expect(meooRegistry.hidden).toBe(true);
    expect(meooRegistry.display?.deprecated).toBe(true);
    const notice = meooRegistry.display?.deprecationNotice || "";
    expect(notice).toContain("积分");
    expect(notice).toContain("API");
    expect(notice).toContain("内置签到");
  });

  it("publishes the warning in announcements.json within the 10-item cap", () => {
    const feed = JSON.parse(readFileSync(resolve(rootDir, "announcements.json"), "utf8"));
    expect(feed.items.length).toBeLessThanOrEqual(10);
    const entry = feed.items.find((i) => i.id === "2026-12-31-meoo-delisted-notice");
    expect(entry).toBeTruthy();
    expect(entry.level).toBe("warning");
    expect(entry.body).toContain("积分");
    expect(entry.body).toContain("API");
    expect(entry.body).toContain("410");
    expect(entry.bodyEn).toMatch(/credits/i);
    expect(entry.bodyEn).toMatch(/API/i);
    expect(entry.bodyEn).toContain("410");
    // Preserve AGPL license warning and LobsterAI notice.
    expect(feed.items.some((i) => i.id === "2026-11-16-license-agpl-notice")).toBe(true);
    expect(feed.items.some((i) => i.id === "2026-12-30-lobsterai-delisted-notice")).toBe(true);
  });

  it("documents the delist in trilingual user changelogs and root CHANGELOG", () => {
    const checks = [
      ["public/i18n/changelog/zh-CN.md", ["v1.9.1", "Meoo", "积分", "API", "410"]],
      ["public/i18n/changelog/en.md", ["v1.9.1", "Meoo", "credits", "API", "410"]],
      ["public/i18n/changelog/zh-TW.md", ["v1.9.1", "Meoo", "積分", "API", "410"]],
      ["CHANGELOG.md", ["v1.9.1", "Meoo", "积分", "API", "410"]],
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

  it("soft-delists built-in Meoo check-in across scheduler, UI entrypoints, and API routes", async () => {
    expect(CHECKIN_ITEMS.find((i) => i.key === "meoo")).toBeUndefined();
    expect(startMeooCheckin()).toBe(false);

    const res = await meooDailyClaimPost();
    expect(res.status).toBe(410);
    const body = await res.json();
    expect(body).toMatchObject({ claimed: false, delta: 0, balance: null, outcome: "delisted" });
    expect(body.message).toContain("Meoo");

    const initApp = readFileSync(resolve(rootDir, "src/shared/services/initializeApp.js"), "utf8");
    expect(initApp).not.toContain("startMeooCheckin()");

    const settingsRoute = readFileSync(resolve(rootDir, "src/app/api/settings/route.js"), "utf8");
    expect(settingsRoute).not.toContain("startMeooCheckin");

    const checkinRunRoute = readFileSync(resolve(rootDir, "src/app/api/checkin/run/route.js"), "utf8");
    expect(checkinRunRoute).not.toContain('case "meoo":');

    const connRow = readFileSync(resolve(rootDir, "src/app/(dashboard)/dashboard/providers/[id]/ConnectionRow.js"), "utf8");
    expect(connRow).not.toContain("meoo-daily-claim");
    expect(connRow).not.toContain("showMeooDailyClaim");
  });
});
