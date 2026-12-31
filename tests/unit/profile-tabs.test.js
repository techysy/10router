import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const read = (rel) =>
  readFileSync(fileURLToPath(new URL(`../../${rel}`, import.meta.url)), "utf8");

describe("settings page 2-tab layout", () => {
  const src = read("src/app/(dashboard)/dashboard/profile/page.js");

  it("renders SegmentedTabs with general and security tabs", () => {
    expect(src).toContain('import SegmentedTabs from "@/shared/components/SegmentedTabs";');
    expect(src).toContain('{ value: "general", label: "General", icon: "tune" }');
    expect(src).toContain('{ value: "security", label: "Security & Login", icon: "shield" }');
    expect(src).not.toContain('{ value: "routing"');
    expect(src).not.toContain("Routing & Network");
    expect(src).toContain("<SegmentedTabs");
    expect(src).toContain('ariaLabel={translate("Settings sections")}');
  });

  it("syncs active tab with URL ?tab= query parameter and falls back to general", () => {
    expect(src).toContain('params.set("tab", resolved)');
    expect(src).toContain("window.history.replaceState");
    expect(src).toContain('new URLSearchParams(window.location.search).get("tab")');
    expect(src).toContain('window.addEventListener("popstate", syncFromUrl)');
    expect(src).toContain("PROFILE_TAB_IDS.has(tab) ? tab : \"general\"");
    expect(src).toContain("PROFILE_TAB_IDS.has(nextTab) ? nextTab : \"general\"");
  });

  it("keeps both tab panels mounted to preserve unsaved form state", () => {
    for (const id of ["general", "security"]) {
      expect(src).toContain(`id="profile-panel-${id}"`);
      expect(src).toContain(`hidden={activeTab !== "${id}"}`);
    }
    expect(src).not.toContain('id="profile-panel-routing"');
    expect(src.match(/role="tabpanel"/g)).toHaveLength(2);
  });

  it("groups settings cards in order into the two tabs and keeps shared actions/modals outside", () => {
    const generalStart = src.indexOf('id="profile-panel-general"');
    const securityStart = src.indexOf('id="profile-panel-security"');
    const actionsStart = src.indexOf("{/* Account actions */}");

    expect(generalStart).toBeGreaterThan(-1);
    expect(securityStart).toBeGreaterThan(generalStart);
    expect(actionsStart).toBeGreaterThan(securityStart);

    const generalPanel = src.slice(generalStart, securityStart);
    const securityPanel = src.slice(securityStart, actionsStart);
    const footerAndModals = src.slice(actionsStart);

    expect(src).toContain('<div className="mx-auto w-full max-w-6xl px-4 sm:px-0">');
    expect(src).not.toContain('className="max-w-2xl mx-auto px-4 sm:px-0"');

    const cardMarkers = [
      "{/* Local Mode Info */}",
      "{/* Language */}",
      "{/* Routing Preferences */}",
      "{/* Request Limits */}",
      "{/* Network */}",
      "{/* Providers — provider list & catalog behavior */}",
      "{/* Observability Settings */}",
    ];
    let lastIndex = -1;
    for (const marker of cardMarkers) {
      const idx = generalPanel.indexOf(marker);
      expect(idx, `${marker} missing in general panel`).toBeGreaterThan(lastIndex);
      lastIndex = idx;
    }

    expect(generalPanel).toContain('className="flex w-full sm:w-64 md:w-72 lg:w-80 items-center gap-2 shrink-0"');
    expect(generalPanel).not.toContain('className="w-36"');

    expect(securityPanel).toContain("<SecurityCard");
    expect(securityPanel).toContain("{/* Single Sign-On (SSO) */}");

    expect(footerAndModals).toContain("<LanguageSwitcher");
    expect(footerAndModals).toContain("isOpen={loginOffConfirmOpen}");
    expect(footerAndModals).toContain("isOpen={bannerHideConfirmOpen}");
    expect(footerAndModals).toContain("isOpen={shutdownOpen}");
    expect(footerAndModals).toContain("isOpen={loginOnPassword.open}");
    expect(footerAndModals).toContain("isOpen={dbAuth.open}");
  });

  it("provides zh-CN and zh-TW literals for the tab labels", () => {
    const keys = ["General", "Security & Login", "Settings sections"];
    for (const locale of ["zh-CN", "zh-TW"]) {
      const dict = JSON.parse(read(`public/i18n/literals/${locale}.json`));
      expect(keys.filter((k) => !dict[k]), locale).toEqual([]);
      expect(dict["Routing & Network"], locale).toBeUndefined();
    }
  });
});
