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

/**
 * 按平台返回 TeleAgent Electron userData-dir 候选根目录。
 * v3.2.0（2026-12）实测 Windows 用 Linux XDG 风格：
 *   %USERPROFILE%\.local\share\TeleAgent
 * macOS 传统路径：
 *   ~/Library/Application Support/TeleAgent
 */
export function teleagentDesktopPaths(platform, home, env = {}) {
  if (platform === "darwin") {
    const support = path.join(home, "Library", "Application Support");
    return {
      roots: [
        path.join(home, ".local", "share", "TeleAgent"),
        path.join(support, "TeleAgent"),
        path.join(support, "TeleAgent-Space"),
      ],
    };
  }
  if (platform === "win32") {
    const roaming = env.APPDATA || path.join(home, "AppData", "Roaming");
    const local = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    return {
      roots: [
        // v3.2.0 新版（Electron --user-data-dir 实测）
        path.join(home, ".local", "share", "TeleAgent"),
        // 旧版兜底
        path.join(roaming, "TeleAgent"),
        path.join(local, "TeleAgent"),
      ],
    };
  }
  return { roots: [] };
}

/**
 * 读 current-owner.json 拿到当前登录的账号 scope 目录名（如 v1_public_2131331889199759360）。
 * 没有 current-owner.json 时扫描 users/ 下有 app-auth/token.json 的目录取 mtime 最新。
 */
function resolveScope(dataRoot, fsImpl) {
  // 优先 current-owner.json
  const ownerFile = path.join(dataRoot, "current-owner.json");
  try {
    if (fsImpl.existsSync(ownerFile)) {
      const owner = JSON.parse(fsImpl.readFileSync(ownerFile, "utf8"));
      if (typeof owner?.ownerDir === "string" && owner.ownerDir.length > 0) return owner.ownerDir;
    }
  } catch { /* 回退扫描 */ }

  // 扫描 users/
  const usersDir = path.join(dataRoot, "users");
  try {
    if (!fsImpl.existsSync(usersDir)) return null;
    const entries = fsImpl.readdirSync(usersDir, { withFileTypes: true });
    let candidates = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const tokenFile = path.join(usersDir, entry.name, "app-auth", "token.json");
      try {
        if (fsImpl.existsSync(tokenFile)) {
          const st = fsImpl.statSync(tokenFile);
          candidates.push({ name: entry.name, mtime: st.mtimeMs });
        }
      } catch { /* unreadable */ }
    }
    if (candidates.length === 0) return null;
    if (candidates.length === 1) return candidates[0].name;
    candidates.sort((a, b) => b.mtime - a.mtime);
    return candidates[0].name;
  } catch { return null; }
}

/**
 * locateTeleagentDesktop 返回完整的凭据文件路径。
 * 核心：dataRoot + scope → users/<scope>/app-auth/token.json + app-auth/device-meta.json
 */
export function locateTeleagentDesktop(deps = {}) {
  const platform = resolvePlatform(deps);
  const paths = teleagentDesktopPaths(platform, resolveHome(deps), resolveEnv(deps));
  if (!paths.roots.length) return { platform, root: null, tokenFile: null, deviceMetaFile: null, cookieDb: null };
  const fsImpl = resolveFs(deps);
  for (const root of paths.roots) {
    let exists = false;
    try { exists = fsImpl.existsSync(root); } catch { continue; }
    if (!exists) continue;

    const scope = resolveScope(root, fsImpl);
    const tokenFile = scope
      ? firstExisting(fsImpl, [path.join(root, "users", scope, "app-auth", "token.json")])
      // 兜底扫描所有 users/<dir>/app-auth/token.json
      : firstExisting(fsImpl, listUserTokenCandidates(root, fsImpl));
    // device-meta.json 全局在 root/app-auth/ 下
    const deviceMetaFile = firstExisting(fsImpl, [
      path.join(root, "app-auth", "device-meta.json"),
      path.join(root, "desktop-device-id.json"),
    ]);
    // 客户端版本：instance-marker.json 含 version 字段（3.2.0+ 有）
    const instanceMarkerFile = firstExisting(fsImpl, [
      path.join(root, "instance-marker.json"),
      path.join(root, "updater.json"),
    ]);
    // Cookies 兜底（Electron 运行时锁 SQLite 时读不到）
    // 主 Cookies 在 root/Network/Cookies；Electron 多账户分区还会在
    // Partitions/<scope>/Network/Cookies 里存独立 Cookies DB
    const cookieCandidates = [
      path.join(root, "Cookies"),
      path.join(root, "Network", "Cookies"),
    ];
    // 动态扫描 Partitions 下各 scope 的 Cookies
    try {
      const partitionsDir = path.join(root, "Partitions");
      if (fsImpl.existsSync(partitionsDir)) {
        for (const entry of fsImpl.readdirSync(partitionsDir, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          cookieCandidates.push(path.join(partitionsDir, entry.name, "Network", "Cookies"));
          cookieCandidates.push(path.join(partitionsDir, entry.name, "Cookies"));
        }
      }
    } catch { /* unreadable */ }
    const cookieDb = firstExisting(fsImpl, cookieCandidates);

    // 重要：只要 root 存在就算"已安装"，tokenFile 可以是 null（probe 里 hasSession 单独判断）
    return { platform, root, tokenFile, deviceMetaFile, instanceMarkerFile, cookieDb };
  }
  return { platform, root: null, tokenFile: null, deviceMetaFile: null, instanceMarkerFile: null, cookieDb: null };
}

function firstExisting(fsImpl, candidates) {
  for (const candidate of candidates) {
    try { if (fsImpl.existsSync(candidate)) return candidate; } catch { /* unreadable */ }
  }
  return null;
}

function resolvePlatform(deps) { return deps.platform || process.platform; }
function resolveHome(deps) { return deps.home || os.homedir(); }
function resolveFs(deps) { return deps.fs || fs; }
function resolveEnv(deps) { return deps.env || process.env; }

/** 扫描 users/ 下所有可能的 token.json 路径（兜底用）。 */
function listUserTokenCandidates(root, fsImpl) {
  const out = [];
  const usersDir = path.join(root, "users");
  try {
    if (fsImpl.existsSync(usersDir)) {
      for (const entry of fsImpl.readdirSync(usersDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        out.push(path.join(usersDir, entry.name, "app-auth", "token.json"));
        out.push(path.join(usersDir, entry.name, "token.json"));
      }
    }
  } catch { /* ignore */ }
  return out;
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
  // macOS safeStorage v10：PBKDF2-SHA1(saltysalt,1003,16) → AES-128-CBC(key, iv=16空格)
  const body = buffer.toString("utf8");
  if (!body.startsWith("v10")) throw new Error("not safeStorage v10");
  const cipher = Buffer.from(body.slice(3), "base64");
  const iv = Buffer.alloc(16, 0x20);
  const decipher = crypto.createDecipheriv("aes-128-cbc", macSafeStorageKey(password), iv);
  return Buffer.concat([decipher.update(cipher), decipher.final()]).toString("utf8");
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
    } catch { /* next */ }
  }
  throw new TeleagentDesktopError(
    DESKTOP_ERROR_CODES.KEYCHAIN_DENIED,
    "macOS Keychain denied access to the TeleAgent Safe Storage key — approve the prompt and retry.",
  );
}

/**
 * Windows DPAPI 解密（opencode 版）。
 * 完全绕开 stdin 管道在 Node.js exec 里的不可靠性：
 * 把 base64 输入直接写进 PowerShell 脚本字符串里，
 * 然后 UTF-16LE + base64 编成 -EncodedCommand 参数。
 * 没有 stdin、没有临时文件、没有多行转义——最安全的方式。
 */
async function decryptDpapi(buffer, deps) {
  const b64 = Buffer.from(buffer).toString("base64");
  // 把 base64 直接嵌进 PowerShell 脚本，EncodedCommand 一次性带齐
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -AssemblyName System.Security",
    `$wrapped = [Convert]::FromBase64String('${b64}')`,
    "$clear = [System.Security.Cryptography.ProtectedData]::Unprotect($wrapped, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
    "[Console]::Out.Write([Convert]::ToBase64String($clear))",
  ].join("\n");
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  const psPath = path.win32.join(
    process.env.SystemRoot || process.env.SYSTEMROOT || "C:\\Windows",
    "System32", "WindowsPowerShell", "v1.0", "powershell.exe",
  );
  const runner = deps.runCommand || execFileAsync;
  // 不用 try-catch，让 execFileAsync 的 reject 冒泡成 Command failed Error
  const result = await runner(psPath,
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
    { timeout: 15000, windowsHide: true },
  );
  const stdout = String(result?.stdout ?? result ?? "").trim();
  if (!stdout) throw new Error("DPAPI returned empty output");
  return Buffer.from(stdout, "base64");
}

/**
 * 从 Local State 解出 Chromium profile key。
 * 格式：base64("DPAPI" + DPAPI(32字节 AES-256 key))
 */
async function windowsProfileKey(deps, root) {
  const localState = path.join(root, "Local State");
  let json;
  try {
    json = JSON.parse(await resolveFs(deps).promises.readFile(localState, "utf8"));
  } catch {
    throw new Error("无法读取 TeleAgent 的 Local State");
  }
  const wrapped = Buffer.from(String(json?.os_crypt?.encrypted_key || ""), "base64");
  if (wrapped.length < 5 || wrapped.subarray(0, 5).toString("ascii") !== "DPAPI") {
    throw new Error("Local State 里没有有效的 DPAPI key");
  }
  const key = await decryptDpapi(wrapped.subarray(5), deps);
  if (key.length !== 32) throw new Error(`DPAPI key 长度无效：${key.length}`);
  return key;
}

/**
 * safeStorage v10 / Chromium C/E/D 版统一格式：
 *   v10(3) + nonce(12) + AES-256-GCM(ciphertext) + tag(16)
 * token 和 cookie 都走这个格式。
 */
function decryptSafeStorageV10(buffer, key) {
  if (!buffer || buffer.length < 31) throw new Error("safeStorage buffer 太短");
  if (buffer.subarray(0, 3).toString("ascii") !== "v10") throw new Error("不是 safeStorage v10 格式");
  if (buffer.length < 3 + 12 + 16) throw new Error("safeStorage buffer 不完整");
  const nonce = buffer.subarray(3, 15);
  const tag = buffer.subarray(buffer.length - 16);
  const ciphertext = buffer.subarray(15, buffer.length - 16);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, nonce);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

/**
 * 默认解密器。测试通过 deps.decryptPayload 注入替身。
 * kind: "gcm" = safeStorage v10（AES-256-GCM），"cbc" = 旧 Chromium DPAPI。
 */
async function defaultDecryptPayload({ buffer, platform, root, kind, deps }) {
  if (platform === "darwin") {
    const password = await keychainPassword(deps);
    return decryptMacSafeStorage(buffer, password);
  }
  if (platform === "win32") {
    // Windows safeStorage v10 统一走 AES-256-GCM，key 从 Local State → DPAPI 解出
    const key = await windowsProfileKey(deps, root);
    return decryptSafeStorageV10(buffer, key);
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
      "无法解密 TeleAgent 客户端凭据。请确认客户端已登录，且用同一 Windows 用户运行 10router。",
      { cause: error },
    );
  }
}

// ─── token.json ──────────────────────────────────────────────────────────────

/**
 * 解析 users/<scope>/app-auth/token.json（Electron safeStorage 加密格式）。
 *
 * 结构（v3.2.0 实测）：
 *   {
 *     "version": 1,
 *     "encrypted": true,
 *     "scheme": "safe_storage",
 *     "encryptedToken": "djEwx5cz...",   // base64(safeStorage v10 blob)
 *     "encryptedMeta": "djEwVyqr..."    // base64(safeStorage v10 blob)，可选的元数据
 *   }
 *
 * safeStorage v10 blob 格式：
 *   v10(3) + nonce(12) + AES-256-GCM(ciphertext) + tag(16)
 *   Windows key 来源：Local State → os_crypt.encrypted_key → DPAPI 解密 → 32 字节 key
 *   macOS key 来源：钥匙串 "TeleAgent Safe Storage" → PBKDF2-SHA1(saltysalt, 1003, 16) → AES-128-CBC key
 *
 * 解密后明文：`<tenant>:<JWT>`，冒号分隔。JWT payload 里有 accountId / accountName / exp。
 */
async function readTokenFile(location, deps) {
  const fsImpl = resolveFs(deps);
  const raw = await fsImpl.promises.readFile(location.tokenFile, "utf8");
  let envelope;
  try {
    envelope = JSON.parse(raw);
  } catch {
    throw new TeleagentDesktopError(
      DESKTOP_ERROR_CODES.TOKEN_INVALID,
      "TeleAgent token.json 不是合法 JSON。",
    );
  }

  // 1. 新版 v3.x：encryptedToken + safe_storage scheme
  if (envelope?.encryptedToken && envelope.scheme === "safe_storage") {
    const encryptedToken = envelope.encryptedToken;
    const buffer = Buffer.from(String(encryptedToken), "base64");
    const decrypted = await decryptWith(deps, {
      buffer,
      platform: location.platform,
      root: location.root,
      // safeStorage v10 统一走 gcm（AES-256-GCM），无论 token 还是 cookie
      kind: "gcm",
    });
    // 明文可能是 `<tenant>:<JWT>` 或纯 JWT。decryptWith 返回 Buffer，先 toString。
    const plain = (Buffer.isBuffer(decrypted) ? decrypted.toString("utf8") : String(decrypted)).trim();
    const colonIdx = plain.indexOf(":");
    const jwt = colonIdx > 0 ? plain.slice(colonIdx + 1) : plain;
    // 解析 JWT claims
    const claims = parseJwtClaims(jwt);
    return {
      // JWT 本身就是 SSO token（聊天网关用）
      ssoToken: jwt,
      // v3.x 客户端实测：SSO JWT 同时也是门户 operationToken（X-Token）
      // 不再分离 tokenType；claims.attr 是 operToken（Cookie 字段）
      portalToken: jwt,
      // operToken 从 JWT payload.attr 提取（base64url blob，长度 144）
      operToken: String(claims?.attr || ""),
      portalUserId: String(claims?.accountId || claims?.userId || claims?.sub || ""),
      // deviceId/installId 从 device-meta.json 读（在 readTeleagentDesktopCredential 里合并）
      deviceId: "",
      installId: "",
      appVersion: "",
      // 保留原始 claims 供上层用
      _claims: claims,
    };
  }

  // 2. 旧版：明文 JSON payload
  if (hasAnyTokenShape(envelope)) {
    return normalizeTokenPayload(envelope);
  }

  // 3. 兜底：encryptedData / encrypted_data / data 字段里可能是二次加密
  const encoded = envelope?.encryptedData || envelope?.encrypted_data || envelope?.data;
  if (encoded) {
    const buffer = Buffer.from(String(encoded), "base64");
    const decrypted = await decryptWith(deps, {
      buffer,
      platform: location.platform,
      root: location.root,
      kind: "gcm",
    });
    try {
      const payload = JSON.parse(Buffer.isBuffer(decrypted) ? decrypted.toString("utf8") : String(decrypted));
      if (hasAnyTokenShape(payload)) return normalizeTokenPayload(payload);
    } catch {
      // 纯 JWT 字符串
      const plain = (Buffer.isBuffer(decrypted) ? decrypted.toString("utf8") : String(decrypted)).trim();
      if (plain.includes(".")) {
        const claims = parseJwtClaims(plain);
        return {
          // 纯 JWT 场景同 v3.x：SSO JWT 同时也是门户 operationToken
          ssoToken: plain,
          portalToken: plain,
          operToken: String(claims?.attr || ""),
          portalUserId: String(claims?.accountId || claims?.userId || claims?.sub || ""),
          deviceId: "",
          installId: "",
          appVersion: "",
        };
      }
    }
  }

  throw new TeleagentDesktopError(
    DESKTOP_ERROR_CODES.TOKEN_INVALID,
    "TeleAgent token.json 无法识别的格式。",
  );
}

/**
 * 解析 JWT claims（不校验签名）。
 */
function parseJwtClaims(jwt) {
  if (!jwt || typeof jwt !== "string") return null;
  const parts = jwt.split(".");
  if (parts.length !== 3) return null;
  try {
    // base64url → base64 → JSON
    const padded = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const buffer = Buffer.from(padded, "base64");
    return JSON.parse(buffer.toString("utf8"));
  } catch {
    return null;
  }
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

/**
 * 读 app-auth/device-meta.json（v3.2.0 全局设备元数据）。
 * 格式：{ "deviceId": "080058000005", "installId": "db96e821-..." }
 */
async function readDeviceMetaFile(location, deps) {
  if (!location.deviceMetaFile) return null;
  try {
    const fsImpl = resolveFs(deps);
    const raw = await fsImpl.promises.readFile(location.deviceMetaFile, "utf8");
    const json = JSON.parse(raw);
    return {
      deviceId: String(json?.deviceId || json?.device_id || ""),
      installId: String(json?.installId || json?.install_id || ""),
    };
  } catch {
    return null;
  }
}

/**
 * 读客户端 appVersion。
 * 优先 instance-marker.json: { version: "3.2.0", pid, startedAt }
 * 兜底 updater.json: { lastVersion: "3.2.0" }
 * 返回纯版本字符串，找不到返回空串。
 */
async function readClientAppVersion(location, deps) {
  if (!location.instanceMarkerFile) return "";
  try {
    const fsImpl = resolveFs(deps);
    const raw = await fsImpl.promises.readFile(location.instanceMarkerFile, "utf8");
    const json = JSON.parse(raw);
    // instance-marker 用 version，updater 用 lastVersion
    return String(json?.version || json?.lastVersion || "");
  } catch {
    return "";
  }
}

/**
 * 探测 TeleAgent 客户端状态（不读取/解密凭据）。
 */
export function probeTeleagentDesktop(deps = {}) {
  const platform = resolvePlatform(deps);
  if (platform !== "darwin" && platform !== "win32") {
    return {
      supported: false, installed: false, hasSession: false, platform,
      errorCode: DESKTOP_ERROR_CODES.UNSUPPORTED,
      message: "Automatic local reading is only available on macOS and Windows.",
    };
  }
  const location = locateTeleagentDesktop(deps);
  if (!location.root) {
    return {
      supported: true, installed: false, hasSession: false, platform,
      errorCode: DESKTOP_ERROR_CODES.NOT_INSTALLED,
      message: "TeleAgent desktop client was not found on this machine.",
    };
  }
  // 只要有 token.json（即使是加密的）就算已登录
  const hasSession = Boolean(location.tokenFile);
  return {
    supported: true, installed: true, hasSession, platform,
    profilePath: location.root,
    tokenFile: Boolean(location.tokenFile),
    deviceMetaFile: Boolean(location.deviceMetaFile),
    cookieDb: Boolean(location.cookieDb),
    ...(hasSession ? {} : {
      errorCode: DESKTOP_ERROR_CODES.NO_SESSION,
      message: "TeleAgent client found but has no login. Sign in first.",
    }),
  };
}

/**
 * 读取本机客户端凭据。核心路径：
 *   1. 从 users/<scope>/app-auth/token.json 读 encryptedToken
 *   2. Windows: Local State → DPAPI → AES-256 key → AES-256-GCM 解
 *      macOS:   钥匙串 "TeleAgent Safe Storage" → PBKDF2 → AES-128-CBC 解
 *   3. 明文 `<tenant>:<JWT>` → split(":") → JWT → parse claims
 *   4. deviceId/installId 从 app-auth/device-meta.json 读
 *
 * 全程只读、无网络、无写入。
 */
export async function readTeleagentDesktopCredential(deps = {}) {
  const platform = resolvePlatform(deps);
  if (platform !== "darwin" && platform !== "win32") {
    throw new TeleagentDesktopError(DESKTOP_ERROR_CODES.UNSUPPORTED,
      "Automatic local reading is only available on macOS and Windows.");
  }
  const location = locateTeleagentDesktop(deps);
  if (!location.root) {
    throw new TeleagentDesktopError(DESKTOP_ERROR_CODES.NOT_INSTALLED,
      "TeleAgent desktop client was not found on this machine.");
  }
  if (!location.tokenFile) {
    throw new TeleagentDesktopError(DESKTOP_ERROR_CODES.NO_SESSION,
      "TeleAgent client is installed but has no login session. Open it and sign in first.");
  }

  // 1. 从 device-meta.json 读 deviceId/installId（如果有）
  const deviceMeta = await readDeviceMetaFile(location, deps);

  // 2. 读 token.json → 解 encryptedToken → 拿 SSO JWT + claims
  //    v3.x 的 SSO JWT 同时也是门户 operationToken，claims.attr 是 operToken
  const fromToken = await readTokenFile(location, deps);

  // 3. 读客户端真实 appVersion（签名必需，版本不匹配直接 40104）
  const clientAppVersion = await readClientAppVersion(location, deps);

  // 4. Chromium Cookies 兜底：token.json 没给的 portal 凭据，从 Cookies SQLite 里补
  //    对已在 Electron 里登录过门户的用户，这里能拿到真正的 operationToken/operToken
  //    注意：Electron 运行时可能锁 Cookies DB——readCookieDb 内部吞异常返回 null
  const fromCookie = await readCookieDb(location, deps);

  // 5. 合并：token.json 优先（它是客户端自己用的），Cookies 补空
  const merged = {
    ssoToken: fromToken.ssoToken,
    // portalToken：token.json 里的 SSO JWT 或 Cookies 里的 operationToken
    portalToken: fromToken.portalToken || fromCookie?.portalToken || "",
    // operToken：claims.attr 或 Cookies 里的 operToken
    operToken: fromToken.operToken || fromCookie?.operToken || "",
    portalUserId: fromToken.portalUserId
      || fromCookie?.portalUserId
      || extractUserIdFromSsoJwt(fromToken.ssoToken),
    // deviceId/installId：优先 device-meta.json → 旧 token.json → Cookies → 兜底派
    deviceId: fromToken.deviceId
      || deviceMeta?.deviceId
      || fromCookie?.deviceId
      || deriveDeviceIdentity(fromToken.portalUserId).deviceId,
    installId: fromToken.installId
      || deviceMeta?.installId
      || fromCookie?.installId
      || deriveDeviceIdentity(fromToken.portalUserId).installId,
    // appVersion：优先客户端 instance-marker.json → token.json 内嵌
    appVersion: clientAppVersion || fromToken.appVersion,
    _claims: fromToken._claims,
  };

  if (!merged.ssoToken) {
    throw new TeleagentDesktopError(DESKTOP_ERROR_CODES.TOKEN_INVALID,
      "TeleAgent token.json 解密后没有 SSO JWT。请重新登录客户端再试。");
  }
  if (!merged.portalUserId) {
    throw new TeleagentDesktopError(DESKTOP_ERROR_CODES.TOKEN_INVALID,
      "TeleAgent 凭据里解析不到 accountId。请重新登录客户端再试。");
  }
  return merged;
}

/**
 * 从 SSO JWT payload 里解出 userId（payload.accountId / userId / sub）。
 */
function extractUserIdFromSsoJwt(jwt) {
  if (!jwt || typeof jwt !== "string") return "";
  const parts = jwt.split(".");
  if (parts.length !== 3) return "";
  try {
    const claims = parseJwtClaims(jwt);
    return String(claims?.accountId || claims?.userId || claims?.sub || "");
  } catch { return ""; }
}

/**
 * 由 seed（推荐 accountId）确定性派生 deviceId/installId（magpie login.mjs 算法）。
 * 同一账号每次得到同一组值，deviceId 改了会被风控。
 */
export function deriveDeviceIdentity(seed) {
  const s = String(seed || "teleagent");
  const deviceId = crypto.createHash("sha256").update(`teleagent-device:${s}`).digest("hex").slice(0, 12);
  const h = crypto.createHash("sha256").update(`teleagent-install:${s}`).digest();
  h[6] = (h[6] & 0x0f) | 0x40;  // UUID v4 version
  h[8] = (h[8] & 0x3f) | 0x80;  // UUID variant
  const hex = h.toString("hex");
  const installId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
  return { deviceId, installId };
}

export const __test__ = {
  decryptSafeStorageV10,
  decryptMacSafeStorage,
  parseJwtClaims,
  deriveDeviceIdentity,
  hasAnyTokenShape,
  normalizeTokenPayload,
  macSafeStorageKey,
};
