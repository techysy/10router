/**
 * #221 — "Update via desktop shell" must tell the truth about WHY it failed.
 *
 * POST /api/version/shell-update is ALWAYS_PROTECTED: an anonymous session
 * (requireLogin off) gets 401 even though GET /api/version is public, so the
 * version banner shows while the button refuses. The page used to render every
 * non-2xx as "Could not notify the desktop shell…", which sent people chasing
 * a tray/communication fault. The three outcomes are now distinct:
 *   401 → "please sign in" + a login link
 *   403 → not a desktop install (the shell owns that channel)
 *   other → the generic failure text
 *
 * JSX cannot be imported by vitest in this repo (the .js-in-src/app components
 * are read as source contracts), so this is a source-level guard.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";

const page = readFileSync(
  new URL("../../src/app/(dashboard)/dashboard/profile/page.js", import.meta.url),
  "utf8",
);

describe("profile page — desktop-shell update feedback (#221)", () => {
  it("branches the POST result on the status code instead of lumping non-2xx together", () => {
    const fn = page.match(/const notifyShellUpdate = async \(\) => \{[\s\S]*?\n  \};/)?.[0] || "";
    expect(fn).toContain("res.status === 401");
    expect(fn).toContain("res.status === 403");
    // The 401 branch must not reuse the communication-failure text.
    expect(fn).not.toMatch(/res\.status === 401[\s\S]{0,200}Could not notify the desktop shell/);
  });

  it("tells the user to sign in and offers a login link on 401", () => {
    expect(page).toContain("Please sign in to update via the desktop shell.");
    expect(page).toContain("needsLogin: true");
    expect(page).toContain('href="/login?next=/dashboard/profile&force=1"');
  });

  it("lets /login?force=1 stay on the login form when requireLogin is off", () => {
    const loginPage = readFileSync(
      new URL("../../src/app/login/page.js", import.meta.url),
      "utf8",
    );
    expect(loginPage).toContain('params.get("force") === "1"');
    expect(loginPage).toContain("data?.authenticated === true || (data?.requireLogin === false && !forceLogin)");
  });

  it("keeps the communication-failure text for the non-2xx / network-failure path", () => {
    expect(page).toContain("Could not notify the desktop shell. Use the Releases page instead.");
  });

  it("clears the login hint when a new update check starts", () => {
    expect(page).toMatch(/setShellNotifyStatus\(\{ loading: false, message: "", type: "", needsLogin: false \}\)/);
  });

  it("ships the two new strings in both Chinese dictionaries", () => {
    for (const locale of ["zh-CN", "zh-TW"]) {
      const dict = JSON.parse(
        readFileSync(new URL(`../../public/i18n/literals/${locale}.json`, import.meta.url), "utf8"),
      );
      expect(typeof dict["Please sign in to update via the desktop shell."]).toBe("string");
      expect(typeof dict["Only the desktop install (tray shell) can take over from here — download the installer from the release page instead."]).toBe("string");
    }
  });
});
