#!/usr/bin/env node
"use strict";

// fnOS 部署形态管理面板（issue #97，v1.1.0 重构版）。
// 独立于主应用进程：cmd/main 拉起（nohup），主应用 stop/restart 不影响它；
// 因此定时自动更新的调度器放在这里，主进程重启不会丢触发窗口。
//
// 核心能力：
// - 更新源：GitHub Releases（/releases/latest → 10router-server.tar.gz），
//   跟随 302 重定向、携带 User-Agent、SHA256SUMS-server.txt fail-closed 校验；
// - 代理支持：面板独立配置（直连 / 自定义代理 / 跟随环境变量）+ NO_PROXY 绕过，
//   HTTP/HTTPS CONNECT 后显式 tls.connect 握手；凭据落盘 0600，对外/日志全脱敏；
//   支持在线测试代理连通性与延迟；
// - 实时下载进度：aria2c 16 线程分段 + 60s 无字节停滞看门狗（异常回退 Node 原生），
//   每秒上报百分比、字节、速度、ETA、连接数、网络路径与取消/重试；
// - UI：iOS 27 悬浮胶囊视觉语言（对齐 10Router / CreditDaddy / mihomo-core-fnos / dsh），
//   三组 8 套主题 + 独立外观弹窗 + 移动端自适应 + 零外部依赖。
//
// 面板默认只监听 127.0.0.1:20125；设 PANEL_TOKEN 后所有 /api/* 要求 x-panel-token 头。

const http = require("http");
const https = require("https");
const tls = require("tls");
const fs = require("fs");
const crypto = require("crypto");
const path = require("path");
const os = require("os");
const { spawn, execFile, spawnSync } = require("child_process");
const { URL } = require("url");

const lib = require("./dashboard-lib.js");

// ── 配置解析 ──
const APP_NAME = process.env.TRIM_APPNAME || "10router";
const APP_DIR = process.env.APP_DIR || `/var/apps/${APP_NAME}`;
const DATA_DIR = process.env.DATA_DIR || path.join(os.homedir(), ".10router");
const SRC_DIR = process.env.SRC_DIR
  || (fs.existsSync(path.join(APP_DIR, "server")) ? path.join(APP_DIR, "server") : path.join(APP_DIR, "target", "server"));
const MAIN_CMD = process.env.MAIN_CMD || path.join(__dirname, "main");
const PANEL_PORT = Number(process.env.PANEL_PORT || 20125);
const PANEL_HOST = process.env.PANEL_HOST || "127.0.0.1";
const PANEL_TOKEN = process.env.PANEL_TOKEN || "";
const MAIN_PORT = Number(process.env.MAIN_PORT || process.env.PORT || 20127);
const GITHUB_REPO = process.env.PANEL_GITHUB_REPO || "techysy/10router";
const RELEASE_ASSET_NAME = "10router-server.tar.gz";
const RELEASE_CHECKSUM_NAME = "SHA256SUMS-server.txt";
const USER_AGENT = "10router-fnos-panel/1.1";

const STAGING_DIR = path.join(APP_DIR, ".panel-staging");
const SETTINGS_FILE = path.join(DATA_DIR, "panel", "settings.json");
const PANEL_LOG = path.join(DATA_DIR, "panel.log");

// 更新流水线常量
const STALL_WATCHDOG_MS = 60 * 1000;       // 60s 无新字节 = 半死连接
const DOWNLOAD_TIMEOUT_MS = 30 * 60 * 1000;
const HEALTH_POLL_MS = 2 * 1000;
const HEALTH_TIMEOUT_MS = 180 * 1000;
const DRAIN_POLL_MS = 5 * 1000;
const DRAIN_MAX_WAIT_MS = 120 * 1000;
const RETRY_DELAY_MS = 2 * 60 * 60 * 1000; // 失败 2h 后重试
const MAX_ATTEMPTS_PER_DAY = 3;
const MIN_FREE_KB = 1024 * 1024;           // 磁盘预检：1GB
const UPLOAD_MAX_BYTES = 800 * 1024 * 1024;
const RELEASE_CACHE_TTL_MS = 60 * 60 * 1000;
const MAX_REDIRECTS = 5;
const UPDATE_ORPHAN_MS = 50 * 60 * 1000;
const PANEL_VERSION = "1.1.2";

const CANCELLABLE_STAGES = new Set(["starting", "checking", "downloading", "verifying"]);

// ── 面板日志（结构化单行，自动脱敏代理凭据）──
function activeSecretHints() {
  const secrets = [];
  try {
    const s = loadSettings();
    if (s.proxy && s.proxy.url) secrets.push(s.proxy.url);
  } catch {}
  for (const key of lib.PROXY_ENV_KEYS) {
    if (process.env[key]) secrets.push(process.env[key]);
  }
  return secrets;
}

function redactError(errOrMsg, extraSecrets = []) {
  const raw = errOrMsg instanceof Error ? errOrMsg.message : String(errOrMsg ?? "");
  return lib.redactSecretsInText(raw, [...activeSecretHints(), ...extraSecrets]);
}

function plog(stage, message, extra) {
  const safeMsg = redactError(message);
  const safeExtra = extra !== undefined ? redactError(JSON.stringify(extra)) : undefined;
  const line = `${new Date().toISOString()} [panel] ${stage} ${safeMsg}${safeExtra !== undefined ? " " + safeExtra : ""}`;
  let wroteFile = false;
  try { fs.appendFileSync(PANEL_LOG, line + "\n"); wroteFile = true; } catch { /* 日志失败不影响主流程 */ }
  // 面板由 cmd/main 以 `>> panel.log 2>&1` 启动时 stdout 已被重定向至同一文件，
  // 仅在交互终端或文件写入失败时打印 stdout，避免日志每行重复写入两次。
  if (!wroteFile || process.stdout.isTTY) {
    console.log(line);
  }
}

function panelEventText(line) {
  const m = line.match(/^(\S+)\s+\[panel\]\s+(\S+)\s+(.*)$/);
  if (!m) return null;
  const [, at, stage, rest] = m;
  let msg = rest;
  let extra = null;
  const brace = rest.indexOf(" {");
  if (brace >= 0) {
    try { extra = JSON.parse(rest.slice(brace + 1)); msg = rest.slice(0, brace); } catch {}
  }
  const text = extra && extra.key ? extra : msg;
  return { at, stage, text };
}

// ── 设置持久化（panel/settings.json，0600 权限）──
const DEFAULT_SETTINGS = {
  autoUpdate: { enabled: false, freq: "daily", time: "04:30", weekday: 3 },
  proxy: { mode: "direct", url: "", noProxy: "" },
  scheduleState: { lastRunAtMs: 0, attemptsDateKey: "", attempts: 0, nextRetryAtMs: 0, outcome: "" },
  lastUpdate: { at: 0, trigger: "", ok: true, cancelled: false, from: "", to: "", message: "" },
};

function loadSettings() {
  try {
    const raw = JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8"));
    return {
      ...DEFAULT_SETTINGS,
      ...raw,
      autoUpdate: { ...DEFAULT_SETTINGS.autoUpdate, ...(raw.autoUpdate || {}) },
      proxy: lib.normalizeProxySettings(raw.proxy || DEFAULT_SETTINGS.proxy),
      scheduleState: { ...DEFAULT_SETTINGS.scheduleState, ...(raw.scheduleState || {}) },
      lastUpdate: { ...DEFAULT_SETTINGS.lastUpdate, ...(raw.lastUpdate || {}) },
    };
  } catch {
    return JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
  }
}

function saveSettings(settings) {
  fs.mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true });
  const tmp = SETTINGS_FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(settings, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, SETTINGS_FILE);
}

function getEffectiveProxy(settings = loadSettings(), env = process.env) {
  return lib.resolveEffectiveProxy({ panelProxy: settings.proxy, env });
}

function safeProxySummary(settings = loadSettings(), env = process.env) {
  const cfg = lib.normalizeProxySettings(settings.proxy);
  const eff = getEffectiveProxy(settings, env);
  return {
    mode: eff.mode,
    url: lib.redactProxyUrl(cfg.url),
    hasCredentials: lib.proxyHasCredentials(cfg.url),
    noProxy: cfg.noProxy,
    effectiveSource: eff.source,
    effectiveUrl: lib.redactProxyUrl(eff.url),
    effectiveEnvKey: eff.envKey || "",
    active: Boolean(eff.url),
    envDetected: Boolean(eff.envDetectedUrl),
    envDetectedKey: eff.envDetectedKey || "",
    envDetectedUrl: lib.redactProxyUrl(eff.envDetectedUrl),
  };
}

function sanitizeSettingsForClient(settings = loadSettings()) {
  return {
    ...settings,
    proxy: safeProxySummary(settings),
  };
}

// ── 代理感知 HTTP(S)（支持 http:// 与 https:// CONNECT 隧道 + NO_PROXY 绕过）──
function proxyTunnel(proxyUrl, targetHost, targetPort) {
  return new Promise((resolve, reject) => {
    const u = new URL(proxyUrl);
    if (u.protocol !== "http:" && u.protocol !== "https:") {
      reject(new Error(`unsupported proxy protocol: ${u.protocol}`));
      return;
    }
    const headers = { host: `${targetHost}:${targetPort}`, "user-agent": USER_AGENT };
    if (u.username || u.password) {
      headers["proxy-authorization"] = "Basic "
        + Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString("base64");
    }
    const mod = u.protocol === "https:" ? https : http;
    const defaultPort = u.protocol === "https:" ? 443 : 80;
    const req = mod.request({
      host: u.hostname,
      port: Number(u.port) || defaultPort,
      method: "CONNECT",
      path: `${targetHost}:${targetPort}`,
      headers,
      timeout: 15000,
    });
    req.on("connect", (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`proxy CONNECT failed: HTTP ${res.statusCode}`));
        return;
      }
      resolve(socket);
    });
    req.on("error", (e) => reject(new Error(redactError(`proxy connect error: ${e.message}`, [proxyUrl]))));
    req.on("timeout", () => { req.destroy(); reject(new Error("proxy CONNECT timeout")); });
    req.end();
  });
}

function normalizeProxyOption(proxyOpt, noProxyOpt = "") {
  if (proxyOpt && typeof proxyOpt === "object") {
    return {
      url: typeof proxyOpt.url === "string" ? proxyOpt.url : "",
      noProxy: typeof proxyOpt.noProxy === "string" ? proxyOpt.noProxy : noProxyOpt,
      source: proxyOpt.source || (proxyOpt.url ? "panel" : "direct"),
    };
  }
  const url = typeof proxyOpt === "string" ? proxyOpt : "";
  return { url, noProxy: noProxyOpt, source: url ? "panel" : "direct" };
}

function httpsRequest(urlStr, { method = "GET", headers = {}, timeoutMs = 15000, proxy = "", noProxy = "", onRequest = null } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    if (u.protocol !== "https:") { reject(new Error("only https supported")); return; }
    const reqHeaders = { "user-agent": USER_AGENT, ...headers };
    const eff = normalizeProxyOption(proxy, noProxy);
    const bypassed = eff.url ? lib.shouldBypassProxy(u.hostname, u.port || "443", eff.noProxy) : false;
    const useProxy = Boolean(eff.url && !bypassed);

    const doRequest = (socket) => {
      const tlsOpts = socket
        ? { socket, servername: u.hostname, host: u.hostname, port: Number(u.port) || 443 }
        : { host: u.hostname, port: Number(u.port) || 443, servername: u.hostname };
      const req = https.request({ ...tlsOpts, method, path: u.pathname + u.search, headers: reqHeaders, timeout: timeoutMs }, (res) => {
        res._usedProxy = useProxy;
        res._proxyBypassed = bypassed;
        res._proxySource = useProxy ? eff.source : "direct";
        resolve(res);
      });
      if (typeof onRequest === "function") onRequest(req);
      req.on("error", (e) => reject(new Error(redactError(e.message, [eff.url]))));
      req.on("timeout", () => { req.destroy(); reject(new Error(`request timeout: ${u.hostname}`)); });
      req.end();
    };

    if (useProxy) {
      proxyTunnel(eff.url, u.hostname, Number(u.port) || 443)
        .then((socket) => {
          socket.setTimeout(0);
          doRequest(socket);
        })
        .catch(reject);
    } else {
      doRequest(undefined);
    }
  });
}

// 跟随 301/302/303/307/308 重定向（GitHub Release 资产必返 302 → objects.githubusercontent.com）。
async function httpsRequestFollow(urlStr, opts = {}, redirectsLeft = MAX_REDIRECTS) {
  const res = await httpsRequest(urlStr, opts);
  const code = res.statusCode || 0;
  const loc = res.headers && res.headers.location;
  if ([301, 302, 303, 307, 308].includes(code) && loc) {
    res.resume();
    if (redirectsLeft <= 0) throw new Error(`too many redirects from ${u2h(urlStr)}`);
    const nextUrl = new URL(loc, urlStr).toString();
    if (!lib.isSafeHttpsUrl(nextUrl)) throw new Error(`refusing non-https redirect to ${u2h(nextUrl)}`);
    return httpsRequestFollow(nextUrl, opts, redirectsLeft - 1);
  }
  return res;
}

async function httpsGetText(urlStr, { proxy = "", noProxy = "", timeoutMs = 15000, headers = {}, onRequest = null } = {}) {
  const res = await httpsRequestFollow(urlStr, { proxy, noProxy, timeoutMs, headers, onRequest });
  let data = "";
  for await (const chunk of res) data += chunk;
  if (res.statusCode !== 200) throw new Error(`HTTP ${res.statusCode} from ${u2h(urlStr)}`);
  return data;
}

async function httpsGetJson(urlStr, { proxy = "", noProxy = "", timeoutMs = 15000, headers = {}, onRequest = null } = {}) {
  const text = await httpsGetText(urlStr, { proxy, noProxy, timeoutMs, headers: { accept: "application/vnd.github+json", ...headers }, onRequest });
  return JSON.parse(text);
}

function u2h(u) { try { return new URL(u).host; } catch { return String(u || ""); } }

function makeCancelError() {
  return Object.assign(new Error("download cancelled by user"), {
    code: "UPDATE_CANCELLED",
    stageMessage: { key: "cancelled" },
  });
}

// ── 下载引擎：aria2c 优先，Node 原生回退，均支持取消、进度上报与 60s 停滞看门狗 ──
let aria2cPath = undefined;
function aria2cAvailable() {
  if (aria2cPath !== undefined) return Promise.resolve(aria2cPath);
  return new Promise((resolve) => {
    execFile("bash", ["-lc", "command -v aria2c || true"], (err, stdout) => {
      aria2cPath = (!err && stdout && stdout.trim()) ? stdout.trim().split("\n")[0] : null;
      resolve(aria2cPath);
    });
  });
}

function downloadViaAria2(urlStr, dest, proxyOpt, { expectedSize = null, onProgress = null, abort = null } = {}) {
  return new Promise((resolve, reject) => {
    if (abort && abort.cancelled) { reject(makeCancelError()); return; }
    const eff = normalizeProxyOption(proxyOpt);
    let targetHost = "";
    let targetPort = "443";
    try { const u = new URL(urlStr); targetHost = u.hostname; targetPort = u.port || "443"; } catch {}
    const bypassed = eff.url ? lib.shouldBypassProxy(targetHost, targetPort, eff.noProxy) : false;
    const useProxy = Boolean(eff.url && !bypassed);
    const out = { dir: path.dirname(dest), file: path.basename(dest) };
    const args = lib.buildAria2Args({
      url: urlStr,
      out,
      proxy: useProxy ? eff.url : "",
      noProxy: useProxy ? eff.noProxy : "",
      userAgent: USER_AGENT,
    });
    // 清理子进程继承的代理变量，避免「直连/绕过」模式被容器环境变量悄悄覆盖
    const childEnv = lib.stripProxyEnv(process.env);
    const child = spawn("aria2c", args, { stdio: ["ignore", "ignore", "pipe"], env: childEnv });
    if (abort) abort.proc = child;

    let errTail = "";
    let lineBuf = "";
    let settled = false;
    let stallErr = null;
    let lastDownloadedBytes = 0;
    let stallTimer = null;

    const clearTimers = () => {
      if (stallTimer) { clearTimeout(stallTimer); stallTimer = null; }
      clearTimeout(killer);
    };
    const cleanupAbort = () => {
      if (abort && abort.proc === child) abort.proc = null;
    };
    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      clearTimers();
      cleanupAbort();
      reject(err);
    };
    const finishResolve = () => {
      if (settled) return;
      settled = true;
      clearTimers();
      cleanupAbort();
      resolve();
    };
    const armWatchdog = () => {
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        stallErr = new Error(`aria2c stall watchdog: no bytes for ${STALL_WATCHDOG_MS / 1000}s`);
        try { child.kill("SIGKILL"); } catch {}
      }, STALL_WATCHDOG_MS);
    };

    const handleLine = (rawLine) => {
      const parsed = lib.parseAria2ProgressLine(rawLine);
      if (!parsed) return;
      if (parsed.downloadedBytes > lastDownloadedBytes) {
        lastDownloadedBytes = parsed.downloadedBytes;
        armWatchdog();
      }
      if (typeof onProgress === "function") {
        const totalBytes = parsed.totalBytes || (expectedSize > 0 ? expectedSize : null);
        const percent = totalBytes
          ? Math.max(0, Math.min(100, Math.round((parsed.downloadedBytes / totalBytes) * 100)))
          : parsed.percent;
        onProgress({
          source: "aria2c",
          downloadedBytes: parsed.downloadedBytes,
          totalBytes,
          percent,
          speedBytesPerSec: parsed.speedBytesPerSec,
          etaSeconds: parsed.etaSeconds,
          connections: parsed.connections,
          usingProxy: useProxy,
          proxyBypassed: bypassed,
          proxySource: useProxy ? eff.source : "direct",
          fallbackReason: "",
          updatedAt: Date.now(),
        });
      }
    };

    armWatchdog();
    child.stderr.on("data", (c) => {
      const chunk = String(c);
      errTail = (errTail + chunk).slice(-2000);
      lineBuf += chunk;
      const parts = lineBuf.split(/\r\n|\n|\r/);
      lineBuf = parts.pop() || "";
      for (const line of parts) handleLine(line);
    });
    const killer = setTimeout(() => {
      stallErr = new Error(`aria2c timeout after ${DOWNLOAD_TIMEOUT_MS / 60000}min`);
      try { child.kill("SIGKILL"); } catch {}
    }, DOWNLOAD_TIMEOUT_MS);
    child.on("error", (e) => finishReject(new Error(redactError(e.message, [eff.url]))));
    child.on("exit", (code) => {
      if (lineBuf) handleLine(lineBuf);
      if (abort && abort.cancelled) {
        finishReject(makeCancelError());
        return;
      }
      if (stallErr) {
        finishReject(stallErr);
        return;
      }
      if (code === 0 && fs.existsSync(dest)) finishResolve();
      else finishReject(new Error(redactError(`aria2c exit ${code}: ${errTail.trim().slice(-300)}`, [eff.url])));
    });
  });
}

function downloadViaNode(urlStr, dest, proxyOpt, { expectedSize = null, onProgress = null, abort = null, fallbackReason = "" } = {}) {
  const eff = normalizeProxyOption(proxyOpt);
  if (abort && abort.cancelled) return Promise.reject(makeCancelError());
  return httpsRequestFollow(urlStr, {
    proxy: eff,
    timeoutMs: 30000,
    onRequest: (req) => { if (abort) abort.req = req; },
  }).then((res) => {
    if (abort) { abort.req = null; abort.res = res; }
    if (abort && abort.cancelled) {
      res.resume();
      return Promise.reject(makeCancelError());
    }
    if (res.statusCode !== 200) {
      res.resume();
      return Promise.reject(new Error(`HTTP ${res.statusCode} while downloading`));
    }
    const headerLen = Number(res.headers && res.headers["content-length"]);
    const totalBytes = Number.isFinite(headerLen) && headerLen > 0
      ? headerLen
      : (expectedSize && expectedSize > 0 ? expectedSize : null);
    const usedProxy = Boolean(res._usedProxy);
    const proxyBypassed = Boolean(res._proxyBypassed);
    const proxySource = res._proxySource || "direct";

    return new Promise((resolve, reject) => {
      const out = fs.createWriteStream(dest);
      let timer = null;
      let settled = false;
      let downloadedBytes = 0;
      let lastReportAt = 0;
      let sampleAt = Date.now();
      let sampleBytes = 0;
      let lastSpeed = null;

      const done = (fn, val) => {
        if (settled) return;
        settled = true;
        if (timer) { clearTimeout(timer); timer = null; }
        if (abort && abort.res === res) abort.res = null;
        fn(val);
      };

      const emitProgress = (force = false) => {
        if (typeof onProgress !== "function") return;
        const now = Date.now();
        if (!force && now - lastReportAt < 500) return;
        const dt = (now - sampleAt) / 1000;
        if (dt >= 0.5) {
          lastSpeed = Math.max(0, Math.round((downloadedBytes - sampleBytes) / dt));
          sampleAt = now;
          sampleBytes = downloadedBytes;
        }
        const percent = totalBytes
          ? Math.max(0, Math.min(100, Math.round((downloadedBytes / totalBytes) * 100)))
          : null;
        const etaSeconds = totalBytes && lastSpeed && lastSpeed > 0
          ? Math.max(0, Math.round((totalBytes - downloadedBytes) / lastSpeed))
          : null;
        lastReportAt = now;
        onProgress({
          source: "node",
          downloadedBytes,
          totalBytes,
          percent,
          speedBytesPerSec: lastSpeed,
          etaSeconds,
          connections: 1,
          usingProxy: usedProxy,
          proxyBypassed,
          proxySource,
          fallbackReason,
          updatedAt: now,
        });
      };

      const armWatchdog = () => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          res.destroy();
          out.destroy();
          done(reject, new Error(`stall watchdog: no bytes for ${STALL_WATCHDOG_MS / 1000}s`));
        }, STALL_WATCHDOG_MS);
      };
      armWatchdog();
      res.on("data", (chunk) => {
        if (abort && abort.cancelled) {
          res.destroy();
          out.destroy();
          done(reject, makeCancelError());
          return;
        }
        downloadedBytes += chunk.length;
        armWatchdog();
        emitProgress(false);
      });
      res.on("error", (e) => {
        out.destroy();
        done(reject, abort && abort.cancelled ? makeCancelError() : new Error(redactError(e.message, [eff.url])));
      });
      res.on("close", () => {
        if (!settled && abort && abort.cancelled) {
          out.destroy();
          done(reject, makeCancelError());
        }
      });
      out.on("error", (e) => {
        res.destroy();
        done(reject, new Error(redactError(e.message, [eff.url])));
      });
      out.on("finish", () => {
        if (abort && abort.cancelled) {
          done(reject, makeCancelError());
          return;
        }
        emitProgress(true);
        done(resolve);
      });
      res.pipe(out);
    });
  });
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

// ── 版本判定（GitHub Releases /releases/latest，排除 draft 与预发布）──
let releaseCache = { info: null, fetchedAt: 0, error: "" };

async function fetchLatestRelease(proxyOpt, force = false, abort = null) {
  const now = Date.now();
  if (!force && releaseCache.info && now - releaseCache.fetchedAt < RELEASE_CACHE_TTL_MS) {
    return releaseCache.info;
  }
  const eff = normalizeProxyOption(proxyOpt);
  try {
    const data = await httpsGetJson(lib.githubLatestReleaseUrl(GITHUB_REPO), {
      proxy: eff,
      timeoutMs: 10000,
      onRequest: (req) => { if (abort) abort.req = req; },
    });
    if (abort) abort.req = null;
    const info = lib.parseGithubReleaseInfo(data, {
      assetName: RELEASE_ASSET_NAME,
      checksumName: RELEASE_CHECKSUM_NAME,
    });
    if (!info || !info.version) throw new Error("GitHub release response without valid stable version");
    releaseCache = { info, fetchedAt: now, error: "" };
    return info;
  } catch (e) {
    if (abort) abort.req = null;
    const msg = redactError(e.message, [eff.url]);
    releaseCache = { ...releaseCache, error: msg };
    throw new Error(msg);
  }
}

function readLocalVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(SRC_DIR, "package.json"), "utf8"));
    return typeof pkg.version === "string" ? pkg.version : null;
  } catch {
    return null;
  }
}

// ── 磁盘预检 ──
function freeDiskKb(dir) {
  return new Promise((resolve) => {
    fs.mkdirSync(dir, { recursive: true });
    execFile("df", ["-k", "-P", dir], (err, stdout) => {
      if (err || !stdout) { resolve(null); return; }
      const lines = stdout.trim().split("\n");
      const last = lines[lines.length - 1].split(/\s+/);
      const avail = Number(last[3]);
      resolve(Number.isFinite(avail) ? avail : null);
    });
  });
}

// ── 主应用交互 ──
function mainPid() {
  try {
    const pid = Number(fs.readFileSync(path.join(DATA_DIR, "10router.pid"), "utf8").trim());
    if (pid) { process.kill(pid, 0); return pid; }
  } catch {}
  try {
    const { execFileSync } = require("child_process");
    const out = execFileSync("fuser", [`${MAIN_PORT}/tcp`], { encoding: "utf8", timeout: 1500 });
    const pids = out.trim().split(/\s+/).map(Number).filter(Boolean);
    if (pids.length > 0) {
      try { fs.writeFileSync(path.join(DATA_DIR, "10router.pid"), String(pids[0])); } catch {}
      return pids[0];
    }
  } catch {}
  return null;
}

function mainHealth(timeoutMs = 1500) {
  return new Promise((resolve) => {
    const req = http.get({ host: "127.0.0.1", port: MAIN_PORT, path: "/api/health", timeout: timeoutMs }, (res) => {
      res.resume();
      resolve(res.statusCode === 200 || res.statusCode === 204);
    });
    req.on("error", () => resolve(false));
    req.on("timeout", () => { req.destroy(); resolve(false); });
  });
}

function mainVersion(timeoutMs = 3000) {
  return new Promise((resolve) => {
    const req = http.get({ host: "127.0.0.1", port: MAIN_PORT, path: "/api/version", timeout: timeoutMs }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => { try { resolve(JSON.parse(data)); } catch { resolve(null); } });
    });
    req.on("error", () => resolve(null));
    req.on("timeout", () => { req.destroy(); resolve(null); });
  });
}

function mainHealthBody(timeoutMs = 2000) {
  return new Promise((resolve) => {
    const req = http.get({ host: "127.0.0.1", port: MAIN_PORT, path: "/api/health", timeout: timeoutMs }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => { try { resolve(JSON.parse(data)); } catch { resolve(null); } });
    });
    req.on("error", () => resolve(null));
    req.on("timeout", () => { req.destroy(); resolve(null); });
  });
}

function mainUptimeSeconds(pid) {
  return new Promise((resolve) => {
    execFile("ps", ["-o", "etimes=", "-p", String(pid)], (err, stdout) => {
      const n = err ? NaN : Number(String(stdout).trim());
      resolve(Number.isFinite(n) ? n : null);
    });
  });
}

function runMainCmd(action) {
  return new Promise((resolve) => {
    execFile("bash", [MAIN_CMD, action], { timeout: 120000 }, (err, stdout, stderr) => {
      resolve({ ok: !err, output: `${stdout || ""}${stderr || ""}`.slice(-2000) });
    });
  });
}

let lifecycleAuthCache = { value: null, at: 0 };

async function lifecycleAuthorized() {
  if (lifecycleAuthCache.value !== null && Date.now() - lifecycleAuthCache.at < 10 * 60 * 1000) {
    return lifecycleAuthCache.value;
  }
  const ok = await new Promise((resolve) => {
    execFile("sudo", ["-n", "/usr/local/bin/appcenter-cli", "check", APP_NAME], { timeout: 20000 }, (err, stdout, stderr) => {
      if (err) plog("ops", `lifecycle probe failed: ${String(err.code || err.message).slice(0, 80)} ${(stderr || "").slice(0, 60)}`);
      resolve(!err);
    });
  });
  lifecycleAuthCache = { value: ok, at: Date.now() };
  if (!ok) plog("ops", "lifecycle NOT authorized (sudoers); restart will fall back to internal mode", { key: "plogAuthFail" });
  return ok;
}

let activeRestartDone = Promise.resolve();
let activeRestartRunning = false;

function restartMainDetached() {
  const log = fs.openSync(path.join(DATA_DIR, "panel.log"), "a");
  // 注意：fnOS appcenter-cli 在端口被占用（error code 11000）等失败场景仍可能返回 0，
  // 必须解析输出确认无 `[Error]` / `error code` / `Failed to launch`，失败时明确记录并回退 cmd/main restart。
  const script = [
    "AC=/usr/local/bin/appcenter-cli",
    'if sudo -n "$AC" check 10router >/dev/null 2>&1; then',
    '  OUT="$(sudo -n "$AC" stop 10router 2>&1; echo ---START---; sudo -n "$AC" start 10router 2>&1)"',
    '  printf "%s\\n" "$OUT"',
    '  if ! printf "%s" "$OUT" | grep -qiE "error code|failed to launch|\\[error\\]"; then',
    '    echo "appcenter lifecycle ok"',
    '  else',
    '    echo "appcenter lifecycle reported error, fallback to cmd/main restart"',
    '    bash "$1" restart',
    '  fi',
    'else',
    '  echo "appcenter not authorized, fallback to cmd/main restart"',
    '  bash "$1" restart',
    'fi',
  ].join("\n");
  const child = spawn("bash", ["-c", script, "10r-restart", MAIN_CMD], { detached: true, stdio: ["ignore", log, log] });
  activeRestartRunning = true;
  activeRestartDone = new Promise((resolve) => {
    const done = () => { activeRestartRunning = false; resolve(); };
    child.once("close", done);
    child.once("error", done);
  });
  child.unref();
  plog("ops", "main restart triggered (detached)", { key: "plogRestart" });
  lifecycleAuthCache = { value: null, at: 0 };
}

function restartPanelDetached() {
  const logFd = fs.openSync(PANEL_LOG, "a");
  const myPid = process.pid;
  const pidFile = path.join(DATA_DIR, "panel.pid");
  const script =
    'sleep 1.5; kill "' + myPid + '" 2>/dev/null; ' +
    'for i in $(seq 1 20); do kill -0 "' + myPid + '" 2>/dev/null || break; sleep 0.5; done; ' +
    'kill -9 "' + myPid + '" 2>/dev/null; ' +
    'umask 077; nohup "' + process.execPath + '" "' + __filename + '" >> "' + PANEL_LOG + '" 2>&1 & echo $! > "' + pidFile + '"';
  const child = spawn("bash", ["-c", script, "10r-panel-restart"], { detached: true, stdio: ["ignore", logFd, logFd] });
  child.unref();
  fs.closeSync(logFd);
  plog("ops", "panel restart triggered (detached)", { key: "plogPanelRestart" });
}

// ── 更新流水线状态机与取消控制 ──
let currentUpdate = null;
let updateAbort = null;

function reclaimOrphanUpdate(nowMs = Date.now()) {
  if (!currentUpdate) return false;
  if (nowMs - (currentUpdate.startedAt || 0) < UPDATE_ORPHAN_MS) return false;
  plog("crash", `orphan update reclaimed: stage=${currentUpdate.stage} started=${new Date(currentUpdate.startedAt).toISOString()}`);
  currentUpdate = null;
  updateAbort = null;
  return true;
}

function cancelCurrentUpdate() {
  if (!currentUpdate) return { ok: false, code: 409, error: "no update in progress" };
  if (!CANCELLABLE_STAGES.has(currentUpdate.stage)) {
    return { ok: false, code: 409, error: `cannot cancel during stage: ${currentUpdate.stage}` };
  }
  if (!updateAbort) return { ok: false, code: 409, error: "update is not cancellable" };
  updateAbort.cancelled = true;
  if (updateAbort.proc) {
    const proc = updateAbort.proc;
    try { proc.kill("SIGTERM"); } catch {}
    setTimeout(() => { try { proc.kill("SIGKILL"); } catch {} }, 2000).unref();
  }
  if (updateAbort.req) { try { updateAbort.req.destroy(); } catch {} }
  if (updateAbort.res) { try { updateAbort.res.destroy(); } catch {} }
  plog("update", `cancel requested at stage=${currentUpdate.stage}`);
  return { ok: true, cancelling: true, stage: currentUpdate.stage };
}

function setStage(stage, message) {
  currentUpdate = {
    ...currentUpdate,
    stage,
    msg: message || currentUpdate?.msg || null,
    cancellable: CANCELLABLE_STAGES.has(stage),
    progress: stage === "downloading" ? (currentUpdate?.progress || null) : null,
  };
  const human = message && message.args ? `${message.args.join(" ")}` : (typeof message === "string" ? message : "");
  plog("update", `${stage}: ${human}`, { trigger: currentUpdate?.trigger, from: currentUpdate?.from, to: currentUpdate?.to });
}

function setDownloadProgress(progress) {
  if (!currentUpdate || currentUpdate.stage !== "downloading") return;
  currentUpdate = { ...currentUpdate, progress };
}

function shell(cmd, args, timeoutMs = 300000) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${cmd} failed: ${String(stderr || err.message).slice(-300)}`));
      else resolve(stdout);
    });
  });
}

async function downloadReleaseAsset(releaseInfo, effectiveProxy, abort = null) {
  if (!releaseInfo || !releaseInfo.assetUrl) {
    throw new Error(`release ${releaseInfo?.tagName || "?"} missing asset ${RELEASE_ASSET_NAME}`);
  }
  if (!releaseInfo.checksumUrl) {
    throw new Error(`release ${releaseInfo.tagName} missing checksum asset ${RELEASE_CHECKSUM_NAME}`);
  }
  const eff = normalizeProxyOption(effectiveProxy);
  const targetVersion = releaseInfo.version;
  const expectedSize = releaseInfo.assetSize && releaseInfo.assetSize > 0 ? releaseInfo.assetSize : null;
  let targetHost = "";
  let targetPort = "443";
  try { const u = new URL(releaseInfo.assetUrl); targetHost = u.hostname; targetPort = u.port || "443"; } catch {}
  const bypassed = eff.url ? lib.shouldBypassProxy(targetHost, targetPort, eff.noProxy) : false;
  const usingProxy = Boolean(eff.url && !bypassed);
  fs.mkdirSync(STAGING_DIR, { recursive: true });
  const dest = path.join(STAGING_DIR, `10router-server-${targetVersion}.tar.gz`);
  const aria2 = await aria2cAvailable();
  let downloaded = false;
  let fallbackReason = "";

  if (aria2) {
    setStage("downloading", { key: "dlAria", args: [targetVersion] });
    setDownloadProgress({
      source: "aria2c",
      downloadedBytes: 0,
      totalBytes: expectedSize,
      percent: expectedSize ? 0 : null,
      speedBytesPerSec: null,
      etaSeconds: null,
      connections: null,
      usingProxy,
      proxyBypassed: bypassed,
      proxySource: usingProxy ? eff.source : "direct",
      fallbackReason: "",
      updatedAt: Date.now(),
    });
    try {
      await downloadViaAria2(releaseInfo.assetUrl, dest, eff, {
        expectedSize,
        onProgress: setDownloadProgress,
        abort,
      });
      downloaded = true;
    } catch (e) {
      fs.rmSync(dest, { force: true });
      fs.rmSync(`${dest}.aria2`, { force: true });
      if (e && e.code === "UPDATE_CANCELLED") throw e;
      fallbackReason = redactError(e.message, [eff.url]).slice(0, 180);
      plog("update", `aria2c failed, falling back to node: ${fallbackReason}`);
    }
  }
  if (!downloaded) {
    if (abort && abort.cancelled) throw makeCancelError();
    setStage("downloading", { key: "dlNode" });
    setDownloadProgress({
      source: "node",
      downloadedBytes: 0,
      totalBytes: expectedSize,
      percent: expectedSize ? 0 : null,
      speedBytesPerSec: null,
      etaSeconds: null,
      connections: 1,
      usingProxy,
      proxyBypassed: bypassed,
      proxySource: usingProxy ? eff.source : "direct",
      fallbackReason,
      updatedAt: Date.now(),
    });
    try {
      await downloadViaNode(releaseInfo.assetUrl, dest, eff, {
        expectedSize,
        onProgress: setDownloadProgress,
        abort,
        fallbackReason,
      });
    } catch (e) {
      fs.rmSync(dest, { force: true });
      throw e;
    }
  }
  if (abort && abort.cancelled) {
    fs.rmSync(dest, { force: true });
    throw makeCancelError();
  }
  // 校验 SHA256SUMS-server.txt（fail closed）
  setStage("verifying", { key: "verifying", args: [RELEASE_ASSET_NAME] });
  try {
    const sumsText = await httpsGetText(releaseInfo.checksumUrl, {
      proxy: eff,
      timeoutMs: 15000,
      onRequest: (req) => { if (abort) abort.req = req; },
    });
    if (abort) abort.req = null;
    if (abort && abort.cancelled) throw makeCancelError();
    const expected = lib.parseSha256Sums(sumsText, RELEASE_ASSET_NAME);
    if (!expected) throw new Error(`checksum entry not found for ${RELEASE_ASSET_NAME}`);
    const actual = await sha256File(dest);
    if (actual !== expected) throw new Error(`SHA256 mismatch: expected ${expected}, got ${actual}`);
    plog("update", `sha256 verified OK for ${RELEASE_ASSET_NAME} (${actual.slice(0, 12)}…)`);
  } catch (e) {
    if (abort) abort.req = null;
    fs.rmSync(dest, { force: true });
    throw e;
  }
  return dest;
}

async function extractTarball(tgzPath) {
  const buf = Buffer.alloc(2);
  const fd = fs.openSync(tgzPath, "r");
  fs.readSync(fd, buf, 0, 2, 0);
  fs.closeSync(fd);
  const kind = lib.detectArchiveMagic(buf);
  if (!kind) throw new Error("archive magic check failed (not gzip/zip)");
  const extractDir = path.join(STAGING_DIR, `extract-${Date.now()}`);
  fs.mkdirSync(extractDir, { recursive: true });
  setStage("extracting", { key: "extracting", args: [kind] });
  if (kind === "gzip") {
    await shell("tar", ["--force-local", "-xzf", tgzPath, "-C", extractDir], 600000);
  } else {
    await shell("unzip", ["-q", "-o", tgzPath, "-d", extractDir], 600000);
  }
  const payload = lib.findPayloadRoot(extractDir);
  if (!payload) {
    fs.rmSync(extractDir, { recursive: true, force: true });
    throw new Error("payload invalid: custom-server.js/package.json not found after extract");
  }
  const payloadVersion = lib.readPayloadVersion(payload);
  return { extractDir, payload, payloadVersion };
}

async function swapServerDir(payload, expectedVersion) {
  const parentDir = path.dirname(SRC_DIR);
  const newDir = path.join(parentDir, "server.new");
  fs.rmSync(newDir, { recursive: true, force: true });
  await shell("cp", ["-a", `${payload}${path.sep}`, newDir], 600000);
  const extractedVersion = lib.readPayloadVersion(newDir);
  if (expectedVersion && extractedVersion && extractedVersion !== expectedVersion) {
    fs.rmSync(newDir, { recursive: true, force: true });
    throw new Error(`payload version mismatch: ${extractedVersion} != ${expectedVersion}`);
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupDir = `${SRC_DIR}.bak-${stamp}`;
  fs.renameSync(SRC_DIR, backupDir);
  try {
    fs.renameSync(newDir, SRC_DIR);
  } catch (e) {
    fs.renameSync(backupDir, SRC_DIR);
    throw e;
  }
  try {
    const siblings = fs.readdirSync(parentDir)
      .filter((n) => n.startsWith(path.basename(SRC_DIR) + ".bak-") && n !== path.basename(backupDir));
    for (const n of siblings) fs.rmSync(path.join(parentDir, n), { recursive: true, force: true });
  } catch {}
  return backupDir;
}

async function rollback(backupDir) {
  if (!backupDir || !fs.existsSync(backupDir)) return;
  if (activeRestartRunning) {
    plog("update", "rollback: waiting for in-flight restart command to settle");
    await Promise.race([
      activeRestartDone,
      new Promise((r) => setTimeout(r, 15000)),
    ]);
  }
  plog("update", `rollback: restoring ${backupDir}`, { key: "plogRollback", args: [backupDir] });
  try { await runMainCmd("stop"); } catch {}
  try {
    fs.rmSync(SRC_DIR, { recursive: true, force: true });
    fs.renameSync(backupDir, SRC_DIR);
    await runMainCmd("start");
    plog("update", "rollback done", { key: "plogRollbackDone" });
  } catch (e) {
    plog("update", `ROLLBACK FAILED: ${e.message} — 需要手动恢复 ${backupDir}`);
  }
}

async function healthWait({ expectedVersion = null, oldVersion = null, oldPid = null } = {}) {
  const deadline = Date.now() + HEALTH_TIMEOUT_MS;
  let lastHealthy = false;
  let lastVersionInfo = null;
  let lastPid = null;
  let loggedOldStillUp = false;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, HEALTH_POLL_MS));
    lastHealthy = await mainHealth(1500);
    if (!lastHealthy) {
      lastVersionInfo = null;
      lastPid = null;
      continue;
    }
    lastVersionInfo = await mainVersion();
    lastPid = mainPid();
    const decision = lib.restartHealthDecision({
      healthy: lastHealthy,
      currentVersion: lastVersionInfo?.currentVersion ?? null,
      expectedVersion,
      oldVersion,
      currentPid: lastPid,
      oldPid,
    });
    if (decision === "ready") {
      return { ok: true, healthy: true, versionInfo: lastVersionInfo, pid: lastPid };
    }
    if (!loggedOldStillUp) {
      loggedOldStillUp = true;
      plog("update", `health-check waiting for new build (currentVersion=${lastVersionInfo?.currentVersion ?? "n/a"}, pid=${lastPid ?? "n/a"}, expected=${expectedVersion ?? "any"}, oldPid=${oldPid ?? "n/a"})`);
    }
  }
  return { ok: false, healthy: lastHealthy, versionInfo: lastVersionInfo, pid: lastPid };
}

async function performUpdate({ trigger }) {
  if (currentUpdate) throw new Error("update already in progress");
  const settings = loadSettings();
  const effectiveProxy = getEffectiveProxy(settings);
  const abort = { cancelled: false, proc: null, req: null, res: null };
  updateAbort = abort;
  currentUpdate = {
    stage: "starting",
    trigger,
    from: readLocalVersion(),
    to: null,
    startedAt: Date.now(),
    cancellable: true,
    usingProxy: Boolean(effectiveProxy.url),
    proxySource: effectiveProxy.source,
    message: "",
  };
  let backupDir = null;
  let extractDir = null;
  try {
    setStage("checking", { key: "checking" });
    const release = await fetchLatestRelease(effectiveProxy, true, abort);
    if (abort.cancelled) throw makeCancelError();
    const target = release.version;
    currentUpdate.to = target;
    const local = readLocalVersion();
    if (!local) {
      throw new Error("cannot read local version (aborting update to prevent accidental downgrade)");
    }
    if (!lib.canUpdateVersion(local, target)) {
      const message = { key: "upToDateWith", args: [local] };
      setStage("done", message);
      finishUpdate(true, message);
      return { ok: true, updated: false, message };
    }

    const free = await freeDiskKb(STAGING_DIR);
    if (free !== null && free < MIN_FREE_KB) {
      throw new Error(`disk space low: ${Math.floor(free / 1024)}MB free (need >= ${MIN_FREE_KB / 1024}MB)`);
    }

    const tgz = await downloadReleaseAsset(release, effectiveProxy, abort);
    if (abort.cancelled) throw makeCancelError();

    const extracted = await extractTarball(tgz);
    extractDir = extracted.extractDir;
    const { payload, payloadVersion } = extracted;
    if (payloadVersion && payloadVersion !== target) {
      plog("update", `payload version ${payloadVersion} differs from release ${target}`);
    }

    setStage("draining", { key: "drainWait", args: ["0"] });
    const drainStartedAt = Date.now();
    for (;;) {
      const healthBody = await mainHealthBody(2000);
      const active = healthBody && Number.isFinite(Number(healthBody.activeRequests))
        ? Number(healthBody.activeRequests)
        : 0;
      const decision = lib.drainDecision({
        active,
        waitedMs: Date.now() - drainStartedAt,
        maxWaitMs: DRAIN_MAX_WAIT_MS,
        trigger,
      });
      if (decision === "proceed") {
        if (active > 0) setStage("draining", { key: "drainTimeout", args: [String(active)] });
        break;
      }
      if (decision === "defer") {
        plog("update", `drain deferred: ${active} active request(s) after ${Math.round((Date.now() - drainStartedAt) / 1000)}s`);
        const deferred = Object.assign(
          new Error(`活跃请求未排空（${active} 个），本轮自动更新延后重试`),
          { code: "DRAIN_DEFERRED", stageMessage: { key: "drainDeferred", args: [String(active)] } },
        );
        throw deferred;
      }
      setStage("draining", { key: "drainWait", args: [String(active)] });
      await new Promise((r) => setTimeout(r, DRAIN_POLL_MS));
    }

    setStage("swapping", { key: "swapping" });
    backupDir = await swapServerDir(payload, target);
    fs.rmSync(extractDir, { recursive: true, force: true });
    extractDir = null;

    setStage("restarting", { key: "restarting" });
    const oldPid = mainPid();
    restartMainDetached();

    setStage("health-check", { key: "healthCheck" });
    const waitRes = await healthWait({ expectedVersion: target, oldVersion: local, oldPid });
    if (!waitRes.ok) {
      const hcErr = lib.healthCheckFailureInfo({
        healthy: waitRes.healthy,
        currentVersion: waitRes.versionInfo?.currentVersion ?? null,
        expectedVersion: target,
        action: "update",
      });
      throw Object.assign(new Error(hcErr.textZh), { stageMessage: hcErr.stageMessage });
    }

    setStage("done", { key: "updatedTo", args: [local || "?", target] });
    finishUpdate(true, { key: "updatedTo", args: [local || "?", target] });
    return { ok: true, updated: true, from: local, to: target };
  } catch (e) {
    const isCancel = e && e.code === "UPDATE_CANCELLED";
    const safeMsg = isCancel ? { key: "cancelled" } : (e.stageMessage || redactError(e.message, [effectiveProxy.url]));
    plog("update", isCancel ? "CANCELLED by user" : `FAILED: ${redactError(e.message, [effectiveProxy.url])}`);
    if (backupDir) await rollback(backupDir);
    if (extractDir) {
      try { fs.rmSync(extractDir, { recursive: true, force: true }); } catch {}
      extractDir = null;
    }
    setStage(isCancel ? "cancelled" : "failed", safeMsg);
    finishUpdate(false, safeMsg, { cancelled: Boolean(isCancel) });
    throw e;
  }
}

function finishUpdate(ok, message, { cancelled = false } = {}) {
  const settings = loadSettings();
  settings.lastUpdate = {
    at: Date.now(),
    trigger: currentUpdate?.trigger || "",
    ok,
    cancelled: Boolean(cancelled),
    from: currentUpdate?.from || "",
    to: currentUpdate?.to || "",
    message: typeof message === "string" ? redactError(message) : message,
  };
  saveSettings(settings);
  currentUpdate = null;
  updateAbort = null;
}

// ── 定时调度（30s tick）──
let schedulerTimer = null;

async function schedulerTick() {
  reclaimOrphanUpdate();
  let settings;
  try { settings = loadSettings(); } catch { return; }
  const { enabled } = settings.autoUpdate || {};
  if (!enabled) return;
  const now = Date.now();
  const today = lib.dateKey(now);
  const state = settings.scheduleState || {};
  if (state.attemptsDateKey === today && state.attempts >= MAX_ATTEMPTS_PER_DAY) return;

  const scheduledDue = lib.shouldRunSchedule(settings.autoUpdate || {}, now, state.lastRunAtMs);
  const retryDue = Boolean(state.nextRetryAtMs) && state.nextRetryAtMs <= now
    && state.attemptsDateKey === today && state.attempts < MAX_ATTEMPTS_PER_DAY;
  if (!scheduledDue && !retryDue) return;
  if (currentUpdate) return;

  const attempts = state.attemptsDateKey === today ? state.attempts + 1 : 1;
  const updated = loadSettings();
  updated.scheduleState = {
    lastRunAtMs: now,
    lastRunDateKey: today,
    attemptsDateKey: today,
    attempts,
    nextRetryAtMs: 0,
    outcome: "",
  };
  saveSettings(updated);
  plog("schedule", `trigger (${scheduledDue ? "window" : "retry"}, attempt ${attempts}/${MAX_ATTEMPTS_PER_DAY})`, { key: "plogSchedTrigger", args: [scheduledDue ? "schedWindow" : "schedRetry", String(attempts), String(MAX_ATTEMPTS_PER_DAY)] });

  try {
    await performUpdate({ trigger: "schedule" });
    plog("schedule", "auto update ok", { key: "plogSchedOk" });
    markScheduleOutcome(today, "ok");
  } catch (e) {
    if (e && e.code === "UPDATE_CANCELLED") {
      markScheduleOutcome(today, "cancelled");
      return;
    }
    const s = loadSettings();
    if ((s.scheduleState.attemptsDateKey || "") === today && attempts < MAX_ATTEMPTS_PER_DAY) {
      s.scheduleState.nextRetryAtMs = Date.now() + RETRY_DELAY_MS;
      saveSettings(s);
      plog("schedule", `retry scheduled at ${new Date(s.scheduleState.nextRetryAtMs).toISOString()}`, { key: "plogSchedRetryAt", args: [new Date(s.scheduleState.nextRetryAtMs).toLocaleString()] });
    }
    markScheduleOutcome(today, "failed");
  }
}

function markScheduleOutcome(today, outcome) {
  try {
    const s = loadSettings();
    if ((s.scheduleState.attemptsDateKey || "") === today) {
      s.scheduleState.outcome = outcome;
      saveSettings(s);
    }
  } catch {}
}

function startScheduler() {
  if (schedulerTimer) return;
  try {
    const s = loadSettings();
    const st = s.scheduleState || {};
    const today = lib.dateKey(Date.now());
    if ((st.lastRunDateKey || st.attemptsDateKey) === today
      && !st.outcome
      && (st.attemptsDateKey || "") === today
      && st.attempts > 0 && st.attempts < MAX_ATTEMPTS_PER_DAY
      && !st.nextRetryAtMs
      && s.autoUpdate?.enabled) {
      s.scheduleState.nextRetryAtMs = Date.now() + 5 * 60 * 1000;
      saveSettings(s);
      plog("schedule", `panel restarted mid-window: recovery retry in 5min (attempt ${st.attempts}/${MAX_ATTEMPTS_PER_DAY})`, { key: "plogSchedRecover", args: [String(st.attempts), String(MAX_ATTEMPTS_PER_DAY)] });
    }
  } catch {}
  schedulerTimer = setInterval(() => { schedulerTick().catch((e) => plog("schedule", `tick error: ${e.message}`)); }, 30 * 1000);
  schedulerTimer.unref();
}

// ── HTTP 服务 ──
function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(body);
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const len = Number(req.headers["content-length"] || 0);
    if (len > limit) { reject(new Error(`body too large: ${len}`)); req.resume(); return; }
    const chunks = [];
    let total = 0;
    req.on("data", (c) => {
      total += c.length;
      if (total > limit) { reject(new Error("body too large")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function streamUploadToFile(req, dest) {
  return new Promise((resolve, reject) => {
    const len = Number(req.headers["content-length"] || 0);
    if (!len || len > UPLOAD_MAX_BYTES) {
      req.resume();
      reject(new Error(`invalid content-length: ${len}`));
      return;
    }
    let kind = null;
    let size = 0;
    let settled = false;
    const out = fs.createWriteStream(dest);
    const fail = (e) => {
      if (settled) return;
      settled = true;
      out.destroy();
      fs.rmSync(dest, { force: true });
      req.resume();
      reject(e);
    };
    req.on("data", (chunk) => {
      if (settled) return;
      if (!kind) {
        kind = lib.detectArchiveMagic(chunk);
        if (!kind) { fail(new Error("magic check failed: not gzip/zip")); return; }
      }
      size += chunk.length;
      if (size > UPLOAD_MAX_BYTES) { fail(new Error("body too large")); return; }
      if (!out.write(chunk)) req.pause();
    });
    out.on("drain", () => { if (!settled) req.resume(); });
    req.on("error", (e) => fail(e));
    out.on("error", (e) => fail(e));
    req.on("end", () => {
      if (settled) return;
      out.end(() => {
        if (settled) return;
        settled = true;
        if (!kind) { fs.rmSync(dest, { force: true }); reject(new Error("empty upload")); return; }
        resolve({ kind, size });
      });
    });
  });
}

// 合并前端提交的 proxy 字段：保留脱敏占位符 *** 对应的既有凭据
function mergeProxyInput(incoming, existingRaw) {
  const existing = lib.normalizeProxySettings(existingRaw);
  const rawUrl = typeof incoming.url === "string" ? incoming.url.trim() : existing.url;
  const noProxy = typeof incoming.noProxy === "string" ? lib.normalizeNoProxy(incoming.noProxy) : existing.noProxy;
  let url = rawUrl;
  if (rawUrl && existing.url && rawUrl === lib.redactProxyUrl(existing.url)) {
    url = existing.url;
  }
  const checked = lib.validateProxyUrl(url);
  if (!checked.ok) return { ok: false, error: checked.error };
  let mode = incoming.mode;
  if (mode !== "auto" && mode !== "custom" && mode !== "direct") {
    mode = checked.value ? "custom" : "direct";
  }
  // 自定义模式但留空地址 → 自动视作直连，符合「留空直连」心智
  if (mode === "custom" && !checked.value) mode = "direct";
  return { ok: true, value: { mode, url: checked.value, noProxy } };
}

async function buildStatus() {
  const settings = loadSettings();
  const effProxy = getEffectiveProxy(settings);
  const pid = mainPid();
  const [healthy, versionInfo, releaseInfo, hasAria2] = await Promise.all([
    mainHealth(),
    pid ? mainVersion() : Promise.resolve(null),
    releaseCache.info
      ? Promise.resolve(releaseCache.info)
      : fetchLatestRelease(effProxy).catch(() => null),
    aria2cAvailable(),
  ]);
  const local = readLocalVersion();
  const latest = releaseInfo?.version || null;
  const uptime = pid ? await mainUptimeSeconds(pid) : null;
  const runningVersion = versionInfo?.currentVersion || local;
  const staleBuild = Boolean(versionInfo && versionInfo.diskVersion && versionInfo.currentVersion
    && versionInfo.diskVersion !== versionInfo.currentVersion);
  const updateAvailable = lib.canUpdateVersion(local, latest);
  const lastRecord = settings.lastUpdate && typeof settings.lastUpdate === "object"
    ? {
        ...settings.lastUpdate,
        message: lib.normalizeUpdateMessage(settings.lastUpdate.message),
      }
    : settings.lastUpdate;
  const staleFailure = lib.isStaleUpdateFailure({
    last: lastRecord,
    localVersion: local,
    runningVersion,
    latestVersion: latest,
    updateAvailable,
    healthy,
    staleBuild,
  });
  const versionRelation = !local || !latest || !lib.parseSemver(local) || !lib.parseSemver(latest)
    ? "unknown"
    : (lib.compareSemver(local, latest) < 0 ? "behind" : (lib.compareSemver(local, latest) > 0 ? "ahead" : "equal"));
  return {
    panel: { version: PANEL_VERSION, port: PANEL_PORT, host: PANEL_HOST, aria2c: Boolean(hasAria2) },
    main: {
      running: Boolean(pid || healthy),
      pid: pid || (healthy ? "active" : null),
      healthy,
      uptimeSeconds: uptime,
      version: runningVersion,
      diskVersion: versionInfo?.diskVersion || null,
      staleBuild,
    },
    update: {
      source: "github-release",
      localVersion: local,
      latestVersion: latest,
      versionRelation,
      releaseUrl: releaseInfo?.releaseUrl || null,
      releaseSize: releaseInfo?.assetSize || null,
      latestError: latest ? "" : (releaseCache.error || ""),
      updateAvailable,
      inFlight: currentUpdate,
      last: lastRecord,
      staleFailure,
    },
    autoUpdate: {
      ...settings.autoUpdate,
      state: settings.scheduleState,
      nextRunMs: lib.nextScheduleRunMs(settings.autoUpdate || {}, Date.now()),
    },
    proxy: safeProxySummary(settings),
    lifecycle: { authorized: await lifecycleAuthorized() },
    paths: { srcDir: SRC_DIR, dataDir: DATA_DIR, staging: STAGING_DIR },
  };
}

const server = http.createServer((req, res) => {
  let urlObj;
  try {
    urlObj = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  } catch {
    try { res.writeHead(400, { "content-type": "application/json" }); res.end('{"error":"bad request"}'); } catch {}
    return;
  }
  const routeKey = `${req.method} ${urlObj.pathname}`;
  if (PANEL_TOKEN && urlObj.pathname.startsWith("/api/")) {
    if (req.headers["x-panel-token"] !== PANEL_TOKEN) {
      sendJson(res, 401, { error: "unauthorized" });
      return;
    }
  }
  handleRequest(req, res, urlObj, routeKey).catch((e) => {
    plog("crash", `handler rejected: ${e.message}`);
    try { if (!res.headersSent) sendJson(res, 500, { error: redactError(e.message) }); else res.end(); } catch {}
  });
});

async function handleRequest(req, res, urlObj, routeKey) {
  try {
    if (req.method === "GET" && urlObj.pathname === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(renderUi());
      return;
    }
    if (req.method === "GET" && urlObj.pathname === "/logo.png") {
      const cands = [
        path.join(APP_DIR, "ICON_256.PNG"),
        path.join(__dirname, "..", "ICON_256.PNG"),
        path.join(__dirname, "..", "app", "ui", "images", "icon_256.png"),
      ];
      for (const c of cands) {
        try {
          const buf = fs.readFileSync(c);
          res.writeHead(200, { "content-type": "image/png", "cache-control": "public, max-age=3600" });
          res.end(buf);
          return;
        } catch {}
      }
      res.writeHead(404);
      res.end("not found");
      return;
    }
    if (req.method === "GET" && urlObj.pathname === "/api/status") {
      sendJson(res, 200, await buildStatus());
      return;
    }
    if (req.method === "GET" && urlObj.pathname === "/api/plugin-version") {
      const local = readLocalVersion();
      const latest = releaseCache.info?.version || null;
      sendJson(res, 200, {
        panel: PANEL_VERSION,
        port: PANEL_PORT,
        local,
        latest,
        hasUpdate: lib.canUpdateVersion(local, latest),
      });
      return;
    }
    if (req.method === "GET" && urlObj.pathname === "/api/update/check") {
      const settings = loadSettings();
      const effProxy = getEffectiveProxy(settings);
      try {
        const release = await fetchLatestRelease(effProxy, true);
        const local = readLocalVersion();
        sendJson(res, 200, {
          source: "github-release",
          localVersion: local,
          latestVersion: release.version,
          releaseUrl: release.releaseUrl,
          releaseSize: release.assetSize || null,
          updateAvailable: lib.canUpdateVersion(local, release.version),
          proxySource: effProxy.source,
          proxyUrl: lib.redactProxyUrl(effProxy.url),
        });
      } catch (e) {
        sendJson(res, 502, {
          error: `GitHub Releases unreachable: ${redactError(e.message, [effProxy.url])}`,
          proxySource: effProxy.source,
        });
      }
      return;
    }
    if (req.method === "POST" && urlObj.pathname === "/api/update/run") {
      if (currentUpdate) { sendJson(res, 409, { error: "update already in progress", stage: currentUpdate.stage }); return; }
      performUpdate({ trigger: "manual" })
        .then((r) => plog("update", `manual update finished: ${JSON.stringify(r)}`))
        .catch(() => {});
      sendJson(res, 202, { started: true });
      return;
    }
    if (req.method === "POST" && urlObj.pathname === "/api/update/cancel") {
      const r = cancelCurrentUpdate();
      sendJson(res, r.ok ? 200 : (r.code || 409), r.ok ? r : { error: r.error });
      return;
    }
    if (req.method === "POST" && urlObj.pathname === "/api/proxy/test") {
      const raw = (await readBody(req, 16 * 1024)).toString() || "{}";
      let body = {};
      try { body = JSON.parse(raw); } catch { sendJson(res, 400, { ok: false, error: "invalid JSON" }); return; }
      const settings = loadSettings();
      let candidateProxy = settings.proxy;
      if (body && body.proxy && typeof body.proxy === "object") {
        const merged = mergeProxyInput(body.proxy, settings.proxy);
        if (!merged.ok) { sendJson(res, 400, { ok: false, error: merged.error }); return; }
        candidateProxy = merged.value;
      }
      const eff = lib.resolveEffectiveProxy({ panelProxy: candidateProxy, env: process.env });
      const started = Date.now();
      const targetUrl = lib.githubLatestReleaseUrl(GITHUB_REPO);
      const u = new URL(targetUrl);
      const bypassed = eff.url ? lib.shouldBypassProxy(u.hostname, u.port || "443", eff.noProxy) : false;
      try {
        const data = await httpsGetJson(targetUrl, { proxy: eff, timeoutMs: 10000 });
        const info = lib.parseGithubReleaseInfo(data, { assetName: RELEASE_ASSET_NAME, checksumName: RELEASE_CHECKSUM_NAME });
        sendJson(res, 200, {
          ok: true,
          latencyMs: Date.now() - started,
          version: info ? info.version : null,
          source: bypassed ? "direct" : eff.source,
          bypassed,
          effectiveUrl: bypassed ? "" : lib.redactProxyUrl(eff.url),
        });
      } catch (e) {
        sendJson(res, 200, {
          ok: false,
          latencyMs: Date.now() - started,
          source: bypassed ? "direct" : eff.source,
          bypassed,
          effectiveUrl: bypassed ? "" : lib.redactProxyUrl(eff.url),
          error: redactError(e.message, [eff.url]),
        });
      }
      return;
    }
    if (req.method === "PUT" && urlObj.pathname === "/api/update/upload") {
      fs.mkdirSync(STAGING_DIR, { recursive: true });
      const dest = path.join(STAGING_DIR, `upload-${Date.now()}.bin`);
      let result;
      try { result = await streamUploadToFile(req, dest); }
      catch (e) { sendJson(res, 400, { error: e.message }); return; }
      const stagedName = path.basename(dest).replace(/\.bin$/, `.${result.kind === "gzip" ? "tgz" : "zip"}`);
      fs.renameSync(dest, path.join(STAGING_DIR, stagedName));
      sendJson(res, 200, { file: stagedName, size: result.size, kind: result.kind });
      return;
    }
    if (req.method === "POST" && urlObj.pathname === "/api/install") {
      if (currentUpdate) { sendJson(res, 409, { error: "update already in progress" }); return; }
      const body = await readBody(req, 64 * 1024);
      const fileName = String(JSON.parse(body.toString() || "{}").file || "");
      const safe = path.basename(fileName);
      const staged = path.join(STAGING_DIR, safe);
      if (!safe.startsWith("upload-") || !fs.existsSync(staged)) {
        sendJson(res, 400, { error: "unknown staged file" });
        return;
      }
      installFromArchive(staged, "upload")
        .then((r) => plog("update", `install finished: ${JSON.stringify(r)}`))
        .catch(() => {});
      sendJson(res, 202, { started: true });
      return;
    }
    if (req.method === "POST" && urlObj.pathname === "/api/main/restart") {
      restartMainDetached();
      sendJson(res, 202, { started: true });
      return;
    }
    if (req.method === "POST" && urlObj.pathname === "/api/panel/restart") {
      sendJson(res, 202, { started: true });
      restartPanelDetached();
      return;
    }
    if (req.method === "GET" && urlObj.pathname === "/api/panel-log") {
      const raw = tailLog(PANEL_LOG, Number(urlObj.searchParams.get("lines") || 50), urlObj.searchParams.get("filter") || "");
      const events = raw.lines.map(panelEventText).filter(Boolean);
      sendJson(res, 200, { events, truncated: raw.truncated });
      return;
    }
    if (req.method === "GET" && urlObj.pathname === "/api/logs") {
      const f = urlObj.searchParams.get("file") || "stdout";
      const n = Math.min(Number(urlObj.searchParams.get("lines")) || 300, 2000);
      const grep = (urlObj.searchParams.get("grep") || "").toLowerCase().slice(0, 64);
      const date = /^\d{4}-\d{2}-\d{2}$/.test(urlObj.searchParams.get("date") || "") ? urlObj.searchParams.get("date") : "";
      let file;
      if (f === "stdout") file = path.join(DATA_DIR, "10router.log");
      else if (f === "install") file = path.join(DATA_DIR, "install.log");
      else if (f === "app") file = path.join(DATA_DIR, "logs", `app-${date || lib.dateKey(Date.now())}.log`);
      else { sendJson(res, 400, { ok: false, err: "bad file" }); return; }
      let text = tailText(file, n);
      if (grep) text = text.split("\n").filter((l) => l.toLowerCase().includes(grep)).join("\n");
      sendJson(res, 200, { ok: true, text, dates: f === "app" ? listAppLogDates() : [] });
      return;
    }
    if (req.method === "POST" && urlObj.pathname === "/api/auth/recheck") {
      lifecycleAuthCache = { value: null, at: 0 };
      const [lc, sudo] = await Promise.all([lifecycleAuthorized(), checkSudo()]);
      sendJson(res, 200, { lifecycle: { authorized: lc }, sudo });
      return;
    }
    if (req.method === "GET" && urlObj.pathname === "/api/settings") {
      sendJson(res, 200, sanitizeSettingsForClient(loadSettings()));
      return;
    }
    if (req.method === "POST" && urlObj.pathname === "/api/settings") {
      const body = JSON.parse((await readBody(req, 64 * 1024)).toString() || "{}");
      const settings = loadSettings();
      if (body.autoUpdate) {
        const t = lib.parseHHmm(body.autoUpdate.time);
        if (!t) { sendJson(res, 400, { error: "time must be HH:mm" }); return; }
        const norm = lib.normalizeSchedule(body.autoUpdate);
        settings.autoUpdate = {
          enabled: Boolean(body.autoUpdate.enabled),
          freq: norm.freq,
          time: `${String(t.h).padStart(2, "0")}:${String(t.m).padStart(2, "0")}`,
          weekday: norm.weekday === null ? 3 : norm.weekday,
        };
      }
      if (body.proxy && typeof body.proxy === "object") {
        const merged = mergeProxyInput(body.proxy, settings.proxy);
        if (!merged.ok) { sendJson(res, 400, { error: merged.error }); return; }
        settings.proxy = merged.value;
        releaseCache = { info: null, fetchedAt: 0, error: "" };
        plog("ops", `proxy updated: mode=${merged.value.mode} url=${lib.redactProxyUrl(merged.value.url) || "(none)"} noProxy=${merged.value.noProxy || "(none)"}`);
      }
      saveSettings(settings);
      sendJson(res, 200, sanitizeSettingsForClient(settings));
      return;
    }
    if (req.method === "GET" && urlObj.pathname === "/api/sudo") {
      sendJson(res, 200, await checkSudo());
      return;
    }
    sendJson(res, 404, { error: "not found" });
  } catch (e) {
    plog("http", `${routeKey} error: ${e.message}`);
    if (!res.headersSent) sendJson(res, 500, { error: redactError(e.message) });
  }
}

async function installFromArchive(archivePath, trigger) {
  if (currentUpdate) throw new Error("update already in progress");
  const local = readLocalVersion();
  currentUpdate = { stage: "starting", trigger, from: local, to: null, startedAt: Date.now(), cancellable: false, message: "" };
  let backupDir = null;
  try {
    const { extractDir, payload, payloadVersion } = await extractTarball(archivePath);
    if (!payloadVersion) throw new Error("payload has no version");
    currentUpdate.to = payloadVersion;
    setStage("swapping", { key: "swapping", args: [payloadVersion] });
    backupDir = await swapServerDir(payload, null);
    fs.rmSync(extractDir, { recursive: true, force: true });
    setStage("restarting", { key: "restarting" });
    const oldPid = mainPid();
    restartMainDetached();
    setStage("health-check", { key: "healthCheck" });
    const waitRes = await healthWait({ expectedVersion: payloadVersion, oldVersion: local, oldPid });
    if (!waitRes.ok) {
      const hcErr = lib.healthCheckFailureInfo({
        healthy: waitRes.healthy,
        currentVersion: waitRes.versionInfo?.currentVersion ?? null,
        expectedVersion: payloadVersion,
        action: "install",
      });
      throw Object.assign(new Error(hcErr.textZh), { stageMessage: hcErr.stageMessage });
    }
    setStage("done", { key: "installedTo", args: [payloadVersion] });
    finishUpdate(true, { key: "installedTo", args: [local || "?", payloadVersion] });
    return { ok: true, to: payloadVersion };
  } catch (e) {
    const safeMsg = e && e.stageMessage ? e.stageMessage : redactError(e.message);
    plog("update", `install FAILED: ${redactError(e.message)}`);
    if (backupDir) await rollback(backupDir);
    setStage("failed", safeMsg);
    finishUpdate(false, safeMsg);
    throw e;
  }
}

function tailLog(file, lines, filter) {
  let raw = "";
  let fileLargerThanWindow = false;
  try {
    const stat = fs.statSync(file);
    const windowBytes = Math.min(stat.size, 2 * 1024 * 1024);
    fileLargerThanWindow = stat.size > windowBytes;
    const fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(windowBytes);
    fs.readSync(fd, buf, 0, windowBytes, stat.size - windowBytes);
    fs.closeSync(fd);
    raw = buf.toString("utf8");
  } catch {
    return { lines: [], truncated: false };
  }
  const all = raw.split("\n").filter((l) => l.length > 0);
  let picked = all.slice(-lines);
  if (filter) picked = picked.filter((l) => l.includes(filter));
  return { lines: picked, truncated: fileLargerThanWindow };
}

function tailText(file, lines) {
  try {
    const stat = fs.statSync(file);
    const windowBytes = Math.min(stat.size, 2 * 1024 * 1024);
    const fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(windowBytes);
    fs.readSync(fd, buf, 0, windowBytes, stat.size - windowBytes);
    fs.closeSync(fd);
    return buf.toString("utf8").split("\n").filter((l) => l.length > 0).slice(-lines).join("\n");
  } catch {
    return "";
  }
}

function listAppLogDates() {
  try {
    return fs.readdirSync(path.join(DATA_DIR, "logs"))
      .map((f) => (f.match(/^app-(\d{4}-\d{2}-\d{2})\.log$/) || [])[1])
      .filter(Boolean)
      .sort()
      .reverse()
      .slice(0, 30);
  } catch {
    return [];
  }
}

function sudoMayRun(argv) {
  const r = spawnSync("sudo", ["-n", "-l", ...argv], { encoding: "utf8", timeout: 5000 });
  return !r.error && r.status === 0;
}

function checkSudo() {
  return new Promise((resolve) => {
    execFile("sudo", ["-n", "-l"], { timeout: 10000 }, (err, stdout, stderr) => {
      if (err) {
        resolve({ authorized: false, commands: [], hint: String(stderr || err.message).slice(-400) });
        return;
      }
      let commands = lib.parseSudoList(stdout);
      if (commands.length === 0) {
        const appcenterCli = "/usr/local/bin/appcenter-cli";
        const mayCli = sudoMayRun([appcenterCli, "stop", APP_NAME]);
        const mayMain = sudoMayRun([MAIN_CMD, "status"]);
        if (mayCli) commands = [`NOPASSWD: ${appcenterCli} (exit-code probe)`];
        if (mayCli || mayMain) {
          plog("ops", "sudo -l text parse found no NOPASSWD line; exit-code probe " + (mayCli ? "GRANTED" : "partial"), { key: "plogSudoProbe" });
        }
      }
      resolve({ authorized: commands.length > 0, commands, hint: commands.length ? "" : "no NOPASSWD rule found (text parse + exit-code probe)" });
    });
  });
}

// ── UI（对齐 10Router 主面板视觉语言 · 8 主题 · 零外部依赖）──
function renderUi() {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="theme-color" content="#F7F3EE" id="metaThemeColor">
<title>10Router · fnOS 管理面板</title>
<style>
  :root{
    color-scheme:light;
    --bg:#FDFAF6;--color-canvas:#F7F3EE;
    --surface:#FFFFFF;--surface-card:#FFFFFF;--surface-2:#F4F4F5;--tertiary:#EFECE6;
    --hover:rgba(10,10,10,.04);--active:rgba(10,10,10,.07);
    --surface-glass:#FFFFFF;--panel-glass:#FFFFFF;
    --inner-hi:none;
    --border-subtle:#ECEAE4;--border:#E5E7EB;--border-strong:#D1D5DB;
    --text:#0A0A0A;--text-2:#4B5563;--text-3:#6B7280;
    --btn-bg:#0A0A0A;--btn-fg:#FFFFFF;
    --accent:#E56A4A;--accent-hover:#CC5236;--accent-soft:rgba(229,106,74,.10);
    --ok:#059669;--ok-soft:rgba(16,185,129,.10);
    --warn:#D97706;--warn-soft:rgba(245,158,11,.10);
    --err:#CF222E;--err-soft:rgba(207,34,46,.09);
    /* 对齐 10Router 主应用 Button.js / Card.js 克制圆角与扁平描边 */
    --radius-panel:12px;--radius-card:10px;--radius-pill:6px;--radius-nav:10px;--radius-btn:8px;
    --shadow-card:0 1px 2px rgba(0,0,0,.04);
    --shadow-float:0 1px 3px rgba(0,0,0,.05),0 4px 12px -4px rgba(0,0,0,.06);
    --mask:rgba(15,17,22,.40);--picker-filter:none;
  }
  html[data-theme="dark"]{
    color-scheme:dark;
    --bg:#1A1A1A;--color-canvas:#1A1A1A;
    --surface:#262626;--surface-card:#262626;--surface-2:#303030;--tertiary:#3A3A3A;
    --hover:rgba(255,255,255,.06);--active:rgba(255,255,255,.10);
    --surface-glass:#262626;--panel-glass:#262626;
    --inner-hi:none;
    --border-subtle:#2A2A2A;--border:#333333;--border-strong:#4A4A4A;
    --text:#EDEDED;--text-2:#D1D5DB;--text-3:#9CA3AF;
    --btn-bg:#EDEDED;--btn-fg:#141414;
    --accent:#E56A4A;--accent-hover:#EA7855;--accent-soft:rgba(229,106,74,.16);
    --ok:#22C55E;--ok-soft:rgba(34,197,94,.14);
    --warn:#FBBF24;--warn-soft:rgba(251,191,36,.14);
    --err:#F87171;--err-soft:rgba(248,113,113,.14);
    --shadow-card:0 1px 2px rgba(0,0,0,.30);
    --shadow-float:0 2px 6px rgba(0,0,0,.32);
    --mask:rgba(0,0,0,.58);--picker-filter:invert(1) opacity(.7);
  }
  html[data-theme="glass-light"]{
    color-scheme:light;
    --bg:rgba(238,242,248,.55);--color-canvas:#EEF2F8;
    --surface:rgba(255,255,255,.68);--surface-card:rgba(255,255,255,.74);--surface-2:rgba(255,255,255,.52);--tertiary:rgba(255,255,255,.42);
    --hover:rgba(255,255,255,.65);--active:rgba(255,255,255,.82);
    --surface-glass:rgba(255,255,255,.76);--panel-glass:rgba(255,255,255,.88);
    --inner-hi:inset 0 1px 0 rgba(255,255,255,.86);
    --border-subtle:rgba(255,255,255,.62);--border:rgba(255,255,255,.82);--border-strong:rgba(60,60,67,.22);
    --text:#1C1C1E;--text-2:#3F3F46;--text-3:#6B7280;
    --btn-bg:#141416;--btn-fg:#FFFFFF;
    --accent:#E56A4A;--accent-hover:#CC5236;--accent-soft:rgba(229,106,74,.14);
    --ok:#059669;--ok-soft:rgba(16,185,129,.14);
    --warn:#B45309;--warn-soft:rgba(245,158,11,.15);
    --err:#DC2626;--err-soft:rgba(239,68,68,.12);
    --shadow-card:0 2px 6px rgba(31,38,135,.06);
    --shadow-float:0 6px 18px rgba(31,38,135,.10);
    --mask:rgba(30,41,59,.24);
  }
  html[data-theme="glass-dark"]{
    color-scheme:dark;
    --bg:rgba(20,24,34,.60);--color-canvas:#141822;
    --surface:rgba(30,33,44,.68);--surface-card:rgba(36,40,52,.72);--surface-2:rgba(44,48,62,.58);--tertiary:rgba(52,56,72,.48);
    --hover:rgba(255,255,255,.10);--active:rgba(255,255,255,.16);
    --surface-glass:rgba(32,36,48,.76);--panel-glass:rgba(25,28,38,.88);
    --inner-hi:inset 0 1px 0 rgba(255,255,255,.08);
    --border-subtle:rgba(255,255,255,.10);--border:rgba(255,255,255,.18);--border-strong:rgba(255,255,255,.30);
    --text:#F2F2F7;--text-2:rgba(235,235,245,.80);--text-3:rgba(235,235,245,.58);
    --btn-bg:rgba(255,255,255,.92);--btn-fg:#141822;
    --accent:#E56A4A;--accent-hover:#EA7855;--accent-soft:rgba(229,106,74,.20);
    --ok:#2EE59D;--ok-soft:rgba(46,229,157,.16);
    --warn:#FFB03A;--warn-soft:rgba(255,176,58,.16);
    --err:#FF6B6B;--err-soft:rgba(255,107,107,.16);
    --shadow-card:0 2px 8px rgba(0,0,0,.28);
    --shadow-float:0 6px 20px rgba(0,0,0,.38);
    --mask:rgba(0,0,0,.56);--picker-filter:invert(1) opacity(.7);
  }
  html[data-theme="brutal"]{
    color-scheme:light;
    --bg:#fff6e5;--color-canvas:#fff6e5;
    --surface:#fffdf7;--surface-card:#fffdf7;--surface-2:#ffeccd;--tertiary:#ffedcf;
    --hover:rgba(20,19,26,.06);--active:rgba(20,19,26,.10);
    --surface-glass:#fffdf7;--panel-glass:#fffdf7;--inner-hi:none;
    --border-subtle:rgba(20,19,26,.55);--border:#14131a;--border-strong:#14131a;
    --text:#14131a;--text-2:#4a4757;--text-3:#6b6774;
    --btn-bg:#14131a;--btn-fg:#fff6e5;
    --accent:#ff6b35;--accent-hover:#e8541c;--accent-soft:rgba(255,107,53,.18);
    --ok:#0fae7a;--ok-soft:rgba(15,174,122,.16);
    --warn:#c27000;--warn-soft:rgba(217,130,0,.16);
    --err:#e5484d;--err-soft:rgba(229,72,77,.16);
    --radius-panel:8px;--radius-card:8px;--radius-pill:5px;--radius-nav:8px;--radius-btn:6px;
    --shadow-card:3px 3px 0 0 #14131a;--shadow-float:4px 4px 0 0 #14131a;
    --mask:rgba(20,19,26,.48);
  }
  html[data-theme="gruvbox"]{
    color-scheme:dark;
    --bg:#282828;--color-canvas:#1e1e1e;
    --surface:#2e2c2a;--surface-card:#363331;--surface-2:#3c3836;--tertiary:#504945;
    --hover:rgba(235,219,178,.08);--active:rgba(235,219,178,.14);
    --surface-glass:#2e2c2a;--panel-glass:#2e2c2a;--inner-hi:none;
    --border-subtle:#3c3836;--border:#504945;--border-strong:#665c54;
    --text:#ebdbb2;--text-2:#d5c4a1;--text-3:#a89984;
    --btn-bg:#fe8019;--btn-fg:#1d2021;
    --accent:#fe8019;--accent-hover:#f59e0b;--accent-soft:rgba(254,128,25,.18);
    --ok:#b8bb26;--ok-soft:rgba(184,187,38,.18);
    --warn:#fabd2f;--warn-soft:rgba(250,189,47,.16);
    --err:#fb4934;--err-soft:rgba(251,73,52,.18);
    --shadow-card:0 1px 3px rgba(0,0,0,.30);--shadow-float:0 2px 8px rgba(0,0,0,.36);
    --mask:rgba(15,15,14,.56);--picker-filter:invert(1) opacity(.7);
  }
  html[data-theme="nord"]{
    color-scheme:dark;
    --bg:#2e3440;--color-canvas:#262c36;
    --surface:#333a47;--surface-card:#3b4252;--surface-2:#434c5e;--tertiary:#4c566a;
    --hover:rgba(236,239,244,.08);--active:rgba(236,239,244,.14);
    --surface-glass:#333a47;--panel-glass:#333a47;--inner-hi:none;
    --border-subtle:#434c5e;--border:#4c566a;--border-strong:#616e88;
    --text:#eceff4;--text-2:#d8dee9;--text-3:#9aa5b6;
    --btn-bg:#88c0d0;--btn-fg:#2e3440;
    --accent:#88c0d0;--accent-hover:#8fbcbb;--accent-soft:rgba(136,192,208,.18);
    --ok:#a3be8c;--ok-soft:rgba(163,190,140,.18);
    --warn:#ebcb8b;--warn-soft:rgba(235,203,139,.16);
    --err:#bf616a;--err-soft:rgba(191,97,106,.20);
    --shadow-card:0 1px 3px rgba(10,14,22,.28);--shadow-float:0 2px 8px rgba(10,14,22,.34);
    --mask:rgba(20,24,32,.56);--picker-filter:invert(1) opacity(.7);
  }
  html[data-theme="dracula"]{
    color-scheme:dark;
    --bg:#282a36;--color-canvas:#1f2029;
    --surface:#2b2d3a;--surface-card:#343746;--surface-2:#3d4059;--tertiary:#44475a;
    --hover:rgba(248,248,242,.08);--active:rgba(248,248,242,.14);
    --surface-glass:#2b2d3a;--panel-glass:#2b2d3a;--inner-hi:none;
    --border-subtle:#3d4059;--border:#44475a;--border-strong:#6272a4;
    --text:#f8f8f2;--text-2:#d6d8e0;--text-3:#9aa0b3;
    --btn-bg:#bd93f9;--btn-fg:#282a36;
    --accent:#bd93f9;--accent-hover:#ff79c6;--accent-soft:rgba(189,147,249,.18);
    --ok:#50fa7b;--ok-soft:rgba(80,250,123,.16);
    --warn:#f1fa8c;--warn-soft:rgba(241,250,140,.14);
    --err:#ff5555;--err-soft:rgba(255,85,85,.18);
    --shadow-card:0 1px 3px rgba(0,0,0,.32);--shadow-float:0 2px 8px rgba(0,0,0,.38);
    --mask:rgba(16,17,24,.58);--picker-filter:invert(1) opacity(.7);
  }
  *{box-sizing:border-box;margin:0;padding:0}
  body{
    font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif;
    font-size:13px;line-height:1.5;color:var(--text);
    background-color:var(--color-canvas);
    min-height:100vh;min-height:100dvh;
    -webkit-font-smoothing:antialiased;transition:background-color .2s;
  }
  html[data-theme="brutal"] body{background-image:radial-gradient(rgba(20,19,26,.08) 1px,transparent 1px);background-size:22px 22px}
  html[data-theme="glass-light"] body{background-image:radial-gradient(circle at 16% 18%,rgba(255,192,164,.50) 0%,transparent 46%),radial-gradient(circle at 82% 14%,rgba(164,202,248,.48) 0%,transparent 48%),radial-gradient(circle at 60% 88%,rgba(182,232,206,.42) 0%,transparent 48%);background-attachment:fixed}
  html[data-theme="glass-dark"] body{background-image:radial-gradient(circle at 18% 20%,rgba(148,78,128,.48) 0%,transparent 48%),radial-gradient(circle at 82% 14%,rgba(48,96,158,.50) 0%,transparent 50%),radial-gradient(circle at 60% 88%,rgba(38,108,82,.42) 0%,transparent 48%);background-attachment:fixed}
  html[data-theme="glass-light"] .panel,html[data-theme="glass-dark"] .panel,
  html[data-theme="glass-light"] .nav,html[data-theme="glass-dark"] .nav,
  html[data-theme="glass-light"] .modal,html[data-theme="glass-dark"] .modal{-webkit-backdrop-filter:blur(14px) saturate(1.5);backdrop-filter:blur(14px) saturate(1.5)}
  html[data-theme="brutal"] .panel,html[data-theme="brutal"] .card,html[data-theme="brutal"] .nav,html[data-theme="brutal"] .modal{border-width:2px}
  html[data-theme="brutal"] .btn.primary,html[data-theme="brutal"] .btn.accent{border:2px solid #14131a;box-shadow:2px 2px 0 0 #14131a}
  button,input,select{font-family:inherit;font-size:inherit;color:inherit}
  .num{font-variant-numeric:tabular-nums}
  .mono{font-family:ui-monospace,SFMono-Regular,Consolas,monospace}
  .mut{color:var(--text-3);font-size:12px}
  .dim{color:var(--text-2);font-size:12.5px}
  .spacer{flex:1}
  svg{width:15px;height:15px;flex-shrink:0;vertical-align:middle}
  .ic{display:inline-flex;align-items:center}
  .busy svg{animation:spin 1s linear infinite}
  svg.clickspin{animation:spin .55s cubic-bezier(.4,0,.2,1)}
  @keyframes spin{to{transform:rotate(360deg)}}
  .wrap{width:100%;max-width:920px;margin:0 auto;padding:22px 22px 40px;overflow-x:clip}
  /* 顶栏 */
  .head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:0 0 16px;min-width:0}
  .brand{display:flex;align-items:center;gap:10px;min-width:0;flex:1}
  .brand>div:last-child{min-width:0}
  .logo-box{width:34px;height:34px;border-radius:9px;overflow:hidden;flex-shrink:0;display:flex;align-items:center;justify-content:center;background:var(--accent-soft);border:1px solid var(--border-subtle)}
  .logo-box img{width:100%;height:100%;object-fit:cover;display:block}
  .title{font-size:16px;font-weight:700;letter-spacing:-.25px;line-height:1.2;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .sub{font-size:11.5px;color:var(--text-3);line-height:1.35;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .head-ops{display:flex;align-items:center;gap:6px;flex-shrink:0}
  .icon-btn{
    width:32px;height:32px;border-radius:var(--radius-btn);
    border:1px solid var(--border);background:var(--surface);color:var(--text-2);
    display:inline-flex;align-items:center;justify-content:center;cursor:pointer;
    transition:all .15s;padding:0;text-decoration:none;
  }
  .icon-btn:hover{color:var(--text);border-color:var(--border-strong);background:var(--surface-2)}
  #langBtn{font-size:11px;font-weight:700}
  /* 分段导航（对齐 10Router 简洁描边风格） */
  .nav-wrap{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:14px;flex-wrap:wrap}
  .nav{
    display:inline-flex;gap:3px;padding:3px;border-radius:var(--radius-nav);
    background:var(--surface-2);border:1px solid var(--border);
    max-width:100%;overflow-x:auto;
  }
  .nav button{
    display:inline-flex;align-items:center;gap:6px;border:1px solid transparent;background:transparent;
    color:var(--text-3);font-size:13px;font-weight:600;padding:6px 14px;
    border-radius:calc(var(--radius-nav) - 3px);cursor:pointer;white-space:nowrap;transition:all .15s;
  }
  .nav button:hover{color:var(--text)}
  .nav button.on{background:var(--surface);color:var(--text);border-color:var(--border);box-shadow:0 1px 2px rgba(0,0,0,.05)}
  html[data-theme="dark"] .nav button.on{background:var(--tertiary);border-color:var(--border-strong)}
  .tabpane{display:none}.tabpane.on{display:flex;flex-direction:column;gap:14px}
  /* 面板 & 卡片（10Router 清晰描边） */
  .panel{
    width:100%;max-width:100%;min-width:0;
    background:var(--surface);border:1px solid var(--border);
    border-radius:var(--radius-panel);box-shadow:var(--shadow-card);overflow:hidden;
  }
  .panel-head{
    display:flex;align-items:center;justify-content:space-between;gap:10px;
    padding:12px 16px;border-bottom:1px solid var(--border-subtle);flex-wrap:wrap;min-width:0;
  }
  .panel-title{display:flex;align-items:center;gap:7px;font-size:13.5px;font-weight:650;letter-spacing:-.1px;min-width:0}
  .panel-title svg{color:var(--text-3)}
  .panel-body{padding:16px;min-width:0}
  .toolbar{
    display:flex;align-items:center;justify-content:space-between;gap:12px;
    padding:13px 16px;border-bottom:1px solid var(--border-subtle);flex-wrap:wrap;min-width:0;
  }
  .summary{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
  .actions{display:flex;align-items:center;gap:7px;flex-wrap:wrap;min-width:0}
  .row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
  /* 快捷状态条 */
  .quick-strip{display:flex;align-items:center;gap:8px;padding:9px 16px;flex-wrap:wrap;background:var(--surface-2);min-width:0}
  .chip-link{
    display:inline-flex;align-items:center;gap:6px;padding:3px 9px;border-radius:var(--radius-pill);max-width:100%;
    font-size:12px;color:var(--text-2);background:var(--surface);border:1px solid var(--border);
    cursor:pointer;transition:all .15s;min-width:0;
  }
  .chip-link:hover{border-color:var(--accent);color:var(--text)}
  .chip-link strong{color:var(--text);font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  /* 克制方圆角标签（6px，不再过圆） */
  .pill{
    display:inline-flex;align-items:center;gap:5px;min-height:22px;padding:2px 8px;max-width:100%;
    border-radius:var(--radius-pill);font-size:11.5px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;
    background:var(--surface-2);color:var(--text-2);border:1px solid var(--border-subtle);
  }
  .pill .dot{width:6px;height:6px;border-radius:50%;background:currentColor;flex-shrink:0}
  .pill.ok{background:var(--ok-soft);color:var(--ok);border-color:transparent}
  .pill.warn{background:var(--warn-soft);color:var(--warn);border-color:transparent}
  .pill.bad{background:var(--err-soft);color:var(--err);border-color:transparent}
  .pill.accent{background:var(--accent-soft);color:var(--accent);border-color:transparent}
  /* 按钮（对齐 10Router Button.js: 8px 圆角） */
  .btn{
    display:inline-flex;align-items:center;justify-content:center;gap:6px;
    height:32px;padding:0 13px;border-radius:var(--radius-btn);
    border:1px solid var(--border);background:var(--surface-2);color:var(--text);
    font-size:12.5px;font-weight:600;cursor:pointer;transition:all .15s;white-space:nowrap;
  }
  .btn:hover:not(:disabled){background:var(--tertiary);border-color:var(--border-strong)}
  .btn.primary{background:var(--btn-bg);color:var(--btn-fg);border-color:var(--btn-bg)}
  .btn.primary:hover:not(:disabled){opacity:.88}
  .btn.accent{background:var(--accent);color:#fff;border-color:var(--accent)}
  .btn.accent:hover:not(:disabled){background:var(--accent-hover);border-color:var(--accent-hover)}
  .btn.danger{background:var(--err-soft);color:var(--err);border-color:rgba(207,34,46,.18)}
  .btn.danger:hover:not(:disabled){background:var(--err);color:#fff;border-color:var(--err)}
  .btn.sm{height:26px;padding:0 10px;font-size:12px;border-radius:6px}
  .btn:disabled{opacity:.48;cursor:not-allowed}
  /* 输入与选择 */
  input[type="text"],input[type="password"],input[type="url"],input[type="time"],select{
    height:34px;background:var(--bg);color:var(--text);
    border:1px solid var(--border);border-radius:var(--radius-btn);
    padding:0 11px;font-size:12.5px;outline:none;transition:border-color .15s;
  }
  input:focus,select:focus{border-color:var(--accent);box-shadow:0 0 0 2px var(--accent-soft)}
  input[type="time"]::-webkit-calendar-picker-indicator{filter:var(--picker-filter);cursor:pointer}
  .field{display:flex;flex-direction:column;gap:5px}
  .field label{font-size:12px;font-weight:600;color:var(--text-2)}
  .field-hint{font-size:11.5px;color:var(--text-3);line-height:1.5}
  .field-err{font-size:11.5px;color:var(--err);font-weight:500;display:none}
  .field-err.show{display:block}
  /* 分段控件 */
  .seg{display:inline-flex;gap:2px;padding:3px;border-radius:var(--radius-btn);background:var(--surface-2);border:1px solid var(--border-subtle)}
  .seg button{
    border:none;background:transparent;color:var(--text-3);font-size:12px;font-weight:600;
    padding:4px 11px;border-radius:6px;cursor:pointer;transition:all .15s;white-space:nowrap;
  }
  .seg button.on{background:var(--surface);color:var(--text);box-shadow:0 1px 2px rgba(0,0,0,.06)}
  html[data-theme="dark"] .seg button.on{background:var(--tertiary)}
  .seg.seg-sm button{padding:3px 8px;font-size:11.5px}
  /* 开关 */
  .switch{position:relative;display:inline-flex;align-items:center;gap:8px;cursor:pointer;user-select:none}
  .switch input{position:absolute;opacity:0;width:0;height:0}
  .switch .track{width:38px;height:20px;border-radius:999px;background:var(--border-strong);position:relative;transition:background .2s;flex-shrink:0}
  .switch .thumb{position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.22);transition:transform .2s}
  .switch input:checked+.track{background:var(--accent)}
  .switch input:checked+.track .thumb{transform:translateX(18px)}
  .switch input:focus-visible+.track{outline:2px solid var(--accent);outline-offset:2px}
  .switch.sm .track{width:30px;height:16px}
  .switch.sm .thumb{width:12px;height:12px}
  .switch.sm input:checked+.track .thumb{transform:translateX(14px)}
  /* 版本对比 */
  .ver-compare{display:flex;align-items:center;gap:9px;flex-wrap:wrap}
  .ver-num{font-size:18px;font-weight:700;letter-spacing:-.3px;font-variant-numeric:tabular-nums}
  .ver-arrow{color:var(--text-3);display:inline-flex}
  .ver-same-note{font-size:12px;color:var(--text-3);font-weight:500}
  .ver-meta{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:5px;font-size:12px;color:var(--text-3)}
  .ver-meta a{color:var(--accent);text-decoration:none;font-weight:600}
  .ver-meta a:hover{text-decoration:underline}
  /* 下载进度区 */
  .dl-prog{
    margin-top:13px;padding:12px 13px;border-radius:var(--radius-card);
    background:var(--surface-2);border:1px solid var(--border);
    display:flex;flex-direction:column;gap:9px;
  }
  .stepper{display:flex;align-items:center;gap:5px;flex-wrap:wrap}
  .step-chip{
    display:inline-flex;align-items:center;gap:4px;font-size:11px;font-weight:600;
    padding:2px 7px;border-radius:5px;color:var(--text-3);background:var(--surface);border:1px solid var(--border-subtle);
  }
  .step-chip.done{color:var(--ok);background:var(--ok-soft);border-color:transparent}
  .step-chip.active{color:var(--accent);background:var(--accent-soft);border-color:rgba(229,106,74,.25)}
  .dl-track{width:100%;height:7px;border-radius:4px;background:var(--tertiary);overflow:hidden}
  .dl-fill{height:100%;width:0%;border-radius:4px;background:var(--accent);transition:width .35s ease}
  /* 不确定阶段（检查/校验/重启/健康检查）：铺满整轨的斜纹流动动画，避免短条孤立漂在中间 */
  .dl-fill.indet{
    width:100%;border-radius:4px;
    background-color:var(--accent);
    background-image:linear-gradient(-45deg,rgba(255,255,255,.22) 25%,transparent 25%,transparent 50%,rgba(255,255,255,.22) 50%,rgba(255,255,255,.22) 75%,transparent 75%,transparent);
    background-size:20px 20px;
    animation:dlStripe 0.9s linear infinite;
  }
  @keyframes dlStripe{0%{background-position:0 0}100%{background-position:20px 0}}
  .dl-meta{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12px;color:var(--text-2);font-variant-numeric:tabular-nums}
  .dl-pct{color:var(--text);font-weight:700;font-size:12.5px}
  .dl-tag{padding:1px 7px;border-radius:5px;font-size:11px;font-weight:600;background:var(--surface);border:1px solid var(--border);color:var(--text-2)}
  .dl-tag.proxy{color:var(--ok);background:var(--ok-soft);border-color:transparent}
  .dl-tag.bypass{color:var(--warn);background:var(--warn-soft);border-color:transparent}
  .dl-fallback{font-size:11.5px;color:var(--warn);line-height:1.45}
  /* 错误/提示框 */
  .alert{
    margin:14px 0 4px;padding:10px 13px;border-radius:var(--radius-btn);
    font-size:12.5px;line-height:1.55;display:flex;align-items:center;gap:10px;justify-content:space-between;flex-wrap:wrap;
  }
  .alert.err{background:var(--err-soft);color:var(--err);border:1px solid rgba(207,34,46,.18)}
  .alert.ok{background:var(--ok-soft);color:var(--ok);border:1px solid rgba(16,185,129,.18)}
  .alert.warn{background:var(--warn-soft);color:var(--warn);border:1px solid rgba(245,158,11,.22)}
  .alert-msg{flex:1;min-width:180px;word-break:break-word}
  .update-actions{margin-top:16px;gap:8px}
  /* 折叠的历史失败记录（弱化灰字，不抢主视觉） */
  details.last-record{margin-top:10px;font-size:12px;color:var(--text-3)}
  details.last-record>summary{
    cursor:pointer;list-style:none;display:inline-flex;align-items:center;gap:5px;user-select:none;
    color:var(--text-3);line-height:1.45;
  }
  details.last-record>summary::-webkit-details-marker{display:none}
  details.last-record>summary:hover{color:var(--text-2)}
  details.last-record>summary .lr-caret{display:inline-block;transition:transform .15s;font-size:10px}
  details.last-record[open]>summary .lr-caret{transform:rotate(90deg)}
  .last-record-body{
    margin-top:6px;padding:8px 11px;border-radius:var(--radius-btn);
    background:var(--surface-2);border:1px solid var(--border-subtle);
    color:var(--text-2);font-size:12px;line-height:1.55;word-break:break-word;
  }
  .last-record-meta{margin-top:4px;font-size:11.5px;color:var(--text-3)}
  /* 折叠离线上传 */
  details.sub-drawer{margin-top:12px;border-top:1px dashed var(--border);padding-top:12px}
  details.sub-drawer>summary{
    cursor:pointer;font-size:12.5px;font-weight:600;color:var(--text-2);
    list-style:none;display:inline-flex;align-items:center;gap:6px;user-select:none;
  }
  details.sub-drawer>summary::-webkit-details-marker{display:none}
  details.sub-drawer>summary:hover{color:var(--text)}
  .file-pill{position:relative;overflow:hidden;display:inline-flex;align-items:center;gap:6px}
  .file-pill input[type=file]{position:absolute;inset:0;opacity:0;cursor:pointer}
  .file-name{font-size:12px;color:var(--text-3);max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  /* KV 列表 */
  .kv-list{display:flex;flex-direction:column}
  .kv{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:6px 0;border-bottom:1px dashed var(--border-subtle);font-size:12.5px}
  .kv:last-child{border-bottom:none}
  .kv b{font-weight:500;color:var(--text-3);flex-shrink:0}
  .kv span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:right}
  /* 授权卡片 */
  .auth-card{border-radius:var(--radius-card);padding:12px 14px;margin-top:4px;background:var(--warn-soft);border:1px solid rgba(245,158,11,.22)}
  .auth-card.ok{background:var(--ok-soft);border-color:rgba(16,185,129,.22)}
  .auth-steps{font-size:12px;color:var(--text-2);white-space:pre-wrap;margin:7px 0;line-height:1.6}
  .auth-cmd{background:var(--surface);border:1px solid var(--border);border-radius:var(--radius-btn);padding:9px 11px;font:11.5px/1.55 ui-monospace,monospace;word-break:break-all;display:flex;gap:8px;align-items:flex-start}
  .auth-cmd code{flex:1;white-space:pre-wrap;word-break:break-all}
  /* 日志 */
  .loglist{display:flex;flex-direction:column;gap:4px;max-height:360px;overflow-y:auto;background:var(--surface-2);border:1px solid var(--border-subtle);border-radius:var(--radius-card);padding:8px}
  .logitem{display:flex;gap:9px;padding:5px 9px;border-radius:6px;background:var(--surface);font-size:12px;line-height:1.5;border:1px solid var(--border-subtle)}
  .logitem .lt{color:var(--text-3);flex-shrink:0;font-variant-numeric:tabular-nums}
  .logitem .ls{flex-shrink:0;font-weight:600}
  .logitem .ls.ok{color:var(--ok)}.logitem .ls.warn{color:var(--warn)}.logitem .ls.bad{color:var(--err)}.logitem .ls.mut{color:var(--text-3)}
  .logitem .lx{word-break:break-all;color:var(--text)}
  .lograw .rl{padding:1px 6px;font-family:ui-monospace,Consolas,monospace;font-size:11px;line-height:1.55;white-space:pre-wrap;word-break:break-all}
  .lograw .rl.errl{color:var(--err)}.lograw .rl.warnl{color:var(--warn)}.lograw .rl.diml{color:var(--text-3)}
  /* Toast & Modal */
  #toasts{position:fixed;top:16px;right:16px;z-index:1000;display:flex;flex-direction:column;gap:8px;pointer-events:none}
  .toast{
    background:var(--surface);border:1px solid var(--border);border-radius:var(--radius-btn);
    padding:8px 13px;font-size:12.5px;font-weight:500;box-shadow:var(--shadow-float);
    max-width:340px;animation:tIn .18s ease;pointer-events:auto;
  }
  .toast.ok{color:var(--ok);border-left:3px solid var(--ok)}.toast.warn{color:var(--warn);border-left:3px solid var(--warn)}.toast.bad{color:var(--err);border-left:3px solid var(--err)}
  @keyframes tIn{from{opacity:0;transform:translateY(-6px)}to{opacity:1;transform:none}}
  .mask{position:fixed;inset:0;background:var(--mask);z-index:900;display:none;align-items:center;justify-content:center;padding:16px}
  .mask.on{display:flex}
  .modal{background:var(--panel-glass);border:1px solid var(--border);border-radius:var(--radius-panel);padding:18px;width:min(94vw,400px);max-height:90vh;overflow-y:auto;box-shadow:0 12px 32px rgba(0,0,0,.18)}
  .modal-head{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:12px}
  .modal-head h3{font-size:14.5px;font-weight:700}
  .modal p{margin:0 0 14px;font-size:13px;color:var(--text-2);white-space:pre-wrap;word-break:break-word;line-height:1.6}
  .modal input{width:100%;margin-bottom:14px}
  .modal .row{justify-content:flex-end;gap:8px}
  /* 外观弹窗（8 主题微型样张） */
  .ap-group{margin-top:12px}.ap-group:first-of-type{margin-top:4px}
  .ap-ghead{display:flex;align-items:center;justify-content:space-between;font-size:11.5px;font-weight:700;color:var(--text-3);margin-bottom:7px}
  .ap-grid{display:grid;grid-template-columns:1fr 1fr;gap:8px}
  .ap-card{
    border:1.5px solid var(--border);border-radius:8px;padding:7px;cursor:pointer;
    background:var(--surface-card);text-align:left;transition:all .15s;display:flex;flex-direction:column;gap:5px;
  }
  .ap-card:hover{border-color:var(--border-strong)}
  .ap-card.on{border-color:var(--accent);box-shadow:0 0 0 2px var(--accent-soft)}
  .ap-prev{height:40px;border-radius:5px;padding:6px;display:flex;flex-direction:column;gap:4px;overflow:hidden;position:relative;border:1px solid rgba(128,128,128,.16)}
  .ap-prev .pb{display:flex;align-items:center;gap:4px}
  .ap-prev .pd{width:7px;height:7px;border-radius:2px;flex-shrink:0}
  .ap-prev .pl{height:4px;border-radius:2px;flex:1;opacity:.85}
  .ap-prev .pc{flex:1;border-radius:4px;display:flex;align-items:center;padding:0 5px;gap:4px}
  .ap-prev .pp{width:16px;height:4px;border-radius:2px}
  .ap-lbl{font-size:11.5px;font-weight:600;color:var(--text);display:flex;align-items:center;justify-content:space-between}
  .ap-lbl .ap-ck{color:var(--accent);font-size:11px;display:none}
  .ap-card.on .ap-lbl .ap-ck{display:inline}
  /* 内嵌模式 (?embed=1): 对齐 dsh，在 10Router 主应用 iframe 内紧凑展示 */
  html[data-embed="1"] .head{display:none}
  /* 内嵌时画布透明并去掉 100vh 下限：高度由外层按内容量测，避免底部留整块空背景 */
  html[data-embed="1"] body{background:transparent;min-height:0}
  html[data-embed="1"] .wrap{padding:10px 12px 20px;max-width:100%}
  html[data-embed="1"] .nav-wrap{margin-bottom:10px}
  html[data-embed="1"] .panel{border-radius:12px;box-shadow:none}
  html[data-embed="1"] .loglist{max-height:320px}
  @media (max-width:640px){
    .wrap{padding:14px 12px 36px}
    .head{padding-bottom:12px;gap:8px}
    .logo-box{width:32px;height:32px;border-radius:8px}
    .title{font-size:15px}
    .sub{font-size:11px}
    .head-ops{gap:5px}
    .icon-btn{width:30px;height:30px}
    .nav button{padding:5px 11px;font-size:12.5px}
    .toolbar,.panel-head,.panel-body,.quick-strip{padding-left:12px;padding-right:12px}
    .actions{width:100%}
    .actions .btn{flex:1;min-width:0}
    .pill{white-space:normal;line-height:1.35;padding:3px 8px}
    .ver-num{font-size:16px}
    .dl-prog{padding:10px 11px}
    .ap-grid{grid-template-columns:1fr 1fr}
  }
</style></head><body>
<script>
/* 首帧主题解析（零闪烁）：内嵌模式跟随 10Router 主应用主题（同源 localStorage["theme"]，
   与 src/app/layout.js 首帧脚本同语义）；独立打开时用面板自己的 panelTheme / 跟随系统 */
(function () {
  var valid = ["light","dark","glass-light","glass-dark","brutal","gruvbox","nord","dracula"];
  var embed = false;
  try { embed = new URLSearchParams(location.search).get("embed") === "1"; } catch (e) {}
  if (embed) document.documentElement.dataset.embed = "1";
  var dark = !!(window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches);
  var t = null;
  if (embed) {
    var pref = "system", fam = "classic";
    try {
      var raw = localStorage.getItem("theme");
      if (raw) {
        try { var j = JSON.parse(raw); pref = (j && j.state && j.state.theme) || "system"; fam = (j && j.state && j.state.systemFamily) || "classic"; }
        catch (e2) { pref = raw; }
      }
    } catch (e3) {}
    if (pref !== "system" && valid.indexOf(pref) < 0) pref = "system";
    if (pref !== "system") t = pref;
    else if (fam === "glass") t = dark ? "glass-dark" : "glass-light";
    else t = dark ? "dark" : "light";
  } else {
    var fs = null;
    try { t = localStorage.getItem("panelTheme"); fs = localStorage.getItem("panelFollowSystem"); } catch (e) {}
    var follow = fs === null ? true : fs === "1";
    if (follow) {
      var isGlass = t === "glass-light" || t === "glass-dark";
      t = isGlass ? (dark ? "glass-dark" : "glass-light") : (dark ? "dark" : "light");
    }
  }
  if (valid.indexOf(t) < 0) t = "light";
  document.documentElement.setAttribute("data-theme", t);
})();
</script>
<div id="toasts"></div>
<div class="mask" id="modalMask"><div class="modal"><div class="modal-head"><h3 id="modalTitle"></h3><button class="icon-btn" style="width:28px;height:28px" onclick="modalDone(null)" aria-label="Close"><span data-ic="x"></span></button></div><p id="modalMsg"></p><input type="text" id="modalInput" style="display:none"><div class="row"><button class="btn" id="modalCancel">取消</button><button class="btn primary" id="modalOk">确定</button></div></div></div>
<div class="mask" id="apMask"><div class="modal" style="width:min(94vw,400px)">
  <div class="modal-head"><h3 data-i18n="apTitle">外观主题</h3><button class="icon-btn" style="width:28px;height:28px" onclick="closeAppearance()" aria-label="Close"><span data-ic="x"></span></button></div>
  <div class="ap-group">
    <div class="ap-ghead"><span data-i18n="apDefault">默认</span><label class="switch sm" style="font-weight:500"><input type="checkbox" id="apFollowSys" onchange="setFollowSystem(this.checked)"><span class="track"><span class="thumb"></span></span><span data-i18n="apFollow">跟随系统</span></label></div>
    <div class="ap-grid" id="apGridDefault"></div>
  </div>
  <div class="ap-group">
    <div class="ap-ghead"><span data-i18n="apGlass">毛玻璃</span></div>
    <div class="ap-grid" id="apGridGlass"></div>
  </div>
  <div class="ap-group">
    <div class="ap-ghead"><span data-i18n="apPreset">预设配色</span></div>
    <div class="ap-grid" id="apGridPreset"></div>
  </div>
</div></div>

<div class="wrap">
  <header class="head">
    <div class="brand">
      <div class="logo-box" id="logoBox"><img src="/logo.png" alt="10Router" id="logoImg"></div>
      <div>
        <div class="title" id="h1Title">10Router</div>
        <div class="sub" id="subTitle">fnOS 管理面板 · 独立进程</div>
      </div>
    </div>
    <div class="head-ops">
      <button class="icon-btn" id="btnTheme" onclick="openAppearance()" title="外观主题" aria-label="外观主题"><span data-ic="palette"></span></button>
      <button class="icon-btn" id="langBtn" onclick="toggleLang()" title="Language">EN</button>
      <a class="icon-btn" id="ghBtn" href="https://github.com/techysy/10router" target="_blank" rel="noopener" title="GitHub" aria-label="GitHub"><span data-ic="github"></span></a>
    </div>
  </header>

  <div class="nav-wrap">
    <nav class="nav" id="tabs">
      <button data-tab="overview" class="on" onclick="switchTab('overview')"><span data-ic="activity"></span><span data-i18n="tabOverview">总览</span></button>
      <button data-tab="ops" onclick="switchTab('ops')"><span data-ic="terminal"></span><span data-i18n="tabOps">运维</span></button>
      <button data-tab="settings" onclick="switchTab('settings')"><span data-ic="sliders"></span><span data-i18n="tabSettings">设置</span></button>
    </nav>
  </div>

  <!-- 总览 -->
  <section class="tabpane on" id="pane-overview">
    <div class="panel">
      <div class="toolbar">
        <div class="summary" id="mainStatus"><span class="mut" data-i18n="loading">加载中…</span></div>
        <div class="actions">
          <button class="btn" onclick="refresh(true)"><span class="ic" data-ic="refresh"></span><span data-i18n="refresh">刷新</span></button>
          <button class="btn" onclick="restartMain()"><span class="ic" data-ic="power"></span><span data-i18n="restartBtn">重启主应用</span></button>
        </div>
      </div>
      <div class="quick-strip" id="quickStrip">
        <button class="chip-link" type="button" onclick="jumpToSettings('proxyCard')"><span data-ic="globe"></span><span data-i18n="qsProxy">出站代理</span><strong id="qsProxyVal">—</strong></button>
        <button class="chip-link" type="button" onclick="jumpToSettings('autoCard')"><span data-ic="clock"></span><span data-i18n="qsAuto">定时更新</span><strong id="qsAutoVal">—</strong></button>
        <span class="chip-link" style="cursor:default"><span data-ic="zap"></span><span data-i18n="qsEngine">下载引擎</span><strong id="qsEngineVal">—</strong></span>
      </div>
    </div>

    <div class="panel">
      <div class="panel-head">
        <div class="panel-title"><span data-ic="download"></span><span data-i18n="versionCard">版本与更新</span></div>
        <div class="row" style="gap:6px" id="versionBadges"></div>
      </div>
      <div class="panel-body">
        <div id="versionRow"><span class="mut" data-i18n="loading">加载中…</span></div>
        <div id="dlProgressWrap" class="dl-prog" style="display:none">
          <div class="stepper" id="dlStepper"></div>
          <div class="dl-track"><div id="dlProgressFill" class="dl-fill"></div></div>
          <div id="dlProgressMeta" class="dl-meta"></div>
          <div id="dlFallbackNote" class="dl-fallback" style="display:none"></div>
        </div>
        <div id="updateAlert" style="display:none"></div>
        <div class="row update-actions">
          <button class="btn accent" id="btnUpdate" onclick="runUpdate()" disabled><span class="ic" data-ic="download"></span><span id="btnUpdateLabel" data-i18n="btnUpdate">一键更新到 latest</span></button>
          <button class="btn" id="btnCheck" onclick="checkUpdate()"><span class="ic" data-ic="refresh"></span><span data-i18n="checkUpdate">检查更新</span></button>
          <button class="btn danger" id="btnCancelUpdate" onclick="cancelUpdate()" style="display:none"><span class="ic" data-ic="x"></span><span data-i18n="cancelUpdate">取消</span></button>
          <span class="spacer"></span>
          <span class="mut" id="updateMsg"></span>
        </div>
        <details id="lastRecordWrap" class="last-record" style="display:none">
          <summary><span class="lr-caret">▸</span><span id="lastRecordSummary"></span></summary>
          <div class="last-record-body">
            <div id="lastRecordMsg"></div>
            <div id="lastRecordMeta" class="last-record-meta"></div>
          </div>
        </details>

        <details class="sub-drawer">
          <summary><span data-ic="upload"></span><span data-i18n="uploadCard">离线上传安装（tgz）</span></summary>
          <div class="row" style="margin-top:10px">
            <span class="btn file-pill"><span data-ic="upload"></span><span data-i18n="pickFile">选择 tgz</span><input type="file" id="fileInput" accept=".tgz,.gz" onchange="onFilePick()"></span>
            <span class="file-name" id="fileName">未选择文件</span>
            <button class="btn primary" onclick="uploadInstall()" data-i18n="uploadBtn">上传安装</button>
          </div>
          <div class="field-hint" style="margin-top:6px" data-i18n="uploadHint">NAS 拉不到外网时：本机浏览器上传 tgz → 魔数校验 → 安装并重启。</div>
        </details>
      </div>
    </div>
  </section>

  <!-- 运维 -->
  <section class="tabpane" id="pane-ops">
    <div class="panel">
      <div class="panel-head">
        <div class="panel-title"><span data-ic="shield"></span><span data-i18n="opsCard">服务操作与生命周期授权</span></div>
        <div class="actions">
          <button class="btn" onclick="restartMain()"><span class="ic" data-ic="power"></span><span data-i18n="restartBtn">重启主应用</span></button>
          <button class="btn" onclick="restartPanel()"><span class="ic" data-ic="refresh"></span><span data-i18n="restartPanelBtn">重启面板</span></button>
        </div>
      </div>
      <div class="panel-body">
        <div id="authBox"></div>
      </div>
    </div>

    <div class="panel">
      <div class="panel-head">
        <div class="panel-title"><span data-ic="terminal"></span><span data-i18n="logsCard">日志</span></div>
        <div class="row" style="gap:8px">
          <label class="switch sm"><input type="checkbox" id="logAuto" onchange="toggleLogAuto()"><span class="track"><span class="thumb"></span></span><span class="mut" data-i18n="autoRefresh">自动刷新</span></label>
          <button class="btn sm" onclick="scrollLogsBottom()" title="Scroll"><span data-ic="download"></span></button>
          <button class="btn sm" onclick="loadLogs()"><span class="ic" data-ic="refresh"></span><span data-i18n="refresh">刷新</span></button>
        </div>
      </div>
      <div class="panel-body">
        <div class="row" style="gap:8px;margin-bottom:8px">
          <div class="seg" id="logFileSeg">
            <button type="button" data-v="panel" class="on" data-i18n="logFilePanel" onclick="setLogFile('panel')">面板事件</button>
            <button type="button" data-v="stdout" data-i18n="logFileStdout" onclick="setLogFile('stdout')">主应用日志</button>
            <button type="button" data-v="app" data-i18n="logFileApp" onclick="setLogFile('app')">按天调用日志</button>
          </div>
          <select id="logDate" style="display:none" onchange="loadLogs()"></select>
          <select id="logLines" onchange="loadLogs()">
            <option value="50">50</option><option value="200" selected>200</option><option value="500">500</option><option value="1000">1000</option><option value="2000">2000</option>
          </select>
        </div>
        <div class="row" style="gap:8px;margin-bottom:10px">
          <div class="seg seg-sm" id="logQuickSeg">
            <button type="button" data-g="" class="on" onclick="setLogQuick('')">ALL</button>
            <button type="button" data-g="error" onclick="setLogQuick('error')">error</button>
            <button type="button" data-g="warn" onclick="setLogQuick('warn')">warn</button>
            <button type="button" data-g="update" onclick="setLogQuick('update')">update</button>
            <button type="button" data-g="proxy" onclick="setLogQuick('proxy')">proxy</button>
          </div>
          <input type="text" id="logFilter" data-i18n-ph="logPh" placeholder="关键字过滤" style="flex:1;min-width:150px;height:28px">
        </div>
        <div id="logBox" class="loglist"><span class="mut" data-i18n="loading">加载中…</span></div>
      </div>
    </div>
  </section>

  <!-- 设置 -->
  <section class="tabpane" id="pane-settings">
    <div class="panel" id="proxyCard">
      <div class="panel-head">
        <div class="panel-title"><span data-ic="globe"></span><span data-i18n="proxyCard">出站代理（面板自身）</span></div>
        <span class="pill" id="proxyModePill">直连</span>
      </div>
      <div class="panel-body" style="display:flex;flex-direction:column;gap:12px">
        <div class="row" style="gap:10px">
          <span class="mut" style="min-width:60px" data-i18n="proxyMode">代理模式</span>
          <div class="seg" id="proxyModeSeg">
            <button type="button" data-v="direct" class="on" data-i18n="pmDirect" onclick="setProxyMode('direct')">直连</button>
            <button type="button" data-v="custom" data-i18n="pmCustom" onclick="setProxyMode('custom')">自定义代理</button>
            <button type="button" data-v="auto" data-i18n="pmAuto" onclick="setProxyMode('auto')">跟随环境变量</button>
          </div>
        </div>
        <div class="field" id="proxyUrlField">
          <label for="proxyUrl" data-i18n="proxyUrlLbl">代理地址（HTTP / HTTPS）</label>
          <div class="row" style="gap:6px">
            <input type="text" id="proxyUrl" class="mono" data-i18n-ph="proxyPh" placeholder="http://user:pass@host:port（留空直连）" style="flex:1;min-width:200px">
            <button type="button" class="btn sm" onclick="clearProxyUrl()" data-i18n="clear">清空</button>
          </div>
          <div class="field-hint" id="proxyCredHint"></div>
          <div class="field-err" id="proxyUrlErr"></div>
        </div>
        <div class="field" id="proxyNoProxyField">
          <label for="proxyNoProxy" data-i18n="noProxyLbl">绕过地址（NO_PROXY，可选）</label>
          <input type="text" id="proxyNoProxy" class="mono" data-i18n-ph="noProxyPh" placeholder="localhost,127.0.0.1,.local（逗号分隔）">
          <div class="field-hint" data-i18n="noProxyHint">回环地址与局域网 IP 始终自动直连，不会经过代理。</div>
        </div>
        <div style="background:var(--surface-2);border-radius:var(--radius-card);padding:10px 13px">
          <div class="kv-list">
            <div class="kv"><b data-i18n="proxyEffSource">当前生效</b><span class="mono" id="proxyEffSource">—</span></div>
            <div class="kv"><b data-i18n="proxyEffAddr">生效地址（已脱敏）</b><span class="mono" id="proxyEffAddr">—</span></div>
            <div class="kv"><b data-i18n="proxyEnvProbe">环境变量探测</b><span class="mono" id="proxyEnvProbe">—</span></div>
          </div>
        </div>
        <div class="row" style="gap:8px">
          <button class="btn primary" id="btnSaveProxy" onclick="saveProxy()"><span class="ic" data-ic="check"></span><span data-i18n="save">保存</span></button>
          <button class="btn" id="btnTestProxy" onclick="testProxy()"><span class="ic" data-ic="zap"></span><span data-i18n="testProxy">测试代理</span></button>
          <span id="proxyTestResult" class="mut"></span>
        </div>
        <div class="field-hint" data-i18n="proxyHint">仅对面板自身的版本检查、SHA256 校验与 aria2c/Node 下载生效；主应用的出站代理请在主面板「设置」页配置。代理密码以 0600 权限落盘，界面与日志自动脱敏。</div>
      </div>
    </div>

    <div class="panel" id="autoCard">
      <div class="panel-head">
        <div class="panel-title"><span data-ic="clock"></span><span data-i18n="autoCard">定时自动更新</span></div>
        <label class="switch"><input type="checkbox" id="autoEnabled" onchange="saveAuto()"><span class="track"><span class="thumb"></span></span><span class="mut" data-i18n="autoEnable">启用</span></label>
      </div>
      <div class="panel-body" style="display:flex;flex-direction:column;gap:10px">
        <div class="row" style="gap:10px">
          <div class="seg" id="autoFreq">
            <button type="button" data-v="daily" data-i18n="freqDaily" onclick="setFreq('daily')">每天</button>
            <button type="button" data-v="weekly" data-i18n="freqWeekly" onclick="setFreq('weekly')">每周</button>
          </div>
          <span id="autoWeekdayWrap" style="display:none"><div class="seg seg-sm" id="autoWeekday">
            <button type="button" data-v="1" data-i18n="wd1" onclick="setWeekday(1)">周一</button>
            <button type="button" data-v="2" data-i18n="wd2" onclick="setWeekday(2)">周二</button>
            <button type="button" data-v="3" data-i18n="wd3" onclick="setWeekday(3)">周三</button>
            <button type="button" data-v="4" data-i18n="wd4" onclick="setWeekday(4)">周四</button>
            <button type="button" data-v="5" data-i18n="wd5" onclick="setWeekday(5)">周五</button>
            <button type="button" data-v="6" data-i18n="wd6" onclick="setWeekday(6)">周六</button>
            <button type="button" data-v="0" data-i18n="wd0" onclick="setWeekday(0)">周日</button>
          </div></span>
          <input type="time" id="autoTime" onchange="saveAuto()">
          <span class="mut" id="autoNext"></span>
        </div>
        <div class="field-hint" data-i18n="autoHint">到点检查 GitHub Release 正式版 → 校验 SHA256 → 排队更新 → 健康检查，失败 2h 后重试（当日最多 3 次），启动失败自动回滚上一版。</div>
      </div>
    </div>

    <div class="panel">
      <div class="panel-head"><div class="panel-title"><span data-ic="info"></span><span data-i18n="envCard">运行环境与路径</span></div></div>
      <div class="panel-body">
        <div class="kv-list" id="envKv"></div>
      </div>
    </div>
  </section>
</div>

<script>
const $ = (id) => document.getElementById(id);
const ICONS = {
  palette: '<circle cx="13.5" cy="6.5" r=".5" fill="currentColor"/><circle cx="17.5" cy="10.5" r=".5" fill="currentColor"/><circle cx="8.5" cy="7.5" r=".5" fill="currentColor"/><circle cx="6.5" cy="12.5" r=".5" fill="currentColor"/><path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.93 0 1.65-.75 1.65-1.69 0-.44-.18-.84-.44-1.12-.29-.29-.44-.65-.44-1.12a1.64 1.64 0 0 1 1.67-1.67h2c3.05 0 5.55-2.5 5.55-5.55C21.97 6.01 17.46 2 12 2z"/>',
  github: '<path fill="currentColor" stroke="none" d="M12 .5C5.65.5.5 5.65.5 12c0 5.08 3.29 9.39 7.86 10.91.58.11.79-.25.79-.55 0-.27-.01-1.17-.02-2.12-3.2.7-3.88-1.36-3.88-1.36-.52-1.33-1.28-1.68-1.28-1.68-1.04-.71.08-.7.08-.7 1.15.08 1.76 1.18 1.76 1.18 1.03 1.75 2.69 1.25 3.34.95.1-.75.4-1.25.72-1.54-2.55-.29-5.23-1.28-5.23-5.68 0-1.26.45-2.28 1.18-3.09-.12-.29-.51-1.46.11-3.05 0 0 .96-.31 3.15 1.18a10.9 10.9 0 0 1 2.87-.39c.97 0 1.95.13 2.87.39 2.19-1.49 3.15-1.18 3.15-1.18.62 1.59.23 2.76.11 3.05.73.81 1.18 1.83 1.18 3.09 0 4.41-2.69 5.38-5.25 5.67.41.35.77 1.04.77 2.1 0 1.52-.01 2.74-.01 3.11 0 .3.2.66.8.55A11.51 11.51 0 0 0 23.5 12C23.5 5.65 18.35.5 12 .5z"/>',
  activity: '<polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/>',
  terminal: '<polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/>',
  sliders: '<line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/>',
  refresh: '<polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/>',
  power: '<path d="M18.36 6.64a9 9 0 1 1-12.73 0"/><line x1="12" y1="2" x2="12" y2="12"/>',
  download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>',
  upload: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/>',
  globe: '<circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/>',
  clock: '<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>',
  zap: '<polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/>',
  shield: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>',
  x: '<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>',
  check: '<polyline points="20 6 9 17 4 12"/>',
  info: '<circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/>',
  arrowRight: '<line x1="5" y1="12" x2="19" y2="12"/><polyline points="12 5 19 12 12 19"/>',
};
function svg(n){ return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' + (ICONS[n] || "") + '</svg>'; }
function applyIcons(){
  document.querySelectorAll("[data-ic]").forEach((el) => { el.innerHTML = svg(el.dataset.ic); });
  const img = $("logoImg");
  if (img) img.onerror = () => {
    const box = $("logoBox");
    if (box) box.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="#E56A4A" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" style="width:20px;height:20px"><path d="M12 2L2 7l10 5 10-5-10-5z"/><path d="M2 17l10 5 10-5"/><path d="M2 12l10 5 10-5"/></svg>';
  };
}

const I18N = {
  zh: {
    title: "10Router", subtitle: "fnOS 管理面板 · 独立进程",
    tabOverview: "总览", tabOps: "运维", tabSettings: "设置",
    apTitle: "外观主题", apDefault: "默认", apGlass: "毛玻璃", apPreset: "预设配色", apFollow: "跟随系统",
    themeLight: "浅色", themeDark: "深色", themeGlassL: "毛玻璃浅", themeGlassD: "毛玻璃深",
    themeBrutal: "狂野派", themeGruvbox: "Gruvbox", themeNord: "Nord", themeDracula: "Dracula",
    loading: "加载中…", refresh: "刷新", autoRefresh: "自动刷新",
    running: "运行中", stopped: "已停止", healthy: "健康", unhealthy: "异常", stale: "需重启（构建不一致）",
    ver: "版本", uptime: "运行", day: "天", hour: "小时", min: "分",
    qsProxy: "代理", qsAuto: "定时更新", qsEngine: "引擎", autoOff: "未启用",
    versionCard: "版本与更新", local: "当前", latest: "最新",
    upToDate: "已是最新", updatable: "可更新", unknownLatest: "暂未获取",
    checkUpdate: "检查更新", btnUpdate: "一键更新", btnUpdateTo: "一键更新到 {0}",
    cancelUpdate: "取消", retry: "重试",
    uploadCard: "离线上传安装（tgz）", pickFile: "选择 tgz", noFile: "未选择文件",
    uploadBtn: "上传安装", uploadHint: "NAS 拉不到外网时：本机浏览器上传 tgz → 魔数校验 → 安装并重启。",
    opsCard: "服务操作与生命周期授权", restartBtn: "重启主应用", restartPanelBtn: "重启面板",
    confirmRestartPanelT: "重启面板？", confirmRestartPanelM: "只重启管理面板自身（更新/调度进程），主应用不受影响。约 10 秒后自动刷新。",
    logsCard: "日志", logPh: "关键字过滤", logFilePanel: "面板事件", logFileStdout: "主应用日志", logFileApp: "按天调用日志", logAllDates: "全部日期",
    plogBoot: "面板启动", plogCrash: "面板崩溃", plogHttp: "接口错误", plogOps: "服务操作", plogSchedule: "定时调度", plogUpdate: "更新", plogOther: "事件", logEmpty: "暂无记录",
    plogAuthFail: "sudo 未放行，重启将回退内部模式", plogRestart: "主应用重启已触发", plogPanelRestart: "面板重启已触发",
    plogRollback: "回滚：恢复 {0}", plogRollbackDone: "回滚完成",
    plogSchedTrigger: "到点触发（{0}，第 {1}/{2} 次）", plogSchedOk: "自动更新成功", plogSchedRetryAt: "已排定重试：{0}",
    plogSchedRecover: "面板在窗口中途重启 — 5 分钟后自愈重试（第 {0}/{1} 次）",
    plogSudoProbe: "sudo -l 退出码探测结果", schedWindow: "定时窗口", schedRetry: "重试",
    proxyCard: "出站代理（面板自身）", proxyMode: "代理模式", pmDirect: "直连", pmCustom: "自定义代理", pmAuto: "跟随环境变量",
    proxyUrlLbl: "代理地址（HTTP / HTTPS）", proxyPh: "http://user:pass@host:port（留空直连）", clear: "清空",
    noProxyLbl: "绕过地址（NO_PROXY，可选）", noProxyPh: "localhost,127.0.0.1,.local（逗号分隔）",
    noProxyHint: "回环地址与局域网 IP 始终自动直连，不会经过代理。",
    proxyEffSource: "当前生效", proxyEffAddr: "生效地址（已脱敏）", proxyEnvProbe: "环境变量探测",
    proxyCredSaved: "已保存认证凭据；保持 ***@ 不变即保留原密码，修改地址将替换。",
    proxyEnvNone: "未检测到代理环境变量", proxyEnvFound: "检测到 {0}",
    srcPanel: "面板代理", srcEnv: "环境变量", srcDirect: "直连",
    save: "保存", testProxy: "测试代理", testing: "测试中…",
    testOk: "连通正常 · {0}ms · 最新 {1}", testFail: "连通失败 · {0}",
    proxyHint: "仅对面板自身的版本检查、SHA256 校验与 aria2c/Node 下载生效；主应用的出站代理请在主面板「设置」页配置。代理密码以 0600 权限落盘，界面与日志自动脱敏。",
    autoCard: "定时自动更新", autoEnable: "启用", freqDaily: "每天", freqWeekly: "每周",
    weekdayNames: ["周日","周一","周二","周三","周四","周五","周六"],
    wd0: "周日", wd1: "周一", wd2: "周二", wd3: "周三", wd4: "周四", wd5: "周五", wd6: "周六",
    every: "每天", everyWeek: "每周",
    autoHint: "到点检查 GitHub Release 正式版 → 校验 SHA256 → 排队更新 → 健康检查，失败 2h 后重试（当日最多 3 次），启动失败自动回滚上一版。",
    envCard: "运行环境与路径", envPanelVer: "面板版本", envListen: "监听地址", envEngine: "下载引擎",
    envSrc: "主应用目录", envData: "数据目录", envStaging: "暂存目录",
    authOk: "已授权", authOkDesc: "重启走应用生命周期（appcenter-cli stop+start，状态机一致）",
    authNo: "未授权", authNoDesc: "重启将回退内部模式（kill+nohup），应用中心状态可能短暂不同步：",
    authSteps: "1. SSH 登录 NAS（管理员账号）\\n2. 复制下方命令执行\\n3. 点「重新检测」",
    copy: "复制", recheck: "重新检测", copied: "已复制到剪贴板",
    sudoDetected: "sudoers 放行已确认", recheckFailed: "操作失败，请查看日志",
    saved: "定时更新已保存", proxySaved: "出站代理已保存",
    stage_starting: "准备", stage_checking: "检查", stage_downloading: "下载", stage_verifying: "校验",
    stage_draining: "排水", stage_extracting: "解包", stage_swapping: "覆盖", stage_restarting: "重启",
    stage_health: "健康检查", stage_done: "完成", stage_failed: "失败", stage_cancelled: "已取消",
    dlAria: "aria2c 分段下载 {0}", dlNode: "Node 原生下载", verifying: "校验 SHA256（{0}）",
    dlDirect: "直连", dlProxy: "代理", dlBypass: "已绕过", dlConn: "{0} 线程", dlEta: "剩余 {0}", dlPreparing: "等待首包…",
    dlFallbackTip: "aria2c 异常，已自动回退 Node：{0}",
    extracting: "解包（{0}）", swapping: "热覆盖 server 产物{0}",
    drainWait: "排水中：{0} 个活跃请求", drainDeferred: "活跃请求未排空（{0} 个），本轮延后重试",
    drainTimeout: "等待超时仍有 {0} 个活跃请求，按指令继续",
    restarting: "重启主应用", healthCheck: "等待健康检查", cancelled: "已取消更新",
    upToDateWith: "已是最新（{0}）", upToDateThen: "当时已是最新（{0}；当前本地 {1}）",
    sameAsLatest: "已与最新一致", aheadOfLatest: "高于最新正式版 {0}",
    hcUpdateStaleVer: "更新后健康检查未通过：当时响应健康的仍是旧版本 {0}，期望目标版本 {1}",
    hcUpdateSameVer: "更新后健康检查未通过：版本 {0} 虽在响应健康，但进程未完成切换（PID 未变化）",
    hcUpdateNoVer: "更新后健康检查未通过：服务虽已响应健康，但未能读取运行版本号（期望目标版本 {0}）",
    hcUpdateUnhealthy: "更新后健康检查超时：服务未在规定时间内恢复健康（期望目标版本 {0}）",
    hcInstallStaleVer: "安装后健康检查未通过：当时响应健康的仍是旧版本 {0}，期望目标版本 {1}",
    hcInstallSameVer: "安装后健康检查未通过：版本 {0} 虽在响应健康，但进程未完成切换（PID 未变化）",
    hcInstallNoVer: "安装后健康检查未通过：服务虽已响应健康，但未能读取运行版本号（期望目标版本 {0}）",
    hcInstallUnhealthy: "安装后健康检查超时：服务未在规定时间内恢复健康（期望目标版本 {0}）",
    lastFailAt: "上次失败：{0}", lastCancelAt: "上次取消：{0}",
    lastRecordStale: "上次记录：{0}（历史失败，当前版本已恢复正常）",
    lastRecordAttempt: "尝试：{0} → {1} · 当前已运行 {2}",
    lastRecordAttemptSimple: "当前已运行 {0}",
    updatedTo: "已更新 {0} → {1}", installedTo: "已安装 {0} → {1}",
    last: "上次：", checking: "检查中…", cancelling: "取消中…",
    restartSent: "重启指令已发送…", panelRestartSent: "面板重启已触发，约 10 秒后自动刷新…",
    pickFirst: "先选择 tgz 文件", uploading: "上传中…", installSent: "安装指令已下发，约 20 秒后刷新观察",
    confirmRestartT: "确认重启", confirmRestartM: "将通过应用生命周期（appcenter-cli stop+start）重启主应用，约 1 分钟内恢复。",
    tokenT: "需要面板令牌", tokenM: "服务端设置了 PANEL_TOKEN，输入后本机记住。",
    cancelSent: "已发送取消指令", langBtn: "EN",
  },
  en: {
    title: "10Router", subtitle: "fnOS Panel · Independent Process",
    tabOverview: "Overview", tabOps: "Ops", tabSettings: "Settings",
    apTitle: "Appearance", apDefault: "Default", apGlass: "Glass", apPreset: "Presets", apFollow: "Follow system",
    themeLight: "Light", themeDark: "Dark", themeGlassL: "Glass Light", themeGlassD: "Glass Dark",
    themeBrutal: "Brutal", themeGruvbox: "Gruvbox", themeNord: "Nord", themeDracula: "Dracula",
    loading: "Loading…", refresh: "Refresh", autoRefresh: "Auto",
    running: "Running", stopped: "Stopped", healthy: "Healthy", unhealthy: "Unhealthy", stale: "Build mismatch",
    ver: "ver", uptime: "up ", day: "d", hour: "h", min: "m",
    qsProxy: "Proxy", qsAuto: "Schedule", qsEngine: "Engine", autoOff: "Off",
    versionCard: "Version & Update", local: "Current", latest: "Latest",
    upToDate: "Up to date", updatable: "Update available", unknownLatest: "Unavailable",
    checkUpdate: "Check update", btnUpdate: "Update", btnUpdateTo: "Update to {0}",
    cancelUpdate: "Cancel", retry: "Retry",
    uploadCard: "Offline upload (tgz)", pickFile: "Pick tgz", noFile: "No file selected",
    uploadBtn: "Upload & install", uploadHint: "When NAS cannot reach GitHub: upload tgz → magic check → install & restart.",
    opsCard: "Service Ops & Lifecycle Auth", restartBtn: "Restart app", restartPanelBtn: "Restart panel",
    confirmRestartPanelT: "Restart panel?", confirmRestartPanelM: "Restarts only the panel process; the main app keeps running. Auto-refreshes in ~10s.",
    logsCard: "Logs", logPh: "Filter keyword", logFilePanel: "Panel events", logFileStdout: "Main stdout", logFileApp: "Daily app log", logAllDates: "All dates",
    plogBoot: "Boot", plogCrash: "Crash", plogHttp: "API err", plogOps: "Ops", plogSchedule: "Schedule", plogUpdate: "Update", plogOther: "Event", logEmpty: "No records",
    plogAuthFail: "sudo not granted; using internal restart", plogRestart: "Main restart triggered", plogPanelRestart: "Panel restart triggered",
    plogRollback: "Rollback: restoring {0}", plogRollbackDone: "Rollback complete",
    plogSchedTrigger: "Triggered ({0}, attempt {1}/{2})", plogSchedOk: "Auto update succeeded", plogSchedRetryAt: "Retry scheduled: {0}",
    plogSchedRecover: "Restarted mid-window — retry in 5m (attempt {0}/{1})",
    plogSudoProbe: "sudo -l exit-code probe", schedWindow: "window", schedRetry: "retry",
    proxyCard: "Outbound Proxy (panel only)", proxyMode: "Mode", pmDirect: "Direct", pmCustom: "Custom proxy", pmAuto: "Follow env",
    proxyUrlLbl: "Proxy URL (HTTP / HTTPS)", proxyPh: "http://user:pass@host:port (empty = direct)", clear: "Clear",
    noProxyLbl: "Bypass (NO_PROXY, optional)", noProxyPh: "localhost,127.0.0.1,.local",
    noProxyHint: "Loopback and RFC1918 LAN addresses always bypass the proxy.",
    proxyEffSource: "Effective", proxyEffAddr: "Address (redacted)", proxyEnvProbe: "Env detected",
    proxyCredSaved: "Credentials saved; keep ***@ unchanged to preserve password.",
    proxyEnvNone: "No proxy env var detected", proxyEnvFound: "Detected {0}",
    srcPanel: "Panel proxy", srcEnv: "Env var", srcDirect: "Direct",
    save: "Save", testProxy: "Test proxy", testing: "Testing…",
    testOk: "OK · {0}ms · latest {1}", testFail: "Failed · {0}",
    proxyHint: "Applies only to panel version checks, SHA256 fetch, and aria2c/Node downloads. Saved with 0600 mode; credentials are redacted in UI & logs.",
    autoCard: "Scheduled Auto-Update", autoEnable: "Enable", freqDaily: "Daily", freqWeekly: "Weekly",
    weekdayNames: ["Sun","Mon","Tue","Wed","Thu","Fri","Sat"],
    wd0: "Sun", wd1: "Mon", wd2: "Tue", wd3: "Wed", wd4: "Thu", wd5: "Fri", wd6: "Sat",
    every: "Daily", everyWeek: "Weekly ",
    autoHint: "Checks latest GitHub Release → verifies SHA256 → queues update → health check. Retries after 2h (max 3/day), auto-rollbacks on failure.",
    envCard: "Environment & Paths", envPanelVer: "Panel version", envListen: "Listen", envEngine: "Download engine",
    envSrc: "App dir", envData: "Data dir", envStaging: "Staging dir",
    authOk: "Authorized", authOkDesc: "Restarts via appcenter-cli stop+start (state stays in sync)",
    authNo: "Not authorized", authNoDesc: "Falls back to internal kill+nohup restart:",
    authSteps: "1. SSH into NAS (admin)\\n2. Run the command below\\n3. Click Re-check",
    copy: "Copy", recheck: "Re-check", copied: "Copied to clipboard",
    sudoDetected: "sudoers grant confirmed", recheckFailed: "Action failed — check logs",
    saved: "Auto-update saved", proxySaved: "Proxy saved",
    stage_starting: "Prep", stage_checking: "Check", stage_downloading: "Download", stage_verifying: "Verify",
    stage_draining: "Drain", stage_extracting: "Extract", stage_swapping: "Swap", stage_restarting: "Restart",
    stage_health: "Health", stage_done: "Done", stage_failed: "Failed", stage_cancelled: "Cancelled",
    dlAria: "aria2c segmented download {0}", dlNode: "Node native download", verifying: "Verifying SHA256 ({0})",
    dlDirect: "Direct", dlProxy: "Proxy", dlBypass: "Bypass", dlConn: "{0} conn", dlEta: "ETA {0}", dlPreparing: "Waiting for data…",
    dlFallbackTip: "aria2c failed, switched to Node: {0}",
    extracting: "Extracting ({0})", swapping: "Swapping server build{0}",
    drainWait: "Draining: {0} active", drainDeferred: "Not drained ({0}); deferred for retry",
    drainTimeout: "Timeout with {0} active; proceeding",
    restarting: "Restarting app", healthCheck: "Health check", cancelled: "Update cancelled",
    upToDateWith: "Up to date ({0})", upToDateThen: "Up to date then ({0}; now {1})",
    sameAsLatest: "Matches latest", aheadOfLatest: "Ahead of latest release {0}",
    hcUpdateStaleVer: "Health check failed after update: the healthy response still came from old version {0} instead of expected {1}",
    hcUpdateSameVer: "Health check failed after update: version {0} responded healthy, but the process did not restart (PID unchanged)",
    hcUpdateNoVer: "Health check failed after update: service responded healthy, but running version could not be read (expected {0})",
    hcUpdateUnhealthy: "Health check timed out after update: service did not become healthy in time (expected {0})",
    hcInstallStaleVer: "Health check failed after install: the healthy response still came from old version {0} instead of expected {1}",
    hcInstallSameVer: "Health check failed after install: version {0} responded healthy, but the process did not restart (PID unchanged)",
    hcInstallNoVer: "Health check failed after install: service responded healthy, but running version could not be read (expected {0})",
    hcInstallUnhealthy: "Health check timed out after install: service did not become healthy in time (expected {0})",
    lastFailAt: "Last failed: {0}", lastCancelAt: "Last cancelled: {0}",
    lastRecordStale: "Last record: {0} (previous failure, now recovered)",
    lastRecordAttempt: "Attempt: {0} → {1} · now running {2}",
    lastRecordAttemptSimple: "Now running {0}",
    updatedTo: "Updated {0} → {1}", installedTo: "Installed {0} → {1}",
    last: "Last: ", checking: "Checking…", cancelling: "Cancelling…",
    restartSent: "Restart sent…", panelRestartSent: "Panel restarting — refreshes in ~10s…",
    pickFirst: "Pick a tgz file first", uploading: "Uploading…", installSent: "Install dispatched — refreshes in ~20s",
    confirmRestartT: "Confirm restart", confirmRestartM: "Restarts the main app via appcenter-cli stop+start (~1 min).",
    tokenT: "Panel token required", tokenM: "PANEL_TOKEN is set; enter it once.",
    cancelSent: "Cancel requested", langBtn: "中",
  },
};

const THEME_META = [
  { id: "light", group: "default", nameKey: "themeLight", bg: "#F4F1ED", card: "#FFFFFF", dot: "#E56A4A", pill: "#141416", bar: "#E56A4A" },
  { id: "dark", group: "default", nameKey: "themeDark", bg: "#16161a", card: "#282831", dot: "#E56A4A", pill: "#f3f3f6", bar: "#E56A4A" },
  { id: "glass-light", group: "glass", nameKey: "themeGlassL", bg: "linear-gradient(135deg,#ffd9c7,#cde2ff)", card: "rgba(255,255,255,.72)", dot: "#E56A4A", pill: "#1c1c1e", bar: "#E56A4A" },
  { id: "glass-dark", group: "glass", nameKey: "themeGlassD", bg: "linear-gradient(135deg,#5e3352,#223e68)", card: "rgba(36,40,52,.72)", dot: "#E56A4A", pill: "#f2f2f7", bar: "#E56A4A" },
  { id: "brutal", group: "preset", nameKey: "themeBrutal", bg: "#fff6e5", card: "#fffdf7", dot: "#ff6b35", pill: "#14131a", bar: "#ff6b35", brutal: true },
  { id: "gruvbox", group: "preset", nameKey: "themeGruvbox", bg: "#282828", card: "#3c3836", dot: "#fe8019", pill: "#ebdbb2", bar: "#fe8019" },
  { id: "nord", group: "preset", nameKey: "themeNord", bg: "#2e3440", card: "#434c5e", dot: "#88c0d0", pill: "#eceff4", bar: "#88c0d0" },
  { id: "dracula", group: "preset", nameKey: "themeDracula", bg: "#282a36", card: "#3d4059", dot: "#bd93f9", pill: "#f8f8f2", bar: "#bd93f9" },
];
const THEME_META_COLOR = { light: "#F4F1ED", dark: "#16161a", "glass-light": "#eef2f8", "glass-dark": "#141822", brutal: "#fff6e5", gruvbox: "#282828", nord: "#2e3440", dracula: "#282a36" };

let LANG = (() => { try { const v = localStorage.getItem("panelLang"); if (v === "en" || v === "zh") return v; } catch {} return (navigator.language || "").toLowerCase().startsWith("zh") ? "zh" : "en"; })();
let LAST_STATUS = null;
let proxyDirty = false;
let currentProxyMode = "direct";
let logFile = "panel";
let logQuickGrep = "";
let logDates = [];
let logAutoTimer = null;
let refreshTimer = null;

function t(k) { const d = I18N[LANG] || I18N.zh; return d[k] !== undefined ? d[k] : (I18N.zh[k] !== undefined ? I18N.zh[k] : k); }
function tMsg(m) {
  if (!m) return "";
  if (typeof m === "string") return m;
  let s = t(m.key);
  (m.args || []).forEach((a, i) => { s = s.split("{" + i + "}").join(a); });
  return s;
}
function escH(s) { return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])); }
function fmtBytes(b) {
  if (b == null || !Number.isFinite(b) || b < 0) return "";
  if (b < 1024) return b + " B";
  if (b < 1048576) return (b / 1024).toFixed(1) + " KiB";
  if (b < 1073741824) return (b / 1048576).toFixed(1) + " MiB";
  return (b / 1073741824).toFixed(2) + " GiB";
}
function fmtEta(s) {
  if (s == null || !Number.isFinite(s) || s < 0) return "";
  const sec = Math.round(s);
  if (sec < 60) return sec + "s";
  const m = Math.floor(sec / 60), r = sec % 60;
  if (m < 60) return m + "m" + (r ? r + "s" : "");
  const h = Math.floor(m / 60), rm = m % 60;
  return h + "h" + (rm ? rm + "m" : "");
}
function fmtUptime(s) {
  if (s == null) return "";
  const d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60);
  return (d ? d + t("day") : "") + (h ? h + t("hour") : "") + m + t("min");
}
function pill(cls, text, dot = true) {
  return '<span class="pill ' + cls + '">' + (dot ? '<span class="dot"></span>' : "") + escH(text) + "</span>";
}

function toggleLang() {
  LANG = LANG === "zh" ? "en" : "zh";
  try { localStorage.setItem("panelLang", LANG); } catch {}
  applyLang();
}
function applyLang() {
  document.documentElement.lang = LANG === "zh" ? "zh-CN" : "en";
  document.title = t("title") + " · " + t("subtitle");
  $("h1Title").textContent = t("title");
  $("subTitle").textContent = t("subtitle");
  $("langBtn").textContent = t("langBtn");
  $("btnTheme").title = t("apTitle");
  document.querySelectorAll("[data-i18n]").forEach((el) => { el.textContent = t(el.dataset.i18n); });
  document.querySelectorAll("[data-i18n-ph]").forEach((el) => { el.placeholder = t(el.dataset.i18nPh); });
  if (!$("fileInput").files || !$("fileInput").files.length) $("fileName").textContent = t("noFile");
  renderAppearanceCards();
  if (LAST_STATUS) renderStatus(LAST_STATUS);
  loadLogs();
}

/* ── 主题与外观弹窗 ── */
function curTheme() { return document.documentElement.getAttribute("data-theme") || "light"; }
function isFollowSys() { try { const v = localStorage.getItem("panelFollowSystem"); return v === null ? true : v === "1"; } catch { return true; } }
function applyTheme(themeId) {
  document.documentElement.setAttribute("data-theme", themeId);
  const meta = $("metaThemeColor");
  if (meta) meta.content = THEME_META_COLOR[themeId] || "#F4F1ED";
  renderAppearanceCards();
}
function selectTheme(themeId) {
  try { localStorage.setItem("panelTheme", themeId); localStorage.setItem("panelFollowSystem", "0"); } catch {}
  const cb = $("apFollowSys"); if (cb) cb.checked = false;
  applyTheme(themeId);
}
function setFollowSystem(on) {
  try { localStorage.setItem("panelFollowSystem", on ? "1" : "0"); } catch {}
  if (on) {
    const dark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
    const isGlass = curTheme() === "glass-light" || curTheme() === "glass-dark";
    const next = isGlass ? (dark ? "glass-dark" : "glass-light") : (dark ? "dark" : "light");
    try { localStorage.setItem("panelTheme", next); } catch {}
    applyTheme(next);
  }
}
function renderAppearanceCards() {
  const cur = curTheme();
  const makeCard = (m) => '<button type="button" class="ap-card' + (cur === m.id ? " on" : "") + '" onclick="selectTheme(\\'' + m.id + '\\')">' +
    '<div class="ap-prev" style="background:' + m.bg + (m.brutal ? ";border:1.5px solid #14131a;box-shadow:2px 2px 0 #14131a" : "") + '">' +
      '<div class="pb"><span class="pd" style="background:' + m.dot + '"></span><span class="pl" style="background:' + m.pill + '"></span></div>' +
      '<div class="pc" style="background:' + m.card + (m.brutal ? ";border:1px solid #14131a" : "") + '"><span class="pp" style="background:' + m.bar + '"></span></div>' +
    '</div>' +
    '<div class="ap-lbl"><span>' + escH(t(m.nameKey)) + '</span><span class="ap-ck">✓</span></div></button>';
  const gDef = $("apGridDefault"), gGl = $("apGridGlass"), gPr = $("apGridPreset");
  if (gDef) gDef.innerHTML = THEME_META.filter((m) => m.group === "default").map(makeCard).join("");
  if (gGl) gGl.innerHTML = THEME_META.filter((m) => m.group === "glass").map(makeCard).join("");
  if (gPr) gPr.innerHTML = THEME_META.filter((m) => m.group === "preset").map(makeCard).join("");
  const cb = $("apFollowSys"); if (cb) cb.checked = isFollowSys();
}
function openAppearance() { renderAppearanceCards(); $("apMask").classList.add("on"); }
function closeAppearance() { $("apMask").classList.remove("on"); }
$("apMask").addEventListener("click", (e) => { if (e.target.id === "apMask") closeAppearance(); });
/* 内嵌模式（?embed=1）：主题跟随 10Router 主应用，不使用面板自己的 panelTheme。
   同源 iframe 能读到主应用 zustand persist 的 localStorage["theme"]，主应用切主题时
   浏览器会派发 storage 事件；主应用选「跟随系统」时再跟着 OS 昼夜变化重解析。 */
var EMBED_MODE = false;
try { EMBED_MODE = new URLSearchParams(location.search).get("embed") === "1"; } catch {}
function resolveMainAppTheme() {
  var pref = "system", fam = "classic";
  try {
    var raw = localStorage.getItem("theme");
    if (raw) {
      try { var j = JSON.parse(raw); pref = (j && j.state && j.state.theme) || "system"; fam = (j && j.state && j.state.systemFamily) || "classic"; }
      catch (e) { pref = raw; }
    }
  } catch (e) {}
  if (pref !== "system" && !THEME_META.some(function (m) { return m.id === pref; })) pref = "system";
  if (pref !== "system") return pref;
  var dark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
  if (fam === "glass") return dark ? "glass-dark" : "glass-light";
  return dark ? "dark" : "light";
}
function syncEmbedTheme() {
  if (!EMBED_MODE) return;
  applyTheme(resolveMainAppTheme());
}
window.addEventListener("storage", (e) => {
  if (!EMBED_MODE) return;
  if (e.key === "theme" || e.key === null) syncEmbedTheme();
});
if (window.matchMedia) {
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
    if (EMBED_MODE) syncEmbedTheme();
    else if (isFollowSys()) setFollowSystem(true);
  });
}
if (EMBED_MODE) syncEmbedTheme();

/* ── HTTP & Token ── */
const token = localStorage.getItem("panelToken") || "";
const authHeaders = token ? { "x-panel-token": token } : {};
async function jget(u) {
  const r = await fetch(u, { headers: authHeaders, cache: "no-store" });
  if (r.status === 401) {
    const tk = await localModal({ title: t("tokenT"), msg: t("tokenM"), input: "" });
    if (tk) { localStorage.setItem("panelToken", tk); location.reload(); }
    throw new Error("unauthorized");
  }
  return r.json();
}
async function jpost(u, body) {
  const r = await fetch(u, { method: "POST", headers: { "content-type": "application/json", ...authHeaders }, body: JSON.stringify(body || {}) });
  const data = await r.json().catch(() => ({}));
  if (!r.ok && !data.error) data.error = "HTTP " + r.status;
  return { ok: r.ok, status: r.status, data };
}

/* ── Toast & Modal ── */
function toast(msg, kind) {
  const box = document.createElement("div");
  box.className = "toast " + (kind || "");
  box.textContent = msg;
  $("toasts").appendChild(box);
  setTimeout(() => box.remove(), kind === "bad" ? 5500 : 3000);
}
let modalState = null;
function localModal({ title, msg, input = null, okText = "OK", danger = false }) {
  return new Promise((resolve) => {
    modalState = { resolve };
    $("modalTitle").textContent = title;
    $("modalMsg").textContent = msg || "";
    $("modalMsg").style.display = msg ? "" : "none";
    $("modalInput").style.display = input === null ? "none" : "";
    $("modalInput").value = input === null ? "" : input;
    $("modalOk").textContent = okText === "OK" ? (LANG === "zh" ? "确定" : "Confirm") : okText;
    $("modalOk").className = "btn " + (danger ? "danger" : "primary");
    $("modalMask").classList.add("on");
    if (input !== null) { $("modalInput").focus(); $("modalInput").select(); }
  });
}
function modalDone(val) {
  if (!modalState) return;
  $("modalMask").classList.remove("on");
  const r = modalState.resolve; modalState = null;
  r(val);
}
$("modalOk").onclick = () => modalDone($("modalInput").style.display === "none" ? true : $("modalInput").value);
$("modalCancel").onclick = () => modalDone(null);
$("modalMask").onclick = (e) => { if (e.target.id === "modalMask") modalDone(null); };
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    if (modalState) modalDone(null);
    else if ($("apMask").classList.contains("on")) closeAppearance();
  }
});
function localConfirm(title, msg, danger) { return localModal({ title, msg, danger: !!danger }); }
async function copyText(text, btn) {
  try { await navigator.clipboard.writeText(text); }
  catch { const ta = document.createElement("textarea"); ta.value = text; document.body.appendChild(ta); ta.select(); document.execCommand("copy"); ta.remove(); }
  if (btn) { const old = btn.textContent; btn.textContent = "✓"; setTimeout(() => (btn.textContent = old), 1400); }
  toast(t("copied"), "ok");
}

/* ── Tabs & Segmented Helpers ── */
function markSeg(id, val) {
  document.querySelectorAll("#" + id + " button").forEach((b) => b.classList.toggle("on", (b.dataset.v ?? b.dataset.g) === String(val)));
}
function segValue(id) {
  const on = document.querySelector("#" + id + " button.on");
  return on ? on.dataset.v : "";
}
function switchTab(name) {
  document.querySelectorAll("#tabs button").forEach((b) => b.classList.toggle("on", b.dataset.tab === name));
  document.querySelectorAll(".tabpane").forEach((p) => p.classList.toggle("on", p.id === "pane-" + name));
  try { localStorage.setItem("panelTab", name); } catch {}
}
function jumpToSettings(anchorId) {
  switchTab("settings");
  setTimeout(() => { const el = $(anchorId); if (el) el.scrollIntoView({ behavior: "smooth", block: "start" }); }, 60);
}
try { const savedTab = localStorage.getItem("panelTab"); if (savedTab && $("pane-" + savedTab)) switchTab(savedTab); } catch {}

/* ── 更新进度渲染 ── */
const PIPELINE_STAGES = ["checking", "downloading", "verifying", "draining", "extracting", "swapping", "restarting", "health-check"];
function stageLabel(st) {
  if (st === "health-check") return t("stage_health");
  return t("stage_" + st);
}
function inFlightText(u) { return stageLabel(u.stage) + (u.msg ? " · " + tMsg(u.msg) : ""); }
function lastUpdateText(lu, currentLocal) {
  let msg = tMsg(lu.message);
  if (lu.ok && lu.message && lu.message.key === "upToDateWith" && lu.from && currentLocal && lu.from !== currentLocal) {
    msg = tMsg({ key: "upToDateThen", args: [lu.from, currentLocal] });
  }
  return t("last") + new Date(lu.at).toLocaleString() + " " + (lu.ok ? "✓" : (lu.cancelled ? "⊘" : "✗")) + " " + msg;
}

function renderDownloadProgress(inFlight) {
  const wrap = $("dlProgressWrap");
  const stepper = $("dlStepper");
  const fill = $("dlProgressFill");
  const meta = $("dlProgressMeta");
  const fb = $("dlFallbackNote");
  if (!wrap || !fill || !meta) return;
  if (!inFlight) {
    wrap.style.display = "none";
    fill.classList.remove("indet");
    fill.style.width = "0%";
    meta.innerHTML = "";
    if (fb) fb.style.display = "none";
    return;
  }
  wrap.style.display = "flex";
  // Stepper
  const curIdx = PIPELINE_STAGES.indexOf(inFlight.stage);
  if (stepper) {
    stepper.innerHTML = PIPELINE_STAGES.map((st, idx) => {
      const cls = idx < curIdx ? "done" : (idx === curIdx ? "active" : "");
      return '<span class="step-chip ' + cls + '">' + (idx < curIdx ? "✓ " : "") + escH(stageLabel(st)) + "</span>";
    }).join("");
  }
  const p = inFlight.stage === "downloading" ? inFlight.progress : null;
  if (p) {
    if (p.percent != null && Number.isFinite(p.percent)) {
      fill.classList.remove("indet");
      fill.style.width = Math.max(0, Math.min(100, p.percent)) + "%";
    } else {
      fill.style.width = "";
      fill.classList.add("indet");
    }
    const parts = [];
    if (p.percent != null) parts.push('<span class="dl-pct">' + p.percent + "%</span>");
    const sizeText = p.totalBytes
      ? fmtBytes(p.downloadedBytes || 0) + " / " + fmtBytes(p.totalBytes)
      : (p.downloadedBytes > 0 ? fmtBytes(p.downloadedBytes) : t("dlPreparing"));
    parts.push("<span>" + escH(sizeText) + "</span>");
    if (p.speedBytesPerSec != null && p.speedBytesPerSec > 0) parts.push("<span>" + escH(fmtBytes(p.speedBytesPerSec)) + "/s</span>");
    if (p.etaSeconds != null && p.etaSeconds > 0) parts.push("<span>" + escH(t("dlEta").replace("{0}", fmtEta(p.etaSeconds))) + "</span>");
    const engLabel = (p.source === "aria2c" ? "aria2c" : "Node") + (p.connections ? " · " + t("dlConn").replace("{0}", String(p.connections)) : "");
    parts.push('<span class="dl-tag">' + escH(engLabel) + "</span>");
    if (p.proxyBypassed) parts.push('<span class="dl-tag bypass">' + escH(t("dlBypass")) + "</span>");
    else parts.push('<span class="dl-tag' + (p.usingProxy ? " proxy" : "") + '">' + escH(p.usingProxy ? t("dlProxy") : t("dlDirect")) + "</span>");
    meta.innerHTML = parts.join("");
    if (fb) {
      if (p.fallbackReason) {
        fb.style.display = "block";
        fb.textContent = t("dlFallbackTip").replace("{0}", p.fallbackReason);
      } else {
        fb.style.display = "none";
      }
    }
  } else {
    fill.style.width = "";
    fill.classList.add("indet");
    const proxyTag = '<span class="dl-tag' + (inFlight.usingProxy ? " proxy" : "") + '">' + escH(inFlight.usingProxy ? t("dlProxy") : t("dlDirect")) + "</span>";
    meta.innerHTML = '<span class="dl-pct">' + escH(inFlightText(inFlight)) + "</span>" + (inFlight.usingProxy !== undefined ? proxyTag : "");
    if (fb) fb.style.display = "none";
  }
}

/* ── 主状态渲染 ── */
function proxyBadgeLabel(px) {
  if (!px) return t("srcDirect");
  if (px.effectiveSource === "panel") return t("srcPanel") + " · " + (px.effectiveUrl || "").replace(/^https?:\\/\\//, "");
  if (px.effectiveSource === "env") return (px.effectiveEnvKey || "ENV") + " · " + (px.effectiveUrl || "").replace(/^https?:\\/\\//, "");
  return t("srcDirect");
}

function renderStatus(s) {
  LAST_STATUS = s;
  // Status toolbar
  $("mainStatus").innerHTML =
    pill(s.main.running ? "ok" : "bad", s.main.running ? (t("running") + " " + s.main.pid) : t("stopped")) +
    pill(s.main.healthy ? "ok" : "bad", s.main.healthy ? t("healthy") : t("unhealthy")) +
    (s.main.staleBuild ? pill("warn", t("stale")) : "") +
    '<span class="mut num">' + escH(t("ver") + " " + (s.main.version || "?")) +
    (s.main.uptimeSeconds != null ? " · " + escH(t("uptime") + fmtUptime(s.main.uptimeSeconds)) : "") + "</span>";

  // Quick strip
  $("qsProxyVal").textContent = proxyBadgeLabel(s.proxy);
  const auto = s.autoUpdate || {};
  const wdNames = t("weekdayNames");
  $("qsAutoVal").textContent = auto.enabled
    ? ((auto.freq === "weekly" ? (t("everyWeek") + (wdNames[Number(auto.weekday)] || "")) : t("every")) + " " + (auto.time || "04:30"))
    : t("autoOff");
  $("qsEngineVal").textContent = s.panel && s.panel.aria2c ? "aria2c (16)" : "Node";

  // Version badges
  const vb = [];
  if (s.update.inFlight) vb.push(pill("accent", inFlightText(s.update.inFlight)));
  else if (!s.update.latestVersion) vb.push(pill("warn", t("unknownLatest")));
  else if (s.update.updateAvailable) vb.push(pill("warn", t("updatable")));
  else vb.push(pill("ok", t("upToDate")));
  $("versionBadges").innerHTML = vb.join("");

  // Version compare row（更新重启/健康检查期间，优先显示 inFlight.from → inFlight.to，避免磁盘已换版但旧进程仍存活时显示「当前 1.8.9 → 最新 1.8.9」造成困惑）
  const relLink = s.update.releaseUrl
    ? '<a href="' + escH(s.update.releaseUrl) + '" target="_blank" rel="noopener">GitHub Release v' + escH(s.update.latestVersion || "") + "</a>"
    : "GitHub Releases";
  const sizeHint = s.update.releaseSize ? " · " + fmtBytes(s.update.releaseSize) : "";
  const pxHint = s.proxy && s.proxy.active ? t("dlProxy") : t("dlDirect");
  const fromVer = (s.update.inFlight && s.update.inFlight.from) ? s.update.inFlight.from : (s.update.localVersion || "?");
  const toVer = (s.update.inFlight && s.update.inFlight.to) ? s.update.inFlight.to : (s.update.latestVersion || "—");
  const fromLbl = s.update.inFlight ? t("running") : t("local");
  const toLbl = s.update.inFlight ? (LANG === "zh" ? "目标" : "Target") : t("latest");
  const isUpToDateView = !s.update.inFlight && !s.update.updateAvailable && Boolean(s.update.latestVersion);
  const verRel = s.update.versionRelation || (s.update.localVersion === s.update.latestVersion ? "equal" : "unknown");
  let verCompareHtml;
  if (isUpToDateView) {
    const note = verRel === "ahead"
      ? t("aheadOfLatest").replace("{0}", s.update.latestVersion)
      : t("sameAsLatest");
    const wrappedNote = LANG === "zh" ? "（" + note + "）" : "(" + note + ")";
    verCompareHtml =
      '<div class="ver-compare">' +
        '<span class="mut">' + escH(t("local")) + '</span><span class="ver-num">' + escH(s.update.localVersion || "?") + "</span>" +
        '<span class="ver-same-note">' + escH(wrappedNote) + "</span>" +
      "</div>";
  } else if (!s.update.inFlight && !s.update.latestVersion) {
    verCompareHtml =
      '<div class="ver-compare">' +
        '<span class="mut">' + escH(t("local")) + '</span><span class="ver-num">' + escH(s.update.localVersion || "?") + "</span>" +
        '<span class="ver-same-note">· ' + escH(t("unknownLatest")) + "</span>" +
      "</div>";
  } else {
    verCompareHtml =
      '<div class="ver-compare">' +
        '<span class="mut">' + escH(fromLbl) + '</span><span class="ver-num">' + escH(fromVer) + "</span>" +
        '<span class="ver-arrow">' + svg("arrowRight") + "</span>" +
        '<span class="mut">' + escH(toLbl) + '</span><span class="ver-num">' + escH(toVer) + "</span>" +
      "</div>";
  }
  $("versionRow").innerHTML = verCompareHtml +
    '<div class="ver-meta"><span>' + relLink + escH(sizeHint) + "</span> · <span>" + escH(pxHint) + "</span></div>";

  // Progress box & buttons
  renderDownloadProgress(s.update.inFlight);
  $("btnUpdate").disabled = Boolean(s.update.inFlight || !s.update.updateAvailable);
  $("btnUpdateLabel").textContent = s.update.updateAvailable && s.update.latestVersion
    ? t("btnUpdateTo").replace("{0}", s.update.latestVersion)
    : t("btnUpdate");
  const cancelBtn = $("btnCancelUpdate");
  if (cancelBtn) {
    const canCancel = Boolean(s.update.inFlight && s.update.inFlight.cancellable);
    cancelBtn.style.display = canCancel ? "" : "none";
    cancelBtn.disabled = false;
  }

  // Error / last update alert（区分「真实未达成目标的失败」与「当前已恢复正常的过期失败」）
  const alertEl = $("updateAlert");
  const updateMsgEl = $("updateMsg");
  const lastRecWrap = $("lastRecordWrap");
  const lastRecSum = $("lastRecordSummary");
  const lastRecMsg = $("lastRecordMsg");
  const lastRecMeta = $("lastRecordMeta");
  const lu = s.update.last;
  const staleFail = Boolean(s.update.staleFailure);
  if (lastRecWrap) lastRecWrap.style.display = "none";
  if (lu && lu.at && !s.update.inFlight) {
    const whenText = new Date(lu.at).toLocaleString();
    if (!lu.ok && !lu.cancelled) {
      if (staleFail) {
        alertEl.style.display = "none";
        updateMsgEl.textContent = "";
        if (lastRecWrap && lastRecSum && lastRecMsg && lastRecMeta) {
          lastRecWrap.style.display = "block";
          lastRecSum.textContent = t("lastRecordStale").replace("{0}", whenText);
          lastRecMsg.textContent = tMsg(lu.message);
          const runningVer = s.main.version || s.update.localVersion || "?";
          lastRecMeta.textContent = lu.from && lu.to
            ? t("lastRecordAttempt").replace("{0}", lu.from).replace("{1}", lu.to).replace("{2}", runningVer)
            : t("lastRecordAttemptSimple").replace("{0}", runningVer);
        }
      } else {
        const rangeSuffix = lu.from && lu.to
          ? (LANG === "zh" ? "（" + lu.from + " → " + lu.to + "）" : " (" + lu.from + " → " + lu.to + ")")
          : "";
        updateMsgEl.textContent = t("lastFailAt").replace("{0}", whenText) + rangeSuffix;
        alertEl.style.display = "flex";
        alertEl.className = "alert err";
        alertEl.innerHTML = '<span class="alert-msg">' + escH(tMsg(lu.message)) + "</span>" +
          (s.update.updateAvailable ? '<button class="btn sm danger" onclick="runUpdate()">' + escH(t("retry")) + "</button>" : "");
      }
    } else if (lu.cancelled) {
      updateMsgEl.textContent = t("lastCancelAt").replace("{0}", whenText);
      alertEl.style.display = "flex";
      alertEl.className = "alert warn";
      alertEl.innerHTML = '<span class="alert-msg">' + escH(t("cancelled")) + "</span>";
    } else {
      updateMsgEl.textContent = lastUpdateText(lu, s.update.localVersion);
      alertEl.style.display = "none";
    }
  } else {
    updateMsgEl.textContent = "";
    alertEl.style.display = "none";
    if (!s.update.inFlight && s.update.latestError) {
      alertEl.style.display = "flex";
      alertEl.className = "alert warn";
      alertEl.innerHTML = '<span class="alert-msg">' + escH(s.update.latestError) + "</span>";
    }
  }

  // Settings: Proxy (don't overwrite user edits while typing)
  const px = s.proxy || {};
  const pPill = $("proxyModePill");
  if (pPill) {
    pPill.className = "pill " + (px.active ? "ok" : "");
    pPill.innerHTML = '<span class="dot"></span>' + escH(px.active ? (px.effectiveSource === "env" ? (px.effectiveEnvKey || "ENV") : t("dlProxy")) : t("dlDirect"));
  }
  if (!proxyDirty) {
    currentProxyMode = px.mode || "direct";
    markSeg("proxyModeSeg", currentProxyMode);
    $("proxyUrl").value = px.url || "";
    $("proxyNoProxy").value = px.noProxy || "";
    updateProxyFieldVisibility();
  }
  $("proxyCredHint").textContent = px.hasCredentials ? t("proxyCredSaved") : "";
  $("proxyEffSource").textContent = px.effectiveSource === "panel" ? t("srcPanel") : (px.effectiveSource === "env" ? (t("srcEnv") + " (" + px.effectiveEnvKey + ")") : t("srcDirect"));
  $("proxyEffAddr").textContent = px.effectiveUrl || "—";
  $("proxyEnvProbe").textContent = px.envDetected ? t("proxyEnvFound").replace("{0}", px.envDetectedKey + " = " + px.envDetectedUrl) : t("proxyEnvNone");

  // Settings: Auto-update
  $("autoEnabled").checked = !!auto.enabled;
  const freq = auto.freq || "daily";
  const wd = String(auto.weekday ?? 3);
  markSeg("autoFreq", freq);
  markSeg("autoWeekday", wd);
  $("autoWeekdayWrap").style.display = freq === "weekly" ? "" : "none";
  $("autoTime").value = auto.time || "04:30";
  $("autoNext").textContent = auto.enabled && auto.nextRunMs ? (new Date(auto.nextRunMs).toLocaleString()) : "";

  // Settings: Env paths
  const envRows = [
    [t("envPanelVer"), "v" + (s.panel?.version || "?")],
    [t("envListen"), (s.panel?.host || "127.0.0.1") + ":" + (s.panel?.port || 20125)],
    [t("envEngine"), s.panel?.aria2c ? "aria2c (16 threads + fallback Node)" : "Node native (aria2c not found)"],
    [t("envSrc"), s.paths?.srcDir || "—"],
    [t("envData"), s.paths?.dataDir || "—"],
    [t("envStaging"), s.paths?.staging || "—"],
  ];
  $("envKv").innerHTML = envRows.map((r) => '<div class="kv"><b>' + escH(r[0]) + '</b><span class="mono" title="' + escH(r[1]) + '">' + escH(r[1]) + "</span></div>").join("");

  // Ops: Lifecycle auth
  renderAuth(s.lifecycle || { authorized: false });

  // Dynamic polling
  if (s.update.inFlight) scheduleRefresh(s.update.inFlight.stage === "downloading" ? 1000 : 2500);
  else if (refreshTimer) { clearTimeout(refreshTimer); refreshTimer = null; }
}

function scheduleRefresh(ms) {
  if (refreshTimer) { clearTimeout(refreshTimer); refreshTimer = null; }
  refreshTimer = setTimeout(() => refresh(false), ms);
}

async function refresh(manual = false) {
  try {
    const s = await jget("/api/status");
    renderStatus(s);
    if (manual) toast(t("refresh") + " ✓", "ok");
  } catch (e) {
    $("mainStatus").innerHTML = pill("bad", e.message || "error");
  }
}

/* ── Update actions ── */
async function checkUpdate() {
  const btn = $("btnCheck");
  if (btn) { btn.disabled = true; btn.classList.add("busy"); }
  $("updateMsg").textContent = t("checking");
  try {
    const r = await jget("/api/update/check");
    if (r.error) {
      toast(r.error, "bad");
      $("updateMsg").textContent = r.error;
    } else {
      const msg = "latest " + r.latestVersion + " · " + (r.updateAvailable ? t("updatable") : t("upToDate"));
      $("updateMsg").textContent = msg;
      toast(msg, r.updateAvailable ? "warn" : "ok");
    }
  } catch (e) {
    toast(t("recheckFailed"), "bad");
  } finally {
    if (btn) { btn.disabled = false; btn.classList.remove("busy"); }
  }
  refresh(false);
}
async function runUpdate() {
  $("btnUpdate").disabled = true;
  const r = await jpost("/api/update/run");
  if (!r.ok && r.data && r.data.error) toast(r.data.error, "bad");
  refresh(false);
}
async function cancelUpdate() {
  const btn = $("btnCancelUpdate");
  if (btn) btn.disabled = true;
  toast(t("cancelling"));
  const r = await jpost("/api/update/cancel");
  if (r.ok) toast(t("cancelSent"), "warn");
  else { toast((r.data && r.data.error) || t("recheckFailed"), "bad"); if (btn) btn.disabled = false; }
  refresh(false);
}

/* ── Offline Upload ── */
function onFilePick() {
  const f = $("fileInput").files[0];
  $("fileName").textContent = f ? f.name + " (" + Math.round(f.size / 1048576) + "MB)" : t("noFile");
}
async function uploadInstall() {
  const f = $("fileInput").files[0];
  if (!f) { toast(t("pickFirst"), "warn"); return; }
  toast(t("uploading"));
  const r = await fetch("/api/update/upload", { method: "PUT", headers: { "content-type": "application/octet-stream", ...authHeaders }, body: f });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { toast("Upload failed: " + (j.error || r.status), "bad"); return; }
  const ok = await localConfirm(t("uploadBtn"), "OK (" + j.kind + ", " + Math.round(j.size / 1048576) + "MB) → " + t("uploadHint"), true);
  if (!ok) return;
  await jpost("/api/install", { file: j.file });
  toast(t("installSent"), "ok");
  refresh(false);
}

/* ── Proxy Settings ── */
function updateProxyFieldVisibility() {
  $("proxyUrlField").style.display = currentProxyMode === "custom" ? "flex" : "none";
  $("proxyNoProxyField").style.display = currentProxyMode === "direct" ? "none" : "flex";
}
function setProxyMode(mode) {
  currentProxyMode = mode;
  proxyDirty = true;
  markSeg("proxyModeSeg", mode);
  updateProxyFieldVisibility();
  $("proxyUrlErr").classList.remove("show");
}
function clearProxyUrl() {
  $("proxyUrl").value = "";
  proxyDirty = true;
  $("proxyUrlErr").classList.remove("show");
}
$("proxyUrl").addEventListener("input", () => { proxyDirty = true; $("proxyUrlErr").classList.remove("show"); });
$("proxyNoProxy").addEventListener("input", () => { proxyDirty = true; });

function clientValidateProxyUrl(raw) {
  const s = (raw || "").trim();
  if (!s) return "";
  if (/\\s/.test(s)) return "代理地址不能包含空格";
  try {
    const u = new URL(s);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "仅支持 http:// 或 https:// 代理";
    if (!u.hostname) return "缺少主机名";
    return "";
  } catch {
    return "格式无效，示例：http://127.0.0.1:7890";
  }
}

async function saveProxy() {
  const urlVal = $("proxyUrl").value.trim();
  if (currentProxyMode === "custom" && urlVal) {
    const err = clientValidateProxyUrl(urlVal);
    if (err) { $("proxyUrlErr").textContent = err; $("proxyUrlErr").classList.add("show"); return; }
  }
  const btn = $("btnSaveProxy"); btn.disabled = true;
  try {
    const r = await jpost("/api/settings", { proxy: { mode: currentProxyMode, url: urlVal, noProxy: $("proxyNoProxy").value } });
    if (!r.ok) {
      $("proxyUrlErr").textContent = (r.data && r.data.error) || t("recheckFailed");
      $("proxyUrlErr").classList.add("show");
      return;
    }
    proxyDirty = false;
    toast(t("proxySaved"), "ok");
    refresh(false);
  } finally { btn.disabled = false; }
}

async function testProxy() {
  const urlVal = $("proxyUrl").value.trim();
  if (currentProxyMode === "custom" && urlVal) {
    const err = clientValidateProxyUrl(urlVal);
    if (err) { $("proxyUrlErr").textContent = err; $("proxyUrlErr").classList.add("show"); return; }
  }
  const btn = $("btnTestProxy"), out = $("proxyTestResult");
  btn.disabled = true; btn.classList.add("busy");
  out.textContent = t("testing"); out.style.color = "var(--text-3)";
  try {
    const r = await jpost("/api/proxy/test", { proxy: { mode: currentProxyMode, url: urlVal, noProxy: $("proxyNoProxy").value } });
    const d = r.data || {};
    if (d.ok) {
      const msg = t("testOk").replace("{0}", String(d.latencyMs ?? "?")).replace("{1}", d.version || "?");
      out.textContent = msg; out.style.color = "var(--ok)";
      toast(msg, "ok");
    } else {
      const msg = t("testFail").replace("{0}", d.error || "unknown");
      out.textContent = msg; out.style.color = "var(--err)";
      toast(msg, "bad");
    }
  } finally {
    btn.disabled = false; btn.classList.remove("busy");
  }
}

/* ── Auto-update Settings ── */
function setFreq(val) { markSeg("autoFreq", val); saveAuto(); }
function setWeekday(val) { markSeg("autoWeekday", val); saveAuto(); }
async function saveAuto() {
  const r = await jpost("/api/settings", { autoUpdate: {
    enabled: $("autoEnabled").checked,
    freq: segValue("autoFreq") || "daily",
    time: $("autoTime").value || "04:30",
    weekday: Number(segValue("autoWeekday") || 3),
  } });
  if (r.ok) toast(t("saved"), "ok"); else toast(t("recheckFailed"), "bad");
  refresh(false);
}

/* ── Ops & Auth ── */
const GRANT_CMD = "echo '10router ALL=(root) NOPASSWD: /usr/local/bin/appcenter-cli' | sudo tee /etc/sudoers.d/10router-lifecycle\\nsudo chmod 440 /etc/sudoers.d/10router-lifecycle";
function renderAuth(lc) {
  const box = $("authBox");
  if (lc.authorized) {
    box.innerHTML = '<div class="auth-card ok"><div class="row">' + pill("ok", t("authOk")) + '<span class="dim">' + escH(t("authOkDesc")) + '</span><span class="spacer"></span><button class="btn sm" onclick="recheckAuth(this)">' + escH(t("recheck")) + "</button></div></div>";
    return;
  }
  box.innerHTML = '<div class="auth-card">' +
    '<div class="row">' + pill("warn", t("authNo")) + '<span class="dim">' + escH(t("authNoDesc")) + "</span></div>" +
    '<div class="auth-steps">' + escH(t("authSteps")).replace(/\\n/g, "<br>") + "</div>" +
    '<div class="auth-cmd"><code>' + escH(GRANT_CMD).replace(/\\n/g, "<br>") + '</code><button class="btn sm" onclick="copyText(GRANT_CMD, this)">' + escH(t("copy")) + "</button></div>" +
    '<div class="row" style="margin-top:8px"><button class="btn sm" onclick="recheckAuth(this)">' + escH(t("recheck")) + "</button></div></div>";
}
async function recheckAuth(btn) {
  if (btn) btn.disabled = true;
  try {
    const r = await jpost("/api/auth/recheck");
    const d = r.data || {};
    if (d.lifecycle && d.lifecycle.authorized) toast(t("authOk"), "ok");
    else if (d.sudo && d.sudo.authorized) toast(t("sudoDetected"), "ok");
    else toast(t("authNo"), "warn");
  } catch { toast(t("recheckFailed"), "bad"); }
  if (btn) btn.disabled = false;
  refresh(false);
}
async function restartMain() {
  const ok = await localConfirm(t("confirmRestartT"), t("confirmRestartM"), true);
  if (!ok) return;
  toast(t("restartSent"));
  await jpost("/api/main/restart");
  refresh(false);
}
async function restartPanel() {
  const ok = await localConfirm(t("confirmRestartPanelT"), t("confirmRestartPanelM"), true);
  if (!ok) return;
  await jpost("/api/panel/restart");
  toast(t("panelRestartSent"));
  setTimeout(() => location.reload(), 12000);
}

/* ── Logs ── */
const LOG_STAGE_T = { boot: "plogBoot", crash: "plogCrash", http: "plogHttp", ops: "plogOps", schedule: "plogSchedule", update: "plogUpdate" };
const LOG_STAGE_CLASS = { boot: "mut", crash: "bad", http: "bad", ops: "ok", schedule: "warn", update: "ok" };
function setLogFile(f) {
  logFile = f;
  markSeg("logFileSeg", f);
  $("logDate").style.display = f === "app" ? "" : "none";
  if (f === "app") { logDates = []; renderDateOptions(); }
  loadLogs();
}
function setLogQuick(g) {
  logQuickGrep = g;
  markSeg("logQuickSeg", g);
  $("logFilter").value = "";
  loadLogs();
}
let filterDebounce = null;
$("logFilter").addEventListener("input", () => {
  clearTimeout(filterDebounce);
  filterDebounce = setTimeout(() => {
    const v = $("logFilter").value.trim();
    logQuickGrep = v;
    markSeg("logQuickSeg", v ? "__none__" : "");
    loadLogs();
  }, 260);
});
function renderDateOptions() {
  const sel = $("logDate"); if (!sel) return;
  const prev = sel.value;
  sel.innerHTML = '<option value="">' + escH(t("logAllDates")) + "</option>" + logDates.map((d) => '<option value="' + d + '">' + d + "</option>").join("");
  if (prev && logDates.includes(prev)) sel.value = prev;
}
function scrollLogsBottom() { const box = $("logBox"); if (box) box.scrollTop = box.scrollHeight; }
function toggleLogAuto() {
  clearInterval(logAutoTimer);
  if ($("logAuto").checked) logAutoTimer = setInterval(loadLogs, 5000);
}
async function loadLogs() {
  const box = $("logBox"); if (!box) return;
  const f = logQuickGrep || ($("logFilter") ? $("logFilter").value.trim() : "");
  const n = $("logLines") ? $("logLines").value : 200;
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
  try {
    if (logFile === "panel") {
      const r = await jget("/api/panel-log?lines=" + n + (f ? "&filter=" + encodeURIComponent(f) : ""));
      if (!r || !r.events || !r.events.length) { box.className = "loglist"; box.innerHTML = '<span class="mut">' + escH(t("logEmpty")) + "</span>"; return; }
      box.className = "loglist";
      box.innerHTML = r.events.map((ev) => {
        const at = new Date(ev.at).toLocaleTimeString();
        const cls = LOG_STAGE_CLASS[ev.stage] || "mut";
        let text = tMsg(ev.text);
        const sm = typeof text === "string" && ev.stage === "update" ? text.match(/^(\\w+)(?::\\s*(.*))?$/) : null;
        if (sm && sm[1] !== "FAILED" && sm[1] !== "rollback" && sm[1] !== "CANCELLED" && I18N[LANG]["stage_" + sm[1]] !== undefined) {
          text = sm[2] ? t("stage_" + sm[1]) + " · " + sm[2] : t("stage_" + sm[1]);
        }
        if (typeof text === "string" && (text.includes("schedWindow") || text.includes("schedRetry"))) {
          text = text.replace(/\\b(schedWindow|schedRetry)\\b/g, (w) => t(w));
        }
        return '<div class="logitem"><span class="lt">' + escH(at) + '</span><span class="ls ' + cls + '">' + escH(t(LOG_STAGE_T[ev.stage] || "plogOther")) + '</span><span class="lx">' + escH(text) + "</span></div>";
      }).join("");
      if (atBottom) scrollLogsBottom();
      return;
    }
    const dt = logFile === "app" && $("logDate") ? $("logDate").value : "";
    const r = await jget("/api/logs?file=" + encodeURIComponent(logFile) + "&lines=" + n + (f ? "&grep=" + encodeURIComponent(f) : "") + (dt ? "&date=" + encodeURIComponent(dt) : ""));
    if (logFile === "app" && Array.isArray(r.dates) && r.dates.join("|") !== logDates.join("|")) { logDates = r.dates; renderDateOptions(); }
    const lines = (r.text || "").split("\\n");
    box.className = "loglist lograw";
    box.innerHTML = lines.map((l) => {
      if (!l.trim()) return '<span class="rl diml"> </span>';
      const cls = /error|fail|exception|eaddrinuse|eacces|\\b429\\b|\\b5\\d\\d\\b/i.test(l) ? "errl" : /\\bwarn|🟠|🟡/i.test(l) ? "warnl" : "";
      return '<span class="rl ' + cls + '">' + escH(l) + "</span>";
    }).join("\\n") || '<span class="mut">' + escH(t("logEmpty")) + "</span>";
    if (atBottom) scrollLogsBottom();
  } catch {
    box.className = "loglist";
    box.innerHTML = '<span class="mut">' + escH(t("logEmpty")) + "</span>";
  }
}

document.addEventListener("click", (e) => {
  const btn = e.target.closest("button"); if (!btn) return;
  const ic = btn.querySelector("svg");
  if (ic && ic.innerHTML === ICONS.refresh) {
    ic.classList.remove("clickspin"); void ic.offsetWidth; ic.classList.add("clickspin");
    ic.addEventListener("animationend", () => ic.classList.remove("clickspin"), { once: true });
  }
});

applyIcons();
applyTheme(curTheme());
applyLang();
refresh(false);
setInterval(() => refresh(false), 15000);
</script></body></html>`;
}

// ── 启动 ──
if (require.main === module) {
  server.listen(PANEL_PORT, PANEL_HOST, () => {
    plog("boot", `panel listening on ${PANEL_HOST}:${PANEL_PORT} (main :${MAIN_PORT}, src ${SRC_DIR}, v${PANEL_VERSION})`);
    if (typeof process.getuid === "function" && process.getuid() === 0) {
      plog("ops", "warning: panel is running as root (expected package user 10router); file ownership may conflict with appcenter-cli");
    }
    startScheduler();
  });
  process.on("SIGTERM", () => { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 2000).unref(); });
  process.on("uncaughtException", (e) => plog("crash", `uncaught: ${e.stack || e.message}`));
  process.on("unhandledRejection", (e) => plog("crash", `unhandled rejection: ${e instanceof Error ? (e.stack || e.message) : String(e)}`));
}

module.exports = {
  server,
  loadSettings,
  saveSettings,
  performUpdate,
  installFromArchive,
  schedulerTick,
  reclaimOrphanUpdate,
  markScheduleOutcome,
  cancelCurrentUpdate,
  getEffectiveProxy,
  safeProxySummary,
  mergeProxyInput,
  renderUi,
  UPDATE_ORPHAN_MS,
};
