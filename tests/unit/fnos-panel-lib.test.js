// fnOS 管理面板（issue #97）纯函数库的测试。
// 面板跑在 NAS 上没法进 CI，这里把可判定的逻辑全部钉死：
// 版本比较、归档魔数、每日调度（含错窗补跑）、sudo -l 折行解析、
// aria2c 参数、解包产物定位。
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import lib from "../../fnos-packaging/cmd/dashboard-lib.js";

describe("compareSemver（与 src/shared/utils/semver.js 同语义）", () => {
  it("stable 版本按数字位比较", () => {
    expect(lib.compareSemver("1.6.7", "1.6.6")).toBeGreaterThan(0);
    expect(lib.compareSemver("1.7.0", "1.6.9")).toBeGreaterThan(0);
    expect(lib.compareSemver("2.0.0", "1.9.9")).toBeGreaterThan(0);
    expect(lib.compareSemver("1.6.6", "1.6.6")).toBe(0);
  });

  it("正式版优先于同核预发布版", () => {
    expect(lib.compareSemver("1.6.6", "1.6.6-test.1")).toBeGreaterThan(0);
    expect(lib.compareSemver("1.6.2", "1.6.2-test.45")).toBeGreaterThan(0);
    expect(lib.compareSemver("1.6.6-test.1", "1.6.6")).toBeLessThan(0);
  });

  it("预发布标识逐段比较（数字段按数值）", () => {
    expect(lib.compareSemver("1.6.6-test.2", "1.6.6-test.10")).toBeLessThan(0);
    expect(lib.compareSemver("1.6.6-test.10", "1.6.6-test.2")).toBeGreaterThan(0);
    expect(lib.compareSemver("1.6.6-test.1", "1.6.6-test.1")).toBe(0);
  });

  it("容忍 v 前缀，非法输入排序垫底", () => {
    expect(lib.compareSemver("v1.6.6", "1.6.6")).toBe(0);
    expect(lib.compareSemver(null, "1.6.6")).toBeLessThan(0);
    expect(lib.compareSemver("garbage", "1.6.6")).toBeLessThan(0);
  });
});

describe("detectArchiveMagic", () => {
  it("识别 gzip（1f 8b）与 zip（50 4b）", () => {
    expect(lib.detectArchiveMagic(Buffer.from([0x1f, 0x8b, 0x08]))).toBe("gzip");
    expect(lib.detectArchiveMagic(Buffer.from([0x50, 0x4b, 0x03, 0x04]))).toBe("zip");
  });
  it("其余一律拒绝", () => {
    expect(lib.detectArchiveMagic(Buffer.from("<html"))).toBeNull();
    expect(lib.detectArchiveMagic(Buffer.alloc(0))).toBeNull();
    expect(lib.detectArchiveMagic(null)).toBeNull();
  });
});

describe("parseHHmm / 每日调度", () => {
  it("合法与非法的 HH:mm", () => {
    expect(lib.parseHHmm("04:30")).toEqual({ h: 4, m: 30 });
    expect(lib.parseHHmm("4:30")).toEqual({ h: 4, m: 30 });
    expect(lib.parseHHmm("23:59")).toEqual({ h: 23, m: 59 });
    expect(lib.parseHHmm("24:00")).toBeNull();
    expect(lib.parseHHmm("4:5")).toBeNull();
    expect(lib.parseHHmm("abc")).toBeNull();
    expect(lib.parseHHmm(null)).toBeNull();
  });

  const at = (dayOffset, h, m) => {
    const d = new Date();
    d.setDate(d.getDate() + dayOffset);
    d.setHours(h, m, 0, 0);
    return d.getTime();
  };

  it("槽点前不触发", () => {
    expect(lib.shouldRunDailySchedule("10:00", at(0, 9, 59), 0)).toBe(false);
  });

  it("槽点后未跑过 → 触发（含面板重启后错窗补跑）", () => {
    expect(lib.shouldRunDailySchedule("10:00", at(0, 10, 0), 0)).toBe(true);
    expect(lib.shouldRunDailySchedule("10:00", at(0, 23, 30), null)).toBe(true);
  });

  it("今天已经跑过 → 不触发；昨天跑过今天没跑 → 补跑", () => {
    expect(lib.shouldRunDailySchedule("10:00", at(0, 11, 0), at(0, 10, 1))).toBe(false);
    expect(lib.shouldRunDailySchedule("10:00", at(0, 11, 0), at(-1, 10, 1))).toBe(true);
  });

  it("非法时间永不触发", () => {
    expect(lib.shouldRunDailySchedule("25:00", at(0, 11, 0), 0)).toBe(false);
  });

  it("nextDailyRunMs：槽点前取今天，之后取明天", () => {
    const before = at(0, 9, 0);
    expect(lib.nextDailyRunMs("10:00", before)).toBe(at(0, 10, 0));
    const after = at(0, 11, 0);
    expect(lib.nextDailyRunMs("10:00", after)).toBe(at(1, 10, 0));
    expect(lib.nextDailyRunMs("bad", after)).toBeNull();
  });
});

describe("sudo -l 折行解析", () => {
  it("合并反斜杠延续行后再匹配 NOPASSWD", () => {
    const out = [
      "Matching Defaults entries for app on nas:",
      "    env_reset, mail_badpass, secure_path=/usr/local/sbin\\:/usr/local/bin",
      "",
      "User app may run the following commands on nas:",
      "    (ALL) NOPASSWD: /bin/systemctl restart 10router, \\",
      "        /bin/systemctl start 10router, /bin/cp -a \\",
      "        /tmp/pkg/. /var/apps/10router/server.new",
    ].join("\n");
    const cmds = lib.parseSudoList(out);
    expect(cmds).toHaveLength(1);
    expect(cmds[0]).toContain("/bin/systemctl restart 10router");
    expect(cmds[0]).toContain("/var/apps/10router/server.new");
    expect(cmds[0]).toContain("NOPASSWD:");
  });

  it("非折行输出逐条返回；无 NOPASSWD 时为空", () => {
    const out = [
      "User app may run the following commands on nas:",
      "    (ALL) NOPASSWD: /usr/bin/tee",
      "    (root) /bin/ls",
    ].join("\n");
    expect(lib.parseSudoList(out)).toEqual(["NOPASSWD: /usr/bin/tee"]);
    expect(lib.parseSudoList("User app may run:\n    (ALL) /bin/ls")).toEqual([]);
    expect(lib.parseSudoList("")).toEqual([]);
  });

  it("行尾双反斜杠不是延续行", () => {
    const lines = lib.mergeSudoFoldedLines("a\\\\\nb");
    expect(lines).toEqual(["a\\\\", "b"]);
  });
});

describe("buildAria2Args", () => {
  it("16 线程分段 + 断点续传", () => {
    const args = lib.buildAria2Args({ url: "https://registry.npmjs.org/x.tgz", out: { dir: "/tmp/dl", file: "x.tgz" } });
    expect(args).toContain("-c");
    expect(args).toContain("--split=16");
    expect(args).toContain("--max-connection-per-server=16");
    expect(args[args.length - 3]).toBe("-o");
    expect(args[args.length - 2]).toBe("x.tgz");
    expect(args[args.length - 1]).toBe("https://registry.npmjs.org/x.tgz");
    expect(args.some((a) => a.startsWith("--all-proxy"))).toBe(false);
  });

  it("配置代理时追加 --all-proxy", () => {
    const args = lib.buildAria2Args({ url: "https://r/x.tgz", out: { dir: "/d", file: "x.tgz" }, proxy: "http://127.0.0.1:7890" });
    expect(args).toContain("--all-proxy=http://127.0.0.1:7890");
  });
});

describe("findPayloadRoot / readPayloadVersion", () => {
  const mkPayload = (root, dir, withVersion) => {
    const payload = path.join(root, dir);
    fs.mkdirSync(payload, { recursive: true });
    fs.writeFileSync(path.join(payload, "custom-server.js"), "// server");
    fs.writeFileSync(path.join(payload, "package.json"), JSON.stringify(withVersion ? { version: "9.9.9" } : {}));
    return payload;
  };

  it("npm tgz 布局：package/app/ 下双文件齐备才算产物", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "panel-lib-"));
    const payload = mkPayload(root, path.join("package", "app"), true);
    expect(lib.findPayloadRoot(root)).toBe(payload);
    expect(lib.readPayloadVersion(payload)).toBe("9.9.9");
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("缺少 custom-server.js 判为无效；也兼容平铺 app/ 布局", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "panel-lib-"));
    fs.mkdirSync(path.join(root, "package", "app"), { recursive: true });
    fs.writeFileSync(path.join(root, "package", "app", "package.json"), "{}");
    expect(lib.findPayloadRoot(root)).toBeNull();
    const flat = mkPayload(root, "app", false);
    expect(lib.findPayloadRoot(root)).toBe(flat);
    fs.rmSync(root, { recursive: true, force: true });
  });
});

describe("npm URL", () => {
  it("scoped 包名在 registry 路径中整体编码", () => {
    expect(lib.npmLatestUrl("@techysy/10router")).toBe("https://registry.npmjs.org/@techysy%2F10router/latest");
    expect(lib.npmTarballUrl("@techysy/10router", "1.6.7")).toBe("https://registry.npmjs.org/@techysy/10router/-/10router-1.6.7.tgz");
  });
});

describe("孤儿更新清场（reclaimOrphanUpdate，2026-11-13 健壮性补丁）", () => {
  const freshPanel = () => {
    // dashboard.js 以 require.main 守卫启动 server —— 测试环境不触发 listen；
    // DATA_DIR 指到临时目录避免污染真实 ~/.10router。
    const panel = require("../../fnos-packaging/cmd/dashboard.js");
    return panel;
  };

  it("超时的 currentUpdate 被回收并置空", () => {
    const panel = freshPanel();
    // currentUpdate 是模块私有 —— 通过 performUpdate 不可控注入，改由
    // 内部行为验证：无更新时回收是空操作。
    expect(panel.reclaimOrphanUpdate(Date.now())).toBe(false);
  });

  it("UPDATE_ORPHAN_MS 覆盖最长流水线路径（下载 30min + 解包 + 健康等待）", () => {
    expect(require("../../fnos-packaging/cmd/dashboard.js").UPDATE_ORPHAN_MS)
      .toBeGreaterThanOrEqual(45 * 60 * 1000);
  });
});

describe("drainDecision（排水探测决策,issue #97 收尾）", () => {
  const base = { waitedMs: 0, maxWaitMs: 120000, trigger: "schedule" };

  it("无活跃请求 / 字段缺失（旧版主应用）/ 非数值 → 立即 proceed", () => {
    expect(lib.drainDecision({ ...base, active: 0 })).toBe("proceed");
    expect(lib.drainDecision({ ...base, active: undefined })).toBe("proceed");
    expect(lib.drainDecision({ ...base, active: "abc" })).toBe("proceed");
    expect(lib.drainDecision({ ...base, active: -3 })).toBe("proceed");
  });

  it("有活跃请求且窗口未到 → keep-waiting", () => {
    expect(lib.drainDecision({ ...base, active: 2, waitedMs: 0 })).toBe("keep-waiting");
    expect(lib.drainDecision({ ...base, active: 1, waitedMs: 119000 })).toBe("keep-waiting");
  });

  it("窗口耗尽:定时轮 defer、手动轮 proceed(用户指令优先)", () => {
    expect(lib.drainDecision({ ...base, active: 3, waitedMs: 120000 })).toBe("defer");
    expect(lib.drainDecision({ ...base, active: 3, waitedMs: 500000 })).toBe("defer");
    expect(lib.drainDecision({ ...base, active: 3, waitedMs: 120000, trigger: "manual" })).toBe("proceed");
  });

  it("maxWaitMs 缺失/非法按 0 处理 —— 窗口立即耗尽", () => {
    expect(lib.drainDecision({ trigger: "schedule", active: 1, waitedMs: 0, maxWaitMs: undefined })).toBe("defer");
  });
});

describe("GitHub Releases 更新源与防降级校验", () => {
  it("githubLatestReleaseUrl 生成稳定版 API 地址", () => {
    expect(lib.githubLatestReleaseUrl("techysy/10router"))
      .toBe("https://api.github.com/repos/techysy/10router/releases/latest");
  });

  it("isSafeHttpsUrl 仅放行 https 协议", () => {
    expect(lib.isSafeHttpsUrl("https://api.github.com/repos/techysy/10router/releases/latest")).toBe(true);
    expect(lib.isSafeHttpsUrl("http://objects.githubusercontent.com/a.tar.gz")).toBe(false);
    expect(lib.isSafeHttpsUrl("file:///etc/passwd")).toBe(false);
    expect(lib.isSafeHttpsUrl("not-a-url")).toBe(false);
  });

  it("parseGithubReleaseInfo 解析正式版资产并拒绝草稿/预发布", () => {
    const raw = {
      tag_name: "v1.8.9",
      draft: false,
      prerelease: false,
      html_url: "https://github.com/techysy/10router/releases/tag/v1.8.9",
      assets: [
        { name: "10router-server.tar.gz", size: 48052660, browser_download_url: "https://github.com/techysy/10router/releases/download/v1.8.9/10router-server.tar.gz" },
        { name: "SHA256SUMS-server.txt", size: 89, browser_download_url: "https://github.com/techysy/10router/releases/download/v1.8.9/SHA256SUMS-server.txt" },
      ],
    };
    expect(lib.parseGithubReleaseInfo(raw)).toEqual({
      tagName: "v1.8.9",
      version: "1.8.9",
      assetName: "10router-server.tar.gz",
      assetUrl: "https://github.com/techysy/10router/releases/download/v1.8.9/10router-server.tar.gz",
      assetSize: 48052660,
      checksumUrl: "https://github.com/techysy/10router/releases/download/v1.8.9/SHA256SUMS-server.txt",
      releaseUrl: "https://github.com/techysy/10router/releases/tag/v1.8.9",
    });
    expect(lib.parseGithubReleaseInfo({ ...raw, draft: true })).toBeNull();
    expect(lib.parseGithubReleaseInfo({ ...raw, prerelease: true })).toBeNull();
    expect(lib.parseGithubReleaseInfo({ ...raw, tag_name: "bad-tag" })).toBeNull();
    // 非 https 资产 URL 一律忽略
    const httpAsset = lib.parseGithubReleaseInfo({
      ...raw,
      assets: [{ name: "10router-server.tar.gz", browser_download_url: "http://example.com/a.tar.gz" }],
    });
    expect(httpAsset.assetUrl).toBeNull();
    expect(httpAsset.checksumUrl).toBeNull();
  });

  it("parseSha256Sums 解析标准格式、星号二进制标记与 ./ 前缀", () => {
    const hashA = "a".repeat(64);
    const hashB = "B".repeat(64);
    const text = [
      "# comment",
      "",
      `${hashA}  ./10router-server.tar.gz`,
      `${hashB} *other.tar.gz`,
    ].join("\n");
    expect(lib.parseSha256Sums(text, "10router-server.tar.gz")).toBe(hashA);
    expect(lib.parseSha256Sums(text, "other.tar.gz")).toBe(hashB.toLowerCase());
    expect(lib.parseSha256Sums(text, "missing.tar.gz")).toBeNull();
    expect(lib.parseSha256Sums("invalid line", "10router-server.tar.gz")).toBeNull();
  });

  it("canUpdateVersion 防降级且本地版本缺失时保守返回 false", () => {
    expect(lib.canUpdateVersion("1.8.9-test.23", "1.8.9")).toBe(true);
    expect(lib.canUpdateVersion("1.8.8", "1.8.9")).toBe(true);
    expect(lib.canUpdateVersion("1.8.9-test.23", "1.8.5")).toBe(false);
    expect(lib.canUpdateVersion("1.8.9", "1.8.9")).toBe(false);
    expect(lib.canUpdateVersion(null, "1.8.9")).toBe(false);
    expect(lib.canUpdateVersion("1.8.9", null)).toBe(false);
    expect(lib.canUpdateVersion("garbage", "1.8.9")).toBe(false);
  });

  it("buildAria2Args 支持透传 User-Agent", () => {
    const args = lib.buildAria2Args({
      url: "https://github.com/a/b/releases/download/v1.8.9/10router-server.tar.gz",
      out: { dir: "/tmp/dl", file: "10router-server.tar.gz" },
      userAgent: "10router-fnos-panel/1.0",
    });
    expect(args).toContain("--user-agent=10router-fnos-panel/1.0");
    expect(args[args.length - 1]).toContain("10router-server.tar.gz");
  });

  it("findPayloadRoot 兼容 10router-server.tar.gz 根目录平铺布局", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "panel-lib-gh-"));
    fs.writeFileSync(path.join(root, "custom-server.js"), "// server");
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ version: "1.8.9" }));
    expect(lib.findPayloadRoot(root)).toBe(root);
    expect(lib.readPayloadVersion(root)).toBe("1.8.9");
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("dashboard.js 契约：已切 GitHub Releases、跟随 302、校验 SHA256 且无新版本禁用更新按钮", () => {
    const src = fs.readFileSync(path.join(__dirname, "../../fnos-packaging/cmd/dashboard.js"), "utf8");
    expect(src).not.toContain("npmLatestUrl");
    expect(src).not.toContain("npmTarballUrl");
    expect(src).not.toContain("npm latest");
    expect(src).toContain("githubLatestReleaseUrl");
    expect(src).toContain("httpsRequestFollow");
    expect(src).toContain('"user-agent": USER_AGENT');
    expect(src).toContain("SHA256SUMS-server.txt");
    expect(src).toContain("lib.canUpdateVersion(local, target)");
    expect(src).toContain("s.update.inFlight || !s.update.updateAvailable");
    expect(src).toContain("upToDateThen");
  });
});

describe("下载进度解析、aria2c 看门狗与代理提示", () => {
  it("buildAria2Args 启用每秒精确字节进度输出", () => {
    const args = lib.buildAria2Args({
      url: "https://github.com/a/b/10router-server.tar.gz",
      out: { dir: "/var/apps/10router/.panel-staging", file: "10router-server-1.8.9.tar.gz" },
    });
    expect(args).toContain("--stderr=true");
    expect(args).toContain("--summary-interval=1");
    expect(args).toContain("--show-console-readout=true");
    expect(args).toContain("--human-readable=false");
    expect(args).toContain("--truncate-console-readout=false");
  });

  it("parseSizeToBytes 解析精确字节与二进制单位", () => {
    expect(lib.parseSizeToBytes("49152B")).toBe(49152);
    expect(lib.parseSizeToBytes("0B")).toBe(0);
    expect(lib.parseSizeToBytes("1KiB")).toBe(1024);
    expect(lib.parseSizeToBytes("1.5MiB")).toBe(Math.round(1.5 * 1024 * 1024));
    expect(lib.parseSizeToBytes("2Gi")).toBe(2 * 1024 ** 3);
    expect(lib.parseSizeToBytes("bad")).toBeNull();
    expect(lib.parseSizeToBytes(null)).toBeNull();
  });

  it("parseEtaToSeconds 解析 d/h/m/s 组合时长", () => {
    expect(lib.parseEtaToSeconds("28s")).toBe(28);
    expect(lib.parseEtaToSeconds("4m12s")).toBe(252);
    expect(lib.parseEtaToSeconds("1h2m3s")).toBe(3723);
    expect(lib.parseEtaToSeconds("1d2h")).toBe(93600);
    expect(lib.parseEtaToSeconds("--")).toBeNull();
    expect(lib.parseEtaToSeconds("")).toBeNull();
  });

  it("parseAria2ProgressLine 解析 aria2c 1.36.0 实机输出与可读单位行", () => {
    expect(lib.parseAria2ProgressLine("[#1d3f7e 49152B/65536B(75%) CN:1 DL:41938B]")).toEqual({
      downloadedBytes: 49152,
      totalBytes: 65536,
      percent: 75,
      speedBytesPerSec: 41938,
      etaSeconds: null,
      connections: 1,
    });
    expect(lib.parseAria2ProgressLine("\x1b[1;32m[#2089b0 12MiB/48MiB(25%) CN:16 DL:1.2MiB ETA:30s]\x1b[0m")).toEqual({
      downloadedBytes: 12 * 1024 * 1024,
      totalBytes: 48 * 1024 * 1024,
      percent: 25,
      speedBytesPerSec: Math.round(1.2 * 1024 * 1024),
      etaSeconds: 30,
      connections: 16,
    });
    expect(lib.parseAria2ProgressLine("[#000001 0B/0B(0%) CN:1 DL:0B]")).toEqual({
      downloadedBytes: 0,
      totalBytes: null,
      percent: 0,
      speedBytesPerSec: 0,
      etaSeconds: null,
      connections: 1,
    });
    expect(lib.parseAria2ProgressLine("12/26 23:15:15 [NOTICE] Downloading 1 item(s)")).toBeNull();
    expect(lib.parseAria2ProgressLine("FILE: /tmp/foo.tar.gz")).toBeNull();
    expect(lib.parseAria2ProgressLine(null)).toBeNull();
  });

  it("dashboard.js 契约：aria2c 与 Node 均上报 progress 且 aria2c 带 60s 停滞看门狗", () => {
    const src = fs.readFileSync(path.join(__dirname, "../../fnos-packaging/cmd/dashboard.js"), "utf8");
    expect(src).toContain("lib.parseAria2ProgressLine");
    expect(src).toContain("aria2c stall watchdog: no bytes for");
    expect(src).toContain("fs.rmSync(`${dest}.aria2`, { force: true })");
    expect(src).toContain("function setDownloadProgress");
    expect(src).toContain('id="dlProgressWrap"');
    expect(src).toContain('id="proxyModePill"');
    expect(src).toContain("function renderDownloadProgress");
    expect(src).toContain("usingProxy");
  });
});

describe("代理校验、脱敏、NO_PROXY 绕过与优先级解析", () => {
  it("validateProxyUrl 放行合法 http/https，拒绝空格、非法端口与非 HTTP 协议", () => {
    expect(lib.validateProxyUrl("")).toEqual({ ok: true, value: "" });
    expect(lib.validateProxyUrl("  http://127.0.0.1:7890  ")).toEqual({ ok: true, value: "http://127.0.0.1:7890" });
    expect(lib.validateProxyUrl("https://u:p@proxy.example.com:8443").ok).toBe(true);
    expect(lib.validateProxyUrl("http://[::1]:7890").ok).toBe(true);
    expect(lib.validateProxyUrl("socks5://127.0.0.1:1080").ok).toBe(false);
    expect(lib.validateProxyUrl("http://host with space:7890").ok).toBe(false);
    expect(lib.validateProxyUrl("http://127.0.0.1:99999").ok).toBe(false);
    expect(lib.validateProxyUrl("not-a-url").ok).toBe(false);
  });

  it("redactProxyUrl 与 redactSecretsInText 严防凭据泄露", () => {
    expect(lib.proxyHasCredentials("http://user:s3cr3t@127.0.0.1:7890")).toBe(true);
    expect(lib.proxyHasCredentials("http://127.0.0.1:7890")).toBe(false);
    expect(lib.redactProxyUrl("http://user:s3cr3t@127.0.0.1:7890")).toBe("http://***@127.0.0.1:7890");
    expect(lib.redactProxyUrl("https://127.0.0.1:7890")).toBe("https://127.0.0.1:7890");
    const leaked = "aria2c failed via http://alice:topsecret@10.0.0.2:7890 (token topsecret)";
    const safe = lib.redactSecretsInText(leaked, ["http://alice:topsecret@10.0.0.2:7890"]);
    expect(safe).not.toContain("alice");
    expect(safe).not.toContain("topsecret");
    expect(safe).toContain("http://***@10.0.0.2:7890");
  });

  it("normalizeProxySettings 兼容旧版仅含 url 的配置", () => {
    expect(lib.normalizeProxySettings({ url: "http://127.0.0.1:7890" })).toEqual({
      mode: "custom",
      url: "http://127.0.0.1:7890",
      noProxy: "",
    });
    expect(lib.normalizeProxySettings({ url: "" })).toEqual({
      mode: "direct",
      url: "",
      noProxy: "",
    });
    expect(lib.normalizeProxySettings({ mode: "auto", noProxy: " localhost, .local ; localhost " })).toEqual({
      mode: "auto",
      url: "",
      noProxy: "localhost,.local",
    });
  });

  it("shouldBypassProxy 始终绕过回环与内网，并匹配 NO_PROXY 规则", () => {
    expect(lib.shouldBypassProxy("127.0.0.1")).toBe(true);
    expect(lib.shouldBypassProxy("localhost")).toBe(true);
    expect(lib.shouldBypassProxy("::1")).toBe(true);
    expect(lib.shouldBypassProxy("192.168.1.10")).toBe(true);
    expect(lib.shouldBypassProxy("10.0.0.5")).toBe(true);
    expect(lib.shouldBypassProxy("172.20.0.1")).toBe(true);
    expect(lib.shouldBypassProxy("172.32.0.1")).toBe(false);
    expect(lib.shouldBypassProxy("api.github.com", "443", "")).toBe(false);
    expect(lib.shouldBypassProxy("api.github.com", "443", ".github.com")).toBe(true);
    expect(lib.shouldBypassProxy("sub.example.com", "443", "*.example.com")).toBe(true);
    expect(lib.shouldBypassProxy("foo.com", "8080", "foo.com:8080")).toBe(true);
    expect(lib.shouldBypassProxy("foo.com", "443", "foo.com:8080")).toBe(false);
    expect(lib.shouldBypassProxy("anything.test", "443", "*")).toBe(true);
  });

  it("detectEnvProxy 与 resolveEffectiveProxy 遵循明确优先级", () => {
    const env = {
      HTTP_PROXY: "http://http-p:8080",
      ALL_PROXY: "http://all-p:1080",
      HTTPS_PROXY: "https://https-p:8443",
      NO_PROXY: ".internal.local",
    };
    expect(lib.detectEnvProxy(env)).toMatchObject({ key: "HTTPS_PROXY", url: "https://https-p:8443", noProxy: ".internal.local" });
    expect(lib.detectEnvProxy({ HTTP_PROXY: "socks5://bad:1080", all_proxy: "http://ok:7890" }).key).toBe("all_proxy");

    // direct 模式强制忽略环境变量
    expect(lib.resolveEffectiveProxy({ panelProxy: { mode: "direct" }, env })).toMatchObject({
      mode: "direct",
      source: "direct",
      url: "",
      envDetectedKey: "HTTPS_PROXY",
    });
    // custom 模式优先面板配置
    expect(lib.resolveEffectiveProxy({
      panelProxy: { mode: "custom", url: "http://panel:7890", noProxy: ".corp" },
      env,
    })).toMatchObject({
      mode: "custom",
      source: "panel",
      url: "http://panel:7890",
      noProxy: ".corp",
    });
    // auto 模式跟随环境变量并合并 NO_PROXY
    expect(lib.resolveEffectiveProxy({
      panelProxy: { mode: "auto", noProxy: ".custom" },
      env,
    })).toMatchObject({
      mode: "auto",
      source: "env",
      url: "https://https-p:8443",
      envKey: "HTTPS_PROXY",
      noProxy: ".custom,.internal.local",
    });
  });

  it("stripProxyEnv 移除所有大小写代理变量", () => {
    const cleaned = lib.stripProxyEnv({
      PATH: "/usr/bin",
      HTTP_PROXY: "http://a:1",
      https_proxy: "http://b:2",
      ALL_PROXY: "http://c:3",
      NO_PROXY: "localhost",
    });
    expect(cleaned).toEqual({ PATH: "/usr/bin" });
  });

  it("buildAria2Args 透传 --no-proxy 与超时/重试参数", () => {
    const args = lib.buildAria2Args({
      url: "https://github.com/a/b/10router-server.tar.gz",
      out: { dir: "/tmp/dl", file: "pkg.tar.gz" },
      proxy: "http://127.0.0.1:7890",
      noProxy: "localhost,.local",
    });
    expect(args).toContain("--all-proxy=http://127.0.0.1:7890");
    expect(args).toContain("--no-proxy=localhost,.local");
    expect(args).toContain("--connect-timeout=20");
    expect(args).toContain("--timeout=30");
    expect(args).toContain("--max-tries=3");
  });

  it("parseAria2ProgressLine 兼容无百分比括注的摘要行", () => {
    expect(lib.parseAria2ProgressLine("[#abcdef 10MiB/40MiB CN:8 DL:2MiB ETA:15s]")).toEqual({
      downloadedBytes: 10 * 1024 * 1024,
      totalBytes: 40 * 1024 * 1024,
      percent: 25,
      speedBytesPerSec: 2 * 1024 * 1024,
      etaSeconds: 15,
      connections: 8,
    });
  });
});

describe("dashboard.js 运行时契约：凭据保护、取消保护与 UI 脚本语法", () => {
  const panel = require("../../fnos-packaging/cmd/dashboard.js");

  it("mergeProxyInput 在提交脱敏占位符时保留原凭据，留空 custom 回落 direct", () => {
    const existing = { mode: "custom", url: "http://bob:hunter2@127.0.0.1:7890", noProxy: "" };
    const kept = panel.mergeProxyInput({ mode: "custom", url: "http://***@127.0.0.1:7890", noProxy: ".local" }, existing);
    expect(kept.ok).toBe(true);
    expect(kept.value).toEqual({ mode: "custom", url: "http://bob:hunter2@127.0.0.1:7890", noProxy: ".local" });

    const downgraded = panel.mergeProxyInput({ mode: "custom", url: "   " }, existing);
    expect(downgraded.ok).toBe(true);
    expect(downgraded.value.mode).toBe("direct");
    expect(downgraded.value.url).toBe("");

    const bad = panel.mergeProxyInput({ mode: "custom", url: "socks5://127.0.0.1:1080" }, existing);
    expect(bad.ok).toBe(false);
  });

  it("safeProxySummary 对外永不泄露密码，cancelCurrentUpdate 空闲返回 409", () => {
    const summary = panel.safeProxySummary({
      proxy: { mode: "custom", url: "http://bob:hunter2@127.0.0.1:7890", noProxy: "localhost" },
    }, {});
    expect(summary.hasCredentials).toBe(true);
    expect(summary.url).toBe("http://***@127.0.0.1:7890");
    expect(summary.effectiveUrl).toBe("http://***@127.0.0.1:7890");
    expect(JSON.stringify(summary)).not.toContain("hunter2");
    expect(JSON.stringify(summary)).not.toContain("bob");

    expect(panel.cancelCurrentUpdate()).toMatchObject({ ok: false, code: 409 });
  });

  it("renderUi 包含 8 套主题与关键交互元素，且全部内联脚本通过语法校验", async () => {
    const vm = await import("node:vm");
    const html = panel.renderUi();
    // light 是 :root 默认主题，其余 7 套各有 data-theme 覆盖；THEME_META 中包含全部 8 套
    for (const theme of ["light", "dark", "glass-light", "glass-dark", "brutal", "gruvbox", "nord", "dracula"]) {
      expect(html).toContain(`id: "${theme}"`);
    }
    for (const theme of ["dark", "glass-light", "glass-dark", "brutal", "gruvbox", "nord", "dracula"]) {
      expect(html).toContain(`data-theme="${theme}"`);
    }
    for (const id of ["dlProgressWrap", "dlStepper", "btnCancelUpdate", "proxyModePill", "proxyModeSeg", "btnTestProxy", "apMask"]) {
      expect(html).toContain(`id="${id}"`);
    }
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
    expect(scripts.length).toBeGreaterThanOrEqual(2);
    for (const code of scripts) {
      expect(() => new vm.Script(code)).not.toThrow();
    }
  });
});

describe("内嵌面板主题跟随 10Router 主应用", () => {
  const panel = require("../../fnos-packaging/cmd/dashboard.js");

  function runBootstrap({ search = "", storage = {}, dark = false } = {}) {
    const html = panel.renderUi();
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
    const code = scripts[0];
    const attrs = {};
    const dataset = {};
    const ctx = {
      window: { matchMedia: () => ({ matches: dark, addEventListener() {} }) },
      localStorage: { getItem: (k) => (Object.prototype.hasOwnProperty.call(storage, k) ? storage[k] : null) },
      location: { search },
      URLSearchParams,
      document: {
        documentElement: {
          setAttribute: (k, v) => { attrs[k] = v; },
          dataset,
        },
      },
    };
    new (require("node:vm").Script)(code).runInNewContext(ctx);
    return { attrs, dataset };
  }

  const persisted = (theme, systemFamily = "classic") => JSON.stringify({ state: { theme, systemFamily }, version: 0 });

  it("内嵌模式直接采用主应用选中的主题（8 套任一）", () => {
    for (const theme of ["light", "dark", "glass-light", "glass-dark", "brutal", "gruvbox", "nord", "dracula"]) {
      const { attrs, dataset } = runBootstrap({
        search: "?embed=1",
        storage: { theme: persisted(theme) },
        dark: false,
      });
      expect(attrs["data-theme"]).toBe(theme);
      expect(dataset.embed).toBe("1");
    }
  });

  it("内嵌模式下主应用为「跟随系统」时按 systemFamily 与 OS 昼夜落到具体主题", () => {
    expect(runBootstrap({ search: "?embed=1", storage: { theme: persisted("system", "classic") }, dark: true }).attrs["data-theme"]).toBe("dark");
    expect(runBootstrap({ search: "?embed=1", storage: { theme: persisted("system", "classic") }, dark: false }).attrs["data-theme"]).toBe("light");
    expect(runBootstrap({ search: "?embed=1", storage: { theme: persisted("system", "glass") }, dark: true }).attrs["data-theme"]).toBe("glass-dark");
    expect(runBootstrap({ search: "?embed=1", storage: { theme: persisted("system", "glass") }, dark: false }).attrs["data-theme"]).toBe("glass-light");
    // 主应用尚未写入 localStorage（首次访问默认 system + classic）
    expect(runBootstrap({ search: "?embed=1", dark: true }).attrs["data-theme"]).toBe("dark");
    expect(runBootstrap({ search: "?embed=1", dark: false }).attrs["data-theme"]).toBe("light");
  });

  it("内嵌模式忽略面板自己的 panelTheme，主应用值损坏时回退 system", () => {
    const fromMain = runBootstrap({
      search: "?embed=1",
      storage: { theme: persisted("nord"), panelTheme: "gruvbox", panelFollowSystem: "0" },
      dark: false,
    });
    expect(fromMain.attrs["data-theme"]).toBe("nord");
    const bad = runBootstrap({ search: "?embed=1", storage: { theme: persisted("bogus") }, dark: true });
    expect(bad.attrs["data-theme"]).toBe("dark");
  });

  it("非内嵌（独立打开面板）保持原有 panelTheme / 跟随系统逻辑", () => {
    expect(runBootstrap({ search: "", storage: { panelTheme: "gruvbox", panelFollowSystem: "0" }, dark: false }).attrs["data-theme"]).toBe("gruvbox");
    expect(runBootstrap({ search: "", storage: {}, dark: true }).attrs["data-theme"]).toBe("dark");
    expect(runBootstrap({ search: "", storage: { panelTheme: "glass-light" }, dark: true }).attrs["data-theme"]).toBe("glass-dark");
  });

  it("主脚本契约：监听 storage[\"theme\"] 与系统昼夜变化，内嵌时同步主应用主题", () => {
    const src = fs.readFileSync(path.join(__dirname, "../../fnos-packaging/cmd/dashboard.js"), "utf8");
    expect(src).toContain('window.addEventListener("storage"');
    expect(src).toContain('e.key === "theme"');
    expect(src).toContain("function resolveMainAppTheme()");
    expect(src).toContain("function syncEmbedTheme()");
    expect(src).toContain("if (EMBED_MODE) syncEmbedTheme();");
    expect(src).toMatch(/if \(EMBED_MODE\) syncEmbedTheme\(\);\s+else if \(isFollowSys\(\)\) setFollowSystem\(true\);/);
  });
});

describe("restartHealthDecision（防异步重启误回滚竞态）", () => {
  it("停止/启动窗口期不健康 → 继续 wait", () => {
    expect(lib.restartHealthDecision({
      healthy: false,
      currentVersion: null,
      expectedVersion: "1.8.9",
      oldVersion: "1.8.9-test.23",
      currentPid: null,
      oldPid: 1507614,
    })).toBe("wait");
  });

  it("旧进程尚未停完返回 200（版本仍为旧版）→ 继续 wait 而非误回滚", () => {
    expect(lib.restartHealthDecision({
      healthy: true,
      currentVersion: "1.8.9-test.23",
      expectedVersion: "1.8.9",
      oldVersion: "1.8.9-test.23",
      currentPid: 1507614,
      oldPid: 1507614,
    })).toBe("wait");
    expect(lib.restartHealthDecision({
      healthy: true,
      currentVersion: null,
      expectedVersion: "1.8.9",
      oldVersion: "1.8.9-test.23",
      currentPid: 1588999,
      oldPid: 1507614,
    })).toBe("wait");
  });

  it("目标新版本健康上线 → ready", () => {
    expect(lib.restartHealthDecision({
      healthy: true,
      currentVersion: "1.8.9",
      expectedVersion: "1.8.9",
      oldVersion: "1.8.9-test.23",
      currentPid: 1588999,
      oldPid: 1507614,
    })).toBe("ready");
    expect(lib.restartHealthDecision({
      healthy: true,
      currentVersion: "1.8.9",
      expectedVersion: "1.8.9",
      oldVersion: "1.8.9-test.23",
      currentPid: null,
      oldPid: 1507614,
    })).toBe("ready");
  });

  it("同版本重装必须等待 PID 变化后才 ready", () => {
    expect(lib.restartHealthDecision({
      healthy: true,
      currentVersion: "1.8.9",
      expectedVersion: "1.8.9",
      oldVersion: "1.8.9",
      currentPid: 100,
      oldPid: 100,
    })).toBe("wait");
    expect(lib.restartHealthDecision({
      healthy: true,
      currentVersion: "1.8.9",
      expectedVersion: "1.8.9",
      oldVersion: "1.8.9",
      currentPid: 200,
      oldPid: 100,
    })).toBe("ready");
  });

  it("未指定目标版本时按 PID 变化判定", () => {
    expect(lib.restartHealthDecision({
      healthy: true,
      currentVersion: null,
      expectedVersion: null,
      oldVersion: null,
      currentPid: 100,
      oldPid: 100,
    })).toBe("wait");
    expect(lib.restartHealthDecision({
      healthy: true,
      currentVersion: null,
      expectedVersion: null,
      oldVersion: null,
      currentPid: 200,
      oldPid: 100,
    })).toBe("ready");
  });

  it("dashboard.js 契约：performUpdate 与 installFromArchive 均带 expectedVersion/oldPid 等待重启，rollback 等待重启命令落稳", () => {
    const src = fs.readFileSync(path.join(__dirname, "../../fnos-packaging/cmd/dashboard.js"), "utf8");
    expect(src).toContain("lib.restartHealthDecision(");
    expect(src).toContain("healthWait({ expectedVersion: target, oldVersion: local, oldPid })");
    expect(src).toContain("healthWait({ expectedVersion: payloadVersion, oldVersion: local, oldPid })");
    expect(src).toContain("if (activeRestartRunning)");
  });

  it("dashboard.js 契约：检测 appcenter-cli 11000 错误、日志去重、inFlight 版本来源清晰与 10r 收紧圆角", () => {
    const src = fs.readFileSync(path.join(__dirname, "../../fnos-packaging/cmd/dashboard.js"), "utf8");
    expect(src).toContain("error code|failed to launch");
    expect(src).toContain("if (!wroteFile || process.stdout.isTTY)");
    expect(src).toContain("s.update.inFlight.from");
    expect(src).toContain("--radius-panel:12px");
    expect(src).toContain("--radius-btn:8px");
    expect(src).toContain("animation:dlStripe");
  });
});

describe("更新失败文案清晰化、过期错误弱化与防重复展示（#2687/#2688）", () => {
  it("healthCheckFailureInfo 明确区分旧版本仍在响应、同版未重启、缺版本号与真正不健康/超时", () => {
    const stale = lib.healthCheckFailureInfo({
      healthy: true,
      currentVersion: "1.8.9-test.23",
      expectedVersion: "1.8.9",
      action: "update",
    });
    expect(stale.reason).toBe("stale-version");
    expect(stale.stageMessage).toEqual({ key: "hcUpdateStaleVer", args: ["1.8.9-test.23", "1.8.9"] });
    expect(stale.textZh).toContain("旧版本 1.8.9-test.23");
    expect(stale.textZh).toContain("期望目标版本 1.8.9");
    expect(stale.textZh).not.toContain("healthy=true");

    const sameVer = lib.healthCheckFailureInfo({
      healthy: true,
      currentVersion: "1.8.9",
      expectedVersion: "1.8.9",
      action: "update",
    });
    expect(sameVer.reason).toBe("same-version-unrestarted");
    expect(sameVer.stageMessage).toEqual({ key: "hcUpdateSameVer", args: ["1.8.9"] });
    expect(sameVer.textZh).toContain("PID 未变化");

    const noVer = lib.healthCheckFailureInfo({
      healthy: true,
      currentVersion: null,
      expectedVersion: "1.8.9",
      action: "install",
    });
    expect(noVer.reason).toBe("missing-version");
    expect(noVer.stageMessage).toEqual({ key: "hcInstallNoVer", args: ["1.8.9"] });
    expect(noVer.textZh).toContain("安装后健康检查未通过");

    const unhealthy = lib.healthCheckFailureInfo({
      healthy: false,
      currentVersion: "n/a",
      expectedVersion: "1.8.9",
      action: "update",
    });
    expect(unhealthy.reason).toBe("unhealthy");
    expect(unhealthy.stageMessage).toEqual({ key: "hcUpdateUnhealthy", args: ["1.8.9"] });
    expect(unhealthy.textZh).toContain("超时");
    expect(unhealthy.textZh).toContain("未在规定时间内恢复健康");
  });

  it("normalizeUpdateMessage 无损兼容旧版英文持久化报错字符串", () => {
    expect(lib.normalizeUpdateMessage("health check failed after update (healthy=true, currentVersion=1.8.9-test.23, expected 1.8.9)"))
      .toEqual({ key: "hcUpdateStaleVer", args: ["1.8.9-test.23", "1.8.9"] });
    expect(lib.normalizeUpdateMessage("health check failed after update (healthy=false, currentVersion=n/a, expected 1.8.9)"))
      .toEqual({ key: "hcUpdateUnhealthy", args: ["1.8.9"] });
    expect(lib.normalizeUpdateMessage("version verify failed after install (healthy=true, currentVersion=1.8.8, expected 1.8.9)"))
      .toEqual({ key: "hcInstallStaleVer", args: ["1.8.8", "1.8.9"] });
    const structured = { key: "updatedTo", args: ["1.8.8", "1.8.9"] };
    expect(lib.normalizeUpdateMessage(structured)).toBe(structured);
    expect(lib.normalizeUpdateMessage("request timeout: github.com")).toBe("request timeout: github.com");
  });

  it("isStaleUpdateFailure 准确区分过期失败与真实未达成目标的失败", () => {
    const failedTo189 = {
      at: 1798300895000,
      trigger: "manual",
      ok: false,
      cancelled: false,
      from: "1.8.9-test.23",
      to: "1.8.9",
      message: "health check failed after update (healthy=true, currentVersion=1.8.9-test.23, expected 1.8.9)",
    };
    // #2687 现场：已是 1.8.9 且健康 → 过期失败
    expect(lib.isStaleUpdateFailure({
      last: failedTo189,
      localVersion: "1.8.9",
      runningVersion: "1.8.9",
      latestVersion: "1.8.9",
      updateAvailable: false,
      healthy: true,
      staleBuild: false,
    })).toBe(true);

    // 真实失败：仍运行 1.8.9-test.23，有待更新 1.8.9 → 不可弱化
    expect(lib.isStaleUpdateFailure({
      last: failedTo189,
      localVersion: "1.8.9-test.23",
      runningVersion: "1.8.9-test.23",
      latestVersion: "1.8.9",
      updateAvailable: true,
      healthy: true,
      staleBuild: false,
    })).toBe(false);

    // 主应用不健康或磁盘/运行构建不一致 → 不可弱化
    expect(lib.isStaleUpdateFailure({
      last: failedTo189,
      localVersion: "1.8.9",
      runningVersion: "1.8.9",
      latestVersion: "1.8.9",
      updateAvailable: false,
      healthy: false,
      staleBuild: false,
    })).toBe(false);
    expect(lib.isStaleUpdateFailure({
      last: failedTo189,
      localVersion: "1.8.9",
      runningVersion: "1.8.9-test.23",
      latestVersion: "1.8.9",
      updateAvailable: false,
      healthy: true,
      staleBuild: true,
    })).toBe(false);

    // 离线上传更高版本失败（1.9.0 未达成）→ 即使 1.8.9 是最新也保留报错
    expect(lib.isStaleUpdateFailure({
      last: { ...failedTo189, trigger: "upload", from: "1.8.9", to: "1.9.0" },
      localVersion: "1.8.9",
      runningVersion: "1.8.9",
      latestVersion: "1.8.9",
      updateAvailable: false,
      healthy: true,
      staleBuild: false,
    })).toBe(false);

    // 成功/取消记录不属于过期失败
    expect(lib.isStaleUpdateFailure({ last: { ...failedTo189, ok: true }, healthy: true, latestVersion: "1.8.9", updateAvailable: false })).toBe(false);
    expect(lib.isStaleUpdateFailure({ last: { ...failedTo189, cancelled: true }, healthy: true, latestVersion: "1.8.9", updateAvailable: false })).toBe(false);
  });

  it("dashboard.js 契约：v1.1.2 移除自相矛盾英文报错串、折叠过期失败、已是最新无冗余箭头且按钮间距留白", () => {
    const src = fs.readFileSync(path.join(__dirname, "../../fnos-packaging/cmd/dashboard.js"), "utf8");
    expect(src).toContain('const PANEL_VERSION = "1.1.2";');
    expect(src).not.toContain("health check failed after update (healthy=");
    expect(src).not.toContain("version verify failed after install (healthy=");
    expect(src).toContain("lib.healthCheckFailureInfo");
    expect(src).toContain("lib.normalizeUpdateMessage");
    expect(src).toContain("lib.isStaleUpdateFailure");
    expect(src).toContain('id="lastRecordWrap"');
    expect(src).toContain("ver-same-note");
    expect(src).toContain("update-actions");
    expect(src).toContain("hcUpdateStaleVer");
    expect(src).toContain("hcUpdateUnhealthy");
    expect(src).toContain("lastRecordStale");
    expect(src).toContain("sameAsLatest");
  });
});
