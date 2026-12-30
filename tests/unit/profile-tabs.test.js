import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const read = (rel) =>
  readFileSync(fileURLToPath(new URL(`../../${rel}`, import.meta.url)), "utf8");

describe("settings page 3-tab layout", () => {
  const src = read("src/app/(dashboard)/dashboard/profile/page.js");

  it("renders SegmentedTabs with general, security, and routing tabs", () => {
    expect(src).toContain('import SegmentedTabs from "@/shared/components/SegmentedTabs";');
    expect(src).toContain('{ value: "general", label: "General", icon: "tune" }');
    expect(src).toContain('{ value: "security", label: "Security & Login", icon: "shield" }');
    expect(src).toContain('{ value: "routing", label: "Routing & Network", icon: "route" }');
    expect(src).toContain("<SegmentedTabs");
    expect(src).toContain('ariaLabel={translate("Settings sections")}');
  });

  it("syncs active tab with URL ?tab= query parameter", () => {
    expect(src).toContain('params.set("tab", resolved)');
    expect(src).toContain("window.history.replaceState");
    expect(src).toContain('new URLSearchParams(window.location.search).get("tab")');
    expect(src).toContain('window.addEventListener("popstate", syncFromUrl)');
    expect(src).toContain("PROFILE_TAB_IDS.has(tab) ? tab : \"general\"");
  });

  it("keeps all three tab panels mounted to preserve unsaved form state", () => {
    for (const id of ["general", "security", "routing"]) {
      expect(src).toContain(`id="profile-panel-${id}"`);
      expect(src).toContain(`hidden={activeTab !== "${id}"}`);
    }
    expect(src.match(/role="tabpanel"/g)).toHaveLength(3);
  });

  it("groups settings cards into the expected tabs and keeps shared actions/modals outside", () => {
    const generalStart = src.indexOf('id="profile-panel-general"');
    const securityStart = src.indexOf('id="profile-panel-security"');
    const routingStart = src.indexOf('id="profile-panel-routing"');
    const actionsStart = src.indexOf("{/* Account actions */}");

    expect(generalStart).toBeGreaterThan(-1);
    expect(securityStart).toBeGreaterThan(generalStart);
    expect(routingStart).toBeGreaterThan(securityStart);
    expect(actionsStart).toBeGreaterThan(routingStart);

    const generalPanel = src.slice(generalStart, securityStart);
    const securityPanel = src.slice(securityStart, routingStart);
    const routingPanel = src.slice(routingStart, actionsStart);
    const footerAndModals = src.slice(actionsStart);

    expect(src).toContain('<div className="mx-auto w-full max-w-6xl px-4 sm:px-0">');
    expect(src).not.toContain('className="max-w-2xl mx-auto px-4 sm:px-0"');

    expect(generalPanel).toContain("{/* Local Mode Info */}");
    expect(generalPanel).toContain("{/* Language */}");
    expect(generalPanel).toContain("{/* Observability Settings */}");
    expect(generalPanel).toContain("{/* Request Limits */}");
    expect(generalPanel).toContain('className="flex w-full sm:w-64 md:w-72 lg:w-80 items-center gap-2 shrink-0"');
    expect(generalPanel).not.toContain('className="w-36"');

    expect(securityPanel).toContain("<SecurityCard");
    expect(securityPanel).toContain("{/* Single Sign-On (SSO) */}");

    expect(routingPanel).toContain("{/* Routing Preferences */}");
    expect(routingPanel).not.toContain("{/* Request Limits */}");
    expect(routingPanel).toContain("{/* Providers — provider list & catalog behavior */}");
    expect(routingPanel).toContain("{/* Network */}");

    expect(footerAndModals).toContain("<LanguageSwitcher");
    expect(footerAndModals).toContain("isOpen={loginOffConfirmOpen}");
    expect(footerAndModals).toContain("isOpen={bannerHideConfirmOpen}");
    expect(footerAndModals).toContain("isOpen={shutdownOpen}");
    expect(footerAndModals).toContain("isOpen={loginOnPassword.open}");
    expect(footerAndModals).toContain("isOpen={dbAuth.open}");
  });

  it("provides zh-CN and zh-TW literals for the tab labels", () => {
    const keys = ["General", "Security & Login", "Routing & Network", "Settings sections"];
    for (const locale of ["zh-CN", "zh-TW"]) {
      const dict = JSON.parse(read(`public/i18n/literals/${locale}.json`));
      expect(keys.filter((k) => !dict[k]), locale).toEqual([]);
    }
  });
});
