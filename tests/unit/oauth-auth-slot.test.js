import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  AUTH_SLOT_COUNT,
  DIRECT_GOOGLE_OAUTH_PROVIDERS,
  GOOGLE_SSO_AUTH_SLOT_PROVIDERS,
  isQrVerificationUrl,
  supportsAuthSlot,
} from "../../src/shared/utils/oauthAuthSlot.js";
import { SESSION_POOL_SLOTS } from "../../src/app/api/cookie-sites/cookieSiteRegistry.js";

const rootDir = resolve(__dirname, "../..");
const read = (rel) => readFileSync(resolve(rootDir, rel), "utf8");

describe("oauthAuthSlot helpers", () => {
  it("keeps AUTH_SLOT_COUNT aligned with SESSION_POOL_SLOTS", () => {
    expect(AUTH_SLOT_COUNT).toBe(SESSION_POOL_SLOTS);
    expect(AUTH_SLOT_COUNT).toBe(6);
  });

  it("detects QR verification URLs (relative, absolute, and data URIs)", () => {
    expect(
      isQrVerificationUrl(
        "/api/oauth/xiaohuanxiong/qr?data=https%3A%2F%2Fxiaohuanxiong.com%2Flogin%2Fmp%3Fcode%3Dqr-123",
      ),
    ).toBe(true);
    expect(isQrVerificationUrl("/api/oauth/other-provider/qr?data=abc")).toBe(true);
    expect(isQrVerificationUrl("/api/oauth/xiaohuanxiong/qr/")).toBe(true);
    expect(isQrVerificationUrl("http://127.0.0.1:20128/api/oauth/xiaohuanxiong/qr?data=abc")).toBe(true);
    expect(isQrVerificationUrl("https://router.example.com/api/oauth/demo/qr?data=abc")).toBe(true);
    expect(isQrVerificationUrl("data:image/svg+xml;base64,PHN2Zz4=")).toBe(true);
    expect(isQrVerificationUrl("data:image/png;base64,iVBOR")).toBe(true);
  });

  it("does not misclassify ordinary OAuth login URLs as QR URLs", () => {
    expect(isQrVerificationUrl("https://accounts.google.com/o/oauth2/v2/auth?client_id=1")).toBe(false);
    expect(isQrVerificationUrl("https://github.com/login/device")).toBe(false);
    expect(isQrVerificationUrl("https://xiaohuanxiong.com/code/authorize")).toBe(false);
    expect(isQrVerificationUrl("https://example.com/login?next=/api/oauth/xiaohuanxiong/qr")).toBe(false);
    expect(isQrVerificationUrl("//example.com/api/oauth/xiaohuanxiong/qr")).toBe(false);
    expect(isQrVerificationUrl("")).toBe(false);
    expect(isQrVerificationUrl(null)).toBe(false);
    expect(isQrVerificationUrl(undefined)).toBe(false);
  });

  it("never offers account slots for xiaohuanxiong or any QR URL", () => {
    const xhxQrUrl =
      "/api/oauth/xiaohuanxiong/qr?data=https%3A%2F%2Fxiaohuanxiong.com%2Flogin%2Fmp%3Fcode%3Dqr-123";
    expect(supportsAuthSlot("xiaohuanxiong", xhxQrUrl)).toBe(false);
    expect(supportsAuthSlot("xiaohuanxiong", "https://xiaohuanxiong.com/code/authorize")).toBe(false);
    // Even an allowlisted provider must not show account slots for a QR image URL.
    expect(supportsAuthSlot("codex", xhxQrUrl)).toBe(false);
    expect(supportsAuthSlot("gemini-cli", "/api/oauth/gemini-cli/qr?data=x")).toBe(false);
    expect(supportsAuthSlot("claude", "data:image/svg+xml;base64,PHN2Zz4=")).toBe(false);
  });

  it("excludes non-Google providers from account slots", () => {
    const excluded = [
      "github",
      "atomcode",
      "clixad",
      "freepi",
      "gitlab",
      "zed",
      "kiro",
      "codebuddy-cn",
      "qoder-cn",
      "qwenwork-cn",
      "minimax-code",
      "trae-cn",
      "iflow",
      "meoo",
      "kimi",
      "kimi-coding",
      "glm",
      "muse",
      "lobsterai",
      "phanthycode",
      "autoclaw-cn",
      "",
      null,
    ];
    for (const provider of excluded) {
      expect(supportsAuthSlot(provider, "https://example.com/login"), String(provider)).toBe(false);
    }
  });

  it("allows direct Google OAuth and verified Google-SSO providers for account slots", () => {
    for (const provider of DIRECT_GOOGLE_OAUTH_PROVIDERS) {
      expect(supportsAuthSlot(provider, "https://accounts.google.com/o/oauth2/v2/auth"), provider).toBe(true);
    }
    for (const provider of GOOGLE_SSO_AUTH_SLOT_PROVIDERS) {
      expect(supportsAuthSlot(provider, "https://example.com/oauth"), provider).toBe(true);
    }
  });
});

describe("OAuthModal QR & account-slot wiring", () => {
  const modal = read("src/shared/components/OAuthModal.js");

  it("imports and wires oauthAuthSlot helpers across popup and device-code branches", () => {
    expect(modal).toContain('from "@/shared/utils/oauthAuthSlot"');
    expect(modal).toContain("supportsAuthSlot(provider, url)");
    expect(modal).toContain("supportsAuthSlot(provider, pendingPopup.url)");
    expect(modal).toContain("const isQrVerify = isQrVerificationUrl(verifyUrl);");
    expect(modal).toContain("const useAuthSlot = !!window.sessionPool?.openAuthSlot && supportsAuthSlot(provider, verifyUrl);");
    expect(modal).toContain("if (verifyUrl && !isQrVerify && !useAuthSlot)");
    expect(modal).toContain("const isDeviceQr = isQrVerificationUrl(deviceLoginUrl);");
    expect(modal).toContain("const showDeviceAuthSlots = inShell && !!window.sessionPool?.openAuthSlot && supportsAuthSlot(provider, deviceLoginUrl);");
    expect(modal).toContain("{showDeviceAuthSlots && deviceLoginUrl && (");
    expect(modal).toContain("setPendingPopup(null);");
  });

  it("renders QR image inline instead of Login URL / account slots when isDeviceQr is true", () => {
    expect(modal).toMatch(/\{isDeviceQr\s*\?\s*\([\s\S]*?<img[\s\S]*?src=\{deviceLoginUrl\}/);
  });
});

describe("AutoclawOAuthModal account-slot wiring", () => {
  const autoclawModal = read("src/app/(dashboard)/dashboard/providers/components/AutoclawOAuthModal.js");

  it("includes autoclaw (intl) in account-slot allowlist and wires openAuthSlot in modal", () => {
    expect(supportsAuthSlot("autoclaw", "https://chat.z.ai/oauth")).toBe(true);
    expect(supportsAuthSlot("autoclaw-cn", "https://chatglm.cn/login")).toBe(false);
    expect(autoclawModal).toContain('from "@/shared/utils/oauthAuthSlot"');
    expect(autoclawModal).toContain('supportsAuthSlot("autoclaw", flow.authUrl)');
    expect(autoclawModal).toContain("window.sessionPool.openAuthSlot(flow.authUrl, n)");
    expect(autoclawModal).toContain('translate("Open with account slot:")');
  });
});

describe("desktop normalizeOpenUrl guard", () => {
  it("rejects root-relative paths instead of rewriting them to http://api/...", () => {
    const mainJs = read("desktop/main.js");
    const fnMatch = mainJs.match(/function normalizeOpenUrl\(raw\)\s*\{[\s\S]*?\n\}/);
    expect(fnMatch).toBeTruthy();
    const normalizeOpenUrl = new Function("raw", `${fnMatch[0]}\nreturn normalizeOpenUrl(raw);`);

    expect(normalizeOpenUrl("/api/oauth/xiaohuanxiong/qr?data=abc")).toBeNull();
    expect(normalizeOpenUrl("//evil.example/foo")).toBeNull();
    expect(normalizeOpenUrl("\\api\\oauth\\qr")).toBeNull();
    expect(normalizeOpenUrl("")).toBeNull();
    expect(normalizeOpenUrl("https://accounts.google.com/o/oauth2/v2/auth")).toBe(
      "https://accounts.google.com/o/oauth2/v2/auth",
    );
    expect(normalizeOpenUrl("nas.lan:20127")).toBe("http://nas.lan:20127/");
  });
});
