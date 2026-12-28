"use strict";

/**
 * `10router deploy --target desktop|nas --build <dir> [--yes]`
 *
 * Put a build made by `10router build` onto a machine, and prove it is the one
 * answering. A dry-run by default: without `--yes` it prints the plan — the
 * artifacts with their hashes, the target, the steps, how it rolls back — and
 * touches nothing.
 *
 *   desktop:  --mode replace|hot|install   (test-local.ps1 does the Windows
 *             process/file work from the build worktree. `replace`, the default,
 *             swaps the whole resources\app + app.asar; `hot` only syncs the
 *             app-side build (.next-cli-build + public), for commits that touch
 *             nothing but src/**; `install` runs Setup.exe.)
 *   nas:      hot replace over ssh — the shared scripts/nas-remote-deploy.sh
 *             (pre-unpack → BUILD_ID check → atomic swap → restart → verify,
 *             auto-rollback). Also --backups (list) and --rollback <name>.
 *
 * What makes it trustworthy is build-<target>.json: every artifact is re-hashed
 * before anything is touched; the documented fpk gate runs before any upload; and
 * afterwards the target's own /api/version (plus /api/build/marker when
 * `--marker` is given) is compared against the commit and BUILD_ID that were
 * built — on the NAS over loopback through ssh, so no token is ever needed.
 *
 * Children's output goes to stderr; stdout is the result, or JSON with `--json`.
 * Exit 0 ok · 1 failed (incl. rolled back / mismatch) · 2 usage error.
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { t } = require("../i18n");
const shared = require("./shared");
const { readBuildManifest, verifyArtifacts, judgeServed, SCHEMA_VERSION } = require("./manifest");
const { request } = require("../ops/shared");
const { materializeScript } = require("./build");

const MODES = ["replace", "hot", "install"];
const DESKTOP_PORT = 20128;
const DESKTOP_ONLY = new Set(["--mode", "--stop-timeout", "--cleanup"]);
const NAS_ONLY = new Set(["--host", "--base", "--data-dir", "--port", "--keep-backups", "--backups", "--rollback"]);
const DEFAULTS = {
  host: process.env.NAS_SSH || "nas",
  base: process.env.NAS_BASE || "/vol4/@appcenter/10router",
  dataDir: process.env.NAS_DATA_DIR || "/vol4/@appdata/10router",
  port: nasPortFromEnv(process.env.NAS_PORT),
};
const NO_BUILD = { version: null, commit: "", buildId: null, artifacts: [] };

/**
 * The NAS port from the environment: a valid TCP port number, else the default.
 * `Number("not-a-number")` is NaN, and NaN would travel into the ssh argv as
 * the literal "NaN" rather than fail here.
 */
function nasPortFromEnv(raw, fallback = 20127) {
  if (raw === undefined || raw === "") return fallback;
  const port = Number(raw);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : fallback;
}

function installedAppDir(env = process.env) {
  return path.join(env.LOCALAPPDATA || path.join(env.USERPROFILE || "", "AppData", "Local"), "Programs", "10Router");
}

function parseDeployArgs(argv) {
  const { common, errors, value } = shared.parseDevArgs(argv);
  const out = {
    json: common.json,
    help: common.help,
    errors,
    target: null,
    build: null,
    yes: false,
    marker: null,
    // desktop
    mode: "replace",
    stopTimeout: 180,
    cleanup: false,
    // nas
    host: DEFAULTS.host,
    base: DEFAULTS.base,
    dataDir: DEFAULTS.dataDir,
    port: common.port !== null ? common.port : DEFAULTS.port,
    keepBackups: 0,
    backups: false,
    rollback: null,
    recovered: [],
  };
  const used = new Set();
  if (common.port !== null) used.add("--port");
  const args = common.rest;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const take = () => {
      const v = value(args, i);
      i += 1;
      return v;
    };
    if (arg === "--target") out.target = take();
    else if (arg === "--build") out.build = take();
    else if (arg === "--yes") out.yes = true;
    else if (arg === "--marker") out.marker = take();
    else if (arg === "--allow-release") errors.push("--allow-release is not supported by deploy: the pre-deploy gate refuses a release number on a test build");
    else if (arg === "--mode") out.mode = take();
    else if (arg === "--stop-timeout") out.stopTimeout = Number(take());
    else if (arg === "--cleanup") out.cleanup = true;
    else if (arg === "--host") out.host = take();
    else if (arg === "--base") out.base = take();
    else if (arg === "--data-dir") out.dataDir = take();
    else if (arg === "--keep-backups") out.keepBackups = Number(take());
    else if (arg === "--backups") out.backups = true;
    else if (arg === "--rollback") out.rollback = take();
    else errors.push(`unknown argument: ${arg}`);
    if (DESKTOP_ONLY.has(arg) || NAS_ONLY.has(arg)) used.add(arg);
  }
  if (!shared.TARGETS.includes(out.target)) errors.push(`--target must be one of: ${shared.TARGETS.join(", ")}`);
  if (!out.build && !(out.backups || out.rollback)) errors.push("--build <dir> is required (the directory 10router build wrote to)");
  if (!MODES.includes(out.mode)) errors.push(`--mode must be one of: ${MODES.join(", ")}`);
  if (!Number.isInteger(out.stopTimeout) || out.stopTimeout <= 0) errors.push("--stop-timeout must be a positive number of seconds");
  if (!Number.isInteger(out.keepBackups) || out.keepBackups < 0) errors.push("--keep-backups must be 0 or a positive integer");
  if (out.marker !== null && out.marker.trim() === "") errors.push("--marker needs a value");
  if (out.backups && out.rollback) errors.push("--backups and --rollback are mutually exclusive");
  if (out.rollback && !/^server\.bak[-_][A-Za-z0-9._-]+$/.test(out.rollback)) errors.push("--rollback must name a server.bak-* backup");
  // Options that belong to the other target are refused, not ignored: an agent
  // that typed --host while deploying to the desktop meant something.
  if (out.target === "desktop") for (const a of used) if (NAS_ONLY.has(a)) errors.push(`${a} applies to --target nas only`);
  if (out.target === "nas") for (const a of used) if (DESKTOP_ONLY.has(a)) errors.push(`${a} applies to --target desktop only`);
  // --base and --data-dir are paths on the NAS. On Git Bash a leading "/" is
  // rewritten (C:/Program Files/Git/vol4/…) before node sees it; repair what
  // the MSYS root can account for, and refuse anything else.
  for (const flag of ["base", "dataDir"]) {
    const name = flag === "dataDir" ? "--data-dir" : "--base";
    if (out.target !== "nas" && !used.has(name)) continue;
    const repaired = shared.repairPosixPath(out[flag]);
    if (repaired.error) errors.push(`${name}: ${repaired.error}`);
    else {
      out[flag] = repaired.value;
      if (repaired.recoveredFrom) out.recovered.push({ flag: name, from: repaired.recoveredFrom, to: repaired.value });
    }
  }
  return out;
}

function stepsFor(opts) {
  if (opts.target === "nas") return opts.backups ? ["backups"] : opts.rollback ? ["rollback"] : ["artifacts", "gate", "ssh", "upload", "remote", "verify"];
  return ["artifacts", "stop", "ps1", "start", "verify"];
}

/** Pure: what this deploy will do, before anything is touched. */
function planDeploy({ opts, manifest, artifacts, target }) {
  const mode = opts.target === "nas" ? (opts.backups ? "backups" : opts.rollback ? "rollback" : "hot-replace") : opts.mode;
  const management = mode === "backups" || mode === "rollback";
  return {
    schemaVersion: SCHEMA_VERSION,
    target: opts.target,
    mode,
    version: manifest.version,
    commit: manifest.commit || null,
    buildId: manifest.buildId,
    buildDir: opts.build ? path.resolve(opts.build) : null,
    targetAddress: target,
    artifacts,
    steps: stepsFor(opts),
    verification: management ? [] : ["version", "commit", ...(manifest.buildId ? ["buildId"] : []), ...(opts.marker !== null ? ["marker"] : [])],
    dryRun: !opts.yes,
  };
}

function renderPlan(plan) {
  const lines = [t("dev.deploy.title", { target: plan.target, mode: plan.mode })];
  if (plan.version) lines.push(`  ${t("dev.deploy.buildLine", { version: plan.version, commit: plan.commit.slice(0, 9), buildId: plan.buildId || "—", dir: plan.buildDir })}`);
  lines.push(`  ${t("dev.deploy.targetLine", { target: plan.targetAddress })}`);
  if (plan.artifacts.length) {
    lines.push(`  ${t("dev.deploy.artifactsLabel")}`);
    for (const a of plan.artifacts) {
      const size = a.bytes !== undefined && a.bytes !== null ? `${(a.bytes / 1048576).toFixed(1)} MB` : "";
      const hash = a.sha256 ? `sha256 ${String(a.sha256).slice(0, 12)}…` : "";
      lines.push(a.ok ? `    ✓ ${a.name}  ${[size, hash].filter(Boolean).join("  ")}` : `    ✗ ${a.name}  ${t(`dev.deploy.artifactBad.${a.reason}`)}`);
    }
  }
  lines.push(`  ${t("dev.deploy.stepsLine", { steps: plan.steps.map((id) => t(`dev.deploy.step.${id}`)).join(" → ") })}`);
  if (plan.verification.length) lines.push(`  ${t("dev.deploy.verifyLine", { checks: plan.verification.join(" · ") })}`);
  if (plan.target === "nas" && plan.mode === "hot-replace") lines.push(`  ${t("dev.deploy.rollbackLine")}`);
  return lines.join("\n");
}

/**
 * The remote script's FACT/BACKUP/DEPLOY-DONE lines, as data. Line endings are
 * normalised first: a `\r` left on a line makes `(.*)$` miss it, and one missed
 * FACT line would read as "the target did not answer".
 */
function parseFacts(output) {
  const facts = { version: null, marker: null, done: null, rolledBack: null, rollbackDone: null, backups: [], pruned: [] };
  for (const line of String(output || "").replace(/\r/g, "").split("\n")) {
    const done = /^DEPLOY-DONE (\S+)/.exec(line);
    if (done) facts.done = done[1];
    const rb = /^ROLLED-BACK healthy=([01])/.exec(line);
    if (rb) facts.rolledBack = rb[1] === "1";
    const rd = /^ROLLBACK-DONE (\S+)/.exec(line);
    if (rd) facts.rollbackDone = rd[1];
    const bk = /^BACKUP (\S+) (\d+)/.exec(line);
    if (bk) facts.backups.push({ name: bk[1], bytes: Number(bk[2]) });
    const pr = /^PRUNED (\S+)/.exec(line);
    if (pr) facts.pruned.push(pr[1]);
    const json = (prefix) => {
      const m = new RegExp(`^${prefix}=(.*)$`).exec(line);
      if (!m) return undefined;
      try {
        return JSON.parse(m[1]);
      } catch {
        return null;
      }
    };
    const version = json("FACT /api/version");
    if (version !== undefined) facts.version = version;
    const marker = json("FACT marker");
    if (marker !== undefined) facts.marker = marker;
  }
  return facts;
}

/** Every file named in SHA256SUMS-fpk-<v>.txt must be here with that hash. */
function checkSumsFile(dir, manifest, { fsImpl = fs } = {}) {
  const sumsName = manifest.artifacts.map((a) => a.name).find((n) => /^SHA256SUMS-fpk-.*\.txt$/.test(n));
  if (!sumsName) return { ok: false, reason: "no-sums-file" };
  let text;
  try {
    text = fsImpl.readFileSync(path.join(dir, sumsName), "utf8");
  } catch {
    // Listed in the record but gone from the directory: that is the sums file failing, not a crash.
    return { ok: false, reason: "no-sums-file" };
  }
  const lines = text.split("\n").filter((l) => l.trim());
  const mismatches = [];
  for (const line of lines) {
    const m = /^([0-9a-f]{64})\s+\*?(.+)$/.exec(line.trim());
    const file = m && path.join(dir, m[2].trim());
    if (!m || !fsImpl.existsSync(file) || crypto.createHash("sha256").update(fsImpl.readFileSync(file)).digest("hex") !== m[1]) mismatches.push(m ? m[2].trim() : line);
  }
  return mismatches.length ? { ok: false, reason: "sums-mismatch", mismatches } : { ok: true, entries: lines.length };
}

/** The desktop modes deploy live trees; prove they are still the ones that were built. */
function checkStagedTree(manifest, mode, { fsImpl = fs } = {}) {
  const where = mode === "hot" ? path.join(manifest.worktree || "", "cli", "app") : path.join(manifest.winUnpacked || "", "resources", "app");
  if (!manifest.worktree || (mode !== "hot" && !manifest.winUnpacked)) return { ok: false, reason: "missing", where };
  try {
    const buildId = fsImpl.readFileSync(path.join(where, ".next-cli-build", "BUILD_ID"), "utf8").trim();
    const version = JSON.parse(fsImpl.readFileSync(path.join(where, "package.json"), "utf8")).version;
    if (buildId !== manifest.buildId || version !== manifest.version) return { ok: false, reason: "stale", where, buildId, version };
    return { ok: true, where };
  } catch {
    return { ok: false, reason: "missing", where };
  }
}

/**
 * Verification results as the plan prints them: with the size from the record,
 * and the hash to show — the one that was verified for a good file, the one that
 * was found for a bad one.
 */
const withBytes = (artifacts, manifest) =>
  artifacts.map((a) => ({
    ...a,
    bytes: (manifest.artifacts.find((m) => m.name === a.name) || {}).bytes,
    sha256: a.sha256 ?? (a.ok ? a.expected : a.actual) ?? null,
  }));

/**
 * `ssh <host> bash -s -- <mode> <args…>` with the shared remote script on stdin.
 * argv only — nothing goes through a local shell, so a marker with spaces or
 * quotes arrives as the one argument it is.
 */
async function runRemote(host, mode, remoteArgs, deps, echo) {
  const script = deps.remoteScript || fs.readFileSync(materializeScript(deps.repo, "nas-remote-deploy.sh", { fsImpl: deps.fsImpl }), "utf8");
  return (deps.runCommand || shared.runCommand)(
    "ssh",
    ["-o", "BatchMode=yes", host, "bash", "-s", "--", mode, ...remoteArgs.map(String)],
    { echo, input: script.replace(/\r\n/g, "\n"), spawn: deps.spawn, env: shared.childEnv() }
  );
}

/** /api/version and /api/build/marker on loopback — both LOCAL_OR_AUTH, so no token. */
async function probeLocal(marker, deps) {
  const baseUrl = `http://127.0.0.1:${deps.port || DESKTOP_PORT}`;
  const version = await request(`${baseUrl}/api/version`, { fetchImpl: deps.fetchImpl });
  const out = { version: version.reached && version.status === 200 ? version.json : null, marker: undefined };
  if (marker !== null) {
    const res = await request(`${baseUrl}/api/build/marker?needle=${encodeURIComponent(marker)}`, { fetchImpl: deps.fetchImpl });
    out.marker = res.reached && res.status === 200 ? res.json : null;
  }
  return out;
}

async function deployDesktop({ opts, manifest, buildDir, log, deps }) {
  const run = deps.runCommand || shared.runCommand;
  const env = shared.childEnv();
  if (process.platform !== "win32") throw new shared.DevError(t("dev.common.windowsOnly"), { reason: "windows-only" });
  const packaging = manifest.packaging || "none";
  let artifacts;
  if (opts.mode === "install") {
    const setup = manifest.artifacts.find((a) => /^10Router-Win-Setup-.*\.exe$/.test(a.name));
    if (!setup) throw new shared.DevError(t("dev.deploy.needPackage", { mode: "install", flag: "--package full", packaging, alt: "" }), { reason: "need-package" });
    artifacts = withBytes(verifyArtifacts(buildDir, manifest, { fsImpl: deps.fsImpl }).filter((a) => a.name === setup.name), manifest);
  } else {
    if (opts.mode === "replace" && !manifest.winUnpacked) {
      throw new shared.DevError(t("dev.deploy.needPackage", { mode: "replace", flag: "--package dir", packaging, alt: t("dev.deploy.needPackageAlt") }), { reason: "need-package" });
    }
    if (!manifest.worktree) throw new shared.DevError(t("dev.deploy.noWorktree"), { reason: "no-worktree" });
    const staged = checkStagedTree(manifest, opts.mode, { fsImpl: deps.fsImpl });
    if (!staged.ok) throw new shared.DevError(t(`dev.deploy.stagedBad.${staged.reason}`, { where: staged.where }), { reason: "staged-tree-bad" });
    artifacts = [{ name: opts.mode === "hot" ? "worktree/cli/app" : "win-unpacked/resources/app", ok: true, sha256: `BUILD_ID ${manifest.buildId}` }];
  }
  const plan = planDeploy({ opts, manifest, artifacts, target: installedAppDir(deps.env) });
  log(renderPlan(plan));
  if (artifacts.some((a) => !a.ok)) return { plan, code: 1, refused: artifacts.filter((a) => !a.ok) };
  if (!opts.yes) return { plan, code: 0 };

  const ps1 = path.join(manifest.worktree, "desktop", "test-local.ps1");
  const psArgs = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", ps1, "-Version", manifest.version, "-Mode", opts.mode, "-SkipAppBuild", "-NoRevert", "-StopTimeoutSec", String(opts.stopTimeout)];
  if (opts.marker !== null) psArgs.push("-Marker", opts.marker);
  if (opts.mode === "install") psArgs.push("-PrebuiltSetup", path.join(buildDir, manifest.artifacts.find((a) => /^10Router-Win-Setup-.*\.exe$/.test(a.name)).name));
  if (opts.mode === "replace") psArgs.push("-PrebuiltUnpacked", manifest.winUnpacked);
  // The script re-stamps the worktree (step 2): with the ledger from our own
  // build still in place that second stamp is refused as a reused round.
  shared.resetRoundLedger({ fsImpl: deps.fsImpl });
  log(t("dev.deploy.step.ps1"));
  const res = await run("powershell.exe", psArgs, { cwd: path.dirname(ps1), env, spawn: deps.spawn });
  if (!res.ok) throw new shared.DevError(`${t("dev.common.stepFailed", { step: "test-local.ps1", error: res.error || "" })}`, { reason: "step-ps1-failed", step: "ps1" });

  // Closed loop: what is answering must be what was built.
  const served = await probeLocal(opts.marker, deps);
  const checks = judgeServed(manifest, served.version, served.marker);
  const result = { plan, checks, served: served.version };
  if (opts.cleanup) {
    // The worktree path comes from build-desktop.json — a file this command did
    // not write. `worktree remove --force` on it is destructive, so it is the
    // same guard the build's own reuse path has: only a linked (non-main)
    // worktree of this checkout may go.
    const verdict = await shared.assertDisposableWorktree(deps.repo, manifest.worktree, { ...deps, echo: null });
    if (!verdict.ok) {
      result.cleanupRefused = { worktree: manifest.worktree, reason: verdict.reason };
    } else {
      await shared.git(deps.repo, ["worktree", "remove", "--force", manifest.worktree], { ...deps, echo: null });
      result.cleanedUp = manifest.worktree;
    }
  }
  return { ...result, code: checks.every((c) => c.ok) ? 0 : 1 };
}

async function deployNas({ opts, manifest, buildDir, log, deps }) {
  const run = deps.runCommand || shared.runCommand;
  const env = shared.childEnv();
  const target = `${opts.host}:${opts.base}`;

  if (opts.backups) {
    const plan = planDeploy({ opts, manifest, artifacts: [], target });
    log(renderPlan(plan));
    const res = await runRemote(opts.host, "backups", [opts.base], deps, null);
    if (!res.ok) throw new shared.DevError(`${t("dev.common.stepFailed", { step: "backups", error: res.error || "" })} ${res.stderr.trim()}`, { reason: "step-backups-failed", step: "backups" });
    const facts = parseFacts(res.stdout);
    log(`  ${t("dev.deploy.backupsTitle")}`);
    for (const b of facts.backups) log(`  ${b.name}  ${(b.bytes / 1048576).toFixed(0)} MB`);
    if (!facts.backups.length) log(`  ${t("dev.deploy.noBackups")}`);
    return { plan, backups: facts.backups, code: 0 };
  }

  if (opts.rollback) {
    const plan = planDeploy({ opts, manifest, artifacts: [], target });
    log(renderPlan(plan));
    if (!opts.yes) return { plan, code: 0 };
    log(t("dev.deploy.step.rollback"));
    const res = await runRemote(opts.host, "rollback", [opts.base, opts.rollback, opts.port], deps, process.stderr);
    const facts = parseFacts(`${res.stdout}\n${res.stderr}`);
    if (!res.ok || !facts.rollbackDone) throw new shared.DevError(`${t("dev.common.stepFailed", { step: "rollback", error: res.error || "" })} ${res.stderr.trim().split("\n").slice(-5).join(" | ")}`, { reason: "step-rollback-failed", step: "rollback" });
    return { plan, rollbackDone: facts.rollbackDone, served: facts.version, code: 0 };
  }

  // Hot replace. Nothing leaves this machine until the artifacts are proven.
  const tarName = manifest.artifacts.map((a) => a.name).find((n) => n.endsWith("-server.tar.gz"));
  if (!tarName) throw new shared.DevError(t("dev.deploy.notNasBuild"), { reason: "not-nas-build" });
  const verified = withBytes(verifyArtifacts(buildDir, manifest, { fsImpl: deps.fsImpl }), manifest);
  const sums = checkSumsFile(buildDir, manifest, { fsImpl: deps.fsImpl });
  if (!sums.ok) throw new shared.DevError(t(`dev.deploy.sumsBad.${sums.reason}`, { names: (sums.mismatches || []).join(", ") }), { reason: "sums-bad" });
  const plan = planDeploy({ opts, manifest, artifacts: verified, target });
  log(renderPlan(plan));
  if (verified.some((a) => !a.ok)) return { plan, code: 1, refused: verified.filter((a) => !a.ok) };
  if (!opts.yes) return { plan, code: 0 };

  log(t("dev.deploy.step.gate"));
  const gateArgs = [path.join(deps.repo, "scripts", "fpk-deploy-gate.mjs"), path.join(buildDir, tarName), "--json"];
  const gate = await run(process.execPath, gateArgs, { cwd: deps.repo, env, spawn: deps.spawn, echo: null });
  let gateFacts = null;
  try {
    gateFacts = JSON.parse(gate.stdout);
  } catch {
    gateFacts = null;
  }
  if (!gate.ok || !gateFacts || gateFacts.ok !== true) return { plan, code: 1, gate: { ok: false, fails: gateFacts?.fails || [gate.error || gate.stderr.trim()] } };

  log(t("dev.deploy.step.ssh"));
  const pre = await run("ssh", ["-o", "BatchMode=yes", opts.host, "sudo", "-n", "true"], { env, spawn: deps.spawn, echo: null });
  if (!pre.ok) throw new shared.DevError(t("dev.deploy.sshRefused", { host: opts.host, error: pre.error || "" }), { reason: "ssh-refused", step: "ssh" });

  const ts = Math.floor(Date.now() / 1000);
  const remoteTar = `/tmp/10rf-deploy-${ts}.tar.gz`;
  log(t("dev.deploy.step.upload"));
  const up = await run("scp", ["-q", "-o", "BatchMode=yes", path.join(buildDir, tarName), `${opts.host}:${remoteTar}`], { env, spawn: deps.spawn, echo: null });
  if (!up.ok) throw new shared.DevError(`${t("dev.common.stepFailed", { step: "scp", error: up.error || "" })} ${up.stderr.trim()}`, { reason: "step-upload-failed", step: "upload" });
  const localMd5 = crypto.createHash("md5").update(fs.readFileSync(path.join(buildDir, tarName))).digest("hex");
  const md = await run("ssh", ["-o", "BatchMode=yes", opts.host, "md5sum", remoteTar], { env, spawn: deps.spawn, echo: null });
  const remoteMd5 = md.ok ? md.stdout.split(/\s+/)[0] : "";
  if (remoteMd5 !== localMd5) throw new shared.DevError(t("dev.deploy.md5Mismatch", { remote: remoteMd5 || md.error, local: localMd5 }), { reason: "md5-mismatch", step: "upload" });

  log(t("dev.deploy.step.remote"));
  const remoteArgs = [opts.base, ts, remoteTar, opts.dataDir, opts.port, manifest.buildId];
  if (opts.marker !== null) remoteArgs.push(opts.marker);
  const rem = await runRemote(opts.host, "deploy", remoteArgs, deps, process.stderr);
  const facts = parseFacts(`${rem.stdout}\n${rem.stderr}`);
  if (facts.rolledBack !== null) return { plan, code: 1, rolledBack: true, healthy: facts.rolledBack, backup: `server.bak-${ts}` };
  if (!rem.ok || !facts.done) throw new shared.DevError(`${t("dev.common.stepFailed", { step: "remote", error: rem.error || "" })} ${rem.stderr.trim().split("\n").slice(-8).join(" | ")}`, { reason: "step-remote-failed", step: "remote" });

  const checks = judgeServed(manifest, facts.version, facts.marker);
  // The backup's name is the timestamp we chose and handed over — not something echoed back.
  const result = { plan, backup: `server.bak-${ts}`, checks, served: facts.version, code: checks.every((c) => c.ok) ? 0 : 1 };
  if (opts.keepBackups > 0) {
    const pr = await runRemote(opts.host, "prune", [opts.base, opts.keepBackups], deps, null);
    if (pr.ok) result.pruned = parseFacts(pr.stdout).pruned;
  }
  return result;
}

async function run(argv = [], deps = {}) {
  const bin = deps.bin || "10router";
  const opts = parseDeployArgs(argv);
  if (opts.help) {
    console.log(t("dev.deploy.help", { bin }));
    return 0;
  }
  if (opts.errors.length) return shared.usage(bin, "deploy", opts.errors[0]);

  deps = { ...deps };
  deps.repo = deps.repo !== undefined ? deps.repo : shared.findRepoRoot(undefined, { fsImpl: deps.fsImpl });
  if (!deps.repo) return shared.usage(bin, "deploy", t("dev.common.noRepo", { cwd: process.cwd() }));

  const log = (line) => {
    if (!opts.json) console.log(line);
  };
  const emit = (result) => {
    const { code, plan } = result;
    if (opts.json) {
      const { code: _code, plan: _plan, ...rest } = result;
      console.log(JSON.stringify({ schemaVersion: SCHEMA_VERSION, ok: code === 0, ...plan, ...rest }, null, 2));
      return code;
    }
    if (code === 0) {
      // --backups is read-only and runs even without --yes; the plan it printed is not a dry-run.
      if (plan.dryRun && !result.backups) log(t("dev.common.dryRun"));
      else if (result.rollbackDone) log(t("dev.deploy.rollbackDone", { name: result.rollbackDone }));
      else if (!result.backups) {
        for (const c of result.checks || []) log(c.ok ? `  ${t("dev.deploy.checkOk", { id: c.id, actual: c.actual })}` : `  ${t("dev.deploy.checkBad", { id: c.id, expected: c.expected, actual: c.actual })}`);
        if ((result.checks || []).every((c) => c.ok)) {
          log(t("dev.deploy.done", { version: plan.version, target: plan.targetAddress }));
          if (result.backup) log(t("dev.deploy.doneBackup", { backup: result.backup }));
          if (result.cleanupRefused) log(t("dev.deploy.cleanupRefused", { wt: result.cleanupRefused.worktree, reason: result.cleanupRefused.reason }));
        } else log(t("dev.deploy.mismatch"));
      }
      return code;
    }
    if (result.rolledBack) log(t("dev.deploy.rolledBack", { backup: result.backup, healthy: result.healthy ? "1" : "0" }));
    else if (result.gate) log(t("dev.deploy.gateFailed", { fails: result.gate.fails.join("; ") }));
    else if (result.refused) log(t("dev.deploy.artifactChanged", { name: result.refused.map((a) => a.name).join(", ") }));
    else if (result.checks) {
      for (const c of result.checks) log(`  ${t("dev.deploy.checkBad", { id: c.id, expected: c.expected, actual: c.actual })}`);
      log(t("dev.deploy.mismatch"));
    }
    return code;
  };

  try {
    if (opts.recovered.length) for (const r of opts.recovered) console.error(t("dev.common.pathRecovered", { flag: r.flag, raw: r.from, path: r.to }));
    const management = opts.target === "nas" && (opts.backups || opts.rollback);
    let manifest = NO_BUILD;
    if (!management) {
      const buildDir = path.resolve(opts.build);
      const loaded = readBuildManifest(buildDir, opts.target, { fsImpl: deps.fsImpl });
      if (!loaded.ok) {
        const facts = { file: path.basename(loaded.file), dir: buildDir, target: opts.target, problem: loaded.problem || "" };
        return shared.usage(bin, "deploy", t(`dev.deploy.noBuild.${loaded.reason}`, facts));
      }
      manifest = loaded.manifest;
    }
    const ctx = { opts, manifest, buildDir: opts.build ? path.resolve(opts.build) : null, log, deps };
    return emit(await (opts.target === "desktop" ? deployDesktop(ctx) : deployNas(ctx)));
  } catch (err) {
    const envelope = { schemaVersion: SCHEMA_VERSION, ok: false, target: opts.target, reason: shared.errorReason(err) };
    if (err?.step) envelope.step = err.step;
    if (err?.facts) envelope.facts = err.facts;
    envelope.error = err?.message || String(err);
    if (opts.json) console.log(JSON.stringify(envelope, null, 2));
    else console.error(`✗ ${envelope.error}`);
    return 1;
  }
}

module.exports = {
  DEFAULTS,
  DESKTOP_PORT,
  MODES,
  checkStagedTree,
  checkSumsFile,
  installedAppDir,
  parseDeployArgs,
  parseFacts,
  planDeploy,
  renderPlan,
  run,
  stepsFor,
};
