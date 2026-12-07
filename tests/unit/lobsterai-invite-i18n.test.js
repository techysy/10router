/**
 * The LobsterAI "Add account" invite-code step (added with the provider in
 * 6f065a401) collected a friend's code but rendered every visible string in
 * raw English/Chinese. This contract pins the OAuth flow (code -> portal hash
 * query) and the modal's translate() wiring, plus all 34 shipped dictionaries.
 */
import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { LOBSTERAI_CONFIG } from "../../open-sse/config/lobsterai.js";
import lobsterai from "../../src/lib/oauth/providers/lobsterai.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (rel) => readFileSync(resolve(root, rel), "utf8");
const locales = readdirSync(resolve(root, "public/i18n/literals")).filter((f) => f.endsWith(".json"));
const KEYS = [
  "Connect LobsterAI",
  "Fill in a friend’s invitation code (optional). New accounts receive invite credits after sign-in. The code is pre-filled into the LobsterAI sign-in page; it is ignored for existing accounts and cannot be added later.",
  "Invite code (optional)",
  "Enter your friend’s invite code (6 characters, case-sensitive)",
  "Invite codes from connected accounts:",
  "Invite code must be 6 letters or digits (case-sensitive)",
  "Sign in with invite code",
  "Direct sign-in",
  "Cancel",
];

describe("LobsterAI invite-code sign-in wiring", () => {
  const modal = read("src/shared/components/LobsterAIAuthModal.js");

  it("pre-fills the portal login page and keeps the code out of the callback", () => {
    const url = lobsterai.buildAuthUrl(LOBSTERAI_CONFIG, "http://127.0.0.1:20128/auth/callback", "st8", undefined, { invitationCode: "KXQ6Ut" });
    const hashQuery = new URLSearchParams(new URL(url).hash.split("?")[1]);
    expect(hashQuery.get(LOBSTERAI_CONFIG.invite.loginParam)).toBe("KXQ6Ut");
    const callback = new URL(hashQuery.get("redirect_uri"));
    expect(callback.searchParams.has(LOBSTERAI_CONFIG.invite.loginParam)).toBe(false);
    expect(callback.searchParams.get("return_to")).toContain("invitationCode=KXQ6Ut");
  });

  it("routes every visible modal string through translate()", () => {
    expect(modal).toContain('import { translate } from "@/i18n/runtime"');
    for (const key of KEYS.filter((k) => k !== "Cancel")) {
      expect(modal, key).toContain(`translate(${JSON.stringify(key)})`);
    }
    expect(modal).toContain("{translate(\"Cancel\")}");
  });
});

describe("LobsterAI invite-code i18n", () => {
  it.each(locales.map((f) => [f]))("%s registers every modal string", (file) => {
    const table = JSON.parse(read(`public/i18n/literals/${file}`));
    for (const key of KEYS) expect(table[key], `${file}: ${key}`).toBeTruthy();
  });

  it.each(locales.filter((f) => f !== "en.json").map((f) => [f]))("%s really translates the modal", (file) => {
    const table = JSON.parse(read(`public/i18n/literals/${file}`));
    for (const key of KEYS.filter((k) => k !== "Connect LobsterAI" && k !== "Cancel")) {
      expect(table[key], `${file}: ${key}`).not.toBe(key);
    }
  });

  it("zh-CN / zh-TW carry the exact sign-in copy", () => {
    const cn = JSON.parse(read("public/i18n/literals/zh-CN.json"));
    const tw = JSON.parse(read("public/i18n/literals/zh-TW.json"));
    expect(cn["Invite code (optional)"]).toBe("邀请码（选填）");
    expect(cn["Enter your friend’s invite code (6 characters, case-sensitive)"]).toBe("输入好友的邀请码（6 位，区分大小写）");
    expect(cn["Direct sign-in"]).toBe("直接登录");
    expect(cn["Sign in with invite code"]).toBe("使用邀请码登录");
    expect(tw["Invite code (optional)"]).toBe("邀請碼（選填）");
    expect(tw["Enter your friend’s invite code (6 characters, case-sensitive)"]).toBe("輸入好友的邀請碼（6 位，區分大小寫）");
    expect(tw["Direct sign-in"]).toBe("直接登入");
    expect(tw["Sign in with invite code"]).toBe("使用邀請碼登入");
  });
});
