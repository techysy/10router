"use strict";

/**
 * Plumbing shared by `10router build` and `10router deploy` — the commands that
 * make a build from an explicit ref and put it on a machine.
 *
 * Same contract as ops/ and doctor: `--json` is a versioned envelope of IDs and
 * raw facts, exit 0 ok · 1 failed · 2 usage error. Unlike ops/ these DO change
 * things, so two rules hold everywhere here:
 *   - anything that touches an install or a host is a dry-run unless `--yes`;
 *   - a build only ever happens in an isolated tree (a detached worktree for the
 *     desktop package, the WSL clone for the fpk) — never in the developer's
 *     checkout, which is therefore never stamped.
 *
 * They need a source checkout (git, scripts/, desktop/, fnos-packaging/), which
 * the npm package is not: every command first locates one and says so if absent.
 * Live apart from ops/ because ops/ is read-only by contract (cli-ops.test.js
 * forbids child processes there).
 */

const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const childProcess = require("child_process");
const { t } = require("../i18n");
const opsShared = require("../ops/shared");
const { parseCommon, usageError } = opsShared;
// Git Bash (MSYS) rewrites a leading-slash argument before node sees it; the
// repair lives in ops/shared.js (normalizeApiPath has done the same for `api`
// since the first ops release) so there is one rule for every command.
const { detectMsys, normalizePosixPath, repairPosixPath } = opsShared;

const TARGETS = ["desktop", "nas"];
const TEST_VERSION = /^\d+\.\d+\.\d+-test\.\d+$/;

/**
 * Thrown by the dev commands when they fail for a reason they can name. The
 * `--json` envelope carries `reason` (a stable English ID an agent can branch
 * on); the translated sentence in `error` is for the human reading it. Without
 * a code the envelope still gets `reason: "failed"`.
 */
class DevError extends Error {
  constructor(message, { reason = "failed", step = null, facts = null } = {}) {
    super(message);
    this.reason = reason;
    this.step = step;
    this.facts = facts;
  }
}

/** The reason code a thrown value stands for, for the `--json` envelope. */
function errorReason(err) {
  if (err && typeof err.reason === "string" && err.reason) return err.reason;
  return "failed";
}
const LOCK_MARKER = path.join("node_modules", ".10router-lock");
// Scratch space shared by every child this CLI spawns (LF copies of the shell
// scripts, the stamp ledger below). Outside the checkout, so nothing in here can
// show up as a change in the developer's tree.
const SCRATCH_DIR = path.join(os.tmpdir(), "10router-build");
// test-build-version.mjs refuses to stamp a round its ledger has already seen
// (N+1), and the ledger is per checkout. In an isolated build tree the number
// comes from --version and is recorded in the manifest, so children get a scratch
// ledger that every command empties first — otherwise the second stamp of the same
// number (deploy re-stamps through test-local.ps1) is refused as "already used".
const ROUND_LEDGER = path.join(SCRATCH_DIR, "round-ledger.json");
// Never passed to a child: with it, 10Router.exe runs as plain Node (no tray, silent exit).
const UNSET_IN_CHILDREN = ["ELECTRON_RUN_AS_NODE"];

/** Nearest ancestor that is a 10router source checkout, or null. */
function findRepoRoot(start = process.cwd(), { fsImpl = fs } = {}) {
  let dir = path.resolve(start);
  for (;;) {
    if (isRepoRoot(dir, { fsImpl })) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function isRepoRoot(dir, { fsImpl = fs } = {}) {
  try {
    const pkg = JSON.parse(fsImpl.readFileSync(path.join(dir, "package.json"), "utf8"));
    return pkg.name === "10router-app" && fsImpl.existsSync(path.join(dir, "scripts", "test-build-version.mjs"));
  } catch {
    return false;
  }
}

/**
 * A Windows path as WSL sees it. Only drive paths are rewritten (UNC paths are
 * passed through, which is what wsl.exe does with them too).
 */
function toWslPath(windowsPath) {
  const m = /^([A-Za-z]):[\\/](.*)$/.exec(String(windowsPath));
  if (!m) return String(windowsPath);
  return `/mnt/${m[1].toLowerCase()}/${m[2].replace(/\\/g, "/")}`;
}

function sha256File(file, { fsImpl = fs } = {}) {
  return crypto.createHash("sha256").update(fsImpl.readFileSync(file)).digest("hex");
}

/** process.env without the variables that break the children we spawn, plus the scratch ledger. */
function childEnv(base = process.env) {
  const env = { ...base };
  for (const name of UNSET_IN_CHILDREN) delete env[name];
  env.TEST_BUILD_ROUND_FILE = ROUND_LEDGER;
  return env;
}

/** Empty the scratch ledger, so the next stamp is judged on its own. */
function resetRoundLedger({ fsImpl = fs } = {}) {
  fsImpl.rmSync(ROUND_LEDGER, { force: true });
}

/**
 * npm without a shell: `node <npm-cli.js> …`. `spawn("npm")` fails on Windows
 * (npm is a .cmd, and running .cmd without a shell is refused), and going
 * through a shell would bring back the quoting this CLI exists to avoid.
 * Returns null when npm-cli.js cannot be located next to the running node.
 */
function npmInvocation(env = process.env) {
  const candidates = [];
  if (env.npm_execpath && /[\\/]npm-cli\.js$/.test(env.npm_execpath)) candidates.push(env.npm_execpath);
  const nodeDir = path.dirname(process.execPath);
  candidates.push(path.join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js"));
  candidates.push(path.resolve(nodeDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"));
  const cli = candidates.find((p) => fs.existsSync(p));
  return cli ? { cmd: process.execPath, pre: [cli] } : null;
}

/**
 * Run a child to completion and never throw for a non-zero exit. The child's
 * output is echoed to `echo` (stderr by default) while it runs, and captured
 * for `stdout`/`stderr` — so our own stdout stays a clean summary or JSON.
 */
function runCommand(cmd, args, { cwd, env, input, echo = process.stderr, spawn = childProcess.spawn } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, {
        cwd,
        env,
        shell: false,
        windowsHide: true,
        stdio: [input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
      });
    } catch (err) {
      resolve({ ok: false, status: null, error: err?.message || String(err), stdout: "", stderr: "" });
      return;
    }
    const out = [];
    const err = [];
    child.stdout.on("data", (chunk) => {
      out.push(chunk);
      if (echo) echo.write(chunk);
    });
    child.stderr.on("data", (chunk) => {
      err.push(chunk);
      if (echo) echo.write(chunk);
    });
    if (input !== undefined) child.stdin.end(input);
    child.on("error", (e) => resolve({ ok: false, status: null, error: e?.message || String(e), stdout: "", stderr: "" }));
    child.on("close", (code) =>
      resolve({
        ok: code === 0,
        status: code,
        error: code === 0 ? null : `exit ${code}`,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
      })
    );
  });
}

/** `git -C <repo> …` with a captured, trimmed stdout. Throws with stderr on failure. */
async function git(repo, args, deps = {}) {
  const res = await (deps.runCommand || runCommand)("git", ["-C", repo, ...args], {
    env: childEnv(),
    echo: deps.echo,
    spawn: deps.spawn,
  });
  if (!res.ok) throw new DevError(`git ${args.join(" ")} failed in ${repo}: ${(res.stderr || res.error || "").trim()}`, { reason: "git-failed" });
  return res.stdout.trim();
}

/**
 * `--ref` → the one commit it names, plus whether any remote branch has it.
 * A name that moves later (a branch) is fine: the commit is what gets built,
 * and the commit is what the manifest records.
 */
async function resolveRef(repo, ref, deps = {}) {
  let commit = "";
  try {
    // Both lookups are bookkeeping: their output must not pass for progress.
    commit = await git(repo, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { ...deps, echo: null });
  } catch {
    commit = "";
  }
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new DevError(t("dev.common.refUnknown", { ref, repo }), { reason: "ref-unknown" });
  let pushed = true;
  try {
    pushed = (await git(repo, ["branch", "-r", "--contains", commit], { ...deps, echo: null })) !== "";
  } catch {
    pushed = true;
  }
  return { commit, pushed };
}

/**
 * The main working tree of the repository `repo` belongs to — where `.git`
 * really lives. A linked worktree only carries a `.git` file with a pointer
 * written in the host OS's path syntax (`F:/…`), which the Linux git inside WSL
 * cannot follow; the main tree is a plain repository everywhere, and every
 * worktree's objects and ordinary refs live in its object store anyway.
 */
async function mainWorktree(repo, deps = {}) {
  let common = null;
  try {
    common = (await git(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"], { ...deps, echo: null })).trim();
  } catch {
    common = null;
  }
  return path.dirname(common ? path.resolve(common) : path.join(repo, ".git"));
}

/**
 * Is `wt` safe to reset, clean and remove — i.e. a linked (non-main) worktree
 * of `repo`? The developer's own checkout must never be on the receiving end of
 * `reset --hard` / `clean -fdx`, so this is refused unless git lists it.
 */
async function assertDisposableWorktree(repo, wt, deps = {}) {
  const list = await git(repo, ["worktree", "list", "--porcelain"], { ...deps, echo: null });
  const entries = list.split("\n\n").map((block) => block.split("\n")).filter((lines) => lines[0]?.startsWith("worktree "));
  const wanted = path.resolve(wt);
  const index = entries.findIndex((lines) => path.resolve(lines[0].slice("worktree ".length)) === wanted);
  if (index === -1) return { ok: false, reason: "not-a-worktree" };
  if (index === 0) return { ok: false, reason: "main-worktree" };
  return { ok: true };
}

/**
 * Make `wt` a clean checkout of `commit`, creating the worktree if needed and
 * reusing it otherwise. Reuse keeps node_modules (dependency installs are the
 * slow part) and nothing else — every run asserts HEAD and a clean tree, which
 * is the trap a stale worktree sets otherwise.
 */
async function ensureWorktree(repo, wt, commit, deps = {}) {
  const run = deps.runCommand || runCommand;
  const echo = deps.echo === undefined ? process.stderr : deps.echo;
  const spawn = deps.spawn;
  const env = childEnv();
  const exists = fs.existsSync(wt);
  if (exists) {
    const verdict = await assertDisposableWorktree(repo, wt, { ...deps, echo: null });
    if (!verdict.ok) throw new DevError(t(`dev.build.worktreeUnsafe.${verdict.reason}`, { wt }), { reason: "worktree-unsafe" });
  }
  const steps = [];
  const exec = async (args, cwd) => {
    const res = await run("git", args, { cwd, env, echo, spawn });
    if (!res.ok) throw new DevError(`git ${args.join(" ")} failed: ${(res.stderr || res.error || "").trim()}`, { reason: "git-failed" });
    steps.push(args.join(" "));
  };
  if (!exists) {
    // A directory removed by hand leaves its registration behind, and `worktree
    // add` refuses the path for as long as that entry exists.
    await exec(["worktree", "prune"], repo);
    await exec(["worktree", "add", "--detach", wt, commit], repo);
  } else {
    await exec(["checkout", "-q", "--detach", commit], wt);
    await exec(["reset", "-q", "--hard", commit], wt);
    // -x also removes ignored files (.next-cli-build, cli/app, .env …): a build
    // tree starts empty. node_modules is kept — the lockfile decides whether it
    // is still valid. Quiet: on a reused tree this lists thousands of files.
    await exec(["clean", "-q", "-fdx", "-e", "node_modules", "-e", "desktop/node_modules"], wt);
  }
  const head = (await run("git", ["rev-parse", "HEAD"], { cwd: wt, env, echo: null, spawn })).stdout.trim();
  if (head !== commit) throw new DevError(t("dev.build.headMismatch", { head: head.slice(0, 9), commit: commit.slice(0, 9) }), { reason: "head-mismatch" });
  const dirty = (await run("git", ["status", "--porcelain", "--untracked-files=no"], { cwd: wt, env, echo: null, spawn })).stdout.trim();
  if (dirty) throw new DevError(t("dev.build.treeDirty", { wt, dirty }), { reason: "tree-dirty" });
  return { created: !exists, steps };
}

/**
 * True when `dir`'s node_modules were installed from its current lockfile.
 * Anything unreadable — no marker (an install done by hand), no lockfile —
 * counts as out of date, never as a crash: the answer is only ever "npm ci or not".
 */
function depsUpToDate(dir, { fsImpl = fs } = {}) {
  if (!fsImpl.existsSync(path.join(dir, "node_modules"))) return false;
  try {
    const lock = fsImpl.readFileSync(path.join(dir, "package-lock.json"), "utf8");
    const seen = fsImpl.readFileSync(path.join(dir, LOCK_MARKER), "utf8");
    return seen.trim() === crypto.createHash("sha256").update(lock).digest("hex");
  } catch {
    return false;
  }
}

function recordLockfile(dir, { fsImpl = fs } = {}) {
  const lock = fsImpl.readFileSync(path.join(dir, "package-lock.json"), "utf8");
  fsImpl.writeFileSync(path.join(dir, LOCK_MARKER), crypto.createHash("sha256").update(lock).digest("hex") + "\n");
}

/** Where a build's artifacts go: the operator's test-package root if set, else inside the checkout. */
function defaultOutDir(repo, version, env = process.env) {
  const root = env.TENROUTER_TEST_PACKAGE_ROOT;
  return root ? path.join(root, `10router-${version}`) : path.join(repo, "build-out", `10router-${version}`);
}

/**
 * Arguments every dev command shares. `--base-url`/`--token` from the ops parser
 * are meaningless here, so they are errors rather than silently ignored (the one
 * failure mode that bit `api`/`verify` first time round). `--token` is judged by
 * tokenSource, not token: the environment may carry one for `status`/`verify`.
 * `--port` is consumed by parseCommon but is a deploy option (the NAS port), so
 * each command decides what to do with `common.port`.
 */
function parseDevArgs(argv) {
  const common = parseCommon(argv);
  const errors = [...common.errors];
  if (common.baseUrl || common.tokenSource === "flag") errors.push("build/deploy do not take --base-url / --token");
  const value = (args, i) => {
    const next = args[i + 1];
    if (next === undefined || next.startsWith("--")) {
      errors.push(`${args[i]} needs a value`);
      return null;
    }
    return next;
  };
  return { common, errors, value };
}

function usage(bin, command, message) {
  return usageError(bin, command, message);
}

module.exports = {
  LOCK_MARKER,
  ROUND_LEDGER,
  SCRATCH_DIR,
  TARGETS,
  TEST_VERSION,
  assertDisposableWorktree,
  childEnv,
  defaultOutDir,
  depsUpToDate,
  ensureWorktree,
  findRepoRoot,
  git,
  isRepoRoot,
  mainWorktree,
  normalizePosixPath,
  npmInvocation,
  parseDevArgs,
  recordLockfile,
  repairPosixPath,
  resetRoundLedger,
  resolveRef,
  runCommand,
  sha256File,
  toWslPath,
  usage,
  DevError,
  detectMsys,
  errorReason,
};
