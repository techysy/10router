// TeleAgent 纯浏览器路径：临时 Chrome + CDP 读 Cookie（TA-REQ-002 路径 A 的本机回环方案）。
//
// 为什么不能靠 document.cookie：聊天 SSO JWT 是 HttpOnly，页面脚本读不到；
// CDP 的 Network.getAllCookies 能看到包含 HttpOnly 的整罐 Cookie。
//
// 约束：
//   - 独立临时 profile，--remote-debugging-port=0，只能被本机访问
//   - 每秒读一次，命中 SSO+门户 token 立即关窗并删 profile
//   - 5 分钟超时 / 用户提前关窗 / 找不到 Chrome 分别给不同错误码
//   - 测试通过 deps 注入 spawn/fetch/CDP/persist；沙箱无图形界面，真窗口登录人工验收

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isTeleagentSsoJwt } from "open-sse/executors/teleagent.js";
import { parseTeleagentCredential } from "./teleagentCredential.js";
import { safeTeleagentConnection, upsertTeleagentConnection } from "./teleagentConnection.js";
import {
  readTeleagentGatewayKeyFromClient,
  saveTeleagentGatewayKey,
} from "./teleagentGatewayKey.js";
import { TELEAGENT_LOGIN_URL } from "open-sse/config/teleagentConfig.js";

export const CDP_ERROR_CODES = {
  CHROME_NOT_FOUND: "TELEAGENT_CHROME_NOT_FOUND",
  START_FAILED: "TELEAGENT_CDP_START_FAILED",
  TIMEOUT: "TELEAGENT_CDP_TIMEOUT",
  WINDOW_CLOSED: "TELEAGENT_CDP_WINDOW_CLOSED",
  SSO_MISSING: "TELEAGENT_CDP_SSO_MISSING",
  ALREADY_RUNNING: "TELEAGENT_CDP_ALREADY_RUNNING",
};

export class TeleagentCdpError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "TeleagentCdpError";
    this.code = code;
  }
}

const sessions = new Map();
const DEFAULT_TIMEOUT_MS = 5 * 60_000;
const PORT_TIMEOUT_MS = 20_000;
const POLL_MS = 1000;

function chromeCandidates(platform, env) {
  if (platform === "darwin") {
    return [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    ];
  }
  if (platform === "win32") {
    const programFiles = env.ProgramFiles || "C:\\Program Files";
    const programFilesX86 = env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
    const local = env.LOCALAPPDATA || "";
    return [
      path.join(programFiles, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(programFilesX86, "Google", "Chrome", "Application", "chrome.exe"),
      local ? path.join(local, "Google", "Chrome", "Application", "chrome.exe") : "",
      path.join(programFiles, "Microsoft", "Edge", "Application", "msedge.exe"),
    ].filter(Boolean);
  }
  return [];
}

function findInPath(names, env, fsImpl) {
  const dirs = String(env.PATH || "").split(path.delimiter).filter(Boolean);
  for (const name of names) {
    for (const dir of dirs) {
      const candidate = path.join(dir, name);
      try {
        if (fsImpl.existsSync(candidate)) return candidate;
      } catch {
        // keep looking
      }
    }
  }
  return "";
}

/** 找本机 Chrome/Chromium/Edge；找不到返回空串（调用方转 CHROME_NOT_FOUND）。 */
export function findTeleagentChrome(deps = {}) {
  const platform = deps.platform || process.platform;
  const env = deps.env || process.env;
  const fsImpl = deps.fs || fs;
  const explicit = String(env.TELEAGENT_CHROME_PATH || env.CHROME_PATH || "").trim();
  if (explicit) {
    try {
      if (fsImpl.existsSync(explicit)) return explicit;
    } catch {
      // fall through to defaults
    }
  }
  for (const candidate of chromeCandidates(platform, env)) {
    try {
      if (fsImpl.existsSync(candidate)) return candidate;
    } catch {
      // keep looking
    }
  }
  if (platform === "linux") {
    // 优先真实二进制，避开发行版/托管环境里的启动器包装脚本。
    for (const candidate of ["/opt/google/chrome/chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium"]) {
      try {
        if (fsImpl.existsSync(candidate)) return candidate;
      } catch {
        // keep looking
      }
    }
    return findInPath(["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge"], env, fsImpl);
  }
  return "";
}

/** 从 Chrome stderr 的 "DevTools listening on ws://..." 里取端口。 */
export function parseDevToolsPort(text) {
  const match = String(text || "").match(/DevTools listening on (wss?:\/\/[^\s]+)/);
  if (!match) return null;
  try {
    const url = new URL(match[1]);
    const port = Number(url.port);
    if (!Number.isInteger(port) || port <= 0) return null;
    return { port, wsUrl: match[1] };
  } catch {
    return null;
  }
}

export function teleagentCookiesToCredential(cookies) {
  const relevant = (cookies || []).filter((cookie) => {
    const domain = String(cookie?.domain || "");
    return /(^|\.)teleai\.com\.cn$/i.test(domain.replace(/^\./, ""));
  });
  const header = relevant.map((cookie) => `${cookie.name}=${cookie.value}`).join("; ");
  if (!header) return null;
  const parsed = parseTeleagentCredential(header);
  // 如果按 Cookie header 常规键名没拿到 SSO JWT，遍历所有条目把任何"长得像 SSO JWT"的 value 抓出来。
  // 站点改版后 SSO JWT 可能换了 key 名（比如挪到 localStorage 叫别的名字）。
  if (!parsed.ssoToken) {
    for (const cookie of relevant) {
      const value = String(cookie?.value || "");
      if (isTeleagentSsoJwt(value)) {
        parsed.ssoToken = value;
        // userId 也可能在 SSO JWT payload 里——parseTeleagentCredential 自己有兜底，这里再补一层。
        if (!parsed.portalUserId) {
          try {
            const payload = JSON.parse(Buffer.from(value.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
            parsed.portalUserId = String(payload?.userId || payload?.uid || payload?.accountId || "");
          } catch { /* not a valid JWT payload */ }
        }
        break;
      }
    }
  }
  if (!parsed.ssoToken && !parsed.portalToken) return null;
  return parsed;
}

async function defaultReadCookies(port, deps = {}) {
  const fetchImpl = deps.fetchImpl || fetch;
  const WebSocketImpl = deps.WebSocketImpl || globalThis.WebSocket;
  if (typeof WebSocketImpl !== "function") throw new Error("WebSocket is unavailable");
  const targets = await fetchImpl(`http://127.0.0.1:${port}/json/list`).then((r) => r.json());
  const target = (targets || []).find((t) => t.type === "page" && /teleai\.com\.cn/i.test(t.url || ""))
    || (targets || []).find((t) => t.type === "page" && t.webSocketDebuggerUrl);
  if (!target?.webSocketDebuggerUrl) throw new Error("no page target");

  const ws = new WebSocketImpl(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("CDP connect timeout")), 5000);
    ws.addEventListener("open", () => { clearTimeout(timer); resolve(); }, { once: true });
    ws.addEventListener("error", () => { clearTimeout(timer); reject(new Error("CDP connect failed")); }, { once: true });
  });
  try {
    let nextId = 0;
    const pending = new Map();
    ws.addEventListener("message", (event) => {
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      if (!msg.id || !pending.has(msg.id)) return;
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message || "CDP error"));
      else resolve(msg.result);
    });
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++nextId;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
    await send("Network.enable");
    // 拿到 Cookie（HttpOnly 包含在内）。
    const cookieResult = await send("Network.getAllCookies");
    const cookies = cookieResult?.cookies || [];

    // 同时查 localStorage / sessionStorage——站点改版后 SSO JWT 可能不再作为 Cookie 返回。
    // Storage.getDOMStorageItems 需要一个 storageId，先拿到 frameId，再枚举 storage。
    const storageNames = new Set(["localStorage", "sessionStorage"]);
    const storageEntries = [];
    try {
      const domains = await send("DOMStorage.enable").catch(() => null);
      const framesInfo = await send("Page.getFrameTree").catch(() => null);
      const frameId = framesInfo?.frameTree?.frame?.id || "main";
      // 两种写法：Storage.getStorageId (v128+) 或 Storage.getDOMStorageItems 直接 storageId。
      for (const name of storageNames) {
        try {
          const items = await send("Storage.getDOMStorageItems", {
            storageId: { frameId, isLocalStorage: name === "localStorage" },
          });
          for (const entry of items?.entries || []) {
            if (Array.isArray(entry) && entry.length === 2) {
              storageEntries.push({ name: String(entry[0]), value: String(entry[1]), fromStorage: name });
            }
          }
        } catch {
          // v128 之前的 CDP 协议没有 Storage，跳过。
        }
      }
    } catch {
      // Storage 域不可用，只用 Cookie。
    }
    // 把 Storage 条目合并进 cookies 数组，teleagentCookiesToCredential 统一处理。
    // 注意：给 Storage 条目打 domain 标记，让 teleagentCookiesToCredential 的域名过滤能过。
    for (const entry of storageEntries) {
      if (!/(sso|token|auth|credential|session|user)/i.test(entry.name)) continue;
      cookies.push({
        name: entry.name,
        value: entry.value,
        domain: ".teleai.com.cn",
        fromStorage: entry.fromStorage,
      });
    }
    return cookies;
  } finally {
    try { ws.close(); } catch { /* already closed */ }
  }
}

async function defaultPersist(parsed) {
  const result = await upsertTeleagentConnection({
    ssoToken: parsed.ssoToken,
    portalToken: parsed.portalToken,
    operToken: parsed.operToken,
    portalUserId: parsed.portalUserId,
    source: "browser-session",
  });
  // CDP 跑在本机：顺带从同一台机器的客户端读网关 apiKey。
  const gateway = readTeleagentGatewayKeyFromClient();
  if (gateway.key) {
    await saveTeleagentGatewayKey(result.connection.id, gateway.key).catch(() => null);
  }
  return safeTeleagentConnection(result.connection);
}

function publicSession(session) {
  if (!session) return { status: "expired" };
  return {
    status: session.status,
    errorCode: session.errorCode || "",
    message: session.error || "",
    // 调试：返回上次轮询的 Cookie 名和解析结果，方便前端显示"卡在哪一步"。
    lastCookies: session.lastCookies || [],
    lastParsed: session.lastParsed || null,
    ...(session.connection ? { connection: session.connection } : {}),
  };
}

function cleanup(session) {
  session.stopped = true;
  if (session.killTimer) clearTimeout(session.killTimer);
  try { session.child?.kill?.(); } catch { /* already gone */ }
  try { session.deps?.fs?.rmSync?.(session.profileDir, { recursive: true, force: true }); } catch { /* best effort */ }
}

function fail(session, code, message) {
  if (session.status === "captured" || session.status === "failed") return;
  session.status = "failed";
  session.errorCode = code;
  session.error = message;
  cleanup(session);
}

async function readPort(session) {
  const { child } = session;
  return new Promise((resolve, reject) => {
    let buffer = "";
    const timer = setTimeout(() => {
      reject(new TeleagentCdpError(CDP_ERROR_CODES.START_FAILED, "Chrome 已启动但未在 20 秒内开放 CDP 调试端口。"));
    }, session.portTimeoutMs);
    const onData = (chunk) => {
      buffer += String(chunk);
      const parsed = parseDevToolsPort(buffer);
      if (!parsed) return;
      clearTimeout(timer);
      resolve(parsed.port);
    };
    const onExit = () => {
      clearTimeout(timer);
      reject(new TeleagentCdpError(CDP_ERROR_CODES.WINDOW_CLOSED, "Chrome 窗口在登录完成前被关闭。"));
    };
    child.stdout?.on?.("data", onData);
    child.stderr?.on?.("data", onData);
    child.once?.("exit", onExit);
    child.once?.("error", (error) => {
      clearTimeout(timer);
      reject(new TeleagentCdpError(CDP_ERROR_CODES.CHROME_NOT_FOUND, error?.message || "无法启动 Chrome。"));
    });
  });
}

async function runSession(session) {
  try {
    const port = await readPort(session);
    if (session.stopped) return;
    session.status = "waiting";
    while (!session.stopped && Date.now() < session.deadline) {
      if (session.exited) {
        fail(session, CDP_ERROR_CODES.WINDOW_CLOSED, "Chrome 窗口在登录完成前被关闭。");
        return;
      }
      try {
        const cookies = await session.deps.readCookies(port, session.deps);
        // 只保留相关域名 Cookie / Storage 条目的名字，不回传 value，避免日志里泄漏凭据。
        session.lastCookies = (cookies || [])
          .filter((c) => /(^|\.)teleai\.com\.cn$/i.test(String(c?.domain || "").replace(/^\./, "")))
          .map((c) => {
            const label = String(c?.name || "").slice(0, 32);
            if (c?.fromStorage) return `${label} (${c.fromStorage})`;
            return label;
          })
          .filter(Boolean);
        const parsed = teleagentCookiesToCredential(cookies);
        session.lastParsed = parsed ? {
          hasSso: Boolean(parsed.ssoToken),
          hasPortal: Boolean(parsed.portalToken),
          hasUserId: Boolean(parsed.portalUserId),
          hasOper: Boolean(parsed.operToken),
        } : null;
        if (parsed?.ssoToken && parsed?.portalToken && parsed?.portalUserId) {
          const connection = await session.deps.persist(parsed);
          session.connection = connection;
          session.status = "captured";
          cleanup(session);
          return;
        }
        if (parsed && !parsed.ssoToken) {
          session.portalOnly = true;
        }
      } catch {
        // 页面/调试端点还没就绪，下一轮再试
      }
      await new Promise((resolve) => setTimeout(resolve, session.pollMs));
    }
    if (session.stopped) return;
    if (session.portalOnly) {
      fail(session, CDP_ERROR_CODES.SSO_MISSING, "只读到门户 operationToken，未读到 HttpOnly 的聊天 SSO JWT。请确认已登录 TeleAgent 聊天页。");
    } else {
      fail(session, CDP_ERROR_CODES.TIMEOUT, "等待登录 5 分钟超时，已关闭临时 Chrome 窗口。");
    }
  } catch (error) {
    fail(session, error?.code || CDP_ERROR_CODES.START_FAILED, error?.message || "临时 Chrome 启动失败。");
  }
}

/**
 * 启动一次 CDP 捕获。返回 {sessionId, status}；后续通过 getTeleagentCdpStatus 轮询。
 */
export async function startTeleagentCdpSession(deps = {}) {
  const fsImpl = deps.fs || fs;
  const platform = deps.platform || process.platform;
  const chrome = deps.chromePath || findTeleagentChrome({ ...deps, fs: fsImpl, platform });
  if (!chrome) {
    throw new TeleagentCdpError(
      CDP_ERROR_CODES.CHROME_NOT_FOUND,
      "未找到 Chrome/Chromium。请安装 Chrome，或设置 TELEAGENT_CHROME_PATH，或改用粘贴凭据。",
    );
  }
  if ([...sessions.values()].some((s) => s.status === "starting" || s.status === "waiting")) {
    throw new TeleagentCdpError(CDP_ERROR_CODES.ALREADY_RUNNING, "已有一个 TeleAgent 临时窗口在等待登录，请先完成或关闭它。");
  }

  const profileRoot = deps.profileRoot || os.tmpdir();
  const profileDir = path.join(profileRoot, `10router-teleagent-${crypto.randomUUID()}`);
  fsImpl.mkdirSync(profileDir, { recursive: true });
  const args = [
    `--user-data-dir=${profileDir}`,
    "--remote-debugging-port=0",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    TELEAGENT_LOGIN_URL,
  ];
  const spawnFn = deps.spawnFn || spawn;
  const child = spawnFn(chrome, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: false });
  const session = {
    id: crypto.randomUUID(),
    status: "starting",
    child,
    profileDir,
    deps: {
      fs: fsImpl,
      readCookies: deps.readCookies || defaultReadCookies,
      persist: deps.persist || defaultPersist,
    },
    pollMs: deps.pollMs || POLL_MS,
    portTimeoutMs: deps.portTimeoutMs || PORT_TIMEOUT_MS,
    deadline: Date.now() + (deps.timeoutMs || DEFAULT_TIMEOUT_MS),
    startedAt: Date.now(),
  };
  child.once?.("exit", () => { session.exited = true; });
  sessions.set(session.id, session);
  runSession(session);
  return { sessionId: session.id, status: session.status };
}

export function getTeleagentCdpStatus(sessionId) {
  const session = sessions.get(String(sessionId || ""));
  if (!session) return { status: "expired" };
  if (Date.now() - session.startedAt > DEFAULT_TIMEOUT_MS + 60_000) {
    cleanup(session);
    sessions.delete(session.id);
    return { status: "expired" };
  }
  return publicSession(session);
}

export function cancelTeleagentCdpSession(sessionId) {
  const session = sessions.get(String(sessionId || ""));
  if (!session) return false;
  cleanup(session);
  session.status = "failed";
  session.errorCode = CDP_ERROR_CODES.WINDOW_CLOSED;
  session.error = "已取消。";
  sessions.delete(session.id);
  return true;
}

export const __test__ = {
  sessions,
  reset() {
    for (const session of sessions.values()) cleanup(session);
    sessions.clear();
  },
};
