/**
 * 桌面壳会话池收割完成后的前端刷新接线测试
 *
 * 根因回归保护：desktop/main.js 收割上报完成后发 IPC `cookie-site:captured`，
 * preload-container.js 暴露 `window.sessionPool.onCaptured`，但渲染层此前完全未订阅，
 * 导致用户收到「会话已捕获（槽 N）」气泡后，打开中的 SessionPoolModal 仍显示空槽、
 * 供应商详情页连接列表也不会刷新（误以为未添加账号）。
 */

import fs from "node:fs";
import path from "node:path";
import { describe, it, expect } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "../..");
const MODAL_PATH = path.join(ROOT, "src/app/(dashboard)/dashboard/providers/[id]/SessionPoolModal.js");
const PAGE_PATH = path.join(ROOT, "src/app/(dashboard)/dashboard/providers/[id]/page.js");
const PRELOAD_PATH = path.join(ROOT, "desktop/preload-container.js");
const MAIN_PATH = path.join(ROOT, "desktop/main.js");

describe("session pool capture IPC refresh wiring", () => {
  it("main process sends cookie-site:captured after harvest completes", () => {
    const src = fs.readFileSync(MAIN_PATH, "utf8");
    expect(src).toContain("win.webContents.send('cookie-site:captured'");
    expect(src).toContain("site: site.id, slot: n, ok: res.ok");
  });

  it("preload exposes sessionPool.onCaptured with unsubscribe return", () => {
    const src = fs.readFileSync(PRELOAD_PATH, "utf8");
    expect(src).toContain("onCaptured: (cb) =>");
    expect(src).toContain("ipcRenderer.on('cookie-site:captured', listener)");
    expect(src).toContain("ipcRenderer.removeListener('cookie-site:captured', listener)");
  });

  it("SessionPoolModal subscribes to window.sessionPool.onCaptured, reloads on ok, shows error on fail, and unsubscribes", () => {
    const src = fs.readFileSync(MODAL_PATH, "utf8");
    expect(src).toMatch(/window\.sessionPool\?\.onCaptured\?\.\(\(msg\)\s*=>/);
    expect(src).toContain("if (msg?.site !== siteId) return;");
    expect(src).toContain("if (msg.ok)");
    expect(src).toContain("load();");
    expect(src).toContain("setError(");
    expect(src).toContain('if (typeof unsubscribe === "function") unsubscribe();');
  });

  it("provider detail page subscribes to window.sessionPool.onCaptured and refreshes connections for web-cookie providers", () => {
    const src = fs.readFileSync(PAGE_PATH, "utf8");
    expect(src).toContain("if (!WEB_COOKIE_PROVIDERS[providerId]) return undefined;");
    expect(src).toMatch(/window\.sessionPool\?\.onCaptured\?\.\(\(msg\)\s*=>/);
    expect(src).toContain("if (msg?.site !== siteId || !msg?.ok) return;");
    expect(src).toContain("refreshAfterConnectionChange();");
    expect(src).toContain('if (typeof unsubscribe === "function") unsubscribe();');
  });
});
