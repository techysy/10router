import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DESKTOP_ERROR_CODES,
  probeTeleagentDesktop,
  readTeleagentDesktopCredential,
  teleagentDesktopPaths,
} from "@/sse/services/teleagentDesktop.js";

function b64url(value) {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function jwt(payload) {
  return `${b64url({ alg: "none", typ: "JWT" })}.${b64url(payload)}.signature`;
}

const PORTAL = jwt({ tokenType: "portal", userId: "portal-user-123" });
const SSO = jwt({ tokenType: "uc_auth_token_ty", sub: "portal-user-123" });

let tempHome;

function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

beforeAll(() => {
  tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "10router-teleagent-desktop-"));
});

afterAll(() => {
  if (tempHome) { try { fs.rmSync(tempHome, { recursive: true, force: true }); } catch {} }
});

describe("teleagentDesktopPaths", () => {
  it("returns macOS/Windows roots and nothing on Linux", () => {
    // v3.2.0 全平台都把 XDG .local/share/TeleAgent 放 roots[0]
    const darwin = teleagentDesktopPaths("darwin", "/Users/a", {}).roots;
    expect(darwin[0]).toContain(".local");
    expect(teleagentDesktopPaths("win32", "C:/Users/a", { APPDATA: "C:/Roaming" }).roots[0]).toContain(".local");
    expect(teleagentDesktopPaths("linux", "/home/a", {}).roots).toEqual([]);
  });
});

// 测试夹具：在 home 下建 v3.x 真实目录结构
function setupV3Root(home, scope = "v1_public_testuser") {
  const root = path.join(home, ".local", "share", "TeleAgent");
  const usersDir = path.join(root, "users", scope, "app-auth");
  fs.mkdirSync(usersDir, { recursive: true });
  fs.writeFileSync(path.join(root, "current-owner.json"), JSON.stringify({ ownerDir: scope }));
  return { root, scope, tokenFile: path.join(usersDir, "token.json"), deviceMetaFile: path.join(root, "app-auth", "device-meta.json") };
}

describe("probeTeleagentDesktop", () => {
  it("reports unsupported platforms without throwing", () => {
    const probe = probeTeleagentDesktop({ platform: "linux" });
    expect(probe).toMatchObject({ supported: false, installed: false, hasSession: false });
    expect(probe.errorCode).toBe(DESKTOP_ERROR_CODES.UNSUPPORTED);
  });

  it("reports not installed when no profile root exists", () => {
    const probe = probeTeleagentDesktop({ platform: "darwin", home: path.join(tempHome, "empty") });
    expect(probe.errorCode).toBe(DESKTOP_ERROR_CODES.NOT_INSTALLED);
  });

  it("reports no session when the profile exists without token/cookies", () => {
    const home = path.join(tempHome, "mac-no-session");
    fs.mkdirSync(path.join(home, ".local", "share", "TeleAgent"), { recursive: true });
    const probe = probeTeleagentDesktop({ platform: "darwin", home });
    expect(probe).toMatchObject({ installed: true, hasSession: false });
    expect(probe.errorCode).toBe(DESKTOP_ERROR_CODES.NO_SESSION);
  });
});

describe("readTeleagentDesktopCredential", () => {
  it("reads a plaintext token.json on macOS", async () => {
    const home = path.join(tempHome, "mac-plain");
    const { tokenFile } = setupV3Root(home);
    // 旧版明文格式：normalizeTokenPayload 分支
    writeFile(tokenFile, JSON.stringify({
      accessToken: SSO, operationToken: PORTAL, operToken: "oper-1",
      userId: "portal-user-123", deviceId: "abcdef123456",
      installId: "11111111-2222-4333-8444-555555555555", appVersion: "3.0.2",
    }));
    const cred = await readTeleagentDesktopCredential({ platform: "darwin", home });
    expect(cred).toMatchObject({
      ssoToken: SSO, portalToken: PORTAL, operToken: "oper-1",
      portalUserId: "portal-user-123", deviceId: "abcdef123456", appVersion: "3.0.2",
    });
  });

  it("reads safe_storage encryptedToken through injected decryptor on Windows", async () => {
    const home = path.join(tempHome, "win-encrypted");
    const { tokenFile } = setupV3Root(home);
    // v3.x safeStorage 格式
    writeFile(tokenFile, JSON.stringify({
      version: 1, encrypted: true, scheme: "safe_storage",
      encryptedToken: Buffer.from("ciphertext").toString("base64"),
    }));
    const calls = [];
    // decrypt 注解脱壳后返回 `<tenant>:<JWT>` 格式明文
    const decryptPayload = async ({ buffer, kind }) => {
      calls.push({ buffer: buffer.toString(), kind });
      return Buffer.from(`tenant:${SSO}`);
    };
    const cred = await readTeleagentDesktopCredential({
      platform: "win32", home, decryptPayload,
    });
    // 新版统一走 AES-256-GCM safeStorage v10 → kind: "gcm"
    expect(calls).toEqual([{ buffer: "ciphertext", kind: "gcm" }]);
    expect(cred.ssoToken).toBe(SSO);
    // portalToken 在 safe_storage 格式里为空；deviceId 从派生兜底（portalUserId 从 SSO payload 取）
    expect(cred.portalUserId).toBe("portal-user-123");
  });

  it("maps a decrypt failure to DESKTOP_DECRYPT_FAILED", async () => {
    const home = path.join(tempHome, "mac-bad-decrypt");
    const { tokenFile } = setupV3Root(home);
    writeFile(tokenFile, JSON.stringify({
      version: 1, encrypted: true, scheme: "safe_storage",
      encryptedToken: Buffer.from("nope").toString("base64"),
    }));
    await expect(
      readTeleagentDesktopCredential({
        platform: "darwin", home,
        decryptPayload: async () => { throw new Error("keychain says no"); },
      }),
    ).rejects.toMatchObject({ code: DESKTOP_ERROR_CODES.DECRYPT_FAILED });
  });

  it("rejects a session without an account id even inside the SSO JWT", async () => {
    const home = path.join(tempHome, "mac-no-user-anywhere");
    const { tokenFile } = setupV3Root(home);
    // SSO JWT payload 里没有 sub/userId，明文格式 token.json 也没有 userId
    const noUserSso = jwt({ tokenType: "uc_auth_token_ty" });
    writeFile(tokenFile, JSON.stringify({ accessToken: noUserSso, operationToken: PORTAL }));
    await expect(
      readTeleagentDesktopCredential({ platform: "darwin", home }),
    ).rejects.toMatchObject({ code: DESKTOP_ERROR_CODES.TOKEN_INVALID });
  });

  it("extracts account id from SSO JWT payload when token.json omits it", async () => {
    const home = path.join(tempHome, "mac-user-in-jwt");
    const { tokenFile } = setupV3Root(home);
    writeFile(tokenFile, JSON.stringify({ accessToken: SSO, operationToken: PORTAL }));
    const cred = await readTeleagentDesktopCredential({ platform: "darwin", home });
    expect(cred.portalUserId).toBe("portal-user-123");
    expect(cred.ssoToken).toBe(SSO);
  });

  it("reports no session when the client profile has no token file", async () => {
    const home = path.join(tempHome, "mac-empty-profile");
    fs.mkdirSync(path.join(home, ".local", "share", "TeleAgent"), { recursive: true });
    await expect(
      readTeleagentDesktopCredential({ platform: "darwin", home }),
    ).rejects.toMatchObject({ code: DESKTOP_ERROR_CODES.NO_SESSION });
  });
});
