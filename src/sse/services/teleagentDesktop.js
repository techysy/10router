// TeleAgent 本机客户端读取（路径 B）。
//
// 只读、无写入、无网络：定位客户端数据目录 → 读 token.json（Chromium
// safeStorage 加密）→ 读不到时兜底读 Chromium Cookies → SSO/门户 token 分开返回。
// 真正的落库在 teleagentConnection.upsertTeleagentConnection。
//
// 沙箱只能验证「目录/错误码/解密注入/明文 token.json」；macOS Keychain 与
// Windows DPAPI 的真实解密必须人工验收（见交付清单），这里不假装验过。
//
// 平台：macOS / Windows。Linux 客户端不存在 → DESKTOP_UNSUPPORTED。

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { parseTeleagentCredential } from "./teleagentCredential.js";

const execFileAsync = promisify(execFile);

export const DESKTOP_ERROR_CODES = {
  UNSUPPORTED: "DESKTOP_UNSUPPORTED",
  NOT_INSTALLED: "DESKTOP_NOT_INSTALLED",
  NO_SESSION: "DESKTOP_NO_SESSION",
  KEYCHAIN_DENIED: "DESKTOP_KEYCHAIN_DENIED",
  DECRYPT_FAILED: "DESKTOP_DECRYPT_FAILED",
  TOKEN_INVALID: "DESKTOP_TOKEN_INVALID",
};

export class TeleagentDesktopError extends Error {
  constructor(code, message, detail = {}) {
    super(message);
    this.name = "TeleagentDesktopError";
    this.code = code;
    Object.assign(this, detail);
  }
}

export function teleagentDesktopPaths(platform, home, env = {}) {
  if (platform === "darwin") {
    const support = path.join(home, "Library", "Application Support");
    return {
      roots: [
        path.join(support, "TeleAgent"),
        path.join(support, "TeleAgent-Space"),
        path.join(support, "teleagent"),
      ],
      tokenFile: null,
      cookieDb: null,
    };
  }
  if (platform === "win32") {
    const roaming = env.APPDATA || path.join(home, "AppData", "Roaming");
    const local = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    return {
      roots: [
        path.join(roaming, "TeleAgent"),
        path.join(local, "TeleAgent"),
        path.join(roaming, "TeleAgent-Space"),
      ],
      tokenFile: null,
      cookieDb: null,
    };
  }
  return { roots: [], tokenFile: null, cookieDb: null };
}

function candidateFiles(root) {
  return {
    token: [
      path.join(root, "token.json"),
      path.join(root, "session.json"),
      path.join(root, "user-data", "token.json"),
    ],
    cookies: [
      path.join(root, "Network", "Cookies"),
      path.join(root, "Cookies"),
      path.join(root, "Default", "Network", "Cookies"),
      path.join(root, "user-data", "Network", "Cookies"),
    ],
  };
}

function firstExisting(fsImpl, candidates) {
  for (const candidate of candidates) {
    try {
      if (fsImpl.existsSync(candidate)) return candidate;
    } catch {
      // unreadable path → keep looking
    }
  }
  return null;
}

function resolvePlatform(deps) {
  return deps.platform || process.platform;
}

function resolveHome(deps) {
  return deps.home || os.homedir();
}

function resolveFs(deps) {
  return deps.fs || fs;
}

function resolveEnv(deps) {
  return deps.env || process.env;
}

export function locateTeleagentDesktop(deps = {}) {
  const platform = resolvePlatform(deps);
  const paths = teleagentDesktopPaths(platform, resolveHome(deps), resolveEnv(deps));
  if (!paths.roots.length) return { platform, root: null, tokenFile: null, cookieDb: null };
  const fsImpl = resolveFs(deps);
  for (const root of paths.roots) {
    try {
      if (!fsImpl.existsSync(root)) continue;
    } catch {
      continue;
    }
    const files = candidateFiles(root);
    return {
      platform,
      root,
      tokenFile: firstExisting(fsImpl, files.token),
      cookieDb: firstExisting(fsImpl, files.cookies),
    };
  }
  return { platform, root: null, tokenFile: null, cookieDb: null };
}

function hasAnyTokenShape(value) {
  if (!value || typeof value !== "object") return false;
  return Boolean(
    value.accessToken
    || value.token
    || value.ssoToken
    || value.operationToken
    || value.portalToken
    || value.operToken
    || value.cookie
    || value.cookies,
  );
}

function normalizeTokenPayload(payload) {
  if (!payload || typeof payload !== "object") return null;
  const psd = payload.providerSpecificData && typeof payload.providerSpecificData === "object"
    ? payload.providerSpecificData
    : {};
  const cookie = payload.cookie || payload.cookies || "";
  const fromCookie = cookie ? parseTeleagentCredential(cookie) : null;
  const accessToken = String(payload.accessToken || payload.token || payload.ssoToken || "");
  const portalToken = String(payload.operationToken || payload.portalToken || fromCookie?.portalToken || "");
  const operToken = String(payload.operToken || psd.operToken || fromCookie?.operToken || "");
  const portalUserId = String(
    payload.userId
    || payload.portalUserId
    || psd.portalUserId
    || fromCookie?.portalUserId
    || "",
  );
  const ssoToken = String(fromCookie?.ssoToken || payload.ssoToken || (accessToken.includes(".") ? accessToken : ""));
  return {
    ssoToken,
    portalToken,
    operToken,
    portalUserId,
    deviceId: String(payload.deviceId || psd.deviceId || ""),
    installId: String(payload.installId || psd.installId || ""),
    appVersion: String(payload.appVersion || psd.appVersion || ""),
  };
}

// ─── safeStorage / DPAPI ─────────────────────────────────────────────────────

function macSafeStorageKey(password) {
  return crypto.pbkdf2Sync(String(password), "saltysalt", 1003, 16, "sha1");
}

function decryptMacSafeStorage(buffer, password) {
  const text = buffer.toString("utf8");
  const body = text.startsWith("v10") ? Buffer.from(text.slice(3), "base64") : buffer;
  if (!body.length) throw new Error("empty safeStorage payload");
  const iv = Buffer.from(" ".repeat(16), "utf8");
  const decipher = crypto.createDecipheriv("aes-128-cbc", macSafeStorageKey(password), iv);
  return Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
}

async function defaultRun(deps, file, args, options = {}) {
  const runner = deps.runCommand || execFileAsync;
  const result = await runner(file, args, { timeout: 15000, windowsHide: true, ...options });
  return String(result?.stdout ?? result ?? "");
}

async function keychainPassword(deps) {
  const services = ["TeleAgent Safe Storage", "TeleAgent", "Chromium Safe Storage"];
  for (const service of services) {
    try {
      const stdout = await defaultRun(deps, "/usr/bin/security", ["find-generic-password", "-s", service, "-w"]);
      const value = stdout.trim();
      if (value) return value;
    } catch {
      // try the next service
    }
  }
  throw new TeleagentDesktopError(
    DESKTOP_ERROR_CODES.KEYCHAIN_DENIED,
    "macOS Keychain denied access to the TeleAgent Safe Storage key — approve the prompt and retry.",
  );
}

function decryptDpapi(buffer, deps) {
  const b64 = Buffer.from(buffer).toString("base64");
  const script = [
    "Add-Type -AssemblyName System.Security;",
    `$b=[Convert]::FromBase64String('${b64}');`,
    "$p=[System.Security.Cryptography.ProtectedData]::Unprotect($b,$null,'CurrentUser');",
    "[Convert]::ToBase64String($p)",
  ].join(" ");
  return defaultRun(deps, "powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script])
    .then((stdout) => Buffer.from(String(stdout).trim(), "base64"));
}

async function windowsLocalStateKey(deps, root) {
  const localState = path.join(root, "Local State");
  const raw = await resolveFs(deps).promises.readFile(localState, "utf8");
  const json = JSON.parse(raw);
  const encryptedKey = json?.os_crypt?.encrypted_key;
  if (!encryptedKey) throw new Error("Local State has no os_crypt.encrypted_key");
  const buf = Buffer.from(encryptedKey, "base64");
  if (buf.subarray(0, 5).toString("ascii") === "DPAPI") {
    return decryptDpapi(buf.subarray(5), deps);
  }
  return buf;
}

function decryptWindowsGcm(buffer, key) {
  const text = buffer.toString("latin1");
  const body = text.startsWith("v10") || text.startsWith("v20") ? Buffer.from(text.slice(3), "base64") : buffer;
  const nonce = body.subarray(0, 12);
  const ciphertext = body.subarray(12, body.length - 16);
  const tag = body.subarray(body.length - 16);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, nonce);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

/**
 * 默认解密器 —— 真实 Keychain/DPAPI 路径，沙箱内不可验证。
 * 测试通过 deps.decryptPayload 注入替身。
 */
async function defaultDecryptPayload({ buffer, platform, root, kind, deps }) {
  if (platform === "darwin") {
    const password = await keychainPassword(deps);
    return decryptMacSafeStorage(buffer, password);
  }
  if (platform === "win32") {
    if (kind === "cookie") {
      const key = await windowsLocalStateKey(deps, root);
      return decryptWindowsGcm(buffer, key);
    }
    const plain = await decryptDpapi(buffer, deps);
    return plain.toString("utf8");
  }
  throw new TeleagentDesktopError(DESKTOP_ERROR_CODES.UNSUPPORTED, "Unsupported desktop platform");
}

async function decryptWith(deps, args) {
  const decrypt = deps.decryptPayload || defaultDecryptPayload;
  try {
    return await decrypt({ ...args, deps });
  } catch (error) {
    if (error instanceof TeleagentDesktopError) throw error;
    throw new TeleagentDesktopError(
      DESKTOP_ERROR_CODES.DECRYPT_FAILED,
      "Failed to decrypt the TeleAgent client session. Re-open the client, sign in again, then retry.",
      { cause: error },
    );
  }
}

// ─── token.json ──────────────────────────────────────────────────────────────

async function readTokenFile(location, deps) {
  const fsImpl = resolveFs(deps);
  const raw = await fsImpl.promises.readFile(location.tokenFile);
  const text = raw.toString("utf8");
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    // Encrypted blob saved as raw bytes.
    const decrypted = await decryptWith(deps, {
      buffer: raw,
      platform: location.platform,
      root: location.root,
      kind: "token",
    });
    try {
      payload = JSON.parse(decrypted);
    } catch {
      throw new TeleagentDesktopError(
        DESKTOP_ERROR_CODES.DECRYPT_FAILED,
        "TeleAgent token.json decrypted to an unrecognized payload.",
      );
    }
  }

  if (!hasAnyTokenShape(payload)) {
    const encoded = payload?.encryptedData || payload?.encrypted_data || payload?.data;
    if (!encoded) return null;
    const buffer = Buffer.from(String(encoded), "base64");
    const decrypted = await decryptWith(deps, {
      buffer,
      platform: location.platform,
      root: location.root,
      kind: "token",
    });
    try {
      payload = JSON.parse(decrypted);
    } catch {
      // Some clients store a bare token string after decryption.
      payload = { accessToken: decrypted.trim() };
    }
  }
  return normalizeTokenPayload(payload);
}

// ─── Chromium Cookies 兜底 ───────────────────────────────────────────────────

async function readCookieDb(location, deps) {
  if (!location.cookieDb) return null;
  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import("node:sqlite"));
  } catch {
    return null;
  }
  let db;
  try {
    db = new DatabaseSync(location.cookieDb, { readOnly: true });
    const rows = db.prepare(
      `SELECT name, value, encrypted_value FROM cookies
       WHERE host_key LIKE '%teleai.com.cn' AND name IN
       ('operationToken','operToken','userId','accessToken','x-token','token')`,
    ).all();
    if (!rows?.length) return null;

    const jar = {};
    for (const row of rows) {
      if (row.value) {
        jar[row.name] = row.value;
        continue;
      }
      if (!row.encrypted_value?.length) continue;
      const decrypted = await decryptWith(deps, {
        buffer: Buffer.from(row.encrypted_value),
        platform: location.platform,
        root: location.root,
        kind: "cookie",
      });
      jar[row.name] = String(decrypted).trim();
    }
    if (!Object.keys(jar).length) return null;
    const header = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join("; ");
    const parsed = parseTeleagentCredential(header);
    return {
      ssoToken: parsed.ssoToken,
      portalToken: parsed.portalToken,
      operToken: parsed.operToken,
      portalUserId: parsed.portalUserId,
      deviceId: jar.deviceId || "",
      installId: jar.installId || "",
      appVersion: jar.appVersion || "",
    };
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch {}
  }
}

export function probeTeleagentDesktop(deps = {}) {
  const platform = resolvePlatform(deps);
  if (platform !== "darwin" && platform !== "win32") {
    return {
      supported: false,
      installed: false,
      hasSession: false,
      platform,
      errorCode: DESKTOP_ERROR_CODES.UNSUPPORTED,
      message: "Automatic local reading is only available on macOS and Windows.",
    };
  }
  const location = locateTeleagentDesktop(deps);
  if (!location.root) {
    return {
      supported: true,
      installed: false,
      hasSession: false,
      platform,
      errorCode: DESKTOP_ERROR_CODES.NOT_INSTALLED,
      message: "TeleAgent desktop client was not found on this machine.",
    };
  }
  const hasSession = Boolean(location.tokenFile || location.cookieDb);
  return {
    supported: true,
    installed: true,
    hasSession,
    platform,
    profilePath: location.root,
    tokenFile: Boolean(location.tokenFile),
    cookieDb: Boolean(location.cookieDb),
    ...(hasSession ? {} : {
      errorCode: DESKTOP_ERROR_CODES.NO_SESSION,
      message: "The TeleAgent client is installed but has no local session. Open it and sign in first.",
    }),
  };
}

/**
 * 读取本机客户端凭据。失败抛 TeleagentDesktopError（带 code），绝不返回假 token。
 */
export async function readTeleagentDesktopCredential(deps = {}) {
  const platform = resolvePlatform(deps);
  if (platform !== "darwin" && platform !== "win32") {
    throw new TeleagentDesktopError(
      DESKTOP_ERROR_CODES.UNSUPPORTED,
      "Automatic local reading is only available on macOS and Windows.",
    );
  }
  const location = locateTeleagentDesktop(deps);
  if (!location.root) {
    throw new TeleagentDesktopError(
      DESKTOP_ERROR_CODES.NOT_INSTALLED,
      "TeleAgent desktop client was not found on this machine.",
    );
  }

  let fromToken = null;
  if (location.tokenFile) {
    fromToken = await readTokenFile(location, deps);
  }
  const needsCookies = !fromToken || !fromToken.ssoToken;
  const fromCookies = needsCookies ? await readCookieDb(location, deps) : null;

  const merged = {
    ssoToken: fromToken?.ssoToken || fromCookies?.ssoToken || "",
    portalToken: fromToken?.portalToken || fromCookies?.portalToken || "",
    operToken: fromToken?.operToken || fromCookies?.operToken || "",
    portalUserId: fromToken?.portalUserId || fromCookies?.portalUserId || "",
    deviceId: fromToken?.deviceId || fromCookies?.deviceId || "",
    installId: fromToken?.installId || fromCookies?.installId || "",
    appVersion: fromToken?.appVersion || fromCookies?.appVersion || "",
  };

  if (!merged.ssoToken && !merged.portalToken) {
    throw new TeleagentDesktopError(
      location.tokenFile
        ? DESKTOP_ERROR_CODES.TOKEN_INVALID
        : DESKTOP_ERROR_CODES.NO_SESSION,
      location.tokenFile
        ? "TeleAgent client session was found but contains no usable credential. Sign in again, then retry."
        : "The TeleAgent client has no local session. Open it and sign in first.",
    );
  }
  if (!merged.portalUserId) {
    throw new TeleagentDesktopError(
      DESKTOP_ERROR_CODES.TOKEN_INVALID,
      "TeleAgent client session has no account id. Sign in again, then retry.",
    );
  }
  return merged;
}

export const __test__ = {
  decryptMacSafeStorage,
  decryptWindowsGcm,
  hasAnyTokenShape,
  normalizeTokenPayload,
  macSafeStorageKey,
};
