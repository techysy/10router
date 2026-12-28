/**
 * Build identity — "which build is answering", as opposed to the version string
 * package.json carries. A test-build stamp or a hot replace moves the version
 * independently of the code, which is how a panel ended up showing the new
 * release number on top of the old bundle more than once. So the build bakes
 * in its commit, the server publishes the dist directory it booted with, and
 * two read-only endpoints expose the result for `10router status / verify`:
 *
 *   /api/version          → `build: { commit, dirty, builtAt, buildId }`
 *   /api/build/marker     → does the served client bundle contain a literal?
 *
 * What is locked down here:
 *   - unknown stays null (never a guessed commit) when git / BUILD_ID is absent;
 *   - the marker scan opens only .js/.css under the build's own static/ dir,
 *     treats the needle as a literal, and is bounded in files and bytes;
 *   - bad input is a 400, a server without a build dir says so instead of 500.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { readBuildIdentity } from "../../scripts/build-identity.mjs";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "10router-build-identity-"));
const originalDataDir = process.env.DATA_DIR;
process.env.DATA_DIR = tempDir;

const ENV_KEYS = ["TENROUTER_BUILD_COMMIT", "TENROUTER_BUILD_DIRTY", "TENROUTER_BUILD_TIME", "TENROUTER_BUILD_DIST_DIR"];
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
const BUILD_ENV = { TENROUTER_BUILD_COMMIT: "72b1ae5cd0ab", TENROUTER_BUILD_DIRTY: "false", TENROUTER_BUILD_TIME: "2026-12-28T01:02:03.000Z" };

beforeEach(() => {
  for (const k of ENV_KEYS) delete process.env[k];
});
afterAll(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
  try {
    fs.rmSync(tempDir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

// ---------------------------------------------------------------------------
// scripts/build-identity.mjs — read at next.config load, inlined by `env`
// ---------------------------------------------------------------------------

/** git stand-in keyed by the joined argv; a missing entry or an Error means "git failed". */
function fakeGit(table) {
  const calls = [];
  const exec = (cmd, args, opts) => {
    calls.push({ cmd, args: args.join(" "), opts });
    const hit = table[args.join(" ")];
    if (hit === undefined || hit instanceof Error) throw hit ?? new Error(`git ${args.join(" ")} failed`);
    return hit;
  };
  return { exec, calls };
}

describe("readBuildIdentity", () => {
  const at = new Date("2026-12-28T10:00:00.000Z");

  it("a clean tree: the commit, dirty:false, the build time", () => {
    const git = fakeGit({ "rev-parse HEAD": "72b1ae5cd0ab\n\n", "status --porcelain": "" });
    expect(readBuildIdentity({ projectRoot: "R", exec: git.exec, now: () => at })).toEqual({
      commit: "72b1ae5cd0ab",
      dirty: false,
      builtAt: "2026-12-28T10:00:00.000Z",
    });
    expect(git.calls[0]).toMatchObject({ cmd: "git", args: "rev-parse HEAD", opts: { cwd: "R", timeout: 15000 } });
  });

  it("edited files make the tree dirty", () => {
    const git = fakeGit({ "rev-parse HEAD": "abc", "status --porcelain": " M src/app/globals.css\n" });
    expect(readBuildIdentity({ projectRoot: "R", exec: git.exec, now: () => at }).dirty).toBe(true);
  });

  it("an untracked source file is dirty too — it compiles into the build", () => {
    const git = fakeGit({ "rev-parse HEAD": "abc", "status --porcelain": "?? cli/src/cli/ops/status.js\n" });
    expect(readBuildIdentity({ projectRoot: "R", exec: git.exec, now: () => at }).dirty).toBe(true);
  });

  it("no git at all (tarball, shallow export): everything unknown, still a build time", () => {
    const git = fakeGit({});
    expect(readBuildIdentity({ projectRoot: "R", exec: git.exec, now: () => at })).toEqual({
      commit: null,
      dirty: null,
      builtAt: "2026-12-28T10:00:00.000Z",
    });
    // It did not go on to ask about the tree state.
    expect(git.calls).toHaveLength(1);
  });

  it("the commit is known but the tree state is not: dirty stays null, not false", () => {
    const git = fakeGit({ "rev-parse HEAD": "abc", "status --porcelain": new Error("dubious ownership") });
    expect(readBuildIdentity({ projectRoot: "R", exec: git.exec, now: () => at })).toMatchObject({ commit: "abc", dirty: null });
  });

  it("next.config.mjs inlines exactly these three values", () => {
    const src = fs.readFileSync(new URL("../../next.config.mjs", import.meta.url), "utf8");
    expect(src).toContain('from "./scripts/build-identity.mjs"');
    expect(src).toContain("readBuildIdentity({ projectRoot })");
    expect(src).toContain('TENROUTER_BUILD_COMMIT: buildIdentity.commit ?? ""');
    expect(src).toContain('TENROUTER_BUILD_DIRTY: buildIdentity.dirty === null ? "" : String(buildIdentity.dirty)');
    expect(src).toContain("TENROUTER_BUILD_TIME: buildIdentity.builtAt");
  });

  it("the runtime reads them as direct `process.env.NAME` expressions, or Next cannot inline them", () => {
    // Next applies `env` through DefinePlugin, which only rewrites that exact
    // shape. A helper doing `process.env[name]` compiled into a runtime lookup
    // once, and every real build shipped `build: { commit: null, … }` while the
    // unit tests — which set the variables for real — stayed green.
    const raw = fs.readFileSync(new URL("../../src/lib/buildInfo.js", import.meta.url), "utf8");
    const src = raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, ""); // comments may name the bad shape
    for (const name of ["TENROUTER_BUILD_COMMIT", "TENROUTER_BUILD_DIRTY", "TENROUTER_BUILD_TIME"]) {
      expect(src, name).toContain(`process.env.${name}`);
    }
    expect(src).not.toMatch(/process\.env\[/);
  });
});

// ---------------------------------------------------------------------------
// src/lib/buildInfo.js — the runtime side
// ---------------------------------------------------------------------------

describe("getBuildInfo", () => {
  // The values are cached per module instance (read once, like the build
  // itself), so every case starts from a fresh module.
  const fresh = async () => {
    vi.resetModules();
    return import("../../src/lib/buildInfo.js");
  };

  it("is all null on a server that carries no identity (next dev, bare next start)", async () => {
    const { getBuildInfo } = await fresh();
    expect(getBuildInfo()).toEqual({ commit: null, dirty: null, builtAt: null, buildId: null });
  });

  it("turns the inlined strings back into values, and an empty string into null", async () => {
    Object.assign(process.env, BUILD_ENV);
    let mod = await fresh();
    expect(mod.getBuildInfo()).toEqual({ commit: "72b1ae5cd0ab", dirty: false, builtAt: "2026-12-28T01:02:03.000Z", buildId: null });

    process.env.TENROUTER_BUILD_DIRTY = "true";
    process.env.TENROUTER_BUILD_COMMIT = "";
    mod = await fresh();
    expect(mod.getBuildInfo()).toMatchObject({ commit: null, dirty: true });
  });

  it("reads BUILD_ID from the dist dir the server published", async () => {
    Object.assign(process.env, BUILD_ENV);
    const distDir = fs.mkdtempSync(path.join(os.tmpdir(), "10router-dist-"));
    try {
      const { getBuildInfo } = await fresh();
      expect(getBuildInfo().buildId).toBeNull();
      fs.writeFileSync(path.join(distDir, "BUILD_ID"), "Bld-42\n");
      expect(getBuildInfo({ distDir }).buildId).toBe("Bld-42");
      process.env.TENROUTER_BUILD_DIST_DIR = distDir;
      expect(getBuildInfo().buildId).toBe("Bld-42");
    } finally {
      fs.rmSync(distDir, { recursive: true, force: true });
    }
  });

  it("is read once per dist dir, like the build itself", async () => {
    process.env.TENROUTER_BUILD_COMMIT = "first";
    const { getBuildInfo, __resetBuildInfoCache } = await fresh();
    const a = getBuildInfo();
    process.env.TENROUTER_BUILD_COMMIT = "second";
    expect(getBuildInfo()).toBe(a);
    __resetBuildInfoCache();
    expect(getBuildInfo().commit).toBe("second");
  });
});

// ---------------------------------------------------------------------------
// /api/build/marker — scan
// ---------------------------------------------------------------------------

function makeDist() {
  const distDir = fs.mkdtempSync(path.join(os.tmpdir(), "10router-marker-"));
  const write = (rel, text) => {
    const file = path.join(distDir, "static", rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };
  write("chunks/a.js", 'e("text-success-ink")');
  write("chunks/b.js", "nothing to see");
  write("css/app.css", ".text-success-ink{color:red}");
  // Media is served from the same tree but is never a place a code literal lives.
  write("media/logo.svg", "<svg>text-success-ink</svg>");
  write("media/poster.png", "text-success-ink");
  return distDir;
}

describe("scanBuildAssets", () => {
  let distDir;
  beforeEach(() => {
    distDir = makeDist();
  });
  afterEach(() => {
    fs.rmSync(distDir, { recursive: true, force: true });
  });

  it("finds a literal in the .js / .css of the build and reports served URLs", async () => {
    const { scanBuildAssets } = await import("../../src/app/api/build/marker/route.js");
    const res = scanBuildAssets({ distDir, needle: "text-success-ink" });
    expect(res).toEqual({
      found: true,
      matched: expect.arrayContaining(["/_next/static/chunks/a.js", "/_next/static/css/app.css"]),
      scanned: 3,
      truncated: false,
    });
    expect(res.matched).toHaveLength(2);
  });

  it("a needle that is not in the bundle is a clean negative", async () => {
    const { scanBuildAssets } = await import("../../src/app/api/build/marker/route.js");
    expect(scanBuildAssets({ distDir, needle: "border-danger-30" })).toEqual({ found: false, matched: [], scanned: 3, truncated: false });
  });

  it("treats the needle as a literal, never as a pattern", async () => {
    const { scanBuildAssets } = await import("../../src/app/api/build/marker/route.js");
    expect(scanBuildAssets({ distDir, needle: 'e("text-success-ink")' }).found).toBe(true);
    // As a regex "[a-z]" would match everything; as text it matches nothing.
    expect(scanBuildAssets({ distDir, needle: "[a-z]+" }).found).toBe(false);
  });

  it("--path narrows the scan to assets whose URL contains it", async () => {
    const { scanBuildAssets } = await import("../../src/app/api/build/marker/route.js");
    expect(scanBuildAssets({ distDir, needle: "text-success-ink", pathFilter: "/css/" })).toEqual({
      found: true,
      matched: ["/_next/static/css/app.css"],
      scanned: 1,
      truncated: false,
    });
    expect(scanBuildAssets({ distDir, needle: "text-success-ink", pathFilter: "nowhere" })).toMatchObject({ found: false, scanned: 0 });
  });

  it("is bounded in files and bytes, and says so when it stopped early", async () => {
    const { scanBuildAssets } = await import("../../src/app/api/build/marker/route.js");
    const byFiles = scanBuildAssets({ distDir, needle: "nope", maxFiles: 2 });
    expect(byFiles).toMatchObject({ scanned: 2, truncated: true, found: false });
    const byBytes = scanBuildAssets({ distDir, needle: "text-success-ink", maxTotalBytes: 5 });
    expect(byBytes).toMatchObject({ truncated: true, scanned: 0 });
  });

  it("no needle, or no build tree: nothing read, nothing claimed", async () => {
    const { scanBuildAssets } = await import("../../src/app/api/build/marker/route.js");
    const empty = { found: false, matched: [], scanned: 0, truncated: false };
    expect(scanBuildAssets({ distDir, needle: "" })).toEqual(empty);
    expect(scanBuildAssets({ distDir, needle: "   " })).toEqual(empty);
    expect(scanBuildAssets({ distDir: path.join(distDir, "missing"), needle: "text-success-ink" })).toEqual(empty);
  });
});

describe("GET /api/build/marker", () => {
  const GET = async (query, init) => {
    const { GET: handler } = await import("../../src/app/api/build/marker/route.js");
    return handler(new Request(`http://localhost/api/build/marker${query}`, init));
  };

  it("400 without a needle, or with an oversized one", async () => {
    expect((await GET("")).status).toBe(400);
    expect(await (await GET("?needle=%20%20")).json()).toEqual({ error: "needle is required" });
    expect((await GET(`?needle=${"x".repeat(201)}`)).status).toBe(400);
    expect((await GET("?needle=ok&path=" + "y".repeat(201))).status).toBe(400);
  });

  it("says `supported:false` instead of guessing when the server has no build dir", async () => {
    const res = await GET("?needle=abc");
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(await res.json()).toEqual({
      supported: false,
      needle: "abc",
      path: null,
      found: null,
      matched: [],
      scanned: 0,
      truncated: false,
      reason: "no-build-dir",
    });
  });

  it("refuses a cross-site browser request before it does anything else", async () => {
    const refused = await GET("?needle=abc", { headers: { "sec-fetch-site": "cross-site" } });
    expect(refused.status).toBe(403);
    expect(refused.headers.get("Cache-Control")).toBe("no-store");
    expect(await refused.json()).toEqual({ error: "cross-site requests are refused" });
    // The dashboard's own origin, another port on the same host, and the CLI
    // (which sends no Fetch Metadata at all) are not cross-site.
    for (const site of ["same-origin", "same-site", "none"]) {
      expect((await GET("?needle=abc", { headers: { "sec-fetch-site": site } })).status).toBe(200);
    }
    expect((await GET("?needle=abc")).status).toBe(200);
  });

  it("reports the scan of the running build", async () => {
    const distDir = makeDist();
    try {
      process.env.TENROUTER_BUILD_DIST_DIR = distDir;
      const hit = await (await GET("?needle=text-success-ink&path=chunks")).json();
      // path=chunks narrows to the chunks dir — both files there are read, one hits.
      expect(hit).toMatchObject({ supported: true, needle: "text-success-ink", path: "chunks", found: true, scanned: 2 });
      expect(hit.matched).toEqual(["/_next/static/chunks/a.js"]);
      const miss = await (await GET("?needle=nope")).json();
      expect(miss).toMatchObject({ supported: true, found: false, matched: [], scanned: 3 });
    } finally {
      delete process.env.TENROUTER_BUILD_DIST_DIR;
      fs.rmSync(distDir, { recursive: true, force: true });
    }
  });

  it("answers a repeated needle from the cache, and forgets the cache when BUILD_ID moves", async () => {
    const distDir = makeDist();
    try {
      fs.writeFileSync(path.join(distDir, "BUILD_ID"), "Bld-1\n");
      process.env.TENROUTER_BUILD_DIST_DIR = distDir;
      const first = await (await GET("?needle=text-success-ink")).json();
      expect(first).toMatchObject({ found: true, scanned: 3 });
      // The tree changes under the same BUILD_ID content only if someone edits
      // a build in place — the cache cannot see that, by design.
      fs.rmSync(path.join(distDir, "static", "chunks"), { recursive: true, force: true });
      expect(await (await GET("?needle=text-success-ink")).json()).toEqual(first);
      // A build that replaced this one is never answered from this one's cache:
      // the chunks are gone, only the stylesheet still carries the literal.
      fs.writeFileSync(path.join(distDir, "BUILD_ID"), "Bld-2\n");
      const after = await (await GET("?needle=text-success-ink")).json();
      expect(after).toMatchObject({ found: true, scanned: 1 });
      expect(after.matched).toEqual(["/_next/static/css/app.css"]);
    } finally {
      delete process.env.TENROUTER_BUILD_DIST_DIR;
      fs.rmSync(distDir, { recursive: true, force: true });
    }
  });
});

describe("markerScan — one scan per second at most, answers cached per build", () => {
  let createMarkerScan;
  let getMarkerScan;
  let __resetMarkerScan;
  beforeAll(async () => {
    ({ createMarkerScan, getMarkerScan, __resetMarkerScan } = await import("../../src/lib/markerScan.js"));
  });

  /** A build dir, a counting scan and a clock that only moves when something sleeps. */
  const rig = async ({ buildId = "Bld-1", cacheMax = 2, scan } = {}) => {
    const distDir = fs.mkdtempSync(path.join(os.tmpdir(), "10router-markerscan-"));
    const writeId = (id) => fs.writeFileSync(path.join(distDir, "BUILD_ID"), `${id}\n`);
    if (buildId) writeId(buildId);
    let clock = 0;
    const scannedAt = [];
    const counting =
      scan ||
      (({ needle }) => {
        scannedAt.push(clock);
        return { found: needle === "hit", matched: needle === "hit" ? ["/_next/static/chunks/a.js"] : [], scanned: 3, truncated: false };
      });
    const controls = createMarkerScan({
      distDir,
      scan: (...args) => counting(...args),
      minIntervalMs: 1000,
      cacheMax,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    });
    return { distDir, writeId, controls, scannedAt, clock: () => clock };
  };
  const dirs = [];
  afterEach(() => {
    __resetMarkerScan();
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });
  const make = async (options) => {
    const made = await rig(options);
    dirs.push(made.distDir);
    return made;
  };

  it("asks the bundle once however many callers want the same needle", async () => {
    const { controls, scannedAt } = await make();
    const answers = await Promise.all(Array.from({ length: 5 }, () => controls.answer({ needle: "hit" })));
    expect(scannedAt).toEqual([0]);
    for (const answer of answers) expect(answer).toMatchObject({ found: true, scanned: 3 });
  });

  it("different needles take turns, and turns are minIntervalMs apart", async () => {
    const { controls, scannedAt } = await make({ cacheMax: 8 });
    const [a, b, c] = await Promise.all([
      controls.answer({ needle: "hit" }),
      controls.answer({ needle: "miss-1" }),
      controls.answer({ needle: "miss-2" }),
    ]);
    expect(scannedAt).toEqual([0, 1000, 2000]);
    expect([a.found, b.found, c.found]).toEqual([true, false, false]);
    // A cached answer costs no turn at all.
    expect(await controls.answer({ needle: "hit" })).toMatchObject({ found: true });
    expect(scannedAt).toEqual([0, 1000, 2000]);
  });

  it("the needle and the path filter are the cache key together", async () => {
    const { controls, scannedAt } = await make();
    await controls.answer({ needle: "hit", pathFilter: "chunks" });
    await Promise.all([controls.answer({ needle: "hit", pathFilter: "chunks" }), controls.answer({ needle: "hit" })]);
    expect(scannedAt).toEqual([0, 1000]);
  });

  it("the cache dies with BUILD_ID", async () => {
    const { controls, writeId, scannedAt } = await make();
    await controls.answer({ needle: "hit" });
    writeId("Bld-2");
    expect(await controls.answer({ needle: "hit" })).toMatchObject({ found: true });
    expect(scannedAt).toEqual([0, 1000]);
  });

  it("without a BUILD_ID nothing is cached — there is no proof the tree is the same one", async () => {
    const { controls, scannedAt } = await make({ buildId: null });
    await controls.answer({ needle: "hit" });
    await controls.answer({ needle: "hit" });
    expect(scannedAt).toEqual([0, 1000]);
  });

  it("remembers cacheMax pairs, dropping the least recently used", async () => {
    const { controls, scannedAt } = await make({ cacheMax: 2 });
    await controls.answer({ needle: "a" });
    await controls.answer({ needle: "b" });
    await controls.answer({ needle: "a" }); // hit — "a" becomes the most recent
    await controls.answer({ needle: "c" }); // evicts "b"
    await controls.answer({ needle: "b" }); // scanned again
    expect(scannedAt).toEqual([0, 1000, 2000, 3000]);
  });

  it("a scan that throws rejects its caller and does not stall the next one", async () => {
    const { controls } = await make({
      scan: ({ needle }) => {
        if (needle === "boom") throw new Error("disk went away");
        return { found: true, matched: [], scanned: 1, truncated: false };
      },
    });
    await expect(controls.answer({ needle: "boom" })).rejects.toThrow("disk went away");
    expect(await controls.answer({ needle: "hit" })).toMatchObject({ found: true });
  });

  it("getMarkerScan shares one set of controls per build dir", async () => {
    const { distDir, controls } = await make();
    __resetMarkerScan();
    const scan = () => ({ found: false, matched: [], scanned: 0, truncated: false });
    const first = getMarkerScan(distDir, scan);
    expect(getMarkerScan(distDir, scan)).toBe(first);
    expect(first).not.toBe(controls);
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "10router-markerscan-other-"));
    dirs.push(other);
    expect(getMarkerScan(other, scan)).not.toBe(first);
    __resetMarkerScan();
    expect(getMarkerScan(distDir, scan)).not.toBe(first);
  });

  it("refuses to be built without a scan to run", () => {
    expect(() => createMarkerScan({ distDir: "x" })).toThrow("scan must be a function");
  });
});

// ---------------------------------------------------------------------------
// /api/version — the `build` field
// ---------------------------------------------------------------------------

vi.mock("https", () => {
  const get = (url, opts, cb) => {
    if (typeof opts === "function") {
      cb = opts;
      opts = {};
    }
    const res = new EventEmitter();
    process.nextTick(() => {
      cb(res);
      res.emit("end");
    });
    return { on() { return this; }, destroy() {} };
  };
  return { default: { get }, get };
});
vi.mock("@/lib/localDb", () => ({
  getSettings: async () => ({ autoUpdateCheck: false }),
  updateSettings: async (u) => u,
}));
vi.mock("@/lib/network/outboundProxy", () => ({ applyOutboundProxyEnv: vi.fn() }));
vi.mock("open-sse/services/combo.js", () => ({ resetComboRotation: vi.fn() }));

describe("GET /api/version carries the build identity", () => {
  const version = async () => {
    vi.resetModules();
    global.__npmVersionCache = { value: null, fetchedAt: 0 };
    const { GET } = await import("../../src/app/api/version/route.js");
    return (await GET(new Request("http://localhost/api/version"))).json();
  };

  it("build is present and null-valued when the build carried no identity", async () => {
    const body = await version();
    expect(body.currentVersion).toBeTypeOf("string");
    expect(body.build).toEqual({ commit: null, dirty: null, builtAt: null, buildId: null });
  });

  it("reports what the build baked in, plus the BUILD_ID of the dist dir it runs from", async () => {
    Object.assign(process.env, BUILD_ENV);
    const distDir = fs.mkdtempSync(path.join(os.tmpdir(), "10router-dist-"));
    try {
      fs.writeFileSync(path.join(distDir, "BUILD_ID"), "Bld-7\n");
      process.env.TENROUTER_BUILD_DIST_DIR = distDir;
      const body = await version();
      expect(body.build).toEqual({
        commit: "72b1ae5cd0ab",
        dirty: false,
        builtAt: "2026-12-28T01:02:03.000Z",
        buildId: "Bld-7",
      });
    } finally {
      fs.rmSync(distDir, { recursive: true, force: true });
    }
  });
});
