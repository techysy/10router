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
  qoderDayKey,
} from "../../src/sse/services/checkinStatus.js";

const abs = (rel) => fileURLToPath(new URL(`../../${rel}`, import.meta.url));
const read = (rel) => readFileSync(abs(rel), "utf8");

describe("checkinStatus", () => {
  beforeEach(() => {
    for (const k of Object.keys(mockSettings)) delete mockSettings[k];
    mockUpdateSettings.mockClear();
  });

  it("covers all 12 daily items (incl. Loomy) plus standalone items", () => {
    const daily = CHECKIN_ITEMS.filter((i) => i.slice !== "standalone");
    expect(daily).toHaveLength(12);
    expect(CHECKIN_ITEMS.find((i) => i.key === "qoder")?.slice).toBe("sign-in");
    expect(CHECKIN_ITEMS.find((i) => i.key === "qoder")?.dayKey).toBe(qoderDayKey);
    expect(CHECKIN_ITEMS.find((i) => i.key === "xiaohuanxiong")?.slice).toBe("sign-in");
    expect(CHECKIN_ITEMS.find((i) => i.key === "loomy")?.slice).toBe("sign-in");
    expect(CHECKIN_ITEMS.find((i) => i.key === "meoo")?.slice).toBe("granted");
    expect(CHECKIN_ITEMS.find((i) => i.key === "codebuddy-cn-compensation")?.slice).toBe("standalone");
    expect(CHECKIN_ITEMS.find((i) => i.key === "zcode-cn-campaign")?.slice).toBe("standalone");
  });

  it("uses 10:00 UTC+8 boundary for qoderDayKey", () => {
    // 2026-12-25 09:59 UTC+8 == 2026-12-25 01:59 UTC -> still 2026-12-24 business day
    expect(qoderDayKey(Date.parse("2026-12-25T01:59:00Z"))).toBe("2026-12-24");
    // 2026-12-25 10:00 UTC+8 == 2026-12-25 02:00 UTC -> flips to 2026-12-25
    expect(qoderDayKey(Date.parse("2026-12-25T02:00:00Z"))).toBe("2026-12-25");
  });

  it("normalizes per-provider outcome strings to canonical dashboard statuses", () => {
    expect(normalizeCheckinStatus("checked-in")).toBe("checked-in");
    expect(normalizeCheckinStatus("claimed")).toBe("checked-in");
    expect(normalizeCheckinStatus("already")).toBe("already");
    expect(normalizeCheckinStatus("done")).toBe("already");
    expect(normalizeCheckinStatus("no-activity")).toBe("no-activity");
    expect(normalizeCheckinStatus("unavailable")).toBe("no-activity");
    expect(normalizeCheckinStatus("need_captcha")).toBe("need_captcha");
    expect(normalizeCheckinStatus("captcha_unavailable")).toBe("need_captcha");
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

    expect(snap.summary.totalItems).toBe(12);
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

  it("does not trust uncorroborated xiaohuanxiongDailyDone alone and honors upstream claimState", () => {
    const nowMs = Date.parse("2026-12-25T12:00:00Z");
    const todayBj = beijingDayKey(nowMs);
    const snap = buildCheckinStatusSnapshot({
      settings: {
        xiaohuanxiongCheckin: true,
        xiaohuanxiongDailyDone: { x1: todayBj },
      },
      connections: [
        { id: "x1", provider: "xiaohuanxiong", name: "Legacy Done", isActive: true },
        {
          id: "x2",
          provider: "xiaohuanxiong",
          name: "Upstream Claimed",
          isActive: true,
          providerSpecificData: {
            xiaohuanxiongClaimState: { status: "claimed", businessDate: todayBj, points: 300, at: "2026-12-25T05:00:00.000Z" },
            xiaohuanxiongLastClaim: { day: todayBj, outcome: "need_captcha", message: "需要人机验证", at: "2026-12-25T04:00:00.000Z" },
          },
        },
      ],
      nowMs,
    });
    const xhx = snap.items.find((i) => i.key === "xiaohuanxiong");
    expect(xhx.accounts.find((a) => a.id === "x1").status).toBe("pending");
    expect(xhx.accounts.find((a) => a.id === "x2").status).toBe("already");
  });
});

describe("Experimental page check-in status dashboard contract", () => {
  const EXP = read("src/app/(dashboard)/dashboard/experimental/ExperimentalClient.js");
  const CARD = read("src/app/(dashboard)/dashboard/experimental/CheckinStatusCard.js");

  it("mounts CheckinStatusCard above the daily check-in toggle grid", () => {
    const boardIdx = EXP.indexOf("<CheckinStatusCard");
    const standaloneIdx = EXP.indexOf('translate("Standalone switches")');
    expect(boardIdx).toBeGreaterThan(-1);
    expect(standaloneIdx).toBeGreaterThan(boardIdx);
    // The duplicated 11-card ToggleCard stack has been merged into CheckinStatusCard.
    expect(EXP).not.toContain("function ToggleCard");
    expect(EXP).not.toContain('translate("Daily check-in / credit claim")');
    expect(CARD).toContain('translate("Today\'s check-in status / daily check-in")');
    expect(CARD).toContain("useState(true)");
  });

  it("wires status fetch and manual run endpoints", () => {
    expect(CARD).toContain('fetch("/api/checkin/status"');
    expect(CARD).toContain('fetch("/api/checkin/run"');
    expect(CARD).toContain('fetch("/api/settings"');
    expect(CARD).toContain('method: "PATCH"');
    expect(CARD).toContain("[item.settingKey]: nextEnabled");
    expect(CARD).toContain("<Toggle");
    expect(CARD).toContain("checked={item.enabled}");
    expect(CARD).toContain("aria-busy={togglingThis}");
    expect(CARD).toContain("disabled={Boolean(togglingKey)}");
    expect(CARD).toContain("onSettingChange");
  });

  it("has both Chinese dictionaries for every new translate() key in CheckinStatusCard", () => {
    const keys = new Set();
    for (const m of CARD.matchAll(/translate\("([^"]+)"\)/g)) keys.add(m[1]);
    for (const m of CHECKIN_ITEMS) keys.add(m.label);

    const descBlock = CARD.slice(
      CARD.indexOf("const ITEM_DESCRIPTIONS = {"),
      CARD.indexOf("};", CARD.indexOf("const ITEM_DESCRIPTIONS = {"))
    );
    for (const m of descBlock.matchAll(/:\s*\r?\n?\s*"([^"]+)"/g)) keys.add(m[1]);

    for (const lang of ["zh-CN", "zh-TW"]) {
      const dict = JSON.parse(read(`public/i18n/literals/${lang}.json`));
      const missing = [...keys].filter((k) => !Object.prototype.hasOwnProperty.call(dict, k));
      expect(missing, `${lang} missing keys`).toEqual([]);
    }
  });

  it("groups merged cards into Daily sign-in and Granted daily with read-only standalone compensation and compact descriptions", () => {
    expect(CARD).toContain('const [detailsOpen, setDetailsOpen] = useState(true);');
    expect(CARD).toContain('translate("Daily sign-in")');
    expect(CARD).toContain('translate("Granted daily, nothing to press")');
    // Standalone campaign rewards are moved completely out of CheckinStatusCard's grid
    // and category tabs, and rendered inline inside Standalone switches below.
    expect(CARD).toContain('const dailyItems = allItems.filter((item) => item.slice !== "standalone");');
    expect(CARD).toContain('const baseVisibleItems = dailyItems.filter((item) => {');
    expect(CARD).not.toContain('id: "standalone"');
    expect(CARD).not.toContain('translate("Controlled in Standalone switches below")');
    expect(CARD).toContain("title={desc || undefined}");
    expect(CARD).toContain('translate("No accounts tracked yet")');
    expect(CARD).toContain('const canExpand = Boolean(desc) || item.accounts.length > 0;');
    // Every provider card defaults to collapsed even when it has attention rows.
    expect(CARD).toContain("const isExpanded = (item) => expanded[item.key] === true;");
    expect(CARD).not.toMatch(/const isExpanded = \(item\) => \{[\s\S]{0,120}return itemHasAttention\(item\);/);
    expect(CARD).toContain("aria-expanded={open}");
    expect(CARD).toContain('{open ? "expand_less" : "expand_more"}');
    // Visual language alignment with 10Router's warm palette and shared controls.
    expect(CARD).toContain('import { Button, Card, Toggle } from "@/shared/components";');
    expect(CARD).toContain("rounded-[var(--radius-pill)]");
    expect(CARD).not.toMatch(/\b(?:emerald|sky|rose|slate|orange)-\d/);
    // Prevent sibling cards from stretching when one tile is expanded, and sort
    // enabled healthy tiles ahead of pending/attention with auto-off tiles last.
    expect(CARD).toContain("items-start");
    expect(CARD).toContain("self-start");
    expect(CARD).toContain("function itemSortRank(item)");
    expect(CARD).toContain(".sort(compareCheckinItems)");
    // Embedded standalone campaign panels live inside ExperimentalClient.js (minimalist mode)
    expect(EXP).toContain("function StandaloneCampaignPanel(");
    expect(EXP).toContain('onSnapshotChange={setCheckinSnapshot}');
    expect(EXP).toContain('fetch("/api/checkin/run"');
    expect(EXP).toContain("standaloneBySetting.get(\"codeBuddyCompensation\")");
    expect(EXP).toContain("standaloneBySetting.get(\"zcodeCampaignClaim\")");
    expect(EXP).not.toContain("SegmentedProgressBar");
    expect(EXP).not.toContain("AccountRow");
    expect(EXP).not.toContain("standaloneExpanded");
    expect(EXP).not.toContain('translate("Auto ON")');
    expect(EXP).not.toContain('translate("Auto OFF")');
    expect(EXP).toContain("summarizeStandaloneRunResult");
    expect(EXP).toContain('role="status"');
  });

  it("renders a dense 4-column unified layout with provider icons, 4 KPI overview tiles, and segmented progress bars", () => {
    expect(CARD).toContain('import ProviderIcon from "@/shared/components/ProviderIcon";');
    expect(CARD).toContain("<ProviderIcon");
    expect(CARD).toContain("SegmentedProgressBar");
    expect(CARD).toContain("@min-[740px]:grid-cols-4");
    expect(CARD).toContain("@min-[960px]:grid-cols-4");
    expect(CARD).toContain('translate("Completed today")');
    expect(CARD).toContain('translate("Credits today")');
    expect(CARD).toContain('translate("Attention / issues")');
    expect(CARD).toContain("aria-pressed={active}");
    expect(CARD).toContain("aria-pressed={showEmpty}");
  });

  it("covers Diagnose Combo modal and standalone campaign i18n keys in both Chinese dictionaries", () => {
    const comboSrc = read("src/app/(dashboard)/dashboard/combos/page.js");
    const comboModalSrc = read("src/shared/components/ComboFormModal.js");
    const mediaComboSrc = read("src/app/(dashboard)/dashboard/media-providers/combo/[id]/page.js");
    const keys = new Set();
    for (const src of [comboSrc, comboModalSrc, mediaComboSrc, EXP]) {
      for (const m of src.matchAll(/translate\((?:"((?:[^"\\]|\\.)+)"|'((?:[^'\\]|\\.)+)')\)/g)) {
        keys.add(m[1] !== undefined ? m[1].replace(/\\"/g, '"') : m[2]);
      }
    }
    for (const k of ["Diagnose Combo", "Sample prompt (optional)", "Preview candidates", "Strategy", "Effective order", "Filtered out", "Claim", "fallback", "round-robin", "session-round-robin", "duplicate", "combo-disabled", "global-disabled"]) {
      keys.add(k);
    }
    for (const lang of ["zh-CN", "zh-TW"]) {
      const dict = JSON.parse(read(`public/i18n/literals/${lang}.json`));
      const missing = [...keys].filter((k) => !Object.prototype.hasOwnProperty.call(dict, k));
      expect(missing, `${lang} missing keys`).toEqual([]);
    }
  });

  it("surfaces sanitized zcode-cn-campaign plan metadata without leaking PSD secrets", () => {
    const nowMs = Date.parse("2026-12-25T12:00:00Z");
    const snap = buildCheckinStatusSnapshot({
      settings: { zcodeCampaignClaim: true, codeBuddyCompensation: false },
      connections: [
        {
          id: "zc1",
          provider: "zcode-cn",
          name: "13100001234@phone.local",
          isActive: true,
          accessToken: "SECRET_ZC_TOKEN",
          providerSpecificData: {
            zcodeCampaignLastClaim: {
              day: localDayKey(nowMs),
              status: "checked-in",
              message: "已领取：ZCODE WEEKEND BUILD · 23:00 到账",
              at: "2026-12-25T11:30:00.000Z",
              plans: [
                {
                  planId: "p1",
                  name: "ZCODE WEEKEND BUILD",
                  ok: true,
                  startsAt: "2026-12-25T15:00:00.000Z",
                  endsAt: "2026-12-28T01:00:00.000Z",
                  secret: "DO_NOT_LEAK",
                },
              ],
            },
          },
        },
      ],
      nowMs,
    });
    const raw = JSON.stringify(snap);
    expect(raw).not.toContain("SECRET_ZC_TOKEN");
    expect(raw).not.toContain("DO_NOT_LEAK");
    expect(snap.summary.totalItems).toBe(12);
    const zc = snap.items.find((i) => i.key === "zcode-cn-campaign");
    expect(zc.slice).toBe("standalone");
    expect(zc.accounts[0].name).toBe("131******34@phone.local");
    expect(zc.accounts[0].plans).toEqual([
      {
        name: "ZCODE WEEKEND BUILD",
        ok: true,
        already: false,
        needCaptcha: false,
        startsAt: "2026-12-25T15:00:00.000Z",
        endsAt: "2026-12-28T01:00:00.000Z",
      },
    ]);
  });

  it("uses unified ZCode campaign wording without CN and filters plain glm connections from cooling status", () => {
    const zcItem = CHECKIN_ITEMS.find((i) => i.key === "zcode-cn-campaign");
    expect(zcItem.label).toBe("ZCode campaign reward");
    expect(zcItem.providers).toEqual(["zcode-cn", "glm"]);
    expect(EXP).toContain('translate("ZCode auto campaign claim")');
    expect(EXP).not.toContain("ZCode CN auto campaign claim");
    expect(CARD).not.toContain("ZCode CN campaign packages");

    const nowMs = Date.parse("2026-12-25T12:00:00Z");
    const futureCooldown = new Date(nowMs + 3600 * 1000).toISOString();
    const snap = buildCheckinStatusSnapshot({
      settings: { zcodeCampaignClaim: true },
      connections: [
        {
          id: "glm-plain-cool",
          provider: "glm",
          name: "GLM API Key Only",
          isActive: true,
          testStatus: "needs-reauth",
          needsReauthUntil: futureCooldown,
        },
        {
          id: "glm-jwt-cool",
          provider: "glm",
          name: "GLM OAuth With ZCode JWT",
          isActive: true,
          testStatus: "needs-reauth",
          needsReauthUntil: futureCooldown,
          providerSpecificData: { zcodeJwtToken: "jwt-abc" },
        },
      ],
      eligiblePredicates: {
        "zcode-cn-campaign": () => false,
      },
      nowMs,
    });
    const zc = snap.items.find((i) => i.key === "zcode-cn-campaign");
    expect(zc.accounts.map((a) => a.id)).toEqual(["glm-jwt-cool"]);
  });
});
