/**
 * `10router deploy` — put a build on a machine and prove it is the one answering.
 *
 * Hermetic: nothing is spawned (ssh / scp / the gate / PowerShell all go through
 * an injected runner), nothing is fetched (loopback probes go through an injected
 * fetch), and the "install", the build directory and the worktree are temp
 * directories. What is locked down here:
 *   - it is a dry-run unless --yes: without it the runner is never called —
 *     for either target, whatever the arguments;
 *   - build-<target>.json decides: a missing record is a usage error, a changed
 *     artifact or a mismatching SHA256SUMS is refused BEFORE any ssh;
 *   - the NAS path is gate → ssh preflight → upload (md5) → remote → judge, and a
 *     failure at any step leaves the later ones untouched;
 *   - the remote script travels on stdin as LF and the arguments as argv — a
 *     marker with spaces is one argument, never shell text;
 *   - afterwards the target's own /api/version (+ marker) is judged against the
 *     commit and BUILD_ID that were built; rolled back and mismatch are exit 1;
 *   - options that belong to the other target are refused, not ignored; --port is
 *     the NAS port here; a token in the environment is not an error.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, rmSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";
import crypto from "node:crypto";

const require = createRequire(import.meta.url);
const LANGS = ["en", "zh-CN", "zh-TW"];
const abs = (rel) => fileURLToPath(new URL(`../../${rel}`, import.meta.url));
const CLI_DIR = abs("cli");
const dict = (lang) => JSON.parse(readFileSync(abs(`cli/src/cli/i18n/locales/${lang}/core.json`), "utf8"));
const RAW_KEY = /\bdev\.[a-z]+\.[a-zA-Z0-9.-]+/;
const PLACEHOLDER = /\{[a-zA-Z]+\}/;
const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");
const md5 = (data) => crypto.createHash("md5").update(data).digest("hex");
const COMMIT = sha256("commit-a").slice(0, 40);
const SHORT = COMMIT.slice(0, 9);
const OTHER = sha256("commit-b").slice(0, 40);
const VERSION = "1.9.0-test.3";
const DESK_BUILD_ID = "BldDesk1";
const NAS_BUILD_ID = "BldNas1";
const BASE = "/vol4/@appcenter/10router";
const DATA = "/vol4/@appdata/10router";
const NAS_ENV = { NAS_SSH: undefined, NAS_BASE: undefined, NAS_DATA_DIR: undefined, NAS_PORT: undefined };
const savedEnv = { NAS_SSH: process.env.NAS_SSH, NAS_BASE: process.env.NAS_BASE, NAS_DATA_DIR: process.env.NAS_DATA_DIR, NAS_PORT: process.env.NAS_PORT };

const originalLang = process.env.TENROUTER_LANG;
const originalEnvToken = process.env.TENROUTER_CLI_TOKEN;
const originalErnas = process.env.ELECTRON_RUN_AS_NODE;
afterAll(() => {
  for (const [name, value] of [
    ["TENROUTER_LANG", originalLang],
    ["TENROUTER_CLI_TOKEN", originalEnvToken],
    ["ELECTRON_RUN_AS_NODE", originalErnas],
    ...Object.entries(savedEnv),
  ]) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

/** The dev modules capture `t` (and DEFAULTS read the NAS_* variables) at require time. */
function loadDev(lang = "en") {
  process.env.TENROUTER_LANG = lang;
  for (const key of Object.keys(require.cache)) {
    const k = key.replace(/\\/g, "/");
    if (k.includes("/cli/src/cli/dev/") || k.includes("/cli/src/cli/ops/") || k.includes("/cli/src/cli/i18n/")) delete require.cache[key];
  }
  const dir = path.join(CLI_DIR, "src", "cli", "dev");
  return {
    index: require(path.join(dir, "index.js")),
    deploy: require(path.join(dir, "deploy.js")),
    shared: require(path.join(dir, "shared.js")),
    manifest: require(path.join(dir, "manifest.js")),
  };
}

beforeEach(() => {
  delete process.env.TENROUTER_CLI_TOKEN;
  delete process.env.ELECTRON_RUN_AS_NODE;
  for (const name of Object.keys(NAS_ENV)) delete process.env[name];
});

function capture() {
  const out = { log: [], error: [], warn: [] };
  const spies = ["log", "error", "warn"].map((name) => vi.spyOn(console, name));
  for (const [name, spy] of [["log", spies[0]], ["error", spies[1]], ["warn", spies[2]]]) {
    spy.mockImplementation((line) => out[name].push(String(line)));
  }
  return { out, restore: () => spies.forEach((s) => s.mockRestore()) };
}

const ok = (stdout = "") => ({ ok: true, status: 0, stdout, stderr: "" });

function fakeRunner(answer = () => undefined) {
  const calls = [];
  const runCommand = async (cmd, args, opts = {}) => {
    calls.push({ cmd, args, opts });
    const hit = answer(cmd, args, opts);
    if (hit === undefined) return { ok: false, status: 1, error: `exit 1`, stdout: "", stderr: `no answer for: ${cmd} ${args.join(" ")}` };
    const merged = { ok: true, status: 0, stdout: "", stderr: "", ...hit };
    if (merged.error === undefined) merged.error = merged.ok ? null : merged.status === null ? "spawn failed" : `exit ${merged.status}`;
    return merged;
  };
  return { calls, runCommand };
}

const write = (file, content) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
};

const tmpDirs = [];
/** A "checkout" (enough for findRepoRoot + the scripts deploy reads) and the trees a build would leave. */
function deployFixture() {
  const root = mkdtempSync(path.join(tmpdir(), "10r-dev-deploy-"));
  tmpDirs.push(root);
  const repo = path.join(root, "repo");
  const build = path.join(root, "build");
  const wt = path.join(root, "repo-build");
  const unpacked = path.join(root, "eb", "win-unpacked");
  write(path.join(repo, "package.json"), JSON.stringify({ name: "10router-app", version: "1.8.9" }));
  write(path.join(repo, "scripts", "test-build-version.mjs"), "// stamp\n");
  // CRLF on purpose: the remote bash would choke on it, so the script must be normalised on the way to stdin.
  write(path.join(repo, "scripts", "nas-remote-deploy.sh"), "#!/usr/bin/env bash\r\nexit 0\r\n");
  write(path.join(repo, "scripts", "fpk-deploy-gate.mjs"), "// gate\n");
  return { root, repo, build, wt, unpacked };
}
const FX = deployFixture();

afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
  for (const name of ["nas-remote-deploy.sh", "round-ledger.json"]) rmSync(path.join(tmpdir(), "10router-build", name), { force: true });
});

const SETUP = `10Router-Win-Setup-${VERSION}.exe`;
const PORTABLE = `10Router-Win-Portable-${VERSION}.exe`;
const URL_FPK = `10router-${VERSION}-url-x86_64.fpk`;
const IFRAME_FPK = `10router-${VERSION}-iframe-x86_64.fpk`;
const TAR = `10router-${VERSION}-server.tar.gz`;
const SUMS = `SHA256SUMS-fpk-${VERSION}.txt`;

function stagedTree(dir, { buildId, version }) {
  write(path.join(dir, ".next-cli-build", "BUILD_ID"), `${buildId}\n`);
  write(path.join(dir, "package.json"), JSON.stringify({ name: "app", version }));
}

/** A desktop record plus the files and trees it describes. */
function desktopBuild(fx, { packaging = "full", buildId = DESK_BUILD_ID, version = VERSION } = {}) {
  stagedTree(path.join(fx.wt, "cli", "app"), { buildId, version });
  if (packaging !== "none") stagedTree(path.join(fx.unpacked, "resources", "app"), { buildId, version });
  const names = packaging === "full" ? [SETUP, `${SETUP}.blockmap`, PORTABLE] : [];
  for (const name of names) write(path.join(fx.build, name), `payload of ${name}`);
  const manifest = {
    schemaVersion: 1,
    target: "desktop",
    version,
    ref: "abc1234",
    commit: COMMIT,
    pushed: true,
    dirty: false,
    builtAt: "2026-12-28T00:00:00.000Z",
    buildId,
    worktree: fx.wt,
    winUnpacked: packaging === "none" ? null : fx.unpacked,
    packaging,
    artifacts: loadDev().manifest.artifactFacts(fx.build, names),
    toolchain: {},
  };
  loadDev().manifest.writeBuildManifest(fx.build, manifest);
  return manifest;
}

/** A nas record plus the four files fpk-local.sh exports (the sums file lists the two fpk). */
function nasBuild(fx) {
  write(path.join(fx.build, URL_FPK), "url fpk bytes");
  write(path.join(fx.build, IFRAME_FPK), "iframe fpk bytes");
  write(path.join(fx.build, TAR), "server tar bytes");
  write(
    path.join(fx.build, SUMS),
    `${sha256("url fpk bytes")}  ${URL_FPK}\n${sha256("iframe fpk bytes")}  ${IFRAME_FPK}\n`
  );
  const manifest = {
    schemaVersion: 1,
    target: "nas",
    version: VERSION,
    ref: "abc1234",
    commit: COMMIT,
    pushed: true,
    dirty: false,
    builtAt: "2026-12-28T00:00:00.000Z",
    buildId: NAS_BUILD_ID,
    platform: "x86_64",
    artifacts: loadDev().manifest.artifactFacts(fx.build, [IFRAME_FPK, TAR, URL_FPK, SUMS]),
    gate: { sizeMb: 37, entries: 3200, nodeModulesFiles: 400 },
    toolchain: {},
  };
  loadDev().manifest.writeBuildManifest(fx.build, manifest);
  return manifest;
}

const GATE_OK = JSON.stringify({ schemaVersion: 1, ok: true, facts: { sizeMb: 37, entries: 3200, nodeModulesFiles: 400, buildId: NAS_BUILD_ID }, fails: [] });
const SERVED = { currentVersion: VERSION, build: { commit: COMMIT, dirty: false, buildId: NAS_BUILD_ID } };
const SERVED_DESK = { currentVersion: VERSION, build: { commit: COMMIT, dirty: false, buildId: DESK_BUILD_ID } };
const TAR_MD5 = md5("server tar bytes");
const remoteTranscript = ({ served = SERVED, marker, done = "1700000000" } = {}) =>
  [
    "-- [NAS] 预解包 → server.new(慢步骤,趁旧版还在服务时做)",
    '-- [NAS] health: {"ok":true}',
    `FACT /api/version=${JSON.stringify(served)}`,
    ...(marker ? [`FACT marker=${JSON.stringify(marker)}`] : []),
    `DEPLOY-DONE ${done}`,
  ].join("\n");

/** Answers for everything deploy can spawn. `state` doubles as the record of what was scripted. */
function nasAnswers(state = {}) {
  return (cmd, args) => {
    if (cmd === process.execPath && String(args[0]).endsWith("fpk-deploy-gate.mjs")) return state.gate ?? ok(GATE_OK);
    if (cmd === "ssh") {
      const s = args.join(" ");
      if (s.includes("sudo -n true")) return state.sudo ?? ok();
      if (s.includes("md5sum")) return ok(`${state.remoteMd5 ?? TAR_MD5}  ${args.at(-1)}\n`);
      if (s.includes(" deploy ")) return state.remote ?? ok(remoteTranscript(state));
      if (s.includes(" prune ")) return ok("PRUNED server.bak-1\nPRUNED server.bak-2\n");
      if (s.includes(" backups ")) return ok("-- [NAS]\nBACKUP server.bak-1700000000 37186608\nBACKUP server.bak-1700000100 37027840\n");
      if (s.includes(" rollback ")) return ok(`FACT /api/version=${JSON.stringify({ currentVersion: "1.9.0-test.2" })}\nROLLBACK-DONE server.bak-1700000000\n`);
    }
    if (cmd === "scp") return state.scp ?? ok();
    if (cmd === "powershell.exe") return state.ps1 ?? ok();
    if (cmd === "git") return ok();
    return undefined;
  };
}

/** Loopback probe stand-in: /api/version and /api/build/marker answer, anything else is a 404. */
function fetchFor(served, marker = undefined) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    const { pathname } = new URL(url);
    const body = pathname === "/api/version" ? served : pathname === "/api/build/marker" ? marker : null;
    return { status: body ? 200 : 404, ok: Boolean(body), text: async () => (body ? JSON.stringify(body) : "") };
  };
  return { fetchImpl, calls };
}

const NO_FS = { existsSync: () => false, readFileSync: () => { throw new Error("ENOENT"); } };
const LOCAL = { LOCALAPPDATA: path.join("C:", "Users", "op", "AppData", "Local") };

async function runDeploy(argv, { answers, fetchImpl, lang = "en", repo = FX.repo, env = LOCAL } = {}) {
  const runner = fakeRunner(answers);
  const { deploy } = loadDev(lang);
  const cap = capture();
  const code = await deploy.run(argv, { runCommand: runner.runCommand, fetchImpl, ...(repo ? { repo } : { fsImpl: NO_FS }), env });
  cap.restore();
  return { code, ...cap.out, calls: runner.calls, text: cap.out.log.join("\n") };
}

const spawned = (r, cmd) => r.calls.filter((c) => (cmd ? c.cmd === cmd : true));

// ---------------------------------------------------------------------------
// argument parsing
// ---------------------------------------------------------------------------

describe("deploy — argument parsing", () => {
  const { deploy } = loadDev("en");
  const parse = (argv) => deploy.parseDeployArgs(argv);

  it("requires a target and a build directory; replace, nas:20127 and port 20127 are the defaults", () => {
    expect(parse([]).errors).toEqual(["--target must be one of: desktop, nas", "--build <dir> is required (the directory 10router build wrote to)"]);
    expect(parse(["--target", "desktop", "--build", "B"])).toMatchObject({
      target: "desktop",
      build: "B",
      mode: "replace",
      stopTimeout: 180,
      cleanup: false,
      marker: null,
      yes: false,
      host: "nas",
      base: BASE,
      dataDir: DATA,
      port: 20127,
      keepBackups: 0,
      backups: false,
      rollback: null,
      json: false,
    });
    expect(parse(["--target", "desktop", "--build", "B"]).errors).toEqual([]);
  });

  it("--backups and --rollback are the management modes: no --build needed, never both, and rollback names a backup", () => {
    expect(parse(["--target", "nas", "--backups"]).errors).toEqual([]);
    expect(parse(["--target", "nas", "--rollback", "server.bak-1700000000"]).errors).toEqual([]);
    expect(parse(["--target", "nas", "--backups", "--rollback", "server.bak-1"]).errors).toEqual(["--backups and --rollback are mutually exclusive"]);
    expect(parse(["--target", "nas", "--rollback", "../../etc"]).errors).toEqual(["--rollback must name a server.bak-* backup"]);
    expect(parse(["--target", "nas", "--rollback", "server.bak_old-style.1"]).errors).toEqual([]);
  });

  it("options that belong to the other target are refused, not ignored", () => {
    expect(parse(["--target", "desktop", "--build", "B", "--host", "box"]).errors).toEqual(["--host applies to --target nas only"]);
    expect(parse(["--target", "desktop", "--build", "B", "--port", "20127"]).errors).toEqual(["--port applies to --target nas only"]);
    expect(parse(["--target", "desktop", "--build", "B", "--keep-backups", "2"]).errors).toEqual(["--keep-backups applies to --target nas only"]);
    expect(parse(["--target", "nas", "--build", "B", "--mode", "hot"]).errors).toEqual(["--mode applies to --target desktop only"]);
    expect(parse(["--target", "nas", "--build", "B", "--cleanup", "--stop-timeout", "5"]).errors).toEqual(["--cleanup applies to --target desktop only", "--stop-timeout applies to --target desktop only"]);
  });

  it("--port is the NAS port here — the shared parser consumes it, deploy keeps it", () => {
    expect(parse(["--target", "nas", "--build", "B", "--port", "29999"]).port).toBe(29999);
    expect(parse(["--target", "nas", "--build", "B", "--port", "70000"]).errors).toEqual(["invalid --port: 70000"]);
    expect(parse(["--target", "nas", "--build", "B", "-p", "29998"]).port).toBe(29998);
  });

  it("numeric options are validated, a marker needs a value", () => {
    expect(parse(["--target", "desktop", "--build", "B", "--stop-timeout", "0"]).errors).toEqual(["--stop-timeout must be a positive number of seconds"]);
    expect(parse(["--target", "desktop", "--build", "B", "--stop-timeout", "soon"]).errors).toEqual(["--stop-timeout must be a positive number of seconds"]);
    expect(parse(["--target", "nas", "--build", "B", "--keep-backups", "-1"]).errors).toEqual(["--keep-backups must be 0 or a positive integer"]);
    expect(parse(["--target", "desktop", "--build", "B", "--marker", ""]).errors).toEqual(["--marker needs a value"]);
    expect(parse(["--target", "desktop", "--build", "B", "--mode", "fast"]).errors).toEqual(["--mode must be one of: replace, hot, install"]);
    expect(parse(["--target", "desktop", "--build", "B", "--marker"]).errors).toEqual(["--marker needs a value"]);
  });

  it("refuses --base-url / --token (they would be silently meaningless) — a token in the environment is not a refusal", () => {
    expect(parse(["--target", "desktop", "--build", "B", "--token", "sk-1"]).errors).toEqual(["build/deploy do not take --base-url / --token"]);
    expect(parse(["--target", "nas", "--build", "B", "--base-url", "http://nas:20127"]).errors).toEqual(["build/deploy do not take --base-url / --token"]);
    process.env.TENROUTER_CLI_TOKEN = "from-env";
    expect(parse(["--target", "desktop", "--build", "B"]).errors).toEqual([]);
  });

  it("the NAS defaults come from NAS_SSH / NAS_BASE / NAS_DATA_DIR / NAS_PORT when the module loads, and a bad NAS_PORT falls back to 20127", () => {
    process.env.NAS_SSH = "box";
    process.env.NAS_BASE = "/vol1/@appcenter/10router";
    process.env.NAS_DATA_DIR = "/vol1/@appdata/10router";
    process.env.NAS_PORT = "20199";
    expect(loadDev().deploy.DEFAULTS).toEqual({ host: "box", base: "/vol1/@appcenter/10router", dataDir: "/vol1/@appdata/10router", port: 20199 });
    delete process.env.NAS_PORT;
    // Anything that is not a TCP port number is ignored, never carried into the ssh argv as NaN.
    for (const bad of ["not-a-number", "", "0", "70000", "-1", "12.5"]) {
      process.env.NAS_PORT = bad;
      expect(loadDev().deploy.DEFAULTS.port, bad).toBe(20127);
    }
  });

  it("--base and --data-dir take POSIX paths as the NAS sees them; a refreshed copy is repaired, an unfixable one is refused", () => {
    expect(parse(["--target", "nas", "--backups"]).errors).toEqual([]);
    expect(parse(["--target", "nas", "--backups", "--base", "/vol5/app"]).base).toBe("/vol5/app");
    expect(parse(["--target", "nas", "--backups", "--base", "/vol5/app/"]).base).toBe("/vol5/app");
    expect(parse(["--target", "nas", "--backups", "--base", "relative"]).errors).toEqual(['--base: expected a POSIX path starting with "/": relative']);
    expect(parse(["--target", "nas", "--backups", "--data-dir", "relative"]).errors).toEqual(['--data-dir: expected a POSIX path starting with "/": relative']);
    if (process.platform === "win32") {
      const saved = { EXEPATH: process.env.EXEPATH, MSYSTEM: process.env.MSYSTEM };
      process.env.EXEPATH = "C:\\Program Files\\Git\\bin";
      process.env.MSYSTEM = "MINGW64";
      try {
        // What Git Bash hands over for --base /vol4/x: repaired back to the path that was typed.
        const fixed = parse(["--target", "nas", "--backups", "--base", "C:/Program Files/Git/vol4/app"]);
        expect(fixed.errors).toEqual([]);
        expect(fixed.base).toBe("/vol4/app");
        expect(fixed.recovered).toEqual([{ flag: "--base", from: "C:/Program Files/Git/vol4/app", to: "/vol4/app" }]);
      } finally {
        if (saved.EXEPATH === undefined) delete process.env.EXEPATH;
        else process.env.EXEPATH = saved.EXEPATH;
        if (saved.MSYSTEM === undefined) delete process.env.MSYSTEM;
        else process.env.MSYSTEM = saved.MSYSTEM;
      }
    }
  });

  it("--allow-release is refused with a reason, never silently ignored", () => {
    expect(parse(["--target", "nas", "--build", "B", "--allow-release"]).errors).toEqual([
      "--allow-release is not supported by deploy: the pre-deploy gate refuses a release number on a test build",
    ]);
  });
});

// ---------------------------------------------------------------------------
// pure decisions
// ---------------------------------------------------------------------------

describe("deploy — plan", () => {
  const { deploy } = loadDev("en");
  const manifest = { version: VERSION, commit: COMMIT, buildId: NAS_BUILD_ID };

  it("steps per mode; management modes verify nothing", () => {
    expect(deploy.stepsFor({ target: "desktop" })).toEqual(["artifacts", "stop", "ps1", "start", "verify"]);
    expect(deploy.stepsFor({ target: "nas" })).toEqual(["artifacts", "gate", "ssh", "upload", "remote", "verify"]);
    expect(deploy.stepsFor({ target: "nas", backups: true })).toEqual(["backups"]);
    expect(deploy.stepsFor({ target: "nas", rollback: "server.bak-1" })).toEqual(["rollback"]);
    const plan = deploy.planDeploy({ opts: { target: "nas", build: "B", yes: false, marker: "bg-danger/10" }, manifest, artifacts: [], target: "nas:/x" });
    expect(plan).toMatchObject({ schemaVersion: 1, target: "nas", mode: "hot-replace", version: VERSION, commit: COMMIT, buildId: NAS_BUILD_ID, buildDir: path.resolve("B"), targetAddress: "nas:/x", dryRun: true });
    expect(plan.verification).toEqual(["version", "commit", "buildId", "marker"]);
    expect(deploy.planDeploy({ opts: { target: "desktop", build: "B", yes: true, mode: "hot", marker: null }, manifest, artifacts: [], target: "t" })).toMatchObject({ mode: "hot", dryRun: false, verification: ["version", "commit", "buildId"] });
    expect(deploy.planDeploy({ opts: { target: "nas", backups: true, yes: false, marker: null }, manifest: { version: null, commit: "", buildId: null }, artifacts: [], target: "t" })).toMatchObject({ mode: "backups", verification: [] });
  });

  it("renderPlan lists every artifact with size and a hash prefix, and flags a bad one as such", () => {
    const plan = deploy.planDeploy({
      opts: { target: "nas", build: "B", yes: false, marker: null },
      manifest,
      artifacts: [
        { name: TAR, ok: true, bytes: 3 * 1048576, sha256: sha256("a") },
        { name: URL_FPK, ok: false, reason: "changed", bytes: 2 * 1048576, expected: sha256("b"), actual: sha256("c") },
      ],
      target: "nas:" + BASE,
    });
    const text = deploy.renderPlan(plan);
    expect(text).toContain(`✓ ${TAR}  3.0 MB  sha256 ${sha256("a").slice(0, 12)}…`);
    expect(text).toContain(`✗ ${URL_FPK}  changed since build`);
    expect(text).toContain("re-hash artifacts → gate → ssh preflight → upload (md5-checked) → remote swap + restart + checks → verify what answers");
    expect(text).toContain("rollback: automatic on any failed check");
    expect(text).not.toMatch(PLACEHOLDER);
  });

  it("parseFacts turns the remote transcript into data and ignores progress lines", () => {
    const facts = deploy.parseFacts(
      [
        "-- [NAS] 预解包 → server.new",
        "BACKUP server.bak-1700000000 37186608",
        "PRUNED server.bak-9",
        `FACT /api/version=${JSON.stringify(SERVED)}`,
        'FACT marker={"supported":true,"found":false,"scanned":305}',
        "ROLLED-BACK healthy=0",
        "ROLLBACK-DONE server.bak-5",
        "DEPLOY-DONE 1700000000",
        "✗ [NAS] login 页异常:500",
      ].join("\r\n")
    );
    expect(facts).toEqual({
      version: SERVED,
      marker: { supported: true, found: false, scanned: 305 },
      done: "1700000000",
      rolledBack: false,
      rollbackDone: "server.bak-5",
      backups: [{ name: "server.bak-1700000000", bytes: 37186608 }],
      pruned: ["server.bak-9"],
    });
    // An empty answer (curl timed out) is null, never a crash and never "matches".
    expect(deploy.parseFacts("FACT /api/version=\n").version).toBeNull();
    expect(deploy.parseFacts("FACT marker=<html>502</html>\n").marker).toBeNull();
    expect(deploy.parseFacts("")).toMatchObject({ version: null, marker: null, done: null, rolledBack: null, backups: [], pruned: [] });
  });

  it("checkSumsFile: every file the sums file names must be here with that hash", () => {
    const fx = deployFixture();
    const m = nasBuild(fx);
    expect(deploy.checkSumsFile(fx.build, m)).toEqual({ ok: true, entries: 2 });
    write(path.join(fx.build, URL_FPK), "tampered");
    expect(deploy.checkSumsFile(fx.build, m)).toEqual({ ok: false, reason: "sums-mismatch", mismatches: [URL_FPK] });
    rmSync(path.join(fx.build, SUMS));
    expect(deploy.checkSumsFile(fx.build, m)).toEqual({ ok: false, reason: "no-sums-file" });
  });

  it("checkStagedTree: the tree a desktop mode deploys must still carry the recorded BUILD_ID and version", () => {
    const fx = deployFixture();
    const m = desktopBuild(fx);
    expect(deploy.checkStagedTree(m, "hot")).toEqual({ ok: true, where: path.join(fx.wt, "cli", "app") });
    expect(deploy.checkStagedTree(m, "replace")).toEqual({ ok: true, where: path.join(fx.unpacked, "resources", "app") });
    // Rebuilt since the record: another BUILD_ID in the same place.
    stagedTree(path.join(fx.wt, "cli", "app"), { buildId: "BldDesk2", version: VERSION });
    expect(deploy.checkStagedTree(m, "hot")).toMatchObject({ ok: false, reason: "stale", buildId: "BldDesk2", version: VERSION });
    stagedTree(path.join(fx.wt, "cli", "app"), { buildId: DESK_BUILD_ID, version: "1.9.0-test.4" });
    expect(deploy.checkStagedTree(m, "hot")).toMatchObject({ ok: false, reason: "stale", version: "1.9.0-test.4" });
    rmSync(path.join(fx.unpacked, "resources"), { recursive: true, force: true });
    expect(deploy.checkStagedTree(m, "replace")).toMatchObject({ ok: false, reason: "missing" });
    expect(deploy.checkStagedTree({ ...m, winUnpacked: null }, "replace")).toMatchObject({ ok: false, reason: "missing" });
    expect(deploy.checkStagedTree({ ...m, worktree: null }, "hot")).toMatchObject({ ok: false, reason: "missing" });
  });
});

// ---------------------------------------------------------------------------
// run — desktop
// ---------------------------------------------------------------------------

describe.runIf(process.platform === "win32")("deploy — run, desktop", () => {
  it("is a dry-run unless --yes: the plan is printed and nothing is spawned", async () => {
    const fx = deployFixture();
    const m = desktopBuild(fx);
    const f = fetchFor(SERVED_DESK);
    const r = await runDeploy(["--target", "desktop", "--build", fx.build, "--marker", "bg-danger/10"], { answers: nasAnswers(), fetchImpl: f.fetchImpl });
    expect(r.code).toBe(0);
    expect(r.calls).toEqual([]);
    expect(f.calls).toEqual([]);
    expect(r.text).toContain("10router deploy — desktop (replace)");
    expect(r.text).toContain(`build:   ${VERSION} from ${SHORT}, build ${DESK_BUILD_ID}`);
    expect(r.text).toContain(`target:  ${path.join(LOCAL.LOCALAPPDATA, "Programs", "10Router")}`);
    expect(r.text).toContain("✓ win-unpacked/resources/app  sha256 BUILD_ID Bld…");
    expect(r.text).toContain("version · commit · buildId · marker");
    expect(r.text).toContain("(dry-run: nothing was changed. Re-run with --yes to execute.)");
    expect(m.commit).toBe(COMMIT);
  });

  it("--yes runs test-local.ps1 from the build worktree with the prebuilt tree, then judges what answers", async () => {
    const fx = deployFixture();
    desktopBuild(fx);
    process.env.ELECTRON_RUN_AS_NODE = "1";
    write(path.join(tmpdir(), "10router-build", "round-ledger.json"), '{"1.9.0":3}');
    const f = fetchFor(SERVED_DESK);
    const r = await runDeploy(["--target", "desktop", "--build", fx.build, "--yes", "--stop-timeout", "240"], { answers: nasAnswers(), fetchImpl: f.fetchImpl });
    expect(r.code).toBe(0);
    expect(spawned(r).map((c) => c.cmd)).toEqual(["powershell.exe"]);
    const [ps] = r.calls;
    expect(ps.args).toEqual([
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      path.join(fx.wt, "desktop", "test-local.ps1"),
      "-Version",
      VERSION,
      "-Mode",
      "replace",
      "-SkipAppBuild",
      "-NoRevert",
      "-StopTimeoutSec",
      "240",
      "-PrebuiltUnpacked",
      fx.unpacked,
    ]);
    expect(ps.opts.cwd).toBe(path.join(fx.wt, "desktop"));
    expect(ps.opts.env.ELECTRON_RUN_AS_NODE, "ELECTRON_RUN_AS_NODE reached PowerShell").toBeUndefined();
    // The script re-stamps the worktree; the ledger from the build must not veto that.
    expect(ps.opts.env.TEST_BUILD_ROUND_FILE).toBe(path.join(tmpdir(), "10router-build", "round-ledger.json"));
    expect(existsSync(path.join(tmpdir(), "10router-build", "round-ledger.json"))).toBe(false);
    expect(f.calls).toEqual(["http://127.0.0.1:20128/api/version"]);
    expect(r.text).toContain("✅ version: 1.9.0-test.3");
    expect(r.text).toContain(`✅ commit: ${COMMIT}`);
    expect(r.text).toContain(`✅ ${VERSION} is answering on ${path.join(LOCAL.LOCALAPPDATA, "Programs", "10Router")}`);
    expect(r.text).not.toContain("dry-run");
  });

  it("hot deploys from the worktree alone and asks for the marker on loopback", async () => {
    const fx = deployFixture();
    desktopBuild(fx, { packaging: "none" });
    const marker = { supported: true, found: true, matched: ["/_next/static/chunks/a.js"], scanned: 305 };
    const f = fetchFor(SERVED_DESK, marker);
    const r = await runDeploy(["--target", "desktop", "--build", fx.build, "--yes", "--mode", "hot", "--marker", "bg danger/10"], { answers: nasAnswers(), fetchImpl: f.fetchImpl });
    expect(r.code).toBe(0);
    const args = r.calls[0].args;
    expect(args.slice(5)).toEqual(["-Version", VERSION, "-Mode", "hot", "-SkipAppBuild", "-NoRevert", "-StopTimeoutSec", "180", "-Marker", "bg danger/10"]);
    expect(args).not.toContain("-PrebuiltUnpacked");
    expect(args).not.toContain("-PrebuiltSetup");
    expect(f.calls).toEqual(["http://127.0.0.1:20128/api/version", "http://127.0.0.1:20128/api/build/marker?needle=bg%20danger%2F10"]);
    expect(r.text).toContain("✅ marker: found");
  });

  it("install passes the Setup.exe from the build directory; replace on a --package none build is refused with the way out", async () => {
    const fx = deployFixture();
    desktopBuild(fx);
    const f = fetchFor(SERVED_DESK);
    const r = await runDeploy(["--target", "desktop", "--build", fx.build, "--yes", "--mode", "install"], { answers: nasAnswers(), fetchImpl: f.fetchImpl });
    expect(r.code).toBe(0);
    expect(r.calls[0].args.slice(5)).toEqual(["-Version", VERSION, "-Mode", "install", "-SkipAppBuild", "-NoRevert", "-StopTimeoutSec", "180", "-PrebuiltSetup", path.join(fx.build, SETUP)]);
    expect(r.text).toContain(`✓ ${SETUP}  `);

    const none = deployFixture();
    desktopBuild(none, { packaging: "none" });
    const refused = await runDeploy(["--target", "desktop", "--build", none.build], { answers: nasAnswers() });
    expect(refused.code).toBe(1);
    expect(refused.error.join("\n")).toContain("--mode replace needs a build with --package dir (this one was made with --package none) — or use --mode hot");
    expect(refused.calls).toEqual([]);
    const dirOnly = deployFixture();
    desktopBuild(dirOnly, { packaging: "dir" });
    const noSetup = await runDeploy(["--target", "desktop", "--build", dirOnly.build, "--mode", "install"], { answers: nasAnswers() });
    expect(noSetup.code).toBe(1);
    expect(noSetup.error.join("\n")).toContain("--mode install needs a build with --package full");
    expect(noSetup.calls).toEqual([]);
  });

  it("a tampered installer is refused before anything is touched", async () => {
    const fx = deployFixture();
    desktopBuild(fx);
    write(path.join(fx.build, SETUP), "someone swapped me");
    const r = await runDeploy(["--target", "desktop", "--build", fx.build, "--yes", "--mode", "install"], { answers: nasAnswers(), fetchImpl: fetchFor(SERVED_DESK).fetchImpl });
    expect(r.code).toBe(1);
    expect(r.text).toContain(`✗ ${SETUP}  changed since build`);
    expect(r.text).toContain(`artifact changed or missing since the build: ${SETUP} — nothing was touched`);
    expect(r.calls).toEqual([]);
    const asJson = await runDeploy(["--target", "desktop", "--build", fx.build, "--mode", "install", "--json"], { answers: nasAnswers() });
    expect(asJson.code).toBe(1);
    expect(JSON.parse(asJson.log[0])).toMatchObject({ ok: false, refused: [{ name: SETUP, ok: false, reason: "changed" }] });
  });

  it("a staged tree that was rebuilt since the record is refused, a PowerShell failure is reported as such", async () => {
    const fx = deployFixture();
    desktopBuild(fx);
    stagedTree(path.join(fx.unpacked, "resources", "app"), { buildId: "BldLater", version: VERSION });
    const stale = await runDeploy(["--target", "desktop", "--build", fx.build, "--yes"], { answers: nasAnswers(), fetchImpl: fetchFor(SERVED_DESK).fetchImpl });
    expect(stale.code).toBe(1);
    expect(stale.error.join("\n")).toContain("was rebuilt since the build record");
    expect(stale.calls).toEqual([]);

    const fx2 = deployFixture();
    desktopBuild(fx2);
    const failed = await runDeploy(["--target", "desktop", "--build", fx2.build, "--yes"], {
      answers: nasAnswers({ ps1: { ok: false, status: 1, stderr: "✗ 产物版本是 1.9.0-test.2,期望 1.9.0-test.3" } }),
      fetchImpl: fetchFor(SERVED_DESK).fetchImpl,
    });
    expect(failed.code).toBe(1);
    expect(failed.error.join("\n")).toContain("test-local.ps1 failed (exit 1)");
  });

  it("what answers is not what was built → exit 1, both sides printed; a missing server is not a pass either", async () => {
    const fx = deployFixture();
    desktopBuild(fx);
    const other = { currentVersion: VERSION, build: { commit: OTHER, buildId: DESK_BUILD_ID } };
    const r = await runDeploy(["--target", "desktop", "--build", fx.build, "--yes"], { answers: nasAnswers(), fetchImpl: fetchFor(other).fetchImpl });
    expect(r.code).toBe(1);
    expect(r.text).toContain("❌ commit: expected " + COMMIT + ", got " + OTHER);
    expect(r.text).toContain("deployed, but what answers is not what was built");
    const down = await runDeploy(["--target", "desktop", "--build", fx.build, "--yes", "--json"], { answers: nasAnswers(), fetchImpl: fetchFor(null).fetchImpl });
    expect(down.code).toBe(1);
    expect(JSON.parse(down.log[0]).checks.map((c) => [c.id, c.ok])).toEqual([
      ["version", false],
      ["commit", false],
      ["buildId", false],
    ]);
  });

  it("--cleanup removes the build worktree after a green deploy, and only then", async () => {
    const fx = deployFixture();
    desktopBuild(fx);
    // The worktree path comes from build-desktop.json: the cleanup guard asks git
    // whether it is a linked (non-main) worktree before anything is removed.
    const porcelain = `worktree ${FX.repo.replace(/\\/g, "/")}\nHEAD 1111111111111111111111111111111111111111\nbranch refs/heads/main\n\nworktree ${fx.wt.replace(/\\/g, "/")}\nHEAD 2222222222222222222222222222222222222222\nbranch refs/heads/some-branch\n`;
    const answers = (extra = {}) => (cmd, args) => (cmd === "git" && args.includes("list") ? ok(porcelain) : nasAnswers(extra)(cmd, args));
    const r = await runDeploy(["--target", "desktop", "--build", fx.build, "--yes", "--cleanup", "--json"], { answers: answers(), fetchImpl: fetchFor(SERVED_DESK).fetchImpl });
    expect(r.code).toBe(0);
    const gitCalls = r.calls.filter((c) => c.cmd === "git");
    expect(gitCalls.map((c) => c.args)).toEqual([
      ["-C", FX.repo, "worktree", "list", "--porcelain"],
      ["-C", FX.repo, "worktree", "remove", "--force", fx.wt],
    ]);
    expect(JSON.parse(r.log[0]).cleanedUp).toBe(fx.wt);
    const kept = await runDeploy(["--target", "desktop", "--build", fx.build, "--yes"], { answers: answers(), fetchImpl: fetchFor(SERVED_DESK).fetchImpl });
    expect(kept.code).toBe(0);
    expect(spawned(kept, "git")).toEqual([]);
    // A record whose worktree is the MAIN checkout (or a stranger path) is refused: nothing is removed.
    const mainPorcelain = `worktree ${FX.repo.replace(/\\/g, "/")}\nHEAD 1111111111111111111111111111111111111111\nbranch refs/heads/main\n`;
    const refused = await runDeploy(["--target", "desktop", "--build", fx.build, "--yes", "--cleanup"], {
      answers: (cmd, args) => (cmd === "git" && args.includes("list") ? ok(mainPorcelain) : nasAnswers()(cmd, args)),
      fetchImpl: fetchFor(SERVED_DESK).fetchImpl,
    });
    expect(refused.code).toBe(0);
    const refusedGit = refused.calls.filter((c) => c.cmd === "git");
    expect(refusedGit.map((c) => c.args)).toEqual([["-C", FX.repo, "worktree", "list", "--porcelain"]]);
    expect(refused.text).toContain(`note: ${fx.wt} was not removed (not-a-worktree)`);
  });
});

describe.runIf(process.platform !== "win32")("deploy — desktop elsewhere", () => {
  it("says it is Windows-only and exits 1, without spawning", async () => {
    const fx = deployFixture();
    desktopBuild(fx);
    const r = await runDeploy(["--target", "desktop", "--build", fx.build, "--yes"], { answers: nasAnswers(), fetchImpl: fetchFor(SERVED_DESK).fetchImpl });
    expect(r.code).toBe(1);
    expect(r.error.join("\n")).toContain("this runs on Windows only");
    expect(r.calls).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// run — nas
// ---------------------------------------------------------------------------

describe("deploy — run, nas", () => {
  it("is a dry-run unless --yes: artifacts are re-hashed and listed, nothing is spawned", async () => {
    const fx = deployFixture();
    const m = nasBuild(fx);
    const r = await runDeploy(["--target", "nas", "--build", fx.build, "--keep-backups", "3"]);
    expect(r.code).toBe(0);
    expect(r.calls).toEqual([]);
    const tar = m.artifacts.find((a) => a.name === TAR);
    expect(r.text).toContain(`✓ ${TAR}  ${(tar.bytes / 1048576).toFixed(1)} MB  sha256 ${tar.sha256.slice(0, 12)}…`);
    expect(r.text).toContain("target:  nas:" + BASE);
    expect(r.text).toContain("(dry-run: nothing was changed. Re-run with --yes to execute.)");
    const asJson = await runDeploy(["--target", "nas", "--build", fx.build, "--json"]);
    const env = JSON.parse(asJson.log[0]);
    expect(asJson.log).toHaveLength(1);
    expect(env).toMatchObject({ schemaVersion: 1, ok: true, target: "nas", mode: "hot-replace", version: VERSION, commit: COMMIT, buildId: NAS_BUILD_ID, buildDir: fx.build, targetAddress: "nas:" + BASE, dryRun: true });
    expect(env.artifacts.map((a) => a.name)).toEqual([IFRAME_FPK, TAR, URL_FPK, SUMS]);
    expect(env.steps).toEqual(["artifacts", "gate", "ssh", "upload", "remote", "verify"]);
    expect(JSON.stringify(env)).not.toMatch(/[\u4e00-\u9fff]/);
    expect(JSON.stringify(env)).not.toContain('"dev.');
  });

  it("a tampered artifact, or a mismatching SHA256SUMS, stops before any ssh", async () => {
    const fx = deployFixture();
    nasBuild(fx);
    write(path.join(fx.build, TAR), "half-copied tar");
    const r = await runDeploy(["--target", "nas", "--build", fx.build, "--yes", "--json"], { answers: nasAnswers() });
    expect(r.code).toBe(1);
    expect(JSON.parse(r.log[0]).refused).toEqual([expect.objectContaining({ name: TAR, ok: false, reason: "changed" })]);
    expect(r.calls).toEqual([]);

    const fx2 = deployFixture();
    const m2 = nasBuild(fx2);
    write(path.join(fx2.build, IFRAME_FPK), "half-copied fpk");
    // The record is made to agree with the tampered file; the sums file fpk-local.sh wrote still names the real hash.
    m2.artifacts.find((a) => a.name === IFRAME_FPK).sha256 = sha256("half-copied fpk");
    loadDev().manifest.writeBuildManifest(fx2.build, m2);
    const r2 = await runDeploy(["--target", "nas", "--build", fx2.build, "--yes"], { answers: nasAnswers() });
    expect(r2.code).toBe(1);
    expect(r2.error.join("\n")).toContain(`SHA256SUMS-fpk does not match the files: ${IFRAME_FPK}`);
    expect(r2.calls).toEqual([]);
  });

  it("--yes: gate → ssh preflight → upload (md5) → remote → judge → prune, with argv only and the script on stdin as LF", async () => {
    const fx = deployFixture();
    nasBuild(fx);
    const state = { marker: { supported: true, found: true, scanned: 305 } };
    const r = await runDeploy(["--target", "nas", "--build", fx.build, "--yes", "--marker", "text-success-ink", "--keep-backups", "3", "--json"], { answers: nasAnswers(state) });
    expect(r.code).toBe(0);
    expect(r.calls.map((c) => c.cmd)).toEqual([process.execPath, "ssh", "scp", "ssh", "ssh", "ssh"]);
    const [gate, pre, scp, md, rem, prune] = r.calls;
    expect(gate.args.slice(1)).toEqual([path.join(fx.build, TAR), "--json"]);
    expect(pre.args).toEqual(["-o", "BatchMode=yes", "nas", "sudo", "-n", "true"]);
    const ts = rem.args[8];
    const remoteTar = rem.args[9];
    expect(remoteTar).toMatch(/^\/tmp\/10rf-deploy-\d{10}\.tar\.gz$/);
    expect(scp.args).toEqual(["-q", "-o", "BatchMode=yes", path.join(fx.build, TAR), `nas:${remoteTar}`]);
    expect(md.args).toEqual(["-o", "BatchMode=yes", "nas", "md5sum", remoteTar]);
    expect(rem.args).toEqual(["-o", "BatchMode=yes", "nas", "bash", "-s", "--", "deploy", BASE, ts, remoteTar, DATA, "20127", NAS_BUILD_ID, "text-success-ink"]);
    expect(prune.args).toEqual(["-o", "BatchMode=yes", "nas", "bash", "-s", "--", "prune", BASE, "3"]);
    // The script is fed as LF text whatever the checkout's line endings are.
    expect(rem.opts.input).toBe("#!/usr/bin/env bash\nexit 0\n");
    expect(prune.opts.input).toBe(rem.opts.input);
    for (const c of r.calls) {
      expect(c.opts.env.ELECTRON_RUN_AS_NODE).toBeUndefined();
      expect(c.opts.shell).toBeUndefined();
    }
    expect(prune.opts.echo).toBeNull();
    const out = JSON.parse(r.log[0]);
    expect(out).toMatchObject({ ok: true, dryRun: false, backup: `server.bak-${ts}`, pruned: ["server.bak-1", "server.bak-2"], served: SERVED });
    expect(out.checks.map((c) => [c.id, c.ok])).toEqual([
      ["version", true],
      ["commit", true],
      ["buildId", true],
      ["marker", true],
    ]);
  });

  it("a gate failure uploads nothing; ssh refused and an md5 mismatch stop at their step", async () => {
    const fx = deployFixture();
    nasBuild(fx);
    const gate = await runDeploy(["--target", "nas", "--build", fx.build, "--yes"], {
      answers: nasAnswers({ gate: { ok: false, status: 1, stdout: JSON.stringify({ schemaVersion: 1, ok: false, facts: {}, fails: ["size 2 MB < 30 MB", "absolute symlink: /usr/bin/node"] }) } }),
    });
    expect(gate.code).toBe(1);
    expect(gate.text).toContain("pre-upload gate failed, nothing was uploaded: size 2 MB < 30 MB; absolute symlink: /usr/bin/node");
    expect(gate.calls.map((c) => c.cmd)).toEqual([process.execPath]);

    const refused = await runDeploy(["--target", "nas", "--build", fx.build, "--yes"], { answers: nasAnswers({ sudo: { ok: false, status: 255, stderr: "Permission denied (publickey)." } }) });
    expect(refused.code).toBe(1);
    expect(refused.error.join("\n")).toContain("ssh nas refused (exit 255)");
    expect(refused.calls.map((c) => c.cmd)).toEqual([process.execPath, "ssh"]);

    const bad = await runDeploy(["--target", "nas", "--build", fx.build, "--yes"], { answers: nasAnswers({ remoteMd5: "deadbeef" }) });
    expect(bad.code).toBe(1);
    expect(bad.error.join("\n")).toContain(`upload check failed (remote deadbeef, local ${TAR_MD5})`);
    expect(bad.calls.map((c) => c.cmd)).toEqual([process.execPath, "ssh", "scp", "ssh"]);
  });

  it("a NAS that rolled itself back is exit 1, and the report says whether it came back healthy", async () => {
    const fx = deployFixture();
    nasBuild(fx);
    const state = { remote: { ok: false, status: 1, stdout: "-- [NAS] 回滚 → server.bak-1700000000\nROLLED-BACK healthy=1\n", stderr: "✗ [NAS] login 页异常:500" } };
    const r = await runDeploy(["--target", "nas", "--build", fx.build, "--yes"], { answers: nasAnswers(state) });
    expect(r.code).toBe(1);
    expect(r.text).toMatch(/^the NAS rolled back to server\.bak-\d{10} \(healthy=1\)$/m);
    const asJson = await runDeploy(["--target", "nas", "--build", fx.build, "--yes", "--json"], { answers: nasAnswers({ remote: { ok: false, status: 1, stdout: "ROLLED-BACK healthy=0\n" } }) });
    expect(asJson.code).toBe(1);
    expect(JSON.parse(asJson.log[0])).toMatchObject({ ok: false, rolledBack: true, healthy: false });
  });

  it("what answers is not what was built → exit 1 with both sides; a remote failure without a rollback is reported with its tail", async () => {
    const fx = deployFixture();
    nasBuild(fx);
    const other = { currentVersion: VERSION, build: { commit: OTHER, buildId: NAS_BUILD_ID } };
    const r = await runDeploy(["--target", "nas", "--build", fx.build, "--yes"], { answers: nasAnswers({ remote: ok(remoteTranscript({ served: other, done: "1700000000" })) }) });
    expect(r.code).toBe(1);
    expect(r.text).toContain("❌ commit: expected " + COMMIT + ", got " + OTHER);
    expect(r.text).toContain("deployed, but what answers is not what was built");
    const dead = await runDeploy(["--target", "nas", "--build", fx.build, "--yes"], { answers: nasAnswers({ remote: { ok: false, status: 1, stdout: "-- [NAS] server.new: version=1.9.0-test.3\n", stderr: "✗ [NAS] BUILD_ID 与本地不一致,终止(不动现役)" } }) });
    expect(dead.code).toBe(1);
    expect(dead.error.join("\n")).toContain("BUILD_ID 与本地不一致");
  });

  it("--backups lists what the NAS keeps (read-only, so it runs without --yes); --rollback is a dry-run until --yes", async () => {
    const fx = deployFixture();
    const backups = await runDeploy(["--target", "nas", "--backups", "--json"], { answers: nasAnswers() });
    expect(backups.code).toBe(0);
    expect(backups.calls).toHaveLength(1);
    expect(backups.calls[0].args).toEqual(["-o", "BatchMode=yes", "nas", "bash", "-s", "--", "backups", BASE]);
    expect(backups.calls[0].opts.input).toBe("#!/usr/bin/env bash\nexit 0\n");
    expect(backups.calls[0].opts.echo).toBeNull();
    expect(JSON.parse(backups.log[0]).backups).toEqual([
      { name: "server.bak-1700000000", bytes: 37186608 },
      { name: "server.bak-1700000100", bytes: 37027840 },
    ]);
    const human = await runDeploy(["--target", "nas", "--backups"], { answers: nasAnswers() });
    expect(human.text).toContain("server.bak-1700000000  35 MB");
    expect(human.text).not.toContain("dry-run");

    const dry = await runDeploy(["--target", "nas", "--rollback", "server.bak-1700000000"]);
    expect(dry.code).toBe(0);
    expect(dry.calls).toEqual([]);
    expect(dry.text).toContain("(dry-run: nothing was changed. Re-run with --yes to execute.)");
    const done = await runDeploy(["--target", "nas", "--rollback", "server.bak-1700000000", "--yes", "--port", "20199", "--json"], { answers: nasAnswers() });
    expect(done.code).toBe(0);
    expect(done.calls[0].args).toEqual(["-o", "BatchMode=yes", "nas", "bash", "-s", "--", "rollback", BASE, "server.bak-1700000000", "20199"]);
    expect(JSON.parse(done.log[0])).toMatchObject({ ok: true, rollbackDone: "server.bak-1700000000", served: { currentVersion: "1.9.0-test.2" } });
  });

  it("no record for the target, a broken record, or no checkout at all → exit 2 before any spawn", async () => {
    const fx = deployFixture();
    const none = await runDeploy(["--target", "desktop", "--build", fx.build]);
    expect(none.code).toBe(2);
    expect(none.error.join("\n")).toContain(`no build-desktop.json in ${fx.build} — not a desktop build; run 10router build --target desktop first`);
    nasBuild(fx);
    const broken = await runDeploy(["--target", "desktop", "--build", fx.build]);
    expect(broken.code).toBe(2);
    expect(broken.error.join("\n")).toContain("build-desktop.json");
    write(path.join(fx.build, "build-desktop.json"), JSON.stringify({ schemaVersion: 1, target: "desktop", version: VERSION, commit: "nope", artifacts: [] }));
    const invalid = await runDeploy(["--target", "desktop", "--build", fx.build]);
    expect(invalid.code).toBe(2);
    expect(invalid.error.join("\n")).toContain(`build-desktop.json in ${fx.build} is not usable: missing commit`);
    const noRepo = await runDeploy(["--target", "nas", "--build", fx.build], { repo: null });
    expect(noRepo.code).toBe(2);
    expect(noRepo.error.join("\n")).toContain("not inside a 10router source checkout");
    expect(none.calls.concat(broken.calls, invalid.calls, noRepo.calls)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// human output in every locale
// ---------------------------------------------------------------------------

describe("deploy — human output in every locale", () => {
  it("dry-run plans render without raw keys or placeholders", async () => {
    const fx = deployFixture();
    nasBuild(fx);
    const dicts = Object.fromEntries(LANGS.map((l) => [l, dict(l)]));
    for (const lang of LANGS) {
      const r = await runDeploy(["--target", "nas", "--build", fx.build, "--marker", "x"], { lang });
      expect(r.code, lang).toBe(0);
      expect(r.text, lang).not.toMatch(RAW_KEY);
      expect(r.text, lang).not.toMatch(PLACEHOLDER);
      expect(r.text, lang).toContain(SHORT);
      expect(r.text, lang).toContain(TAR);
      if (lang !== "en") expect(r.text, lang).not.toContain("dry-run: nothing was changed");
      expect(typeof dicts[lang]["dev.deploy.title"]).toBe("string");
    }
  });
});
