import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "../..");

vi.mock("next/server", () => ({
  NextResponse: class MockNextResponse {
    constructor(body, init = {}) {
      this.body = body;
      this.status = init.status ?? 200;
      this.headers = new Headers(init.headers);
    }
    static json(data, init = {}) {
      const headers = new Headers(init.headers);
      if (!headers.has("content-type")) headers.set("content-type", "application/json");
      return new MockNextResponse(JSON.stringify(data), { ...init, headers });
    }
  },
}));

const {
  isFnosPanelEnabled,
  resolvePanelPort,
  resolvePanelTarget,
  buildPanelFrameAncestors,
  rewritePanelHtml,
  GET,
} = await import("../../src/app/api/fnos-panel/[[...path]]/route.js");

describe("fnOS 管理面板内嵌与同源鉴权反代", () => {
  const origChannel = process.env.INSTALL_CHANNEL;
  const origPort = process.env.PANEL_PORT;
  const origToken = process.env.PANEL_TOKEN;

  beforeEach(() => {
    delete process.env.INSTALL_CHANNEL;
    delete process.env.PANEL_PORT;
    delete process.env.PANEL_TOKEN;
  });

  afterEach(() => {
    if (origChannel === undefined) delete process.env.INSTALL_CHANNEL;
    else process.env.INSTALL_CHANNEL = origChannel;
    if (origPort === undefined) delete process.env.PANEL_PORT;
    else process.env.PANEL_PORT = origPort;
    if (origToken === undefined) delete process.env.PANEL_TOKEN;
    else process.env.PANEL_TOKEN = origToken;
    vi.restoreAllMocks();
  });

  it("非 fpk 部署 fail-closed 返回 404", async () => {
    expect(isFnosPanelEnabled()).toBe(false);
    const res = await GET(new Request("http://localhost:20127/api/fnos-panel/"), { params: { path: [] } });
    expect(res.status).toBe(404);
  });

  it("端口解析仅接受合法 1..65535，其余回退 20125", () => {
    expect(resolvePanelPort(undefined)).toBe(20125);
    expect(resolvePanelPort("20199")).toBe(20199);
    expect(resolvePanelPort("0")).toBe(20125);
    expect(resolvePanelPort("99999")).toBe(20125);
    expect(resolvePanelPort("abc")).toBe(20125);
  });

  it("拒绝路径穿越并严格锁定 127.0.0.1 目标 origin", () => {
    expect(resolvePanelTarget([".."], "", "20125")).toBeNull();
    expect(resolvePanelTarget(["%2e%2e"], "", "20125")).toBeNull();
    expect(resolvePanelTarget(["api\\status"], "", "20125")).toBeNull();
    expect(resolvePanelTarget(["api", "status"], "?a=1", "20125")?.toString()).toBe(
      "http://127.0.0.1:20125/api/status?a=1",
    );
    expect(resolvePanelTarget([], "?embed=1", "20125")?.toString()).toBe(
      "http://127.0.0.1:20125/?embed=1",
    );
  });

  it("rewritePanelHtml 重写 /api/ 与 /logo.png 并注入 <base>", () => {
    const html = '<html><head><title>p</title></head><body><img src="/logo.png"><script>jget("/api/status");jpost(\'/api/update/run\')</script></body></html>';
    const out = rewritePanelHtml(html);
    expect(out).toContain('<base href="/api/fnos-panel/">');
    expect(out).toContain('src="/api/fnos-panel/logo.png"');
    expect(out).toContain('jget("/api/fnos-panel/api/status")');
    expect(out).toContain("jpost('/api/fnos-panel/api/update/run')");
  });

  it("buildPanelFrameAncestors 允许同主机跨端口（fnOS 桌面 iframe）并拒绝非法 Host 注入", () => {
    expect(buildPanelFrameAncestors(new Request("http://192.168.31.101:20127/api/fnos-panel"))).toBe(
      "frame-ancestors 'self' http://192.168.31.101:* https://192.168.31.101:*",
    );
    expect(
      buildPanelFrameAncestors(
        new Request("http://127.0.0.1:20127/api/fnos-panel", { headers: { host: "nas.local:20127" } }),
      ),
    ).toBe("frame-ancestors 'self' http://nas.local:* https://nas.local:*");
    expect(
      buildPanelFrameAncestors(
        new Request("http://127.0.0.1:20127/api/fnos-panel", { headers: { host: "[::1]:20127" } }),
      ),
    ).toBe("frame-ancestors 'self' http://[::1]:* https://[::1]:*");
    expect(
      buildPanelFrameAncestors({
        url: "not-a-url",
        headers: new Headers({ host: "evil.com;script-src *" }),
      }),
    ).toBe("frame-ancestors 'self'");
    expect(
      buildPanelFrameAncestors({
        url: "http://bad..host:20127/api/fnos-panel",
        headers: new Headers(),
      }),
    ).toBe("frame-ancestors 'self'");
  });

  it("反代透传剥离 cookie/authorization/伪造 token，注入服务端 PANEL_TOKEN 并设置同主机 frame-ancestors", async () => {
    process.env.INSTALL_CHANNEL = "fpk";
    process.env.PANEL_PORT = "20125";
    process.env.PANEL_TOKEN = "srv-secret";

    let seenUrl = "";
    let seenHeaders = null;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      seenUrl = url.toString();
      seenHeaders = new Headers(init.headers);
      return new Response('<html><head></head><body><img src="/logo.png"></body></html>', {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8", "x-frame-options": "DENY" },
      });
    });

    const req = new Request("http://nas.local:20127/api/fnos-panel/?embed=1", {
      headers: {
        cookie: "auth_token=session-jwt",
        authorization: "Bearer secret",
        "x-panel-token": "spoofed",
      },
    });
    const res = await GET(req, { params: { path: [] } });
    expect(res.status).toBe(200);
    expect(seenUrl).toBe("http://127.0.0.1:20125/?embed=1");
    expect(seenHeaders.get("host")).toBe("127.0.0.1:20125");
    expect(seenHeaders.get("cookie")).toBeNull();
    expect(seenHeaders.get("authorization")).toBeNull();
    expect(seenHeaders.get("x-panel-token")).toBe("srv-secret");
    expect(res.headers.get("x-frame-options")).toBeNull();
    expect(res.headers.get("content-security-policy")).toBe(
      "frame-ancestors 'self' http://nas.local:* https://nas.local:*",
    );
    expect(res.body).toContain('src="/api/fnos-panel/logo.png"');
  });

  it("源码契约：鉴权门、侧边栏不新增第 7 项、控制台日志合并 tab、紧凑模式与 i18n 完整", () => {
    const guard = fs.readFileSync(path.join(ROOT, "src/dashboardGuard.js"), "utf8");
    const sidebar = fs.readFileSync(path.join(ROOT, "src/shared/components/Sidebar.js"), "utf8");
    const consoleClient = fs.readFileSync(
      path.join(ROOT, "src/app/(dashboard)/dashboard/console-log/ConsoleLogClient.js"),
      "utf8",
    );
    const panelEmbed = fs.readFileSync(
      path.join(ROOT, "src/app/(dashboard)/dashboard/console-log/FnosPanelEmbed.js"),
      "utf8",
    );
    const dashboard = fs.readFileSync(path.join(ROOT, "fnos-packaging/cmd/dashboard.js"), "utf8");
    const zhCN = JSON.parse(fs.readFileSync(path.join(ROOT, "public/i18n/literals/zh-CN.json"), "utf8"));
    const zhTW = JSON.parse(fs.readFileSync(path.join(ROOT, "public/i18n/literals/zh-TW.json"), "utf8"));

    expect(guard).toContain('"/api/fnos-panel"');
    // 合并进控制台日志页，侧边栏不增加独立第 7 项
    expect(sidebar).not.toContain("/dashboard/fnos-panel");
    expect(sidebar).toContain('item.href === "/dashboard/console-log" && installChannel === "fpk"');
    expect(sidebar).toContain('const itemLabel = isFnosConsole ? "Console" : item.label;');
    expect(sidebar).toContain("NEW");
    const header = fs.readFileSync(path.join(ROOT, "src/shared/components/Header.js"), "utf8");
    expect(header).toContain('pathname?.includes("/console-log") && installChannel === "fpk"');
    expect(consoleClient).toContain("FnosPanelEmbed");
    expect(consoleClient).toContain('installChannel === "fpk"');
    expect(panelEmbed).toContain('src={PANEL_EMBED_URL}');
    expect(panelEmbed).toContain('"/api/fnos-panel"');
    expect(panelEmbed).toContain('"/api/fnos-panel?embed=1"');
    expect(panelEmbed).not.toContain('"/api/fnos-panel/"');
    expect(panelEmbed).not.toContain('"/api/fnos-panel/?embed=1"');
    expect(panelEmbed).toContain("res.status === 401");
    expect(panelEmbed).toContain('"/login?force=1&next=/dashboard/console-log%3Ftab%3Dpanel"');
    expect(panelEmbed).not.toContain("↗");
    // 内嵌面板按内容高度收缩：同源量 .wrap + ResizeObserver，去掉整块空白底
    expect(panelEmbed).toContain("contentDocument");
    expect(panelEmbed).toContain('querySelector?.(".wrap")');
    expect(panelEmbed).toContain("ResizeObserver");
    expect(panelEmbed).toContain("onLoad={startMeasuring}");
    expect(panelEmbed).toContain("style={{ height: `${panelHeight}px` }}");
    expect(panelEmbed).toContain('className="w-full rounded-xl border border-border bg-transparent"');
    // dashboard.js 对齐 dsh：?embed=1 + /api/plugin-version 仅读缓存
    expect(dashboard).toContain('html[data-embed="1"] .head{display:none}');
    expect(dashboard).toContain('html[data-embed="1"] body{background:transparent;min-height:0}');
    expect(dashboard).toContain('new URLSearchParams(location.search).get("embed") === "1"');
    expect(dashboard).toContain('urlObj.pathname === "/api/plugin-version"');
    // 内嵌面板主题跟随主应用（同源 localStorage["theme"] + storage 事件），不再只跟系统明暗
    expect(dashboard).toContain('localStorage.getItem("theme")');
    expect(dashboard).toContain("resolveMainAppTheme");
    expect(dashboard).toContain("syncEmbedTheme");
    expect(dashboard).toContain('addEventListener("storage"');
    expect(dashboard).toContain("EMBED_MODE");
    // i18n
    for (const key of [
      "Console",
      "Live server console output and fnOS management panel",
      "Management Panel",
      "Open in new window",
      "New version",
      "Sign in required for Management Panel",
      "The fnOS management panel can restart and upgrade the server, so it always requires a signed-in session even when dashboard login is turned off.",
      "Sign in to continue",
      "Go to Console to update",
      "Update",
    ]) {
      expect(zhCN[key]).toBeTruthy();
      expect(zhTW[key]).toBeTruthy();
    }
  });

  it("fnOS 更新入口指向站内控制台且侧边栏角标互斥统一使用语义配色", () => {
    const sidebar = fs.readFileSync(path.join(ROOT, "src/shared/components/Sidebar.js"), "utf8");
    const profilePage = fs.readFileSync(
      path.join(ROOT, "src/app/(dashboard)/dashboard/profile/page.js"),
      "utf8",
    );
    const consoleClient = fs.readFileSync(
      path.join(ROOT, "src/app/(dashboard)/dashboard/console-log/ConsoleLogClient.js"),
      "utf8",
    );
    const panelEmbed = fs.readFileSync(
      path.join(ROOT, "src/app/(dashboard)/dashboard/console-log/FnosPanelEmbed.js"),
      "utf8",
    );

    // 侧边栏：fpk 渠道更新入口改为站内 Link，desktop 保留 Releases 外链
    expect(sidebar).toContain('updateInfo.installChannel === "fpk"');
    expect(sidebar).toContain('href="/dashboard/console-log?tab=panel"');
    expect(sidebar).toContain('translate("Go to Console to update")');
    expect(sidebar).not.toContain('translate("Get the fpk from Releases")');
    expect(sidebar).toContain('updateInfo.installChannel === "desktop"');
    expect(sidebar).toContain('translate("Get the installer from Releases")');

    // 设置页：检查到更新时记录 hasUpdate: true，并在 fpk + hasUpdate 时提供站内跳转
    expect(profilePage).toContain('import Link from "next/link";');
    expect(profilePage).toContain('hasUpdate: true');
    expect(profilePage).toContain('updateInfo && updateInfo.installChannel === "fpk" && updateInfo.hasUpdate');
    expect(profilePage).toContain('href="/dashboard/console-log?tab=panel"');
    expect(profilePage).toContain('translate("Go to Console to update")');

    // 侧边栏角标：Console 有更新时与 NEW 互斥，统一语义色，不再硬编码红绿并排圆点或低对比度 green-400
    expect(sidebar).toContain("showPanelUpdateDot ? (");
    expect(sidebar).toContain("ui-tone-warning");
    expect(sidebar).toContain("ui-tone-success");
    expect(sidebar).not.toContain("size-2 rounded-full bg-red-500");
    expect(sidebar).not.toContain("bg-green-500/15 text-green-400");

    // 智能路由与模型工具补齐 NEW 角标
    expect(sidebar).toContain('{ href: "/dashboard/optimizer", label: "Smart Routing", icon: "auto_graph", isNew: true }');
    expect(sidebar).toContain('{ href: "/dashboard/model-tools", label: "Model Tools", icon: "science", isNew: true }');
    expect(sidebar).toContain("item.isNew && (");

    // 移动端抽屉与字符箭头清理：使用 h-full 保证可滚动，替换残留 ↑ 字符为 Material 图标
    expect(sidebar).toContain("flex h-full w-72 max-w-[calc(100vw-2.5rem)]");
    expect(sidebar).not.toContain('translate("↑ New version available:")');
    expect(sidebar).toContain('translate("New version available:")');

    // ConsoleLogClient 已支持 ?tab=panel，且管理面板 tab / 顶部提示统一改用语义配色并支持窄屏滚动/换行
    expect(consoleClient).toContain('new URLSearchParams(globalThis.location?.search || "").get("tab")');
    expect(consoleClient).toContain('if (tab === "panel") setActiveTab("panel");');
    expect(consoleClient).toContain("max-w-full items-center gap-1 p-1 rounded-xl border border-border bg-surface overflow-x-auto");
    expect(consoleClient).toContain("ui-tone-warning");
    expect(consoleClient).not.toContain("bg-red-500");
    expect(panelEmbed).toContain("flex-wrap items-center justify-between");
    expect(panelEmbed).toContain("ui-tone-warning");
    expect(panelEmbed).toContain("ui-bar-warning");
    expect(panelEmbed).not.toContain("bg-red-500");
    expect(panelEmbed).not.toContain("text-red-500");
  });
});
