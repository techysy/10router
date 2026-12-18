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
    expect(teleagentDesktopPaths("darwin", "/Users/a", {}).roots[0]).toContain("Application Support");
    expect(teleagentDesktopPaths("win32", "C:/Users/a", { APPDATA: "C:/Roaming" }).roots[0]).toContain("TeleAgent");
    expect(teleagentDesktopPaths("linux", "/home/a", {}).roots).toEqual([]);
  });
});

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
    fs.mkdirSync(path.join(home, "Library", "Application Support", "TeleAgent"), { recursive: true });
    const probe = probeTeleagentDesktop({ platform: "darwin", home });
    expect(probe).toMatchObject({ installed: true, hasSession: false });
    expect(probe.errorCode).toBe(DESKTOP_ERROR_CODES.NO_SESSION);
  });
});

describe("readTeleagentDesktopCredential", () => {
  it("reads a plaintext token.json on macOS", async () => {
    const home = path.join(tempHome, "mac-plain");
    writeFile(
      path.join(home, "Library", "Application Support", "TeleAgent", "token.json"),
      JSON.stringify({
        accessToken: SSO,
        operationToken: PORTAL,
        operToken: "oper-1",
        userId: "portal-user-123",
        deviceId: "abcdef123456",
        installId: "11111111-2222-4333-8444-555555555555",
        appVersion: "3.0.2",
      }),
    );
    const cred = await readTeleagentDesktopCredential({ platform: "darwin", home });
    expect(cred).toMatchObject({
      ssoToken: SSO,
      portalToken: PORTAL,
      operToken: "oper-1",
      portalUserId: "portal-user-123",
      deviceId: "abcdef123456",
      appVersion: "3.0.2",
    });
  });

  it("reads an encrypted token.json through the injected decryptor on Windows", async () => {
    const home = path.join(tempHome, "win-encrypted");
    const payload = JSON.stringify({
      accessToken: SSO,
      operationToken: PORTAL,
      userId: "portal-user-123",
    });
    writeFile(
      path.join(home, "AppData", "Roaming", "TeleAgent", "token.json"),
      JSON.stringify({ encryptedData: Buffer.from("ciphertext").toString("base64") }),
    );
    const calls = [];
    const cred = await readTeleagentDesktopCredential({
      platform: "win32",
      home,
      env: { APPDATA: path.join(home, "AppData", "Roaming"), LOCALAPPDATA: path.join(home, "AppData", "Local") },
      decryptPayload: async ({ buffer, kind }) => {
        calls.push({ buffer: buffer.toString(), kind });
        return payload;
      },
    });
    expect(calls).toEqual([{ buffer: "ciphertext", kind: "token" }]);
    expect(cred.ssoToken).toBe(SSO);
    expect(cred.portalToken).toBe(PORTAL);
  });

  it("maps a decrypt failure to DESKTOP_DECRYPT_FAILED", async () => {
    const home = path.join(tempHome, "mac-bad-decrypt");
    writeFile(
      path.join(home, "Library", "Application Support", "TeleAgent", "token.json"),
      JSON.stringify({ encryptedData: Buffer.from("nope").toString("base64") }),
    );
    await expect(
      readTeleagentDesktopCredential({
        platform: "darwin",
        home,
        decryptPayload: async () => {
          throw new Error("keychain says no");
        },
      }),
    ).rejects.toMatchObject({ code: DESKTOP_ERROR_CODES.DECRYPT_FAILED });
  });

  it("rejects a session without an account id even inside the SSO JWT", async () => {
    const home = path.join(tempHome, "mac-no-user-anywhere");
    // SSO JWT payload 里没有 sub/userId，token.json 也没有 —— 真的没有 account id
    const noUserSso = jwt({ tokenType: "uc_auth_token_ty" });
    writeFile(
      path.join(home, "Library", "Application Support", "TeleAgent", "token.json"),
      JSON.stringify({ accessToken: noUserSso, operationToken: PORTAL }),
    );
    await expect(
      readTeleagentDesktopCredential({ platform: "darwin", home }),
    ).rejects.toMatchObject({ code: DESKTOP_ERROR_CODES.TOKEN_INVALID });
  });

  it("extracts account id from SSO JWT payload when token.json omits it", async () => {
    const home = path.join(tempHome, "mac-user-in-jwt");
    // token.json 里没有显式 userId，但 SSO JWT payload 有 sub 字段
    writeFile(
      path.join(home, "Library", "Application Support", "TeleAgent", "token.json"),
      JSON.stringify({ accessToken: SSO, operationToken: PORTAL }),
    );
    const cred = await readTeleagentDesktopCredential({ platform: "darwin", home });
    expect(cred.portalUserId).toBe("portal-user-123");
    expect(cred.ssoToken).toBe(SSO);
  });

  it("reports no session when the client profile has no token file", async () => {
    const home = path.join(tempHome, "mac-empty-profile");
    fs.mkdirSync(path.join(home, "Library", "Application Support", "TeleAgent"), { recursive: true });
    await expect(
      readTeleagentDesktopCredential({ platform: "darwin", home }),
    ).rejects.toMatchObject({ code: DESKTOP_ERROR_CODES.NO_SESSION });
  });
});
