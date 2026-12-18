import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  __test__,
  CDP_ERROR_CODES,
  findTeleagentChrome,
  getTeleagentCdpStatus,
  parseDevToolsPort,
  startTeleagentCdpSession,
  teleagentCookiesToCredential,
} from "@/sse/services/teleagentCdp.js";

function b64url(value) {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

const PORTAL = `h.${b64url({ tokenType: "portal", userId: "portal-user-123" })}.s`;
const SSO = `h.${b64url({ tokenType: "uc_auth_token_ty", sub: "portal-user-123" })}.s`;

const COOKIES = [
  { domain: ".teleai.com.cn", name: "operationToken", value: PORTAL },
  { domain: ".teleai.com.cn", name: "accessToken", value: SSO },
  { domain: ".teleai.com.cn", name: "userId", value: "portal-user-123" },
  { domain: ".baidu.com", name: "operationToken", value: "ignore-me" },
];

function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = false;
  child.kill = () => {
    child.killed = true;
    child.emit("exit", 0);
  };
  return child;
}

function spawnWithPort(port = 45678) {
  return () => {
    const child = fakeChild();
    setTimeout(() => {
      child.stderr.emit("data", `DevTools listening on ws://127.0.0.1:${port}/devtools/browser/abc\n`);
    }, 1);
    return child;
  };
}

async function waitFor(fn, timeoutMs = 1000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = await fn();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("timeout waiting for condition");
}

afterEach(() => __test__.reset());

describe("findTeleagentChrome", () => {
  it("prefers an explicit existing path", () => {
    const env = { TELEAGENT_CHROME_PATH: "/opt/chrome" };
    const fsImpl = { existsSync: (p) => p === "/opt/chrome" };
    expect(findTeleagentChrome({ platform: "linux", env, fs: fsImpl })).toBe("/opt/chrome");
  });

  it("finds platform defaults and PATH binaries, otherwise returns empty", () => {
    const mac = { existsSync: (p) => p.includes("Google Chrome.app") };
    expect(findTeleagentChrome({ platform: "darwin", env: {}, fs: mac })).toContain("Google Chrome.app");
    const linux = {
      existsSync: (p) => p === path.join("/usr/bin", "google-chrome"),
    };
    expect(findTeleagentChrome({ platform: "linux", env: { PATH: "/usr/bin" }, fs: linux })).toBe("/usr/bin/google-chrome");
    expect(findTeleagentChrome({ platform: "linux", env: { PATH: "/none" }, fs: { existsSync: () => false } })).toBe("");
  });
});

describe("parseDevToolsPort", () => {
  it("extracts the port from Chrome stderr", () => {
    expect(parseDevToolsPort("[123:ERROR] DevTools listening on ws://127.0.0.1:9222/devtools/browser/x")).toEqual({
      port: 9222,
      wsUrl: "ws://127.0.0.1:9222/devtools/browser/x",
    });
  });

  it("rejects unrelated or malformed lines", () => {
    expect(parseDevToolsPort("DevTools listening on")).toBeNull();
    expect(parseDevToolsPort("DevTools listening on ws://127.0.0.1/devtools/browser/x")).toBeNull();
    expect(parseDevToolsPort("")).toBeNull();
  });
});

describe("teleagentCookiesToCredential", () => {
  it("keeps only teleai cookies and splits SSO/portal", () => {
    const parsed = teleagentCookiesToCredential(COOKIES);
    expect(parsed.ssoToken).toBe(SSO);
    expect(parsed.portalToken).toBe(PORTAL);
    expect(parsed.portalUserId).toBe("portal-user-123");
  });

  it("returns null without any usable teleai token", () => {
    expect(teleagentCookiesToCredential([{ domain: ".example.com", name: "x", value: "y" }])).toBeNull();
  });
});

describe("startTeleagentCdpSession", () => {
  it("fails fast with CHROME_NOT_FOUND", async () => {
    await expect(startTeleagentCdpSession({
      platform: "linux",
      env: { PATH: "/none" },
      fs: { existsSync: () => false },
    })).rejects.toMatchObject({ code: CDP_ERROR_CODES.CHROME_NOT_FOUND });
  });

  it("captures cookies, persists once, and kills the temporary window", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "10router-cdp-test-"));
    let child;
    const persisted = [];
    const started = await startTeleagentCdpSession({
      chromePath: "/fake/chrome",
      profileRoot: root,
      spawnFn: () => {
        child = fakeChild();
        setTimeout(() => child.stderr.emit("data", "DevTools listening on ws://127.0.0.1:45678/devtools/browser/a\n"), 1);
        return child;
      },
      readCookies: async () => COOKIES,
      persist: async (parsed) => {
        persisted.push(parsed);
        return { id: "conn-1", name: "TeleAgent", hasSso: true, hasPortal: true };
      },
      timeoutMs: 500,
      pollMs: 10,
    });

    const status = await waitFor(async () => {
      const current = getTeleagentCdpStatus(started.sessionId);
      return current.status === "captured" ? current : null;
    });
    expect(status.connection.id).toBe("conn-1");
    expect(persisted).toHaveLength(1);
    expect(persisted[0].ssoToken).toBe(SSO);
    expect(child.killed).toBe(true);
  });

  it("reports WINDOW_CLOSED when the user closes the window early", async () => {
    const started = await startTeleagentCdpSession({
      chromePath: "/fake/chrome",
      profileRoot: os.tmpdir(),
      spawnFn: () => {
        const child = fakeChild();
        setTimeout(() => child.stderr.emit("data", "DevTools listening on ws://127.0.0.1:45679/devtools/browser/a\n"), 1);
        setTimeout(() => child.emit("exit", 0), 10);
        return child;
      },
      readCookies: async () => [],
      persist: async () => ({ id: "never" }),
      timeoutMs: 500,
      pollMs: 10,
    });
    const status = await waitFor(async () => {
      const current = getTeleagentCdpStatus(started.sessionId);
      return current.status === "failed" ? current : null;
    });
    expect(status.errorCode).toBe(CDP_ERROR_CODES.WINDOW_CLOSED);
  });

  it("times out after the configured deadline", async () => {
    const started = await startTeleagentCdpSession({
      chromePath: "/fake/chrome",
      profileRoot: os.tmpdir(),
      spawnFn: spawnWithPort(),
      readCookies: async () => [],
      persist: async () => ({ id: "never" }),
      timeoutMs: 40,
      pollMs: 10,
    });
    const status = await waitFor(async () => {
      const current = getTeleagentCdpStatus(started.sessionId);
      return current.status === "failed" ? current : null;
    });
    expect(status.errorCode).toBe(CDP_ERROR_CODES.TIMEOUT);
  });

  it("reports SSO_MISSING when only the portal token appears before the deadline", async () => {
    const started = await startTeleagentCdpSession({
      chromePath: "/fake/chrome",
      profileRoot: os.tmpdir(),
      spawnFn: spawnWithPort(),
      readCookies: async () => [{ domain: ".teleai.com.cn", name: "operationToken", value: PORTAL }],
      persist: async () => ({ id: "never" }),
      timeoutMs: 40,
      pollMs: 10,
    });
    const status = await waitFor(async () => {
      const current = getTeleagentCdpStatus(started.sessionId);
      return current.status === "failed" ? current : null;
    });
    expect(status.errorCode).toBe(CDP_ERROR_CODES.SSO_MISSING);
  });
});
