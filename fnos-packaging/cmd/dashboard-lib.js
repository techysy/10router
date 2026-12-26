"use strict";

// fnOS 管理面板的纯函数库（#97）。无依赖、可被 vitest 直接 import，
// 便于在不碰 NAS 的情况下钉死解析与判定逻辑。dashboard.js 是承载方。

// ── SemVer（与 src/shared/utils/semver.js 同一套语义）──
// 面板独立于主应用运行（cmd/ 下无 package.json、无依赖），这里保留一份
// 行为一致的实现；测试用例把两边的判定钉在同一批样例上。
function parseSemver(v) {
  if (typeof v !== "string" || !v.trim()) return null;
  const clean = v.trim().replace(/^v/i, "");
  const [core, ...preParts] = clean.split("-");
  const nums = core.split(".").map(Number);
  if (nums.some((n) => Number.isNaN(n))) return null;
  while (nums.length < 3) nums.push(0);
  return {
    major: nums[0],
    minor: nums[1],
    patch: nums[2],
    prerelease: preParts.length ? preParts.join("-") : null,
  };
}

function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa && !pb) return 0;
  if (!pa) return -1;
  if (!pb) return 1;
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;
  if (!pa.prerelease && pb.prerelease) return 1;
  if (pa.prerelease && !pb.prerelease) return -1;
  if (!pa.prerelease && !pb.prerelease) return 0;
  if (pa.prerelease === pb.prerelease) return 0;
  const an = pa.prerelease.split(".");
  const bn = pb.prerelease.split(".");
  const maxLen = Math.max(an.length, bn.length);
  for (let i = 0; i < maxLen; i += 1) {
    const ai = an[i];
    const bi = bn[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    const numA = Number(ai);
    if (!Number.isNaN(numA) && !Number.isNaN(Number(bi))) {
      if (numA !== Number(bi)) return numA - Number(bi);
    } else if (ai !== bi) {
      return ai < bi ? -1 : 1;
    }
  }
  return 0;
}

// ── 归档魔数：npm tgz 是 gzip，浏览器上传可能带 zip ──
// gzip: 1f 8b；zip: 50 4b（PK）。其余一律拒绝。
function detectArchiveMagic(buf) {
  if (!buf || buf.length < 2) return null;
  if (buf[0] === 0x1f && buf[1] === 0x8b) return "gzip";
  if (buf[0] === 0x50 && buf[1] === 0x4b) return "zip";
  return null;
}

// ── 每日 HH:mm 调度 ──
// 「到点触发 + 面板重启后错过的当日窗口补跑一次」语义：不追帧补多次，
// 只看 lastRunAt 的日期键是否落后于今天且当前时间已过槽点。
function parseHHmm(s) {
  if (typeof s !== "string") return null;
  const m = s.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return { h, m: min };
}

function dateKey(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function dailySlotMs(timeHHmm, nowMs) {
  const t = parseHHmm(timeHHmm);
  if (!t) return null;
  const d = new Date(nowMs);
  d.setHours(t.h, t.m, 0, 0);
  return d.getTime();
}

// 返回 true 表示此刻应触发（今日槽点已过 && 今天还没跑过）。
// lastRunAtMs 为 null/undefined 视作从未跑过 → 首次开启即会补跑一次。
function shouldRunDailySchedule(timeHHmm, nowMs, lastRunAtMs) {
  if (!parseHHmm(timeHHmm)) return false;
  const slot = dailySlotMs(timeHHmm, nowMs);
  if (nowMs < slot) return false;
  const today = dateKey(nowMs);
  const last = typeof lastRunAtMs === "number" && lastRunAtMs > 0 ? dateKey(lastRunAtMs) : null;
  return last !== today;
}

function nextDailyRunMs(timeHHmm, nowMs) {
  const slot = dailySlotMs(timeHHmm, nowMs);
  if (slot === null) return null;
  if (slot > nowMs) return slot;
  return slot + 24 * 60 * 60 * 1000;
}

// ── 每周档（#97 定时更新扩展）──
// sched = { freq: "daily" | "weekly", time: "HH:mm", weekday: 0..6 }。
// 0=周日 … 6=周六（与 Date.getDay 一致）。weekday 仅 weekly 档消费；
// 非法（越界/非数字）一律按「永不触发」处理，不静默回落到 daily——
// 配置错了就该显式坏掉，而不是变成每天跑。

function normalizeSchedule(sched) {
  const s = sched && typeof sched === "object" ? sched : {};
  const freq = s.freq === "weekly" ? "weekly" : "daily";
  const time = parseHHmm(s.time) ? s.time : "04:30";
  let weekday = null;
  if (freq === "weekly") {
    const n = Number(s.weekday);
    weekday = Number.isInteger(n) && n >= 0 && n <= 6 ? n : null;
  }
  return { freq, time, weekday };
}

function scheduleSlotMs(sched, nowMs) {
  const s = normalizeSchedule(sched);
  const slot = dailySlotMs(s.time, nowMs);
  if (s.freq === "daily") return { slot, due: null, valid: true };
  if (s.weekday === null) return { slot, due: false, valid: false };
  // 今天的槽点是否属于目标周几
  const due = new Date(nowMs).getDay() === s.weekday;
  return { slot, due, valid: true };
}

// 排水探测决策（issue #97 收尾）：自动更新重启会掐断在途/流式请求。
//   active <= 0（或字段缺失/非数值 = 旧版主应用） → 立即 proceed；
//   有活跃请求且窗口未到 → keep-waiting（轮询方继续等）；
//   窗口耗尽：定时轮 defer（走既有重试记账），手动轮 proceed（用户指令优先）。
function drainDecision({ active, waitedMs, maxWaitMs, trigger }) {
  const busy = Number.isFinite(Number(active)) && Number(active) > 0;
  if (!busy) return "proceed";
  const waited = Number.isFinite(waitedMs) ? waitedMs : 0;
  const max = Number.isFinite(maxWaitMs) && maxWaitMs > 0 ? maxWaitMs : 0;
  if (waited < max) return "keep-waiting";
  return trigger === "schedule" ? "defer" : "proceed";
}

// 每周档的触发判定：今天 == weekday && 槽点已过 && 今天没跑过。
// 复用 daily 的日期键去重——上周同 weekday 不影响本周判定。
function shouldRunSchedule(sched, nowMs, lastRunAtMs) {
  const s = normalizeSchedule(sched);
  if (!parseHHmm(s.time)) return false;
  const { slot, due, valid } = scheduleSlotMs(sched, nowMs);
  // due === null 是 daily（无周几概念，只看日期键）；false 才是 weekly 的「今天不是目标日」
  if (!valid || due === false) return false;
  if (nowMs < slot) return false;
  const today = dateKey(nowMs);
  const last = typeof lastRunAtMs === "number" && lastRunAtMs > 0 ? dateKey(lastRunAtMs) : null;
  return last !== today;
}

// 下次触达时间：daily = 明天槽点；weekly = 未来 7 天内第一个匹配 weekday
// 且在未来的槽点（今天匹配但已过 → 下周同天）。
function nextScheduleRunMs(sched, nowMs) {
  const s = normalizeSchedule(sched);
  if (s.freq === "daily") return nextDailyRunMs(s.time, nowMs);
  if (s.weekday === null) return null;
  for (let add = 0; add < 8; add++) {
    const d = new Date(nowMs + add * 24 * 60 * 60 * 1000);
    d.setHours(parseHHmm(s.time).h, parseHHmm(s.time).m, 0, 0);
    if (d.getDay() !== s.weekday) continue;
    const t = d.getTime();
    if (t > nowMs) return t;
  }
  return null;
}

// 重启后健康检查判定（防异步重启竞态误回滚）：
// restartMainDetached() 会先触发 appcenter-cli stop 再 start，stop 期间旧进程仍
// 会对 /api/health 返回 200。仅在健康且目标版本已上线（同版重装则要求 PID 已变）
// 时才返回 "ready"，否则返回 "wait" 继续轮询直到超时。
function restartHealthDecision({ healthy, currentVersion, expectedVersion, oldVersion, currentPid, oldPid }) {
  if (!healthy) return "wait";
  if (expectedVersion) {
    if (currentVersion !== expectedVersion) return "wait";
    if (oldVersion && oldVersion === expectedVersion && oldPid != null && (currentPid == null || currentPid === oldPid)) {
      return "wait";
    }
    return "ready";
  }
  if (oldPid != null && (currentPid == null || currentPid === oldPid)) return "wait";
  return "ready";
}

// ── sudo -l 折行解析 ──
// sudo -l 的长命令列表会折行，续行以反斜杠结尾且下一行行首带缩进；
// 必须先合并延续行再逐行匹配，否则白名单对不齐。
function mergeSudoFoldedLines(text) {
  if (typeof text !== "string") return [];
  const raw = text.split(/\r?\n/);
  const merged = [];
  for (const line of raw) {
    const prev = merged[merged.length - 1];
    const cont = prev !== undefined ? /(\\+)\s*$/.exec(prev) : null;
    if (cont && cont[1].length % 2 === 1) {
      // 上一条以奇数个反斜杠结尾 = 折行标记；本行（去首部缩进）接上去。
      // 本行若自身也以反斜杠结尾，下一轮迭代会继续合并（多级延续）。
      merged[merged.length - 1] = prev.replace(/\\+\s*$/, "") + line.replace(/^\s+/, "");
      continue;
    }
    merged.push(line);
  }
  return merged;
}

// 从 `sudo -n -l` 输出提取 NOPASSWD 白名单命令行（去掉行首 (user:group) 段）。
// 没有免密授权时返回空数组（面板提示需要先在 sudoers 里放行）。
function parseSudoList(text) {
  const lines = mergeSudoFoldedLines(text);
  const out = [];
  for (const line of lines) {
    if (/NOPASSWD/.test(line)) {
      out.push(line.trim().replace(/^\([^)]*\)\s*/, "").trim());
    }
  }
  return out;
}

// ── aria2c 参数与进度解析 ──
// 16 线程分段 + 断点续传；代理走 --all-proxy（aria2 自己完成 CONNECT+TLS，
// 不存在 Node 侧的握手坑）。stderr 归并进度输出并关闭 human-readable 以获得
// 精确字节数，便于前端进度条渲染与 60s 停滞看门狗判定。
function buildAria2Args({ url, out, proxy, threads = 16, userAgent = "" }) {
  const args = [
    "-c",
    `--split=${threads}`,
    `--max-connection-per-server=${threads}`,
    "-k1M",
    "--stderr=true",
    "--summary-interval=1",
    "--show-console-readout=true",
    "--human-readable=false",
    "--truncate-console-readout=false",
  ];
  if (userAgent) args.push(`--user-agent=${userAgent}`);
  if (proxy) args.push(`--all-proxy=${proxy}`);
  args.push("-d", out.dir, "-o", out.file, url);
  return args;
}

const SIZE_UNITS = {
  "": 1,
  B: 1,
  K: 1024,
  KI: 1024,
  KIB: 1024,
  M: 1024 ** 2,
  MI: 1024 ** 2,
  MIB: 1024 ** 2,
  G: 1024 ** 3,
  GI: 1024 ** 3,
  GIB: 1024 ** 3,
  T: 1024 ** 4,
  TI: 1024 ** 4,
  TIB: 1024 ** 4,
};

function parseSizeToBytes(raw) {
  if (typeof raw !== "string") return null;
  const m = raw.trim().match(/^(\d+(?:\.\d+)?)\s*([a-zA-Z]*)$/);
  if (!m) return null;
  const num = Number(m[1]);
  const unit = m[2].toUpperCase();
  if (!Number.isFinite(num) || !(unit in SIZE_UNITS)) return null;
  return Math.round(num * SIZE_UNITS[unit]);
}

function parseEtaToSeconds(raw) {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (!s) return null;
  let total = 0;
  let matched = false;
  const re = /(\d+)([dhms])/gi;
  let m;
  while ((m = re.exec(s)) !== null) {
    matched = true;
    const n = Number(m[1]);
    const u = m[2].toLowerCase();
    if (u === "d") total += n * 86400;
    else if (u === "h") total += n * 3600;
    else if (u === "m") total += n * 60;
    else if (u === "s") total += n;
  }
  return matched ? total : null;
}

// 解析 aria2c 控制台/摘要进度行，兼容 --human-readable=false（精确字节）
// 与 --human-readable=true（KiB/MiB/GiB）。例如：
//   [#1d3f7e 49152B/65536B(75%) CN:1 DL:41938B ETA:1s]
//   [#2089b0 12MiB/45MiB(26%) CN:16 DL:1.2MiB ETA:28s]
function parseAria2ProgressLine(line) {
  if (typeof line !== "string") return null;
  const clean = line.replace(/\x1b\[[0-9;]*m/g, "").trim();
  const m = clean.match(/^\[#[0-9a-f]+\s+([^\s/]+)\/([^\s(]+)\((\d+)%\)(.*)$/i);
  if (!m) return null;
  const downloadedBytes = parseSizeToBytes(m[1]);
  const totalBytes = parseSizeToBytes(m[2]);
  const rawPct = Number(m[3]);
  const tail = m[4] || "";
  if (downloadedBytes === null) return null;
  const cnMatch = tail.match(/\bCN:(\d+)/i);
  const dlMatch = tail.match(/\bDL:([^\s\]]+)/i);
  const etaMatch = tail.match(/\bETA:([^\s\]]+)/i);
  const speedBytesPerSec = dlMatch ? parseSizeToBytes(dlMatch[1]) : null;
  const etaSeconds = etaMatch ? parseEtaToSeconds(etaMatch[1]) : null;
  const validTotal = totalBytes !== null && totalBytes > 0 ? totalBytes : null;
  const percent = validTotal
    ? Math.max(0, Math.min(100, Math.round((downloadedBytes / validTotal) * 100)))
    : (Number.isFinite(rawPct) && rawPct >= 0 && rawPct <= 100 ? rawPct : null);
  return {
    downloadedBytes,
    totalBytes: validTotal,
    percent,
    speedBytesPerSec,
    etaSeconds,
    connections: cnMatch ? Number(cnMatch[1]) : null,
  };
}

// ── 解包产物定位与校验 ──
// npm tgz 解开后根目录是 package/，server 产物在 package/app/。
// 只认「custom-server.js + package.json 双存在」的目录，防呆：解到一半/结构变了直接判失败。
function findPayloadRoot(extractDir) {
  const fs = require("fs");
  const path = require("path");
  const candidates = [
    path.join(extractDir, "package", "app"),
    path.join(extractDir, "app"),
    extractDir,
  ];
  for (const dir of candidates) {
    try {
      if (
        fs.existsSync(path.join(dir, "custom-server.js")) &&
        fs.existsSync(path.join(dir, "package.json"))
      ) {
        return dir;
      }
    } catch {
      // 目录不可读 → 试下一个候选
    }
  }
  return null;
}

function readPayloadVersion(payloadDir) {
  const fs = require("fs");
  const path = require("path");
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(payloadDir, "package.json"), "utf8"));
    return typeof pkg.version === "string" ? pkg.version : null;
  } catch {
    return null;
  }
}

// ── GitHub Releases 更新源 ──
// fnOS fpk 与服务端热替换包（10router-server.tar.gz）随 tag 直接挂在 GitHub
// Release 上，完全独立于 npm 发布链路。
function githubLatestReleaseUrl(repo) {
  return `https://api.github.com/repos/${repo}/releases/latest`;
}

function isSafeHttpsUrl(urlStr) {
  try {
    return new URL(urlStr).protocol === "https:";
  } catch {
    return false;
  }
}

function parseGithubReleaseInfo(data, { assetName = "10router-server.tar.gz", checksumName = "SHA256SUMS-server.txt" } = {}) {
  if (!data || typeof data !== "object") return null;
  if (data.draft === true || data.prerelease === true) return null;
  const tagName = typeof data.tag_name === "string" ? data.tag_name.trim() : "";
  const version = tagName.replace(/^v/i, "");
  if (!version || !parseSemver(version)) return null;
  const assets = Array.isArray(data.assets) ? data.assets : [];
  const asset = assets.find((a) => a && a.name === assetName && isSafeHttpsUrl(a.browser_download_url));
  const checksumAsset = assets.find((a) => a && a.name === checksumName && isSafeHttpsUrl(a.browser_download_url));
  return {
    tagName,
    version,
    assetName,
    assetUrl: asset ? asset.browser_download_url : null,
    assetSize: asset && Number.isFinite(Number(asset.size)) ? Number(asset.size) : null,
    checksumUrl: checksumAsset ? checksumAsset.browser_download_url : null,
    releaseUrl: isSafeHttpsUrl(data.html_url) ? data.html_url : null,
  };
}

// 标准 `sha256sum` 格式：<64位hex>  <文件名> 或 <64位hex> *<文件名>（兼容 ./ 前缀）。
function parseSha256Sums(text, fileName) {
  if (typeof text !== "string" || !fileName) return null;
  const target = fileName.replace(/^\.\//, "");
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const m = line.match(/^([a-fA-F0-9]{64})\s+\*?(.+)$/);
    if (!m) continue;
    const entryName = m[2].trim().replace(/^\.\//, "");
    if (entryName === target) return m[1].toLowerCase();
  }
  return null;
}

// 统一的可更新判定（防降级、防本地版本缺失时误覆盖）：
// 仅当 local 与 latest 都可解析且 latest > local 时才允许更新。
function canUpdateVersion(local, latest) {
  if (!local || !latest) return false;
  if (!parseSemver(local) || !parseSemver(latest)) return false;
  return compareSemver(latest, local) > 0;
}

// ── npm 包 URL（保留导出供历史兼容测试；面板主流程已切 GitHub Releases）──
// scoped 包在 registry 路径里只编码 scope 分隔符（@techysy/10router → @techysy%2F10router）；
// npm CLI 同款形式，encodeURIComponent 会把 @ 也编掉（%40 虽可用但不规范）。
function npmLatestUrl(packageName) {
  return `https://registry.npmjs.org/${packageName.replace("/", "%2F")}/latest`;
}

function npmTarballUrl(packageName, version) {
  const short = packageName.replace(/^@[^/]+\//, "");
  return `https://registry.npmjs.org/${packageName}/-/${short}-${version}.tgz`;
}

module.exports = {
  parseSemver,
  compareSemver,
  canUpdateVersion,
  detectArchiveMagic,
  parseHHmm,
  dateKey,
  dailySlotMs,
  shouldRunDailySchedule,
  nextDailyRunMs,
  normalizeSchedule,
  shouldRunSchedule,
  nextScheduleRunMs,
  mergeSudoFoldedLines,
  parseSudoList,
  buildAria2Args,
  parseSizeToBytes,
  parseEtaToSeconds,
  parseAria2ProgressLine,
  findPayloadRoot,
  readPayloadVersion,
  githubLatestReleaseUrl,
  isSafeHttpsUrl,
  parseGithubReleaseInfo,
  parseSha256Sums,
  npmLatestUrl,
  npmTarballUrl,
  drainDecision,
  restartHealthDecision,
};
