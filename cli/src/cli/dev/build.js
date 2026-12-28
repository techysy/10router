"use strict";

/**
 * `10router build --target desktop|nas --ref <rev> --version <X.Y.Z-test.N>`
 *
 * One build, from one named commit, into a directory another command can deploy.
 *
 *   10router build --target nas     --ref 72b1ae5 --version 1.9.0-test.3
 *   10router build --target desktop --ref 72b1ae5 --version 1.9.0-test.3 --package full
 *
 * Both targets build in an isolated tree, so the developer's checkout is never
 * stamped and uncommitted work never leaks into an artifact:
 *   desktop — a detached worktree next to the checkout (default, reusable);
 *             `npm ci` runs only when package-lock.json moved.
 *   nas     — the WSL clone, fetched over local transport by an explicit ref
 *             (scripts/fpk-local.sh --ref); never the Windows checkout's main.
 *
 * The result is `build-<target>.json` next to the artifacts: version, commit,
 * BUILD_ID and the sha256 of every file. `deploy` reads it to know what to put
 * where, what to refuse, and what the target must report afterwards.
 *
 * This command changes only its build tree and the output directory, so it runs
 * without `--yes`. Children's output goes to stderr; stdout is the summary, or
 * the manifest with `--json`. Exit 0 ok · 1 failed · 2 usage error.
 */

const fs = require("fs");
const path = require("path");
const os = require("os");
const { t } = require("../i18n");
const shared = require("./shared");
const { artifactFacts, readBuildManifest, writeBuildManifest, SCHEMA_VERSION } = require("./manifest");

const PACKAGING = ["full", "dir", "none"];
const BUILD_REF_PREFIX = "refs/10router-build/";

function parseBuildArgs(argv) {
  const { common, errors, value } = shared.parseDevArgs(argv);
  const out = {
    json: common.json,
    help: common.help,
    errors,
    target: null,
    ref: null,
    version: null,
    outDir: null,
    repo: null,
    package: "full",
    worktree: null,
    wslDistro: null,
    clone: null,
    smoke: true,
  };
  const args = common.rest;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const take = () => {
      const v = value(args, i);
      i += 1;
      return v;
    };
    if (arg === "--target") out.target = take();
    else if (arg === "--ref") out.ref = take();
    else if (arg === "--version") out.version = take();
    else if (arg === "--out") out.outDir = take();
    else if (arg === "--repo") out.repo = take();
    else if (arg === "--package") out.package = take();
    else if (arg === "--worktree") out.worktree = take();
    else if (arg === "--wsl-distro") out.wslDistro = take();
    else if (arg === "--clone") out.clone = take();
    else if (arg === "--no-smoke") out.smoke = false;
    else if (arg === "--allow-release") errors.push("--allow-release is not supported by build: a version must look like X.Y.Z-test.N (release numbers are stamped by a release, not by build)");
    else errors.push(`unknown argument: ${arg}`);
  }
  if (!shared.TARGETS.includes(out.target)) errors.push(`--target must be one of: ${shared.TARGETS.join(", ")}`);
  if (common.port !== null) errors.push("build does not take --port (it is a deploy option: the NAS port)");
  if (!out.ref) errors.push("--ref is required (the commit, tag or branch to build)");
  if (!out.version) errors.push("--version is required (e.g. 1.9.0-test.3)");
  else if (!shared.TEST_VERSION.test(out.version)) errors.push(t("dev.common.versionFormat"));
  if (out.clone) {
    const repaired = shared.repairPosixPath(out.clone);
    if (repaired.error) errors.push(`--clone: ${repaired.error}`);
    else {
      out.clone = repaired.value;
      if (repaired.recoveredFrom) out.recovered = [...(out.recovered || []), { flag: "--clone", from: repaired.recoveredFrom, to: repaired.value }];
    }
  }
  if (!PACKAGING.includes(out.package)) errors.push(`--package must be one of: ${PACKAGING.join(", ")}`);
  if (out.target === "nas" && out.package !== "full") errors.push("--package applies to --target desktop only");
  return out;
}

/** Pure: the ordered step ids, for the summary and for `--json`. */
function planBuild(opts) {
  const desktop = ["worktree", "deps", "stamp", "build"];
  if (opts.package !== "none") desktop.push("package");
  desktop.push("export");
  return opts.target === "desktop" ? desktop : ["ref", "wsl", "gate", "export"];
}

function toolchain(extra = {}) {
  return { node: process.version, platform: `${process.platform} ${process.arch}`, ...extra };
}

async function stepRun(log, id, promise) {
  log(`${t(`dev.build.step.${id}`)}`);
  const res = await promise;
  if (!res.ok) {
    throw new shared.DevError(`${t("dev.common.stepFailed", { step: t(`dev.build.step.${id}`), error: res.error || "" })}\n${(res.stderr || "").trim().split("\n").slice(-15).join("\n")}`, {
      reason: `step-${id}-failed`,
      step: id,
    });
  }
  return res;
}

async function buildDesktop({ repo, opts, ref, commit, outDir, log, deps }) {
  if (process.platform !== "win32") throw new shared.DevError(t("dev.common.windowsOnly"), { reason: "windows-only" });
  const run = deps.runCommand || shared.runCommand;
  const spawn = deps.spawn;
  const env = shared.childEnv();
  const worktree = path.resolve(opts.worktree || path.join(path.dirname(repo), `${path.basename(repo)}-build`));

  const wt = await shared.ensureWorktree(repo, worktree, commit, deps);
  log(t(wt.created ? "dev.build.worktreeCreate" : "dev.build.worktreeReuse", { wt: worktree }));

  // Dependencies follow the lockfile, in every package the build touches: the
  // Next.js app (root), the launcher whose build script needs esbuild (cli/),
  // and the shell when packaging (desktop/). Same three the manual flow installs.
  const dirs = [worktree, path.join(worktree, "cli")];
  if (opts.package !== "none") dirs.push(path.join(worktree, "desktop"));
  for (const dir of dirs) {
    if (shared.depsUpToDate(dir)) {
      log(t("dev.build.depsSkip", { dir: path.relative(worktree, dir) || "." }));
      continue;
    }
    const npm = shared.npmInvocation();
    if (!npm) throw new shared.DevError(t("dev.common.noNpm"), { reason: "no-npm" });
    log(t("dev.build.depsInstall", { dir: path.relative(worktree, dir) || "." }));
    // cli/'s postinstall warms the user's own ~/.10router/runtime — not this build's business.
    const ignoreScripts = dir === path.join(worktree, "cli") ? ["--ignore-scripts"] : [];
    await stepRun(log, "deps", run(npm.cmd, [...npm.pre, "ci", "--prefer-offline", "--no-audit", "--no-fund", ...ignoreScripts], { cwd: dir, env, spawn }));
    shared.recordLockfile(dir);
  }
  // The build costs minutes and needs these only at its very end: make sure they
  // resolve now, so a missing one fails in seconds instead of after the compile.
  const tools = [[path.join(worktree, "cli"), "esbuild"]];
  if (opts.package !== "none") tools.push([path.join(worktree, "desktop"), "electron-builder/cli.js"]);
  for (const [dir, tool] of tools) {
    const probe = await run(process.execPath, ["-e", `require.resolve(${JSON.stringify(tool)})`], { cwd: dir, env, spawn, echo: null });
    if (!probe.ok) throw new shared.DevError(t("dev.build.toolchainMissing", { tool, dir: path.relative(worktree, dir) }), { reason: "toolchain-missing" });
  }

  // The stamp lives and dies with this worktree: no --revert, nothing to forget.
  // The scratch ledger is emptied first so the number is judged on its own.
  shared.resetRoundLedger({ fsImpl: deps.fsImpl });
  await stepRun(log, "stamp", run(process.execPath, [path.join(worktree, "scripts", "test-build-version.mjs"), opts.version], { cwd: worktree, env, spawn }));
  await stepRun(log, "build", run(process.execPath, [path.join(worktree, "cli", "scripts", "build-cli.js")], { cwd: worktree, env, spawn }));
  const buildId = fs.readFileSync(path.join(worktree, "cli", "app", ".next-cli-build", "BUILD_ID"), "utf8").trim();

  // Outside the tree on purpose: file watchers (and antivirus) in the workspace
  // hold handles on app.asar and break the next packaging run.
  let ebOut = null;
  const names = [];
  if (opts.package !== "none") {
    ebOut = path.join(os.tmpdir(), `10router-eb-out-${opts.version}`);
    // Nothing of an earlier package may survive into this one.
    (deps.fsImpl || fs).rmSync(ebOut, { recursive: true, force: true });
    const targets = opts.package === "full" ? ["nsis", "portable", "--x64"] : ["--dir"];
    await stepRun(
      log,
      "package",
      run(
        process.execPath,
        [path.join(worktree, "desktop", "node_modules", "electron-builder", "cli.js"), "--win", ...targets, `-c.directories.output=${ebOut}`],
        { cwd: path.join(worktree, "desktop"), env, spawn }
      )
    );
    if (opts.package === "full") {
      names.push(`10Router-Win-Setup-${opts.version}.exe`, `10Router-Win-Setup-${opts.version}.exe.blockmap`, `10Router-Win-Portable-${opts.version}.exe`);
    }
  }

  fs.mkdirSync(outDir, { recursive: true });
  for (const name of names) fs.copyFileSync(path.join(ebOut, name), path.join(outDir, name));
  return {
    schemaVersion: SCHEMA_VERSION,
    target: "desktop",
    version: opts.version,
    ref: ref.ref,
    commit,
    pushed: ref.pushed,
    dirty: false,
    builtAt: new Date().toISOString(),
    buildId,
    worktree,
    winUnpacked: ebOut ? path.join(ebOut, "win-unpacked") : null,
    packaging: opts.package,
    artifacts: artifactFacts(outDir, names),
    toolchain: toolchain(),
  };
}

/**
 * The WSL engine gets an LF copy of fpk-local.sh: the checkout is CRLF under
 * autocrlf=true and bash on the Linux side cannot even parse that.
 */
function materializeScript(repo, name, { fsImpl = fs } = {}) {
  const source = fsImpl.readFileSync(path.join(repo, "scripts", name), "utf8").replace(/\r\n/g, "\n");
  const dir = path.join(os.tmpdir(), "10router-build");
  fsImpl.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fsImpl.writeFileSync(file, source, { mode: 0o755 });
  return file;
}

async function buildNas({ repo, opts, ref, commit, outDir, log, deps }) {
  const run = deps.runCommand || shared.runCommand;
  const spawn = deps.spawn;
  const env = shared.childEnv();
  if (!fs.existsSync(path.join(repo, "scripts", "fpk-local.sh"))) throw new shared.DevError(t("dev.common.noEngine", { file: "scripts/fpk-local.sh" }), { reason: "no-engine" });

  // A bare sha cannot be fetched (git refuses unadvertised objects), so the
  // commit is advertised under a throwaway ref for the duration of the build.
  const stale = await shared.git(repo, ["for-each-ref", `--format=%(refname)`, BUILD_REF_PREFIX], { ...deps, echo: null });
  for (const name of stale.split("\n").filter(Boolean)) await shared.git(repo, ["update-ref", "-d", name], { ...deps, echo: null }).catch(() => {});
  const refName = `${BUILD_REF_PREFIX}${Date.now().toString(36)}`;
  await shared.git(repo, ["update-ref", refName, commit], { ...deps, echo: null });
  try {
    log(t("dev.build.ref", { refName, commit: commit.slice(0, 9) }));
    const scriptWin = materializeScript(repo, "fpk-local.sh", { fsImpl: deps.fsImpl });
    const script = shared.toWslPath(scriptWin);
    // The clone fetches from the main working tree, never from this worktree (see mainWorktree).
    const source = await shared.mainWorktree(repo, deps);
    const args = ["--ref", refName, "--source", shared.toWslPath(source), "--version", opts.version, "--out", shared.toWslPath(outDir)];
    if (opts.clone) args.push("--clone", opts.clone);
    if (!opts.smoke) args.push("--no-smoke");
    let cmd = "bash";
    const pre = [scriptWin];
    if (process.platform === "win32") {
      cmd = "wsl.exe";
      pre.length = 0;
      if (opts.wslDistro) pre.push("-d", opts.wslDistro);
      pre.push("-u", "root", "--exec", "bash", script);
    }
    await stepRun(log, "wsl", run(cmd, [...pre, ...args], { cwd: repo, env, spawn }));
  } finally {
    await shared.git(repo, ["update-ref", "-d", refName], { ...deps, echo: null }).catch(() => {});
  }

  // The export directory may not even exist if the WSL build died early.
  const names = (fs.existsSync(outDir) ? fs.readdirSync(outDir) : [])
    .filter((n) => (n.startsWith(`10router-${opts.version}-`) && /-(url|iframe)-.+\.fpk$/.test(n)) || n === `10router-${opts.version}-server.tar.gz` || n === `SHA256SUMS-fpk-${opts.version}.txt`)
    .sort();
  const tar = names.find((n) => n.endsWith("-server.tar.gz"));
  const urlFpk = names.find((n) => /-url-.+\.fpk$/.test(n));
  const sums = names.find((n) => n.startsWith("SHA256SUMS-"));
  if (!tar || !urlFpk || !sums) throw new shared.DevError(t("dev.build.incomplete", { outDir, found: names.join(", ") || "—" }), { reason: "artifacts-incomplete" });

  // The documented gate, on the artifact itself: size, entries, node_modules
  // real files, absolute symlinks, version, BUILD_ID. It also hands back the
  // BUILD_ID baked into the tar.
  log(t("dev.build.step.gate"));
  const gateArgs = [path.join(repo, "scripts", "fpk-deploy-gate.mjs"), path.join(outDir, tar), "--json"];
  const gate = await run(process.execPath, gateArgs, { cwd: repo, env, spawn, echo: null });
  let gateFacts = null;
  try {
    gateFacts = JSON.parse(gate.stdout);
  } catch {
    gateFacts = null;
  }
  if (!gate.ok || !gateFacts || gateFacts.ok !== true) {
    const fails = gateFacts?.fails?.join("; ") || gate.error || (gate.stderr || "").trim().split("\n").slice(-3).join(" ");
    throw new shared.DevError(t("dev.build.gateFailed", { fails }), { reason: "gate-failed", step: "gate", facts: { fails: gateFacts?.fails || [fails] } });
  }

  const platform = (/-url-(.+)\.fpk$/.exec(urlFpk) || [])[1] || null;
  return {
    schemaVersion: SCHEMA_VERSION,
    target: "nas",
    version: opts.version,
    ref: ref.ref,
    commit,
    pushed: ref.pushed,
    dirty: false,
    builtAt: new Date().toISOString(),
    buildId: gateFacts.facts.buildId,
    platform,
    artifacts: artifactFacts(outDir, names),
    gate: { sizeMb: gateFacts.facts.sizeMb, entries: gateFacts.facts.entries, nodeModulesFiles: gateFacts.facts.nodeModulesFiles },
    toolchain: toolchain({ wslDistro: opts.wslDistro || null }),
  };
}

async function run(argv = [], deps = {}) {
  const bin = deps.bin || "10router";
  const opts = parseBuildArgs(argv);
  if (opts.help) {
    console.log(t("dev.build.help", { bin }));
    return 0;
  }
  if (opts.errors.length) return shared.usage(bin, "build", opts.errors[0]);

  const repo = path.resolve(opts.repo || deps.repoRoot || shared.findRepoRoot(undefined, { fsImpl: deps.fsImpl }) || "");
  if (!shared.isRepoRoot(repo, { fsImpl: deps.fsImpl })) return shared.usage(bin, "build", t("dev.common.noRepo", { cwd: opts.repo || process.cwd() }));

  const outDir = path.resolve(opts.outDir || shared.defaultOutDir(repo, opts.version, deps.env));
  const log = (line) => {
    if (!opts.json) console.log(line);
  };
  const fail = (err) => {
    const envelope = { schemaVersion: SCHEMA_VERSION, ok: false, target: opts.target, reason: shared.errorReason(err) };
    if (err?.step) envelope.step = err.step;
    if (err?.facts) envelope.facts = err.facts;
    envelope.error = err?.message || String(err);
    if (opts.json) console.log(JSON.stringify(envelope, null, 2));
    else console.error(`✗ ${envelope.error}`);
    return 1;
  };

  try {
    if (opts.recovered) for (const r of opts.recovered) console.error(t("dev.common.pathRecovered", { flag: r.flag, raw: r.from, path: r.to }));
    const ref = { ref: opts.ref, ...(await shared.resolveRef(repo, opts.ref, deps)) };
    // One version number, one payload (the 1.0.8 trap: four installers, three
    // payloads). The same commit may be built again; another commit needs another
    // number — or another --out.
    const previous = readBuildManifest(outDir, opts.target, { fsImpl: deps.fsImpl });
    if (previous.ok && previous.manifest.commit !== ref.commit) {
      throw new shared.DevError(t("dev.build.versionReused", { version: opts.version, commit: previous.manifest.commit.slice(0, 9), outDir }), {
        reason: "version-reused",
        facts: { version: opts.version, commit: previous.manifest.commit, outDir },
      });
    }
    log(t("dev.build.title", { target: opts.target, version: opts.version, commit: ref.commit.slice(0, 9) }));
    log(t("dev.build.plan", { steps: planBuild(opts).map((id) => t(`dev.build.step.${id}`)).join(" → ") }));
    if (!ref.pushed) log(t("dev.common.notPushed", { ref: opts.ref, commit: ref.commit.slice(0, 9) }));
    const ctx = { repo, opts, ref, commit: ref.commit, outDir, log, deps };
    const manifest = opts.target === "desktop" ? await buildDesktop(ctx) : await buildNas(ctx);
    writeBuildManifest(outDir, manifest, { fsImpl: deps.fsImpl });
    if (opts.json) console.log(JSON.stringify(manifest, null, 2));
    else log(t("dev.build.done", { version: opts.version, commit: ref.commit.slice(0, 9), outDir }));
    return 0;
  } catch (err) {
    return fail(err);
  }
}

module.exports = {
  BUILD_REF_PREFIX,
  PACKAGING,
  materializeScript,
  parseBuildArgs,
  planBuild,
  run,
};
