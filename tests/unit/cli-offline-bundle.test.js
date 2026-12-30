import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const SQLITE_HOOK = "../../cli/hooks/sqliteRuntime.js";
const TRAY_HOOK = "../../cli/hooks/trayRuntime.js";
const CLI_PATH = new URL("../../cli/cli.js", import.meta.url);

const { ensureModuleInBundle } = require("../../cli/scripts/build-cli.js");
const {
  buildOfflinePackageJson,
  ensureMinimalSqlJs,
  findSensitiveInTarEntries,
  findSensitiveInTree,
  verifyTarballEntries,
} = require("../../cli/scripts/pack-offline.js");

function loadHooksWithFakeSpawn(fake) {
  const cp = require("child_process");
  const original = cp.spawnSync;
  cp.spawnSync = fake;
  for (const rel of [SQLITE_HOOK, TRAY_HOOK]) delete require.cache[require.resolve(rel)];
  const sqlite = require(SQLITE_HOOK);
  const tray = require(TRAY_HOOK);
  return { sqlite, tray, restore: () => { cp.spawnSync = original; } };
}

let tempDirs = [];
let dataDir;

function makeTempDir(prefix = "10router-offline-test-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  dataDir = makeTempDir("10router-offline-data-");
  process.env.DATA_DIR = dataDir;
  delete process.env.TENROUTER_OFFLINE;
  delete process.env.npm_config_offline;
});

afterEach(() => {
  delete process.env.DATA_DIR;
  delete process.env.TENROUTER_OFFLINE;
  delete process.env.npm_config_offline;
  for (const dir of tempDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

describe("offline mode detection & runtime hooks", () => {
  it("detects offline mode from env vars and package.json marker", () => {
    const sqlite = require(SQLITE_HOOK);
    expect(sqlite.isOfflineMode({ env: {}, pkg: {} })).toBe(false);
    expect(sqlite.isOfflineMode({ env: { TENROUTER_OFFLINE: "1" }, pkg: {} })).toBe(true);
    expect(sqlite.isOfflineMode({ env: { npm_config_offline: "true" }, pkg: {} })).toBe(true);
    expect(sqlite.isOfflineMode({ env: {}, pkg: { tenrouterOffline: true } })).toBe(true);
  });

  it("ensureSqliteRuntime never invokes npmInstall when offline", () => {
    const calls = [];
    const { sqlite, restore } = loadHooksWithFakeSpawn((cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      return { status: 0, stdout: "", stderr: "" };
    });
    try {
      const res = sqlite.ensureSqliteRuntime({ silent: true, offline: true });
      expect(calls).toHaveLength(0);
      expect(res.offline).toBe(true);
      expect(typeof res.nodeSqlite).toBe("boolean");
      expect(typeof res.sqlJs).toBe("boolean");
      expect(typeof res.betterSqlite).toBe("boolean");
    } finally {
      restore();
    }
  });

  it("ensureSqliteRuntime respects npm_config_offline=true without spawning npm", () => {
    process.env.npm_config_offline = "true";
    const calls = [];
    const { sqlite, restore } = loadHooksWithFakeSpawn((cmd, args) => {
      calls.push({ cmd, args });
      return { status: 0, stdout: "", stderr: "" };
    });
    try {
      const res = sqlite.ensureSqliteRuntime({ silent: true });
      expect(calls).toHaveLength(0);
      expect(res.offline).toBe(true);
    } finally {
      restore();
    }
  });

  it("ensureTrayRuntime never invokes npmInstall when offline on POSIX", () => {
    const calls = [];
    const { tray, restore } = loadHooksWithFakeSpawn((cmd, args) => {
      calls.push({ cmd, args });
      return { status: 0, stdout: "", stderr: "" };
    });
    const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
    try {
      Object.defineProperty(process, "platform", { value: "linux", configurable: true });
      const res = tray.ensureTrayRuntime({ silent: true, offline: true });
      expect(calls).toHaveLength(0);
      expect(res).toEqual({ systray: false, offline: true });
    } finally {
      Object.defineProperty(process, "platform", descriptor);
      restore();
    }
  });

  it("cli.js handles --help / --version before runtime self-heal and skips update check when offline", () => {
    const src = fs.readFileSync(CLI_PATH, "utf8");
    const helpExitIdx = src.indexOf('args[i] === "--help" || args[i] === "-h"');
    const versionExitIdx = src.indexOf('args[i] === "--version" || args[i] === "-v"');
    const sqliteCallIdx = src.indexOf("ensureSqliteRuntime({ silent: true })");
    const trayCallIdx = src.indexOf("ensureTrayRuntime({ silent: true })");

    expect(helpExitIdx).toBeGreaterThan(-1);
    expect(versionExitIdx).toBeGreaterThan(-1);
    expect(sqliteCallIdx).toBeGreaterThan(helpExitIdx);
    expect(sqliteCallIdx).toBeGreaterThan(versionExitIdx);
    expect(trayCallIdx).toBeGreaterThan(sqliteCallIdx);
    expect(src).toMatch(/if\s*\(skipUpdate\s*\|\|\s*isOfflineMode\(\)\s*\|\|\s*autoUpdateCheckDisabled\(\)\)/);
  });
});

describe("build-cli ensureModuleInBundle", () => {
  it("repairs sql.js when directory exists without dist/sql-wasm.wasm", () => {
    const root = makeTempDir("10router-bundle-");
    const cliAppDir = path.join(root, "cli-app");
    const repoRoot = path.join(root, "repo");

    const partialDest = path.join(cliAppDir, "node_modules", "sql.js", "dist");
    fs.mkdirSync(partialDest, { recursive: true });
    fs.writeFileSync(path.join(partialDest, "sql-wasm.js"), "stub js");

    const completeSrc = path.join(repoRoot, "node_modules", "sql.js", "dist");
    fs.mkdirSync(completeSrc, { recursive: true });
    fs.writeFileSync(path.join(completeSrc, "sql-wasm.js"), "full js");
    fs.writeFileSync(path.join(completeSrc, "sql-wasm.wasm"), "wasm bytes");

    const res = ensureModuleInBundle(cliAppDir, "sql.js", {
      srcRoots: [repoRoot],
      requiredRelPath: path.join("dist", "sql-wasm.wasm"),
      log: () => {},
      warn: () => {},
    });

    expect(res.status).toBe("repaired");
    expect(fs.readFileSync(path.join(partialDest, "sql-wasm.wasm"), "utf8")).toBe("wasm bytes");
  });
});

describe("pack-offline helpers", () => {
  it("buildOfflinePackageJson bundles runtime deps, drops devDependencies, and stamps offline marker", () => {
    const orig = {
      name: "@techysy/10router",
      version: "1.9.0",
      dependencies: {
        undici: "^7.19.2",
        enquirer: "^2.4.1",
        react: "19.2.1",
      },
      devDependencies: {
        esbuild: "^0.25.12",
      },
    };
    const staged = buildOfflinePackageJson(orig);

    expect(staged.bundledDependencies).toEqual(["enquirer", "react", "undici"]);
    expect(staged.tenrouterOffline).toBe(true);
    expect(staged.devDependencies).toBeUndefined();
    // Original object must stay untouched
    expect(orig.bundledDependencies).toBeUndefined();
    expect(orig.tenrouterOffline).toBeUndefined();
    expect(orig.devDependencies).toEqual({ esbuild: "^0.25.12" });
  });

  it("ensureMinimalSqlJs copies only runtime files and omits debug/asm blobs", () => {
    const root = makeTempDir("10router-minsql-");
    const srcPkg = path.join(root, "repo", "node_modules", "sql.js");
    const cliAppDir = path.join(root, "cli-app");
    fs.mkdirSync(path.join(srcPkg, "dist"), { recursive: true });
    fs.writeFileSync(path.join(srcPkg, "package.json"), JSON.stringify({ name: "sql.js" }));
    fs.writeFileSync(path.join(srcPkg, "LICENSE"), "MIT");
    fs.writeFileSync(path.join(srcPkg, "dist", "sql-wasm.js"), "js");
    fs.writeFileSync(path.join(srcPkg, "dist", "sql-wasm.wasm"), "wasm");
    fs.writeFileSync(path.join(srcPkg, "dist", "sql-asm-debug.js"), "huge debug");

    const out = ensureMinimalSqlJs(cliAppDir, { srcRoots: [path.join(root, "repo")] });
    expect(fs.existsSync(path.join(out, "dist", "sql-wasm.wasm"))).toBe(true);
    expect(fs.existsSync(path.join(out, "dist", "sql-wasm.js"))).toBe(true);
    expect(fs.existsSync(path.join(out, "dist", "sql-asm-debug.js"))).toBe(false);
  });

  it("detects sensitive files in directory trees and tarball entry lists", () => {
    const dir = makeTempDir("10router-sec-");
    fs.writeFileSync(path.join(dir, ".env"), "SECRET=1");
    fs.writeFileSync(path.join(dir, "jwt-secret"), "abc");
    fs.writeFileSync(path.join(dir, "safe.txt"), "ok");

    const hits = findSensitiveInTree(dir);
    expect(hits).toHaveLength(2);

    const tarHits = findSensitiveInTarEntries([
      "package/cli.js",
      "package/app/data.sqlite",
      "package/app/.env.local",
      "package/app/.env.example",
    ]);
    expect(tarHits).toEqual(["package/app/data.sqlite", "package/app/.env.local"]);
  });

  it("verifyTarballEntries passes complete offline layout and rejects missing/forbidden/sensitive entries", () => {
    const deps = ["enquirer", "node-forge", "node-machine-id", "react", "react-dom", "undici"];
    const baseEntries = [
      "package/package.json",
      "package/cli.js",
      "package/app/custom-server.js",
      "package/app/node_modules/sql.js/dist/sql-wasm.wasm",
      ...deps.map((d) => `package/node_modules/${d}/package.json`),
    ];

    expect(verifyTarballEntries(baseEntries, deps).hasSqlJsWasm).toBe(true);

    expect(() =>
      verifyTarballEntries([...baseEntries, "package/node_modules/better-sqlite3/package.json"], deps),
    ).toThrow(/better-sqlite3/);

    expect(() =>
      verifyTarballEntries([...baseEntries, "package/app/machine-id"], deps),
    ).toThrow(/Sensitive/);

    expect(() =>
      verifyTarballEntries(baseEntries.filter((e) => !e.endsWith("sql-wasm.wasm")), deps),
    ).toThrow(/sql-wasm\.wasm/);
  });
});
