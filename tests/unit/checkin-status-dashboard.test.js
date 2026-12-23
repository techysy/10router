import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const mockSettings = {};
const mockUpdateSettings = vi.fn(async (patch) => {
  Object.assign(mockSettings, patch);
  return mockSettings;
});

vi.mock("../../src/lib/localDb.js", () => ({
  getSettings: async () => mockSettings,
  updateSettings: (...args) => mockUpdateSettings(...args),
  getProviderConnections: async () => [],
}));

import {
  CHECKIN_ITEMS,
  normalizeCheckinStatus,
  buildCheckinStatusSnapshot,
  recordCheckinResults,
  localDayKey,
  beijingDayKey,
} from "../../src/sse/services/checkinStatus.js";

const abs = (rel) => fileURLToPath(new URL(`../../${rel}`, import.meta.url));
const read = (rel) => readFileSync(abs(rel), "utf8");

describe("checkinStatus", () => {
  beforeEach(() => {
    for (const k of Object.keys(mockSettings)) delete mockSettings[k];
    mockUpdateSettings.mockClear();
  });

  it("covers all 11 daily items plus CodeBuddy CN compensation as standalone", () => {
    const daily = CHECKIN_ITEMS.filter((i) => i.slice !== "standalone");
    expect(daily).toHaveLength(11);
    expect(CHECKIN_ITEMS.find((i) => i.key === "codebuddy-cn-compensation")?.slice).toBe("standalone");
  });

  it("normalizes per-provider outcome strings to canonical dashboard statuses", () => {
    expect(normalizeCheckinStatus("checked-in")).toBe("checked-in");
    expect(normalizeCheckinStatus("claimed")).toBe("checked-in");
    expect(normalizeCheckinStatus("already")).toBe("already");
    expect(normalizeCheckinStatus("done")).toBe("already");
    expect(normalizeCheckinStatus("no-activity")).toBe("no-activity");
    expect(normalizeCheckinStatus("unavailable")).toBe("no-activity");
    expect(normalizeCheckinStatus("need_captcha")).toBe("need_captcha");
    expect(normalizeCheckinStatus("wechat_required")).toBe("wechat_required");
    expect(normalizeCheckinStatus("failed")).toBe("failed");
    expect(normalizeCheckinStatus("unexpected")).toBe("failed");
  });

  it("builds a credential-free snapshot including disabled accounts, cooling state and legacy fallbacks", () => {
    const nowMs = Date.parse("2026-12-23T12:00:00Z");
    const todayLocal = localDayKey(nowMs);
    const todayBj = beijingDayKey(nowMs);
    const futureCooldown = new Date(nowMs + 3600 * 1000).toISOString();

    const settings = {
      minimaxCheckin: true,
      qoderCheckin: true,
      codeBuddyCheckin: true,
      quworkCheckin: true,
      minimaxDailyDone: { m1: todayLocal }, // legacy done-only fallback
      checkinLastResults: {
        qoder: {
          q1: {
            day: todayLocal,
            status: "checked-in",
            claimedAmount: 100,
            message: "ok",
            at: "2026-12-23T02:05:00.000Z",
          },
          q2: {
            day: todayLocal,
            status: "failed",
            claimedAmount: 0,
            message: "HTTP 502",
            at: "2026-12-23T02:06:00.000Z",
          },
        },
      },
    };

    const connections = [
      { id: "m1", provider: "minimax-code", name: "Mini A", isActive: false, accessToken: "SECRET_TOKEN_1" },
      { id: "q1", provider: "qoder", name: "13812345678@phone.local", isActive: true, accessToken: "SECRET_TOKEN_2" },
      { id: "q2", provider: "qoder-cn", name: "Qoder CN", isActive: false, apiKey: "SECRET_KEY_3" },
      {
        id: "cb-cool",
        provider: "codebuddy-cn",
        name: "Cooling Acc",
        isActive: false,
        testStatus: "needs-reauth",
        needsReauthUntil: futureCooldown,
        lastError: "Refresh token expired",
      },
      {
        id: "qw1",
        provider: "quwork",
        name: "QW",
        isActive: true,
        providerSpecificData: {
          quworkLastClaim: { day: todayBj, outcome: "wechat_required", message: "需绑定微信", at: "2026-12-23T03:00:00.000Z" },
          secretToken: "SECRET_PSD",
        },
      },
      { id: "ext1", provider: "meoo", name: "CD Push", isActive: true, external: true },
    ];

    const snap = buildCheckinStatusSnapshot({
      settings,
      connections,
      eligiblePredicates: {
        "codebuddy-cn": () => false, // excluded by cooling predicate; dashboard must still surface it as cooling
      },
      nowMs,
    });

    // Zero credential leakage anywhere in JSON output
    const serialized = JSON.stringify(snap);
    expect(serialized).not.toContain("SECRET_TOKEN_1");
    expect(serialized).not.toContain("SECRET_TOKEN_2");
    expect(serialized).not.toContain("SECRET_KEY_3");
    expect(serialized).not.toContain("SECRET_PSD");

    expect(snap.summary.totalItems).toBe(11);
    expect(snap.summary.enabledItems).toBe(4);
    expect(snap.summary.checkedIn).toBe(1);
    expect(snap.summary.already).toBe(1);
    expect(snap.summary.failed).toBe(1);
    expect(snap.summary.wechatRequired).toBe(1);
    expect(snap.summary.cooling).toBe(1);
    expect(snap.summary.totalClaimedToday).toBe(100);
    // m1 (disabled), q2 (disabled), cb-cool (disabled) are all counted
    expect(snap.summary.disabledAccounts).toBe(3);

    const qoderItem = snap.items.find((i) => i.key === "qoder");
    // Attention rows sort ahead of completed rows
    expect(qoderItem.accounts.map((a) => a.id)).toEqual(["q2", "q1"]);
    // Phone-shaped account names are masked
    expect(qoderItem.accounts[1].name).toBe("138******78@phone.local");

    const meooItem = snap.items.find((i) => i.key === "meoo");
    expect(meooItem.accounts).toHaveLength(0);
  });

  it("persists normalized entries via recordCheckinResults and truncates long messages", async () => {
    const nowMs = Date.parse("2026-12-23T10:00:00Z");
    const longMsg = "x".repeat(300);
    const ok = await recordCheckinResults(
      "minimax",
      { m1: { status: "checked-in", claimedAmount: 25, message: longMsg } },
      nowMs
    );
    expect(ok).toBe(true);
    const saved = mockSettings.checkinLastResults.minimax.m1;
    expect(saved.status).toBe("checked-in");
    expect(saved.claimedAmount).toBe(25);
    expect(saved.message.length).toBeLessThanOrEqual(160);
    expect(saved.day).toBe(localDayKey(nowMs));
  });
});

describe("Experimental page check-in status dashboard contract", () => {
  const EXP = read("src/app/(dashboard)/dashboard/experimental/ExperimentalClient.js");
  const CARD = read("src/app/(dashboard)/dashboard/experimental/CheckinStatusCard.js");

  it("mounts CheckinStatusCard above the daily check-in toggle grid", () => {
    const boardIdx = EXP.indexOf("<CheckinStatusCard");
    const gridIdx = EXP.indexOf('translate("Daily check-in / credit claim")');
    expect(boardIdx).toBeGreaterThan(-1);
    expect(gridIdx).toBeGreaterThan(boardIdx);
  });

  it("wires status fetch and manual run endpoints", () => {
    expect(CARD).toContain('fetch("/api/checkin/status"');
    expect(CARD).toContain('fetch("/api/checkin/run"');
  });

  it("has both Chinese dictionaries for every new translate() key in CheckinStatusCard", () => {
    const keys = new Set();
    for (const m of CARD.matchAll(/translate\("([^"]+)"\)/g)) keys.add(m[1]);
    for (const m of CHECKIN_ITEMS) keys.add(m.label);

    for (const lang of ["zh-CN", "zh-TW"]) {
      const dict = JSON.parse(read(`public/i18n/literals/${lang}.json`));
      const missing = [...keys].filter((k) => !Object.prototype.hasOwnProperty.call(dict, k));
      expect(missing, `${lang} missing keys`).toEqual([]);
    }
  });
});
