import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import policyMod from "../../desktop/sessionPopupPolicy.js";

const {
  MAX_SESSION_POPUPS,
  AUTOCLAW_TRUSTED_DOMAINS,
  buildSessionPopupPolicy,
  isAllowedSessionPopupOpen,
  isAllowedSessionPopupNavigation,
  buildSessionPopupWindowOptions,
  getRegistrableDomain,
  isAutoClawUrl,
  isBlankPopupUrl,
  matchesDomainSuffix,
  redactUrlForLog,
} = policyMod;

const rootDir = resolve(__dirname, "../..");
const read = (rel) => readFileSync(resolve(rootDir, rel), "utf8");

describe("desktop sessionPopupPolicy", () => {
  it("recognizes blank pre-opened popup URLs", () => {
    expect(isBlankPopupUrl("")).toBe(true);
    expect(isBlankPopupUrl("   ")).toBe(true);
    expect(isBlankPopupUrl("about:blank")).toBe(true);
    expect(isBlankPopupUrl("ABOUT:BLANK")).toBe(true);
    expect(isBlankPopupUrl("https://chat.z.ai")).toBe(false);
    expect(isBlankPopupUrl("javascript:alert(1)")).toBe(false);
  });

  it("matches domain suffixes strictly without spoofable prefixes", () => {
    expect(matchesDomainSuffix("chat.z.ai", "z.ai")).toBe(true);
    expect(matchesDomainSuffix("z.ai", "z.ai")).toBe(true);
    expect(matchesDomainSuffix("CHAT.Z.AI.", "z.ai")).toBe(true);
    expect(matchesDomainSuffix("evil-z.ai", "z.ai")).toBe(false);
    expect(matchesDomainSuffix("z.ai.evil.com", "z.ai")).toBe(false);
  });

  it("computes registrable domains including two-part public suffixes", () => {
    expect(getRegistrableDomain("chat.z.ai")).toBe("z.ai");
    expect(getRegistrableDomain("autoglm-api.zhipuai.cn")).toBe("zhipuai.cn");
    expect(getRegistrableDomain("sub.example.com.cn")).toBe("example.com.cn");
    expect(getRegistrableDomain("localhost")).toBe("");
    expect(getRegistrableDomain("127.0.0.1")).toBe("");
  });

  it("builds strict AutoClaw policy aligned with trusted domains", () => {
    expect(isAutoClawUrl("https://chat.z.ai/oauth/authorize?client_id=1")).toBe(true);
    expect(isAutoClawUrl("https://autoglm-api.autoglm.ai/")).toBe(true);
    expect(isAutoClawUrl("https://autoglm.zhipuai.cn/login")).toBe(true);
    expect(isAutoClawUrl("https://evil.example.com/")).toBe(false);

    const policy = buildSessionPopupPolicy({
      initialUrl: "https://chat.z.ai/oauth/authorize?client_id=1",
    });
    expect(policy.isAutoClaw).toBe(true);
    expect(policy.strictNavigation).toBe(true);
    for (const d of AUTOCLAW_TRUSTED_DOMAINS) {
      expect(policy.allowedDomains).toContain(d);
    }
    expect(policy.maxPopups).toBe(MAX_SESSION_POPUPS);
    expect(MAX_SESSION_POPUPS).toBe(3);
  });

  it("allows secondary verification popups for AutoClaw (blank, trusted, Google SSO, captcha, loopback)", () => {
    const policy = buildSessionPopupPolicy({
      initialUrl: "https://chat.z.ai/oauth/authorize?state=abc",
    });

    expect(isAllowedSessionPopupOpen("", policy, 0)).toBe(true);
    expect(isAllowedSessionPopupOpen("about:blank", policy, 0)).toBe(true);
    expect(isAllowedSessionPopupOpen("https://chat.z.ai/verify", policy, 1)).toBe(true);
    expect(isAllowedSessionPopupOpen("https://chatglm.cn/login", policy, 1)).toBe(true);
    expect(isAllowedSessionPopupOpen("https://open.bigmodel.cn/oauth", policy, 1)).toBe(true);
    expect(isAllowedSessionPopupOpen("https://accounts.google.com/o/oauth2/v2/auth", policy, 1)).toBe(true);
    expect(isAllowedSessionPopupOpen("https://o.alicdn.com/captcha/index.html", policy, 2)).toBe(true);
    expect(isAllowedSessionPopupOpen("https://challenges.cloudflare.com/turnstile", policy, 2)).toBe(true);
    expect(isAllowedSessionPopupOpen("https://newassets.hcaptcha.com/captcha", policy, 2)).toBe(true);
    expect(isAllowedSessionPopupOpen("http://localhost:18432/auth/callback-zai?code=1&state=2", policy, 0)).toBe(true);
  });

  it("denies arbitrary external links, non-HTTPS downgrades, dangerous schemes, and excess popups", () => {
    const policy = buildSessionPopupPolicy({
      initialUrl: "https://chat.z.ai/oauth/authorize?state=abc",
    });

    expect(isAllowedSessionPopupOpen("https://evil.example.com/phish", policy, 0)).toBe(false);
    expect(isAllowedSessionPopupOpen("https://z.ai.evil.example.com/phish", policy, 0)).toBe(false);
    expect(isAllowedSessionPopupOpen("http://chat.z.ai/insecure", policy, 0)).toBe(false);
    expect(isAllowedSessionPopupOpen("https://docs.google.com/document/d/1", policy, 0)).toBe(false);
    expect(isAllowedSessionPopupOpen("javascript:alert(1)", policy, 0)).toBe(false);
    expect(isAllowedSessionPopupOpen("file:///C:/Windows/System32/cmd.exe", policy, 0)).toBe(false);
    expect(isAllowedSessionPopupOpen("data:text/html,<script>alert(1)</script>", policy, 0)).toBe(false);
    expect(isAllowedSessionPopupOpen("search-ms:query=foo", policy, 0)).toBe(false);
    expect(isAllowedSessionPopupOpen("https://accounts.google.com/o/oauth2/v2/auth", policy, MAX_SESSION_POPUPS)).toBe(false);
  });

  it("enforces strict navigation/redirect checks for AutoClaw while keeping dangerous schemes blocked for all sites", () => {
    const autoclawPolicy = buildSessionPopupPolicy({
      initialUrl: "https://chat.z.ai/oauth/authorize",
    });
    expect(isAllowedSessionPopupNavigation("https://chat.z.ai/callback", autoclawPolicy)).toBe(true);
    expect(isAllowedSessionPopupNavigation("https://accounts.google.com/ServiceLogin", autoclawPolicy)).toBe(true);
    expect(isAllowedSessionPopupNavigation("https://challenges.cloudflare.com/", autoclawPolicy)).toBe(true);
    expect(isAllowedSessionPopupNavigation("http://localhost:18432/auth/callback-zai?code=1&state=2", autoclawPolicy)).toBe(true);
    expect(isAllowedSessionPopupNavigation("https://evil.example.com/", autoclawPolicy)).toBe(false);
    expect(isAllowedSessionPopupNavigation("http://chat.z.ai/", autoclawPolicy)).toBe(false);
    expect(isAllowedSessionPopupNavigation("file:///etc/passwd", autoclawPolicy)).toBe(false);

    const otherPolicy = buildSessionPopupPolicy({
      initialUrl: "https://chatgpt.com/codex/login",
    });
    expect(otherPolicy.strictNavigation).toBe(false);
    expect(isAllowedSessionPopupNavigation("https://auth0.openai.com/u/login", otherPolicy)).toBe(true);
    expect(isAllowedSessionPopupNavigation("javascript:alert(1)", otherPolicy)).toBe(false);
    expect(isAllowedSessionPopupNavigation("file:///etc/passwd", otherPolicy)).toBe(false);
    expect(isAllowedSessionPopupOpen("https://chatgpt.com/verify", otherPolicy, 0)).toBe(true);
    expect(isAllowedSessionPopupOpen("https://evil.example.com/ad", otherPolicy, 0)).toBe(false);
  });

  it("keeps lingxi WPS account subdomain allowed in session pool policy", () => {
    const policy = buildSessionPopupPolicy({
      initialUrl: "https://lingxi.kdocs.cn",
      siteId: "lingxi",
    });
    expect(isAllowedSessionPopupOpen("https://account.wps.cn/login", policy, 0)).toBe(true);
    expect(isAllowedSessionPopupOpen("https://evil.example.com/", policy, 0)).toBe(false);
  });

  it("hardens child BrowserWindow webPreferences and keeps parent session", () => {
    const fakeSession = { id: "persist:auth-slot-1" };
    const opts = buildSessionPopupWindowOptions(fakeSession, "/app/preload-container.js", {
      title: "Authorize (Account 1)",
    });
    expect(opts.autoHideMenuBar).toBe(true);
    expect(opts.title).toBe("Authorize (Account 1)");
    expect(opts.webPreferences).toEqual({
      session: fakeSession,
      preload: "/app/preload-container.js",
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    });
  });

  it("redacts query strings and credentials when logging denied URLs", () => {
    expect(redactUrlForLog("https://evil.example.com/cb?code=secret&state=123#frag")).toBe(
      "https://evil.example.com/cb",
    );
    expect(redactUrlForLog("about:blank")).toBe("about:blank");
    expect(redactUrlForLog("")).toBe("(empty)");
    expect(redactUrlForLog("javascript:alert(1)")).toBe("javascript:");
  });
});

describe("desktop/main.js session popup wiring", () => {
  const mainJs = read("desktop/main.js");
  const desktopPkg = JSON.parse(read("desktop/package.json"));

  it("includes sessionPopupPolicy.js in desktop/package.json build.files", () => {
    expect(desktopPkg.build.files).toContain("sessionPopupPolicy.js");
  });

  it("wires attachSessionPopupGuard into all session-pool and auth-slot entry points", () => {
    expect(mainJs).toContain("require('./sessionPopupPolicy')");
    expect(mainJs).toContain("attachSessionPopupGuard(authWin, { ses, initialUrl: site.loginUrl, siteId: site.id, tag: 'session-pool' });");
    expect(mainJs).toContain("attachSessionPopupGuard(authWin, { ses, initialUrl: url, tag: 'auth-slot' });");
    expect(mainJs).toContain("attachSessionPopupGuard(child, { ses: slotSes, initialUrl: url, tag: 'auth-slot-popup' });");
    expect(mainJs).toContain("attachSessionPopupGuard(child, { ses: fixedSession, initialUrl: url, tag: 'auth-child-popup' });");
    expect(mainJs).toContain("attachSessionPopupGuard(child, { ses: childSession, initialUrl: url, tag: 'auth-ephemeral' });");
    expect(mainJs).toContain("wc.on('did-create-window'");
    expect(mainJs).toContain("targetContents.on('will-navigate'");
    expect(mainJs).toContain("targetContents.on('will-redirect'");
    expect(mainJs).toContain("child.destroy()");
  });
});
