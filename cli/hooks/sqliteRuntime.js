// Ensure better-sqlite3 is installed in USER_DATA_DIR/runtime/node_modules
// (user-writable, avoids Windows EBUSY locks during npm i -g updates).
// sql.js is bundled in bin/app already; node:sqlite / bun:sqlite are built-in.
const { execSync, spawnSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const BETTER_SQLITE3_VERSION = "12.6.2";
const SQL_JS_VERSION = "1.14.1";

function isTruthyFlag(value) {
  return value === "1" || value === "true";
}

function readLocalPackageJson() {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8"));
  } catch {
    return null;
  }
}

// True when running from the offline tarball bundle (`tenrouterOffline: true`
// stamped into the staged package.json), or when the caller explicitly runs
// offline (`TENROUTER_OFFLINE=1` or `npm --offline` setting
// `npm_config_offline=true`).
function isOfflineMode({ env = process.env, pkg = readLocalPackageJson() } = {}) {
  if (isTruthyFlag(env.TENROUTER_OFFLINE) || isTruthyFlag(env.npm_config_offline)) return true;
  if (pkg && pkg.tenrouterOffline === true) return true;
  return false;
}

// Node >= 22.5 ships built-in `node:sqlite` (Bun uses `bun:sqlite`).
function hasNodeSqlite({ versions = process.versions } = {}) {
  if (!versions || versions.bun || !versions.node) return false;
  const [maj, min] = versions.node.split(".").map(Number);
  return maj > 22 || (maj === 22 && min >= 5);
}

function getDataDir() {
  if (process.env.DATA_DIR) return process.env.DATA_DIR;
  return process.platform === "win32"
    ? path.join(process.env.APPDATA || os.homedir(), "10router")
    : path.join(os.homedir(), ".10router");
}

function getRuntimeDir() {
  return path.join(getDataDir(), "runtime");
}

function getRuntimeNodeModules() {
  return path.join(getRuntimeDir(), "node_modules");
}

function ensureRuntimeDir() {
  const dir = getRuntimeDir();
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  // Minimal package.json so npm treats it as a project root
  const pkgPath = path.join(dir, "package.json");
  if (!fs.existsSync(pkgPath)) {
    fs.writeFileSync(pkgPath, JSON.stringify({
      name: "10router-runtime",
      version: "1.0.0",
      private: true,
      description: "User-writable runtime deps for 10router (better-sqlite3 native binary)",
    }, null, 2));
  }
  return dir;
}

// Both helpers take the node_modules dir explicitly so a *diagnostic* can ask
// about a directory it was handed (doctor) while production code keeps the one
// default that matters. They are the single source of truth for "installed" vs
// "installed and actually usable": npm happily reports better-sqlite3 as present
// when its compiled binary never got built.
function hasModule(name, nodeModulesDir = getRuntimeNodeModules()) {
  return fs.existsSync(path.join(nodeModulesDir, name, "package.json"));
}

function isBetterSqliteBinaryValid(nodeModulesDir = getRuntimeNodeModules()) {
  const binary = path.join(nodeModulesDir, "better-sqlite3", "build", "Release", "better_sqlite3.node");
  if (!fs.existsSync(binary)) return false;
  try {
    const fd = fs.openSync(binary, "r");
    const buf = Buffer.alloc(4);
    fs.readSync(fd, buf, 0, 4, 0);
    fs.closeSync(fd);
    const magic = buf.toString("hex");
    if (process.platform === "linux") return magic.startsWith("7f454c46");
    if (process.platform === "darwin") return magic.startsWith("cffaedfe") || magic.startsWith("cefaedfe");
    if (process.platform === "win32") return magic.startsWith("4d5a");
    return true;
  } catch { return false; }
}

// Extract a short, user-friendly reason from npm stderr.
function summarizeNpmError(stderr = "") {
  const text = String(stderr);
  if (/ENOTFOUND|ETIMEDOUT|EAI_AGAIN|network|getaddrinfo/i.test(text)) return "No internet connection or registry unreachable";
  if (/EACCES|EPERM|permission denied/i.test(text)) return "Permission denied (check folder permissions)";
  if (/ENOSPC|no space/i.test(text)) return "Not enough disk space";
  if (/node-gyp|gyp ERR|python|MSBuild|Visual Studio|Xcode/i.test(text)) return "Missing build tools (Xcode CLT / Python / VS Build Tools)";
  if (/ETARGET|version.*not found/i.test(text)) return "Package version not found on registry";
  const m = text.match(/npm ERR! (.+)/);
  if (m) return m[1].slice(0, 200);
  const lastLine = text.trim().split(/\r?\n/).filter(Boolean).pop();
  return lastLine ? lastLine.slice(0, 200) : "Unknown error";
}

function runNpmInstall({ cwd, pkgs, extraArgs = [], timeout = 180000 }) {
  const args = ["install", ...pkgs, "--no-audit", "--no-fund", "--prefer-online", ...extraArgs];
  const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
  const res = spawnSync(npmCmd, args, {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
    timeout,
    shell: process.platform === "win32",
    encoding: "utf8",
  });
  return { ok: res.status === 0, code: res.status, stderr: res.stderr || "", stdout: res.stdout || "" };
}

// Always let npm RECORD these installs — never suppress saving. The runtime dir
// (~/.10router/runtime) is a single npm project shared by this hook and
// trayRuntime.js. A package present in node_modules but absent from
// runtime/package.json is "extraneous", so the next `npm install` in this dir
// prunes it: sqlite hook installs better-sqlite3 → tray hook installs systray2
// and prunes better-sqlite3 → the round after prunes systray2 right back.
// Recording each install as a real dependency makes npm keep both. (Regression
// guard: tests/unit/runtime-hooks-install-args.test.js asserts no hook ever
// passes the save-suppressing flag.)
function npmInstall(pkgs, opts = {}) {
  const cwd = ensureRuntimeDir();
  if (!opts.silent) console.log("⏳ Installing SQLite engine (first run)...");
  const res = runNpmInstall({ cwd, pkgs, timeout: opts.timeout || 180000 });
  if (!res.ok && !opts.silent) {
    const reason = summarizeNpmError(res.stderr);
    console.warn("⚠️  SQLite engine install failed — using fallback");
    console.warn(`   Reason: ${reason}`);
    console.warn(`   Retry:  cd "${cwd}" && npm install ${pkgs.join(" ")}`);
  }
  return res.ok;
}

// Public: ensure better-sqlite3 native module is installed in user-writable
// runtime dir. sql.js may be bundled in bin/app, but npm publish strips .wasm
// from nested node_modules — verify and reinstall if missing. node:sqlite is
// built-in. This is purely a *speed optimization* — app works without
// better-sqlite3 via fallbacks.
function isSqlJsWasmValid(nodeModulesDir = getRuntimeNodeModules()) {
  const bundledWasm = path.join(__dirname, "..", "app", "node_modules", "sql.js", "dist", "sql-wasm.wasm");
  if (fs.existsSync(bundledWasm)) return true;
  const runtimeWasm = path.join(nodeModulesDir, "sql.js", "dist", "sql-wasm.wasm");
  return fs.existsSync(runtimeWasm);
}

function ensureSqliteRuntime({ silent = false, offline = isOfflineMode() } = {}) {
  ensureRuntimeDir();

  const nodeSqlite = hasNodeSqlite();
  let sqlJsOk = isSqlJsWasmValid();
  const hasBetterSqlite = hasModule("better-sqlite3") && isBetterSqliteBinaryValid();

  if (offline) {
    if (!silent) {
      if (hasBetterSqlite) {
        console.log("✅ SQLite engine ready (offline bundle, runtime better-sqlite3 present)");
      } else if (nodeSqlite) {
        console.log("✅ SQLite engine ready (offline mode: using built-in node:sqlite)");
      } else if (sqlJsOk) {
        console.log("✅ SQLite engine ready (offline mode: using bundled sql.js)");
      } else {
        console.warn("⚠️  Offline mode: skipping runtime SQLite install (no node:sqlite or bundled sql.js wasm)");
      }
    }
    return { betterSqlite: hasBetterSqlite, sqlJs: sqlJsOk, nodeSqlite, offline: true };
  }

  if (!sqlJsOk) {
    sqlJsOk = npmInstall([`sql.js@${SQL_JS_VERSION}`], { silent });
    if (sqlJsOk) sqlJsOk = isSqlJsWasmValid();
  }

  if (hasBetterSqlite) {
    if (!silent) console.log("✅ SQLite engine ready");
    return { betterSqlite: true, sqlJs: sqlJsOk, nodeSqlite };
  }

  const ok = npmInstall([`better-sqlite3@${BETTER_SQLITE3_VERSION}`], { silent });
  return {
    betterSqlite: ok && hasModule("better-sqlite3") && isBetterSqliteBinaryValid(),
    sqlJs: sqlJsOk,
    nodeSqlite,
  };
}

// Inject runtime + bundled node_modules into NODE_PATH so child Node processes
// resolve sql.js (bundled in bin/app/node_modules) and better-sqlite3 (runtime).
function buildEnvWithRuntime(baseEnv = process.env) {
  const runtimeNm = getRuntimeNodeModules();
  const bundledNm = path.join(__dirname, "..", "app", "node_modules");
  const existing = baseEnv.NODE_PATH || "";
  const NODE_PATH = [runtimeNm, bundledNm, existing].filter(Boolean).join(path.delimiter);
  return { ...baseEnv, NODE_PATH };
}

module.exports = {
  ensureSqliteRuntime,
  buildEnvWithRuntime,
  getRuntimeDir,
  getRuntimeNodeModules,
  runNpmInstall,
  summarizeNpmError,
  npmInstall,
  getDataDir,
  hasModule,
  hasNodeSqlite,
  isOfflineMode,
  isBetterSqliteBinaryValid,
  isSqlJsWasmValid,
};
