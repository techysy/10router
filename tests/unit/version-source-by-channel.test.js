// /api/version per-channel version source (issue: npm freeze froze desktop/fpk
// update detection on "already latest").
//
// The desktop tray shell and fnOS fpk ship their installers as GitHub Release
// assets — the release exists the moment the tag is pushed, independent of the
// npm account. An npm-only lookup meant that when npm lagged or was unavailable
// (suspended account, publish held for review) those channels reported "already
// latest" while a newer release already existed. So:
//   - fpk / desktop: GitHub Release tag is authoritative; npm only nudges it up.
//   - npm / standalone / docker / unset: npm is the source; GitHub is the
//     fallback when npm answers nothing (so the common npm path adds no GitHub call).
// The channel is fixed at module load (process.env.INSTALL_CHANNEL), so each
// case re-imports the route with the env set.
import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "10router-version-source-"));
const originalDataDir = process.env.DATA_DIR;
process.env.DATA_DIR = tempDir;

const mocks = vi.hoisted(() => ({
  settings: { autoUpdateCheck: true },
  npmLatest: null,
  githubTag: null,
  npmCalls: 0,
  githubCalls: 0,
  githubFail: false,
}));

// https.get is used for BOTH sources; route by URL so each side counts and
// answers independently. npm → {version}, GitHub → {tag_name}.
vi.mock("https", () => {
  const get = (url, opts, cb) => {
    if (typeof opts === "function") { cb = opts; opts = {}; }
    const isGitHub = /api\.github\.com/.test(url);
    const res = new EventEmitter();
    process.nextTick(() => {
      cb(res);
      if (isGitHub) {
        mocks.githubCalls++;
        if (!mocks.githubFail && mocks.githubTag) res.emit("data", JSON.stringify({ tag_name: mocks.githubTag }));
      } else {
        mocks.npmCalls++;
        if (mocks.npmLatest) res.emit("data", JSON.stringify({ version: mocks.npmLatest }));
      }
      res.emit("end");
    });
    return { on() { return this; }, destroy() {} };
  };
  return { default: { get }, get };
});
vi.mock("@/lib/localDb", () => ({
  getSettings: async () => mocks.settings,
  updateSettings: async (u) => ({ ...mocks.settings, ...u }),
}));
vi.mock("@/lib/network/outboundProxy", () => ({ applyOutboundProxyEnv: vi.fn() }));
vi.mock("open-sse/services/combo.js", () => ({ resetComboRotation: vi.fn() }));

// Re-import the route with INSTALL_CHANNEL set (the channel is read at module
// load). ?check=1 forces the awaited path so the result is deterministic.
async function version(channel, query = "?check=1") {
  if (channel) process.env.INSTALL_CHANNEL = channel;
  else delete process.env.INSTALL_CHANNEL;
  vi.resetModules();
  global.__npmVersionCache = { value: null, fetchedAt: 0 };
  const { GET } = await import("../../src/app/api/version/route.js");
  return (await GET(new Request(`http://localhost/api/version${query}`))).json();
}

beforeEach(() => {
  mocks.settings = { autoUpdateCheck: true };
  mocks.npmLatest = null;
  mocks.githubTag = null;
  mocks.npmCalls = 0;
  mocks.githubCalls = 0;
  mocks.githubFail = false;
});
afterAll(() => {
  if (originalDataDir === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = originalDataDir;
  delete process.env.INSTALL_CHANNEL;
  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe("desktop / fpk channels take the GitHub Release tag as authoritative", () => {
  it("reports the newer release even when npm still shows the OLD version", async () => {
    mocks.npmLatest = "1.8.5";
    mocks.githubTag = "v9.9.9";
    const data = await version("desktop");
    expect(data.latestVersion).toBe("9.9.9");
    expect(data.hasUpdate).toBe(true);
  });

  it("reports the newer release even when npm is FROZEN (answers nothing)", async () => {
    // The exact incident: npm publish 403'd, latest stayed 1.8.5, but the
    // release already had 1.8.6. The desktop must not say "already latest".
    mocks.npmLatest = null;
    mocks.githubTag = "v9.9.9";
    const data = await version("desktop");
    expect(data.latestVersion).toBe("9.9.9");
    expect(data.hasUpdate).toBe(true);
    expect(data.releaseUrl).toContain("releases/tag/v9.9.9");
  });

  it("fpk behaves identically to desktop", async () => {
    mocks.npmLatest = null;
    mocks.githubTag = "v9.9.9";
    const data = await version("fpk");
    expect(data.latestVersion).toBe("9.9.9");
    expect(data.hasUpdate).toBe(true);
  });

  it("keeps npm when npm is somehow NEWER than the release tag", async () => {
    mocks.npmLatest = "1.9.0";
    mocks.githubTag = "v1.8.6";
    const data = await version("desktop");
    expect(data.latestVersion).toBe("1.9.0");
  });
});

describe("npm / standalone / docker channels keep npm as the source", () => {
  it("does NOT add a GitHub call when npm answers", async () => {
    mocks.npmLatest = "1.8.6";
    mocks.githubTag = "v1.8.6";
    const data = await version("");
    expect(data.latestVersion).toBe("1.8.6");
    expect(mocks.npmCalls).toBe(1);
    expect(mocks.githubCalls).toBe(0);
  });

  it("falls back to the release tag only when npm answers nothing", async () => {
    mocks.npmLatest = null;
    mocks.githubTag = "v1.8.6";
    const data = await version("");
    expect(data.latestVersion).toBe("1.8.6");
    expect(mocks.githubCalls).toBe(1);
  });

  it("no releaseUrl for the npm channel (install command is npm, not a release)", async () => {
    mocks.npmLatest = "1.8.6";
    const data = await version("");
    expect(data.releaseUrl).toBeNull();
    expect(data.installChannel).toBe("");
  });
});

describe("both sources failing degrades to no-update, never a crash", () => {
  it("npm null + GitHub failure → latestVersion null, hasUpdate false", async () => {
    mocks.npmLatest = null;
    mocks.githubFail = true;
    const data = await version("desktop");
    expect(data.latestVersion).toBeNull();
    expect(data.hasUpdate).toBe(false);
    expect(data.currentVersion).toBeTruthy();
  });

  it("GitHub 403-style empty body on the npm channel with npm present → npm still wins", async () => {
    mocks.npmLatest = "1.8.6";
    mocks.githubFail = true;
    const data = await version("");
    expect(data.latestVersion).toBe("1.8.6");
  });
});

describe("the setting still gates every source", () => {
  it("autoUpdateCheck off + desktop: no call at all, no stale release surfaced", async () => {
    mocks.settings = { autoUpdateCheck: false };
    mocks.githubTag = "v1.8.6";
    global.__npmVersionCache = { value: "9.9.9", fetchedAt: Date.now() };
    const data = await version("desktop", "");
    expect(mocks.npmCalls).toBe(0);
    expect(mocks.githubCalls).toBe(0);
    expect(data).toMatchObject({ latestVersion: null, hasUpdate: false, updateCheck: false });
  });
});
