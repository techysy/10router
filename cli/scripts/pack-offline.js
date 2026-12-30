#!/usr/bin/env node
"use strict";

/**
 * Build a TRUE offline npm CLI tarball (`techysy-10router-<version>-offline.tgz`)
 * inside an isolated staging directory without mutating `cli/package.json`,
 * `cli/package-lock.json`, or the normal npm publish tarball.
 *
 * What the offline tarball bundles:
 *   - cli.js, src/, hooks/, app/ (Next standalone bundle), README.md, LICENSE
 *   - All production `dependencies` from cli/package.json + their transitive
 *     deps inside `node_modules/` (declared in `bundledDependencies`)
 *   - Pure-JS + WASM `sql.js` (minimal: package.json, LICENSE, dist/sql-wasm.js,
 *     dist/sql-wasm.wasm) inside `app/node_modules/sql.js/` as the cross-platform
 *     SQLite fallback alongside Node >= 22.5 built-in `node:sqlite`
 *   - `tenrouterOffline: true` marker in staged package.json so postinstall,
 *     sqliteRuntime, trayRuntime, and cli.js never stall trying to hit npmjs.org
 *
 * What is deliberately NOT bundled:
 *   - `devDependencies` (esbuild, nodemon)
 *   - `better-sqlite3` (native addon; Windows EBUSY locks & platform-specific)
 *   - `systray` / `systray2` (unsigned Go binaries; AV false positives & platform-specific)
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync, spawnSync } = require("node:child_process");

const {
  SENSITIVE_BASENAMES,
  assertNoSensitiveArtifacts,
  assertRequiredApiArtifacts,
  copyRecursive,
  findSensitiveArtifacts,
} = require("./build-cli.js");

const cliDir = path.resolve(__dirname, "..");
const appDir = path.resolve(cliDir, "..");
const rootDir = path.resolve(appDir, "..");

const FORBIDDEN_BUNDLED_PKGS = ["better-sqlite3", "systray", "systray2"];
const ENV_SENSITIVE_PATTERN = /^\.env(?:\.local|\..+\.local)?$/;
const SQL_JS_MINIMAL_FILES = [
  "package.json",
  "LICENSE",
  "dist/sql-wasm.js",
  "dist/sql-wasm.wasm",
];

function isSensitiveBasename(name) {
  return SENSITIVE_BASENAMES.has(name) || ENV_SENSITIVE_PATTERN.test(name);
}

function findSensitiveInTree(dir) {
  const hits = [];
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return hits;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (isSensitiveBasename(entry.name)) {
      hits.push(full);
      continue;
    }
    if (entry.isDirectory()) hits.push(...findSensitiveInTree(full));
  }
  return hits;
}

function findSensitiveInTarEntries(entries) {
  const hits = [];
  for (const entry of entries) {
    const normalized = String(entry).trim().replace(/\\/g, "/");
    if (!normalized) continue;
    const parts = normalized.split("/").filter(Boolean);
    if (parts.some((p) => isSensitiveBasename(p))) hits.push(normalized);
  }
  return hits;
}

function buildOfflinePackageJson(pkg) {
  const runtimeDeps = Object.keys(pkg.dependencies || {}).sort();
  if (runtimeDeps.length === 0) {
    throw new Error("cli/package.json has no runtime dependencies to bundle");
  }
  const staged = { ...pkg };
  delete staged.devDependencies;
  staged.bundledDependencies = runtimeDeps;
  staged.tenrouterOffline = true;
  return staged;
}

function ensureMinimalSqlJs(cliAppDir, { srcRoots = [appDir, rootDir] } = {}) {
  const dest = path.join(cliAppDir, "node_modules", "sql.js");
  const candidates = [
    dest,
    ...srcRoots.map((r) => path.join(r, "node_modules", "sql.js")),
  ];
  const src = candidates.find((dir) => fs.existsSync(path.join(dir, "dist", "sql-wasm.wasm")));
  if (!src) {
    throw new Error(
      "Could not locate sql.js with dist/sql-wasm.wasm for the offline CLI bundle. " +
      "Run `npm install` in the repository root first.",
    );
  }

  const tmpDest = path.join(os.tmpdir(), `10router-sqljs-${process.pid}-${Date.now()}`);
  try {
    fs.mkdirSync(tmpDest, { recursive: true });
    for (const rel of SQL_JS_MINIMAL_FILES) {
      const from = path.join(src, rel);
      if (!fs.existsSync(from)) continue;
      const to = path.join(tmpDest, rel);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(from, to);
    }
    if (!fs.existsSync(path.join(tmpDest, "dist", "sql-wasm.wasm"))) {
      throw new Error("sql.js minimal copy is missing dist/sql-wasm.wasm");
    }
    fs.rmSync(dest, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    copyRecursive(tmpDest, dest);
  } finally {
    fs.rmSync(tmpDest, { recursive: true, force: true });
  }
  return dest;
}

function stripForbiddenPackages(baseDir) {
  const removed = [];
  for (const nmRoot of [
    path.join(baseDir, "node_modules"),
    path.join(baseDir, "app", "node_modules"),
  ]) {
    for (const pkg of FORBIDDEN_BUNDLED_PKGS) {
      const target = path.join(nmRoot, pkg);
      if (fs.existsSync(target)) {
        fs.rmSync(target, { recursive: true, force: true });
        removed.push(target);
      }
    }
  }
  return removed;
}

function runNpm(args, { cwd, env = process.env }) {
  const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
  const res = spawnSync(npmCmd, args, {
    cwd,
    env,
    stdio: "inherit",
    shell: process.platform === "win32",
  });
  if (res.status !== 0) {
    throw new Error(`npm ${args.join(" ")} failed with exit code ${res.status}`);
  }
}

function listTarEntries(tarballPath) {
  const out = execFileSync("tar", ["-tzf", tarballPath], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return out.split(/\r?\n/).filter(Boolean);
}

function verifyTarballEntries(entries, runtimeDeps) {
  const normalized = entries.map((e) => e.replace(/\\/g, "/"));
  const entrySet = new Set(normalized);

  const sensitiveHits = findSensitiveInTarEntries(normalized);
  if (sensitiveHits.length > 0) {
    throw new Error(
      `Sensitive artifacts found in offline tarball:\n${sensitiveHits.slice(0, 20).join("\n")}`,
    );
  }

  const missingDeps = runtimeDeps.filter(
    (dep) => !entrySet.has(`package/node_modules/${dep}/package.json`),
  );
  if (missingDeps.length > 0) {
    throw new Error(
      `Offline tarball is missing bundled runtime dependencies: ${missingDeps.join(", ")}`,
    );
  }

  const forbiddenHits = [];
  for (const pkg of FORBIDDEN_BUNDLED_PKGS) {
    const prefix1 = `package/node_modules/${pkg}/`;
    const prefix2 = `package/app/node_modules/${pkg}/`;
    if (normalized.some((e) => e.startsWith(prefix1) || e.startsWith(prefix2))) {
      forbiddenHits.push(pkg);
    }
  }
  if (forbiddenHits.length > 0) {
    throw new Error(
      `Offline tarball must not bundle platform/native packages: ${forbiddenHits.join(", ")}`,
    );
  }

  const hasSqlJsWasm = entrySet.has("package/app/node_modules/sql.js/dist/sql-wasm.wasm");
  if (!hasSqlJsWasm) {
    throw new Error(
      "Offline tarball is missing package/app/node_modules/sql.js/dist/sql-wasm.wasm",
    );
  }

  const hasServerEntry =
    entrySet.has("package/app/custom-server.js") || entrySet.has("package/app/server.js");
  if (!hasServerEntry) {
    throw new Error("Offline tarball is missing standalone server entry in package/app/");
  }

  return {
    totalEntries: normalized.length,
    bundledDeps: runtimeDeps,
    hasSqlJsWasm,
  };
}

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

function parseArgs(argv) {
  const opts = {
    build: false,
    outDir: appDir,
    checksumFile: "SHA256SUMS-cli-offline.txt",
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--build") {
      opts.build = true;
    } else if (arg === "--out" || arg === "-o") {
      opts.outDir = path.resolve(argv[++i]);
    } else if (arg === "--checksum-file") {
      opts.checksumFile = argv[++i];
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: node scripts/pack-offline.js [--build] [--out <dir>] [--checksum-file <name>]",
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

function packOffline(opts) {
  const cliAppDir = process.env.TENROUTER_CLI_APP_DIR
    || process.env.NINEROUTER_CLI_APP_DIR
    || path.join(cliDir, "app");

  if (opts.build || !fs.existsSync(path.join(cliAppDir, "server.js"))) {
    console.log("🔨 Building CLI standalone bundle first...");
    const res = spawnSync(process.execPath, [path.join(__dirname, "build-cli.js")], {
      cwd: cliDir,
      stdio: "inherit",
    });
    if (res.status !== 0) {
      throw new Error(`build-cli.js failed with exit code ${res.status}`);
    }
  }

  // Validate source bundle before staging
  assertRequiredApiArtifacts(cliAppDir);
  assertNoSensitiveArtifacts(cliAppDir);

  const cliPkgPath = path.join(cliDir, "package.json");
  const cliPkg = JSON.parse(fs.readFileSync(cliPkgPath, "utf8"));
  const runtimeDeps = Object.keys(cliPkg.dependencies || {}).sort();
  const offlineFileName = `techysy-10router-${cliPkg.version}-offline.tgz`;

  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), "10router-cli-offline-"));
  try {
    console.log(`📦 Staging offline CLI package in ${stageDir}...`);

    // 1. Copy whitelisted files from cli/package.json
    for (const rel of cliPkg.files || []) {
      const src = rel === "app" ? cliAppDir : path.join(cliDir, rel);
      const dest = path.join(stageDir, rel);
      if (!fs.existsSync(src)) {
        throw new Error(`Expected package file missing: ${src}`);
      }
      const stat = fs.statSync(src);
      if (stat.isDirectory()) {
        copyRecursive(src, dest);
      } else {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(src, dest);
      }
    }

    // 2. Ensure sql.js (minimal pure-JS + wasm) is bundled in staged app/node_modules
    ensureMinimalSqlJs(path.join(stageDir, "app"));
    console.log("✅ Embedded minimal pure-JS sql.js (with dist/sql-wasm.wasm)");

    // 3. Copy package.json (+ package-lock.json if present for reproducible install)
    fs.copyFileSync(cliPkgPath, path.join(stageDir, "package.json"));
    const lockSrc = path.join(cliDir, "package-lock.json");
    if (fs.existsSync(lockSrc)) {
      fs.copyFileSync(lockSrc, path.join(stageDir, "package-lock.json"));
    }

    // 4. Install production dependencies ONLY (no devDeps, no lifecycle scripts)
    console.log(`📥 Installing ${runtimeDeps.length} production dependencies into staging dir...`);
    runNpm(
      ["install", "--omit=dev", "--no-audit", "--no-fund", "--ignore-scripts"],
      { cwd: stageDir },
    );

    // 5. Write staged package.json with bundledDependencies + tenrouterOffline marker
    const stagedPkg = buildOfflinePackageJson(cliPkg);
    fs.writeFileSync(
      path.join(stageDir, "package.json"),
      JSON.stringify(stagedPkg, null, 2) + "\n",
    );

    // 6. Strip platform-specific / native packages & verify no secrets exist
    const removed = stripForbiddenPackages(stageDir);
    if (removed.length > 0) {
      console.log(`🧹 Removed forbidden packages from staging: ${removed.join(", ")}`);
    }
    const treeHits = findSensitiveInTree(stageDir);
    if (treeHits.length > 0) {
      throw new Error(`Sensitive artifacts found in staging dir:\n${treeHits.join("\n")}`);
    }

    // 7. Pack inside stageDir itself (avoids Windows `shell: true` splitting
    // spaces in `--pack-destination`), then copy across drives safely (avoids
    // EXDEV when os.tmpdir() and outDir sit on different volumes).
    fs.mkdirSync(opts.outDir, { recursive: true });
    console.log("📦 Running npm pack from staging directory...");
    runNpm(["pack", "--ignore-scripts"], {
      cwd: stageDir,
    });

    const packedDefault = path.join(stageDir, `techysy-10router-${cliPkg.version}.tgz`);
    const packedOffline = path.join(opts.outDir, offlineFileName);
    if (!fs.existsSync(packedDefault)) {
      throw new Error(`Expected packed tarball not found: ${packedDefault}`);
    }
    if (fs.existsSync(packedOffline)) fs.rmSync(packedOffline, { force: true });
    fs.copyFileSync(packedDefault, packedOffline);

    // 8. Verify tarball contents thoroughly
    const entries = listTarEntries(packedOffline);
    const verified = verifyTarballEntries(entries, runtimeDeps);

    // 9. Generate SHA256SUMS file
    const digest = sha256File(packedOffline);
    const checksumPath = path.join(opts.outDir, opts.checksumFile);
    fs.writeFileSync(checksumPath, `${digest}  ${offlineFileName}\n`);

    const sizeBytes = fs.statSync(packedOffline).size;
    console.log("\n✨ Offline CLI tarball ready!");
    console.log(`   File:      ${packedOffline}`);
    console.log(`   Size:      ${(sizeBytes / (1024 * 1024)).toFixed(2)} MB (${sizeBytes} bytes)`);
    console.log(`   SHA256:    ${digest}`);
    console.log(`   Checksums: ${checksumPath}`);
    console.log(`   Entries:   ${verified.totalEntries}`);
    console.log(`   Bundled:   ${runtimeDeps.join(", ")} + sql.js (minimal wasm)`);
    console.log(`   Excluded:  ${FORBIDDEN_BUNDLED_PKGS.join(", ")}, devDependencies`);

    return {
      tarballPath: packedOffline,
      fileName: offlineFileName,
      checksumPath,
      sha256: digest,
      sizeBytes,
      totalEntries: verified.totalEntries,
      runtimeDeps,
    };
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
}

module.exports = {
  FORBIDDEN_BUNDLED_PKGS,
  SQL_JS_MINIMAL_FILES,
  buildOfflinePackageJson,
  ensureMinimalSqlJs,
  findSensitiveInTarEntries,
  findSensitiveInTree,
  isSensitiveBasename,
  stripForbiddenPackages,
  verifyTarballEntries,
};

if (require.main === module) {
  try {
    packOffline(parseArgs(process.argv.slice(2)));
  } catch (err) {
    console.error(`❌ Offline CLI pack failed: ${err.message}`);
    process.exit(1);
  }
}
