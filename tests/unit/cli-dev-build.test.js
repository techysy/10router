/**
 * `10router build` — a build from an explicit ref, in an isolated tree.
 *
 * Hermetic like doctor.test.js / cli-ops.test.js: no child process is ever
 * spawned (every git/npm/wsl call goes through an injected runner), no network,
 * no real checkout is touched (the "checkout" is a temp directory that carries
 * just enough for findRepoRoot). What is locked down here:
 *   - --ref resolves to ONE commit and --version is explicit; nothing is derived;
 *   - the developer's checkout is never reset or cleaned: a directory that is
 *     not a linked worktree of the repo is refused before any mutating git call;
 *   - one version number means one payload — a second commit under the same
 *     number into the same directory is refused;
 *   - the stamp ledger cannot veto the second stamp of the same number (the
 *     scratch ledger), and ELECTRON_RUN_AS_NODE never reaches a child;
 *   - build-<target>.json is the record deploy trusts: valid on write, hashed
 *     from the real files, refused when it does not describe the tree;
 *   - every dev.* key exists in all three locales with identical placeholders,
 *     nothing is orphaned, and human output never shows a raw key.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, rmSync, existsSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";
import crypto from "node:crypto";

const require = createRequire(import.meta.url);
const LANGS = ["en", "zh-CN", "zh-TW"];
const abs = (rel) => fileURLToPath(new URL(`../../${rel}`, import.meta.url));
const CLI_DIR = abs("cli");
const CLI = abs("cli/cli.js");
const dict = (lang) => JSON.parse(readFileSync(abs(`cli/src/cli/i18n/locales/${lang}/core.json`), "utf8"));
const RAW_KEY = /\bdev\.[a-z]+\.[a-zA-Z.-]+/;
const PLACEHOLDER = /\{[a-zA-Z]+\}/;
const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");
const COMMIT = sha256("commit-a").slice(0, 40);
const OTHER = sha256("commit-b").slice(0, 40);
const SHORT = COMMIT.slice(0, 9);
const OTHER_SHORT = OTHER.slice(0, 9);
const VERSION = "1.9.0-test.3";
/** What toWslPath must produce for a temp path on this platform (worked out here, not via the module). */
const asWsl = (p) => (process.platform === "win32" ? `/mnt/${p[0].toLowerCase()}${p.slice(2).replace(/\\/g, "/")}` : p);

const originalLang = process.env.TENROUTER_LANG;
const originalEnvToken = process.env.TENROUTER_CLI_TOKEN;
const originalErnas = process.env.ELECTRON_RUN_AS_NODE;
const envBackup = { ...process.env };
afterAll(() => {
  for (const [name, value] of [
    ["TENROUTER_LANG", originalLang],
    ["TENROUTER_CLI_TOKEN", originalEnvToken],
    ["ELECTRON_RUN_AS_NODE", originalErnas],
    ["TENROUTER_TEST_PACKAGE_ROOT", envBackup.TENROUTER_TEST_PACKAGE_ROOT],
  ]) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

/** The dev modules capture `t` at require time, so reload them per language. */
function loadDev(lang = "en") {
  process.env.TENROUTER_LANG = lang;
  for (const key of Object.keys(require.cache)) {
    const k = key.replace(/\\/g, "/");
    if (k.includes("/cli/src/cli/dev/") || k.includes("/cli/src/cli/ops/") || k.includes("/cli/src/cli/i18n/")) delete require.cache[key];
  }
  const dir = path.join(CLI_DIR, "src", "cli", "dev");
  return {
    index: require(path.join(dir, "index.js")),
    build: require(path.join(dir, "build.js")),
    deploy: require(path.join(dir, "deploy.js")),
    shared: require(path.join(dir, "shared.js")),
    manifest: require(path.join(dir, "manifest.js")),
  };
}

beforeEach(() => {
  delete process.env.TENROUTER_CLI_TOKEN;
  delete process.env.ELECTRON_RUN_AS_NODE;
  delete process.env.TENROUTER_TEST_PACKAGE_ROOT;
});

function capture() {
  const out = { log: [], error: [], warn: [] };
  const spies = ["log", "error", "warn"].map((name) => vi.spyOn(console, name));
  for (const [name, spy] of [["log", spies[0]], ["error", spies[1]], ["warn", spies[2]]]) {
    spy.mockImplementation((line) => out[name].push(String(line)));
  }
  return { out, restore: () => spies.forEach((s) => s.mockRestore()) };
}

// ---------------------------------------------------------------------------
// fakes — a runner that records every spawn and answers from a table
// ---------------------------------------------------------------------------

const ok = (stdout = "") => ({ ok: true, status: 0, stdout, stderr: "" });
const fail = (stderr) => ({ ok: false, status: 1, stdout: "", stderr });

function fakeRunner(answer = () => undefined) {
  const calls = [];
  const runCommand = async (cmd, args, opts = {}) => {
    calls.push({ cmd, args, opts });
    const hit = answer(cmd, args, opts);
    if (hit === undefined) return fail(`no answer for: ${cmd} ${args.join(" ")}`);
    const res = typeof hit === "function" ? await hit() : hit;
    const merged = { ok: true, status: 0, stdout: "", stderr: "", ...res };
    // Like the real runner: a non-zero exit is reported as `exit <code>`.
    if (merged.error === undefined) merged.error = merged.ok ? null : merged.status === null ? "spawn failed" : `exit ${merged.status}`;
    return merged;
  };
  return { calls, runCommand, lines: () => calls.map((c) => [c.cmd, ...c.args].join(" ")) };
}

/** git answers keyed on the arguments after `-C <repo>`; `state` doubles as the record. */
function gitFake(state) {
  return (cmd, args) => {
    if (cmd !== "git") return undefined;
    const a = args[0] === "-C" ? args.slice(2) : args;
    state.seen = [...(state.seen || []), a.join(" ")];
    if (a[0] === "rev-parse" && a[1] === "--verify") {
      const c = state.commits?.[a[3]] ?? state.refCommit ?? null;
      return c ? ok(`${c}\n`) : fail("fatal: Needed a single revision");
    }
    if (a[0] === "rev-parse" && a[1] === "HEAD") return ok(`${state.head ?? state.refCommit ?? ""}\n`);
    if (a[0] === "rev-parse" && a.includes("--git-common-dir")) return ok(`${state.commonDir ?? path.join(args[1], ".git")}\n`);
    if (a[0] === "branch") return ok(state.pushed === false ? "" : "  origin/main\n");
    if (a[0] === "worktree" && a[1] === "list") return ok(state.porcelain ?? "");
    if (a[0] === "worktree") return ok();
    if (a[0] === "status") return ok(state.dirty ?? "");
    if (a[0] === "checkout" || a[0] === "reset" || a[0] === "clean") return ok();
    if (a[0] === "for-each-ref") return ok(state.staleRefs ?? "");
    if (a[0] === "update-ref" && a[1] === "-d") {
      state.deleted = [...(state.deleted || []), a[2]];
      return ok();
    }
    if (a[0] === "update-ref") {
      state.createdRef = a[1];
      return ok();
    }
    return undefined;
  };
}

const porcelain = (main, linked, commit) =>
  [
    `worktree ${main.replace(/\\/g, "/")}`,
    "HEAD 1111111111111111111111111111111111111111",
    "branch refs/heads/main",
    "",
    `worktree ${linked.replace(/\\/g, "/")}`,
    `HEAD ${commit}`,
    "detached",
    "",
  ].join("\n");

const write = (file, content) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
};

const tmpDirs = [];
/** A "checkout" that is enough for findRepoRoot, plus a worktree that looks built. */
function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "10r-dev-build-"));
  tmpDirs.push(root);
  const repo = path.join(root, "repo");
  const wt = path.join(root, "repo-build");
  const out = path.join(root, "out");
  write(path.join(repo, "package.json"), JSON.stringify({ name: "10router-app", version: "1.8.9" }));
  write(path.join(repo, "scripts", "test-build-version.mjs"), "// stamp\n");
  // CRLF on purpose: the checkout as autocrlf leaves it. WSL / remote bash cannot parse that.
  write(path.join(repo, "scripts", "fpk-local.sh"), "#!/usr/bin/env bash\r\nexit 0\r\n");
  write(path.join(repo, "scripts", "nas-remote-deploy.sh"), "#!/usr/bin/env bash\r\nexit 0\r\n");
  write(path.join(repo, "scripts", "fpk-deploy-gate.mjs"), "// gate\n");
  const lock = JSON.stringify({ lockfileVersion: 3, packages: {} });
  const cliLock = JSON.stringify({ lockfileVersion: 3, name: "@techysy/10router", packages: {} });
  write(path.join(wt, "package-lock.json"), lock);
  write(path.join(wt, "node_modules", ".10router-lock"), `${sha256(lock)}\n`);
  // cli/ is its own package: its build script needs esbuild from ITS node_modules.
  write(path.join(wt, "cli", "package-lock.json"), cliLock);
  write(path.join(wt, "cli", "node_modules", ".10router-lock"), `${sha256(cliLock)}\n`);
  write(path.join(wt, "cli", "app", ".next-cli-build", "BUILD_ID"), "BldDesktop1\n");
  return { root, repo, wt, out };
}

afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
  // Only what these tests put there (materialized scripts, the scratch ledger).
  const scratch = path.join(tmpdir(), "10router-build");
  for (const name of ["fpk-local.sh", "nas-remote-deploy.sh", "round-ledger.json"]) rmSync(path.join(scratch, name), { force: true });
});

// ---------------------------------------------------------------------------
// shared
// ---------------------------------------------------------------------------

describe("dev shared — checkout detection", () => {
  const { shared } = loadDev("en");

  it("finds the checkout from any depth and says null outside of one", () => {
    const fx = fixture();
    write(path.join(fx.repo, "cli", "src", "x.js"), "");
    expect(shared.findRepoRoot(path.join(fx.repo, "cli", "src"))).toBe(fx.repo);
    expect(shared.findRepoRoot(fx.root)).toBeNull();
  });

  it("needs both markers: a package.json named 10router-app AND the stamp script", () => {
    const fx = fixture();
    write(path.join(fx.root, "other", "package.json"), JSON.stringify({ name: "10router-app" }));
    expect(shared.isRepoRoot(path.join(fx.root, "other"))).toBe(false);
    write(path.join(fx.root, "other", "scripts", "test-build-version.mjs"), "");
    expect(shared.isRepoRoot(path.join(fx.root, "other"))).toBe(true);
    rmSync(path.join(fx.root, "other", "scripts"), { recursive: true, force: true });
    write(path.join(fx.root, "other", "scripts", "test-build-version.mjs"), "");
    write(path.join(fx.root, "other", "package.json"), JSON.stringify({ name: "something-else" }));
    expect(shared.isRepoRoot(path.join(fx.root, "other"))).toBe(false);
  });
});

describe("dev shared — paths and environment handed to children", () => {
  const { shared } = loadDev("en");

  it("toWslPath turns a drive path into /mnt/<drive>/… and leaves everything else", () => {
    expect(shared.toWslPath("F:\\Files\\GitHub Files\\10router")).toBe("/mnt/f/Files/GitHub Files/10router");
    expect(shared.toWslPath("C:/x/y")).toBe("/mnt/c/x/y");
    expect(shared.toWslPath("\\\\server\\share\\x")).toBe("\\\\server\\share\\x");
    expect(shared.toWslPath("/already/posix")).toBe("/already/posix");
  });

  it("childEnv strips ELECTRON_RUN_AS_NODE, points the stamp ledger at scratch, and leaves process.env alone", () => {
    process.env.ELECTRON_RUN_AS_NODE = "1";
    const env = shared.childEnv();
    expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined();
    expect(env.TEST_BUILD_ROUND_FILE).toBe(shared.ROUND_LEDGER);
    expect(shared.ROUND_LEDGER.startsWith(shared.SCRATCH_DIR)).toBe(true);
    expect(shared.ROUND_LEDGER.endsWith("round-ledger.json")).toBe(true);
    expect(process.env.ELECTRON_RUN_AS_NODE).toBe("1");
  });

  it("npm is invoked as node <npm-cli.js>, never through a shell", () => {
    const npm = shared.npmInvocation({});
    expect(npm).not.toBeNull();
    expect(npm.cmd).toBe(process.execPath);
    expect(npm.pre[0].replace(/\\/g, "/")).toMatch(/npm-cli\.js$/);
    expect(existsSync(npm.pre[0])).toBe(true);
    const viaEnv = shared.npmInvocation({ npm_execpath: npm.pre[0] });
    expect(viaEnv.pre[0]).toBe(npm.pre[0]);
  });

  it("defaultOutDir honours the operator's test-package root, else stays inside the checkout", () => {
    const repo = path.join(tmpdir(), "repo");
    expect(shared.defaultOutDir(repo, VERSION, { TENROUTER_TEST_PACKAGE_ROOT: path.join("F:", "测试包") })).toBe(path.join("F:", "测试包", `10router-${VERSION}`));
    expect(shared.defaultOutDir(repo, VERSION, {})).toBe(path.join(repo, "build-out", `10router-${VERSION}`));
  });
});

describe("dev shared — resolveRef", () => {
  const { shared } = loadDev("en");

  it("resolves a name to one 40-char commit and reports whether a remote branch has it", async () => {
    const runner = fakeRunner(gitFake({ refCommit: COMMIT, pushed: false }));
    expect(await shared.resolveRef("R", "feat/x", { runCommand: runner.runCommand })).toEqual({ commit: COMMIT, pushed: false });
    expect(runner.calls[0].args).toEqual(["-C", "R", "rev-parse", "--verify", "--quiet", "feat/x^{commit}"]);
    expect(runner.calls[1].args).toEqual(["-C", "R", "branch", "-r", "--contains", COMMIT]);
    // Both lookups are bookkeeping: their output must not be echoed as if it were progress.
    expect(runner.calls[0].opts.echo).toBeNull();
    expect(runner.calls[1].opts.echo).toBeNull();
  });

  it("pushed is true when some remote branch contains it, and stays true if that lookup fails", async () => {
    const yes = fakeRunner(gitFake({ refCommit: COMMIT }));
    expect((await shared.resolveRef("R", "abc", { runCommand: yes.runCommand })).pushed).toBe(true);
    const broken = fakeRunner((cmd, args) => (args.includes("--contains") ? fail("error: malformed") : ok(`${COMMIT}\n`)));
    expect((await shared.resolveRef("R", "abc", { runCommand: broken.runCommand })).pushed).toBe(true);
  });

  it("an unknown name is refused with a message that names it — never as a commit of empty string", async () => {
    const runner = fakeRunner(gitFake({ refCommit: null }));
    await expect(shared.resolveRef("R", "nope", { runCommand: runner.runCommand })).rejects.toThrow("--ref nope does not name a commit in R");
  });
});

describe("dev shared — mainWorktree", () => {
  const { shared } = loadDev("en");

  it("names the tree that owns .git: the main checkout for a linked worktree, the repo itself otherwise", async () => {
    const wt = path.join(tmpdir(), "repo-build");
    const main = path.join(tmpdir(), "repo");
    // What `git worktree add` leaves behind: a .git FILE whose pointer is written in the host OS's syntax.
    const linked = fakeRunner(gitFake({ commonDir: path.join(main, ".git") }));
    expect(await shared.mainWorktree(wt, { runCommand: linked.runCommand })).toBe(main);
    expect(linked.calls[0].args).toEqual(["-C", wt, "rev-parse", "--path-format=absolute", "--git-common-dir"]);
    expect(linked.calls[0].opts.echo).toBeNull();
    // A plain checkout: the common dir is its own .git.
    const plain = fakeRunner(gitFake({ commonDir: path.join(main, ".git") }));
    expect(await shared.mainWorktree(main, { runCommand: plain.runCommand })).toBe(main);
    // Old git without --path-format, or any failure: the repo itself is the best answer available.
    const broken = fakeRunner(() => fail("unknown option"));
    expect(await shared.mainWorktree(main, { runCommand: broken.runCommand })).toBe(main);
  });
});

describe("dev shared — the developer's checkout is never a build tree", () => {
  const { shared } = loadDev("en");

  it("refuses the main worktree, a directory git does not list, and accepts a linked one", async () => {
    const repo = path.join(tmpdir(), "repo");
    const linked = path.join(tmpdir(), "repo-build");
    const main = fakeRunner(gitFake({ porcelain: porcelain(repo, linked, COMMIT) }));
    expect(await shared.assertDisposableWorktree(repo, repo, { runCommand: main.runCommand })).toEqual({ ok: false, reason: "main-worktree" });
    expect(await shared.assertDisposableWorktree(repo, linked, { runCommand: main.runCommand })).toEqual({ ok: true });
    const stranger = path.join(tmpdir(), "elsewhere");
    expect(await shared.assertDisposableWorktree(repo, stranger, { runCommand: main.runCommand })).toEqual({ ok: false, reason: "not-a-worktree" });
    // git prints forward slashes; the comparison must not depend on the platform's separator.
    expect(await shared.assertDisposableWorktree(repo, linked.replace(/\\/g, "/"), { runCommand: main.runCommand })).toEqual({ ok: true });
  });

  it("a directory that exists but is not a linked worktree is refused BEFORE any reset or clean", async () => {
    const fx = fixture();
    const state = { refCommit: COMMIT, porcelain: porcelain(fx.repo, fx.repo, COMMIT) };
    const runner = fakeRunner(gitFake(state));
    await expect(shared.ensureWorktree(fx.repo, fx.wt, COMMIT, { runCommand: runner.runCommand, echo: null })).rejects.toThrow("refusing to reset or clean it");
    expect(state.seen).toEqual(["worktree list --porcelain"]);
  });

  it("an existing linked worktree is reattached: checkout, reset, clean (node_modules kept), then HEAD and cleanliness asserted", async () => {
    const fx = fixture();
    const state = { refCommit: COMMIT, porcelain: porcelain(fx.repo, fx.wt, COMMIT) };
    const runner = fakeRunner(gitFake(state));
    expect(await shared.ensureWorktree(fx.repo, fx.wt, COMMIT, { runCommand: runner.runCommand, echo: null })).toEqual({ created: false, steps: expect.any(Array) });
    expect(runner.calls.map((c) => c.args.join(" "))).toEqual([
      `-C ${fx.repo} worktree list --porcelain`,
      `checkout -q --detach ${COMMIT}`,
      `reset -q --hard ${COMMIT}`,
      "clean -q -fdx -e node_modules -e desktop/node_modules",
      "rev-parse HEAD",
      "status --porcelain --untracked-files=no",
    ]);
    for (const call of runner.calls.slice(1, 4)) expect(call.opts.cwd).toBe(fx.wt);
  });

  it("a missing directory is created detached, after pruning stale registrations", async () => {
    const fx = fixture();
    const fresh = path.join(fx.root, "new-build");
    const state = { refCommit: COMMIT, head: COMMIT };
    const runner = fakeRunner(gitFake(state));
    expect((await shared.ensureWorktree(fx.repo, fresh, COMMIT, { runCommand: runner.runCommand, echo: null })).created).toBe(true);
    expect(runner.calls.map((c) => c.args.join(" "))).toEqual(["worktree prune", `worktree add --detach ${fresh} ${COMMIT}`, "rev-parse HEAD", "status --porcelain --untracked-files=no"]);
  });

  it("a HEAD that is not the requested commit, or a tree that is still dirty, stops the build", async () => {
    const fx = fixture();
    const wrongHead = fakeRunner(gitFake({ refCommit: COMMIT, porcelain: porcelain(fx.repo, fx.wt, COMMIT), head: OTHER }));
    await expect(shared.ensureWorktree(fx.repo, fx.wt, COMMIT, { runCommand: wrongHead.runCommand, echo: null })).rejects.toThrow("refusing to build");
    const dirty = fakeRunner(gitFake({ refCommit: COMMIT, porcelain: porcelain(fx.repo, fx.wt, COMMIT), dirty: " M package.json\n" }));
    await expect(shared.ensureWorktree(fx.repo, fx.wt, COMMIT, { runCommand: dirty.runCommand, echo: null })).rejects.toThrow("M package.json");
  });
});

describe("dev shared — dependencies follow the lockfile", () => {
  const { shared } = loadDev("en");

  it("npm ci runs only when node_modules is missing, unmarked, or package-lock.json moved", () => {
    const dir = path.join(mkdtempSync(path.join(tmpdir(), "10r-dev-lock-")), "app");
    tmpDirs.push(path.dirname(dir));
    expect(shared.depsUpToDate(dir)).toBe(false);
    write(path.join(dir, "package-lock.json"), "v1");
    // node_modules without the marker: an install done by hand — out of date, not a crash.
    write(path.join(dir, "node_modules", "keep.txt"), "");
    expect(shared.depsUpToDate(dir)).toBe(false);
    shared.recordLockfile(dir);
    expect(shared.depsUpToDate(dir)).toBe(true);
    write(path.join(dir, "package-lock.json"), "v2");
    expect(shared.depsUpToDate(dir)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// build — argument parsing and plan
// ---------------------------------------------------------------------------

describe("build — argument parsing", () => {
  const { build, shared } = loadDev("en");
  const parse = (argv) => build.parseBuildArgs(argv);
  const BASE = ["--target", "nas", "--ref", "abc1234", "--version", VERSION];

  it("takes target, ref and version as required, nothing positional", () => {
    expect(parse([]).errors).toEqual(["--target must be one of: desktop, nas", "--ref is required (the commit, tag or branch to build)", "--version is required (e.g. 1.9.0-test.3)"]);
    const good = parse(BASE);
    expect(good.errors).toEqual([]);
    expect(good).toMatchObject({ target: "nas", ref: "abc1234", version: VERSION, package: "full", smoke: true, json: false });
    expect(parse([...BASE, "stray"]).errors).toEqual(["unknown argument: stray"]);
  });

  it("a version must be X.Y.Z-test.N, and --allow-release is refused with a reason (it is not a build option)", () => {
    expect(parse(["--target", "nas", "--ref", "a", "--version", "1.9.0"]).errors).toEqual(["--version must look like X.Y.Z-test.N"]);
    expect(parse(["--target", "nas", "--ref", "a", "--version", "v1.9.0-test.3"]).errors[0]).toContain("--version must look like");
    expect(parse(["--target", "nas", "--ref", "a", "--version", "1.9.0", "--allow-release"]).errors).toEqual([
      "--allow-release is not supported by build: a version must look like X.Y.Z-test.N (release numbers are stamped by a release, not by build)",
      "--version must look like X.Y.Z-test.N",
    ]);
    // Refused even with a valid test version — never silently ignored.
    expect(parse(["--target", "nas", "--ref", "a", "--version", "1.9.0-test.3", "--allow-release"]).errors).toHaveLength(1);
  });

  it("--clone takes a POSIX path, repairs one Git Bash rewrote, and refuses a non-path", () => {
    expect(parse([...BASE, "--clone", "/root/projects/x"]).clone).toBe("/root/projects/x");
    expect(parse([...BASE, "--clone", "/root/projects/x/"]).clone).toBe("/root/projects/x");
    expect(parse([...BASE, "--clone", "relative/path"]).errors).toEqual(['--clone: expected a POSIX path starting with "/": relative/path']);
    if (process.platform === "win32") {
      const saved = { EXEPATH: process.env.EXEPATH, MSYSTEM: process.env.MSYSTEM };
      process.env.EXEPATH = "C:\\Program Files\\Git\\bin";
      process.env.MSYSTEM = "MINGW64";
      try {
        const fixed = parse([...BASE, "--clone", "C:/Program Files/Git/root/projects/x"]);
        expect(fixed.errors).toEqual([]);
        expect(fixed.clone).toBe("/root/projects/x");
      } finally {
        if (saved.EXEPATH === undefined) delete process.env.EXEPATH;
        else process.env.EXEPATH = saved.EXEPATH;
        if (saved.MSYSTEM === undefined) delete process.env.MSYSTEM;
        else process.env.MSYSTEM = saved.MSYSTEM;
      }
    }
  });

  it("--package belongs to the desktop target", () => {
    expect(parse(["--target", "nas", "--ref", "a", "--version", VERSION, "--package", "dir"]).errors).toEqual(["--package applies to --target desktop only"]);
    expect(parse(["--target", "desktop", "--ref", "a", "--version", VERSION, "--package", "zip"]).errors).toEqual(["--package must be one of: full, dir, none"]);
    expect(parse(["--target", "desktop", "--ref", "a", "--version", VERSION, "--package", "none"]).package).toBe("none");
  });

  it("refuses the ops credentials instead of ignoring them — but a token in the environment is not a refusal", () => {
    delete process.env.TENROUTER_CLI_TOKEN;
    expect(parse([...BASE, "--token", "sk-1"]).errors).toEqual(["build/deploy do not take --base-url / --token"]);
    expect(parse([...BASE, "--base-url", "http://x:1"]).errors).toEqual(["build/deploy do not take --base-url / --token"]);
    expect(parse([...BASE, "--port", "20127"]).errors).toEqual(["build does not take --port (it is a deploy option: the NAS port)"]);
    process.env.TENROUTER_CLI_TOKEN = "from-env";
    expect(parse(BASE).errors).toEqual([]);
  });

  it("a flag without a value is reported, not fed the next flag", () => {
    expect(parse(["--target", "nas", "--ref", "--version", VERSION]).errors).toContain("--ref needs a value");
    expect(parse(["--target", "nas", "--ref", "a", "--version"]).errors).toContain("--version needs a value");
    expect(shared.parseDevArgs(["--json", "--help"]).common).toMatchObject({ json: true, help: true });
  });
});

describe("build — plan", () => {
  const { build } = loadDev("en");

  it("desktop: worktree → deps → stamp → build → (package) → export; nas: ref → wsl → gate → export", () => {
    expect(build.planBuild({ target: "desktop", package: "full" })).toEqual(["worktree", "deps", "stamp", "build", "package", "export"]);
    expect(build.planBuild({ target: "desktop", package: "none" })).toEqual(["worktree", "deps", "stamp", "build", "export"]);
    expect(build.planBuild({ target: "nas" })).toEqual(["ref", "wsl", "gate", "export"]);
  });
});

// ---------------------------------------------------------------------------
// manifest
// ---------------------------------------------------------------------------

describe("manifest — the record deploy trusts", () => {
  const { manifest } = loadDev("en");
  const base = {
    schemaVersion: 1,
    target: "desktop",
    version: VERSION,
    ref: "abc1234",
    commit: COMMIT,
    pushed: true,
    dirty: false,
    builtAt: "2026-12-28T00:00:00.000Z",
    buildId: "Bld1",
    worktree: "W",
    winUnpacked: null,
    packaging: "full",
    artifacts: [],
    toolchain: {},
  };

  it("one file per target, so desktop and nas builds of one version can share a directory", () => {
    expect(manifest.manifestName("desktop")).toBe("build-desktop.json");
    expect(manifest.manifestName("nas")).toBe("build-nas.json");
    const dir = path.join(mkdtempSync(path.join(tmpdir(), "10r-dev-man-")), "out");
    tmpDirs.push(path.dirname(dir));
    manifest.writeBuildManifest(dir, { ...base, artifacts: [] });
    expect(readdirSync(dir)).toEqual(["build-desktop.json"]);
    expect(manifest.readBuildManifest(dir, "desktop").ok).toBe(true);
    expect(manifest.readBuildManifest(dir, "nas")).toMatchObject({ ok: false, reason: "missing" });
  });

  it("validation: schema, target, version, commit, artifact entries", () => {
    expect(manifest.validateManifest(base)).toBeNull();
    expect(manifest.validateManifest({ ...base, schemaVersion: 2 })).toMatch(/^unsupported schemaVersion/);
    expect(manifest.validateManifest({ ...base, target: "phone" })).toBe("unknown target phone");
    expect(manifest.validateManifest({ ...base, version: "" })).toBe("missing version");
    expect(manifest.validateManifest({ ...base, commit: "abc" })).toBe("missing commit");
    expect(manifest.validateManifest({ ...base, artifacts: [{ name: "x", bytes: 1, sha256: "zz" }] })).toMatch(/^bad artifact entry/);
    expect(manifest.validateManifest({ ...base, artifacts: [] }, "nas")).toBe("a desktop build, not nas");
    // A desktop build without files deploys a live tree and must say where that tree is.
    expect(manifest.validateManifest({ ...base, worktree: undefined })).toBe("no artifacts");
    expect(manifest.validateManifest({ ...base, target: "nas" })).toBe("no artifacts");
  });

  it("refuses to write an invalid record, and reports a broken one as data instead of throwing", () => {
    const dir = path.join(mkdtempSync(path.join(tmpdir(), "10r-dev-man-")), "out");
    tmpDirs.push(path.dirname(dir));
    expect(() => manifest.writeBuildManifest(dir, { ...base, commit: "" })).toThrow("refusing to write");
    write(path.join(dir, "build-nas.json"), "{not json");
    expect(manifest.readBuildManifest(dir, "nas")).toMatchObject({ ok: false, reason: "missing" });
    write(path.join(dir, "build-nas.json"), JSON.stringify({ ...base, target: "nas", commit: "nope" }));
    expect(manifest.readBuildManifest(dir, "nas")).toMatchObject({ ok: false, reason: "invalid", problem: "missing commit" });
  });

  it("artifact facts are hashed from the real files; verifyArtifacts reports changed and missing", () => {
    const dir = path.join(mkdtempSync(path.join(tmpdir(), "10r-dev-man-")), "out");
    tmpDirs.push(path.dirname(dir));
    write(path.join(dir, "a.tar.gz"), "payload-a");
    const [fact] = manifest.artifactFacts(dir, ["a.tar.gz"]);
    expect(fact).toEqual({ name: "a.tar.gz", bytes: 9, sha256: sha256("payload-a") });
    const m = { ...base, artifacts: [fact] };
    expect(manifest.verifyArtifacts(dir, m)).toEqual([{ name: "a.tar.gz", ok: true, reason: null, expected: fact.sha256, actual: fact.sha256 }]);
    write(path.join(dir, "a.tar.gz"), "payload-b");
    expect(manifest.verifyArtifacts(dir, m)[0]).toMatchObject({ ok: false, reason: "changed", actual: sha256("payload-b") });
    rmSync(path.join(dir, "a.tar.gz"));
    expect(manifest.verifyArtifacts(dir, m)[0]).toMatchObject({ ok: false, reason: "missing", actual: null });
  });
});

describe("manifest — judgeServed: does what answers match what was built", () => {
  const { manifest } = loadDev("en");
  const m = { version: VERSION, commit: COMMIT, buildId: "Bld1" };
  const served = { currentVersion: VERSION, build: { commit: COMMIT, buildId: "Bld1" } };
  const ids = (checks) => checks.map((c) => c.id);

  it("version · commit · buildId, and marker only when one was asked for", () => {
    const checks = manifest.judgeServed(m, served);
    expect(ids(checks)).toEqual(["version", "commit", "buildId"]);
    expect(checks.every((c) => c.ok)).toBe(true);
    expect(ids(manifest.judgeServed(m, served, { supported: true, found: true }))).toEqual(["version", "commit", "buildId", "marker"]);
  });

  it.each([
    ["nothing answers", null, undefined],
    ["another version", { ...served, currentVersion: "1.9.0-test.2" }, undefined],
    ["another commit", { ...served, build: { ...served.build, commit: OTHER } }, undefined],
    ["a server without build identity", { currentVersion: VERSION }, undefined],
  ])("%s is red, with the expected and the actual side by side", (_label, what, marker) => {
    const checks = manifest.judgeServed(m, what, marker);
    expect(checks.some((c) => !c.ok)).toBe(true);
    for (const c of checks.filter((x) => !x.ok)) {
      expect(c.expected).toBeTruthy();
      expect(c.actual).not.toBe(c.expected);
    }
  });

  it("the marker check distinguishes not-found, unsupported and no-answer", () => {
    const markerOf = (marker) => manifest.judgeServed(m, served, marker).find((c) => c.id === "marker");
    expect(markerOf({ supported: true, found: false })).toMatchObject({ ok: false, reason: "not-found", actual: "not-found" });
    expect(markerOf({ supported: false, reason: "no-build-dir" })).toMatchObject({ ok: false, reason: "unsupported", actual: "unsupported (no-build-dir)" });
    expect(markerOf(null)).toMatchObject({ ok: false, reason: "no-answer" });
  });

  it("a manifest without BUILD_ID asks no buildId question (older servers still pass on commit)", () => {
    expect(ids(manifest.judgeServed({ version: VERSION, commit: COMMIT }, served))).toEqual(["version", "commit"]);
  });
});

// ---------------------------------------------------------------------------
// build — run, desktop (Windows: the toolchain is Windows-only, and so is the test)
// ---------------------------------------------------------------------------

describe.runIf(process.platform === "win32")("build — run, desktop", () => {
  async function runBuild(fx, state, extra = [], depsExtra = {}, lang = "en") {
    const git = gitFake(state);
    const runner = fakeRunner((cmd, args) => (cmd === "git" ? git(cmd, args) : cmd === process.execPath ? ok() : undefined));
    const { build } = loadDev(lang);
    const cap = capture();
    const code = await build.run(["--target", "desktop", "--ref", "abc1234", "--version", VERSION, "--package", "none", "--repo", fx.repo, "--worktree", fx.wt, "--out", fx.out, ...extra], {
      runCommand: runner.runCommand,
      ...depsExtra,
    });
    cap.restore();
    return { code, ...cap.out, calls: runner.calls };
  }

  it("stamps, builds and records — in the worktree, never in the checkout, with a clean child environment", async () => {
    const fx = fixture();
    process.env.ELECTRON_RUN_AS_NODE = "1";
    write(path.join(tmpdir(), "10router-build", "round-ledger.json"), '{"1.9.0":3}');
    const r = await runBuild(fx, { refCommit: COMMIT, porcelain: porcelain(fx.repo, fx.wt, COMMIT) });
    expect(r.code).toBe(0);
    const commands = r.calls.map((c) => [c.cmd, ...c.args].join(" "));
    expect(commands).toEqual([
      `git -C ${fx.repo} rev-parse --verify --quiet abc1234^{commit}`,
      `git -C ${fx.repo} branch -r --contains ${COMMIT}`,
      `git -C ${fx.repo} worktree list --porcelain`,
      `git checkout -q --detach ${COMMIT}`,
      `git reset -q --hard ${COMMIT}`,
      "git clean -q -fdx -e node_modules -e desktop/node_modules",
      "git rev-parse HEAD",
      "git status --porcelain --untracked-files=no",
      `${process.execPath} -e require.resolve("esbuild")`,
      `${process.execPath} ${path.join(fx.wt, "scripts", "test-build-version.mjs")} ${VERSION}`,
      `${process.execPath} ${path.join(fx.wt, "cli", "scripts", "build-cli.js")}`,
    ]);
    // The tool probe runs where the build will resolve it from.
    expect(r.calls[8].opts.cwd).toBe(path.join(fx.wt, "cli"));
    expect(r.calls[8].opts.echo).toBeNull();
    for (const call of r.calls) {
      expect(call.opts.env.ELECTRON_RUN_AS_NODE, "ELECTRON_RUN_AS_NODE reached a child").toBeUndefined();
      expect(call.opts.env.TEST_BUILD_ROUND_FILE).toBe(path.join(tmpdir(), "10router-build", "round-ledger.json"));
    }
    // The scratch ledger was emptied before the stamp, so the number is judged on its own.
    expect(existsSync(path.join(tmpdir(), "10router-build", "round-ledger.json"))).toBe(false);
    const [stamp, buildCli] = r.calls.slice(-2);
    expect(stamp.opts.cwd).toBe(fx.wt);
    expect(buildCli.opts.cwd).toBe(fx.wt);

    const record = JSON.parse(readFileSync(path.join(fx.out, "build-desktop.json"), "utf8"));
    expect(record).toMatchObject({ schemaVersion: 1, target: "desktop", version: VERSION, ref: "abc1234", commit: COMMIT, pushed: true, dirty: false, buildId: "BldDesktop1", worktree: fx.wt, winUnpacked: null, packaging: "none", artifacts: [] });
    expect(record.builtAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(r.log.join("\n")).toContain(`✅ ${VERSION} from ${SHORT} is ready in ${fx.out}`);
  });

  it("human output renders in every locale without raw keys or placeholders", async () => {
    const fx = fixture();
    for (const lang of LANGS) {
      const r = await runBuild(fx, { refCommit: COMMIT, pushed: false, porcelain: porcelain(fx.repo, fx.wt, COMMIT) }, [], {}, lang);
      expect(r.code, lang).toBe(0);
      const text = r.log.join("\n");
      expect(text, lang).not.toMatch(RAW_KEY);
      expect(text, lang).not.toMatch(PLACEHOLDER);
      // The same facts in every language: the short commit is there.
      expect(text, lang).toContain(SHORT);
    }
  });

  it("the deps step is skipped while the lockfile is unchanged and runs node npm-cli.js ci when it moved", async () => {
    const fx = fixture();
    const skipped = await runBuild(fx, { refCommit: COMMIT, porcelain: porcelain(fx.repo, fx.wt, COMMIT) });
    expect(skipped.log.join("\n")).toContain("deps: . up to date");
    write(path.join(fx.wt, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: { moved: true } }));
    const moved = await runBuild(fx, { refCommit: COMMIT, porcelain: porcelain(fx.repo, fx.wt, COMMIT) }, ["--out", path.join(fx.root, "out2")]);
    const npm = moved.calls.find((c) => c.args.some((a) => a.endsWith("npm-cli.js")));
    expect(npm).toBeDefined();
    expect(npm.cmd).toBe(process.execPath);
    expect(npm.args.slice(1)).toEqual(["ci", "--prefer-offline", "--no-audit", "--no-fund"]);
    expect(npm.opts.cwd).toBe(fx.wt);
    expect(moved.log.join("\n")).toContain("npm ci in .");
  });

  it("cli/ is its own package: its deps are installed with --ignore-scripts, and a tool the build needs is probed before the compile", async () => {
    const fx = fixture();
    rmSync(path.join(fx.wt, "cli", "node_modules", ".10router-lock"));
    const r = await runBuild(fx, { refCommit: COMMIT, porcelain: porcelain(fx.repo, fx.wt, COMMIT) });
    expect(r.code).toBe(0);
    const npm = r.calls.filter((c) => c.args.some((a) => a.endsWith("npm-cli.js")));
    expect(npm).toHaveLength(1);
    expect(npm[0].opts.cwd).toBe(path.join(fx.wt, "cli"));
    expect(npm[0].args.slice(1)).toEqual(["ci", "--prefer-offline", "--no-audit", "--no-fund", "--ignore-scripts"]);
    expect(r.log.join("\n")).toContain("npm ci in cli");
    // …and the marker was recorded, so the next run skips it.
    expect((await runBuild(fx, { refCommit: COMMIT, porcelain: porcelain(fx.repo, fx.wt, COMMIT) })).calls.some((c) => c.args.some((a) => a.endsWith("npm-cli.js")))).toBe(false);
  });

  it("a tool the build needs only at its end is probed before the stamp and the multi-minute compile", async () => {
    const fx = fixture();
    const git = gitFake({ refCommit: COMMIT, porcelain: porcelain(fx.repo, fx.wt, COMMIT) });
    const runner = fakeRunner((cmd, args) => (cmd === "git" ? git(cmd, args) : cmd === process.execPath && args[1].includes("require.resolve") ? { ok: false, status: 1, stdout: "", stderr: "Error: Cannot find module 'esbuild'" } : cmd === process.execPath ? ok() : undefined));
    const { build } = loadDev("en");
    const cap = capture();
    const code = await build.run(["--target", "desktop", "--ref", "abc1234", "--version", VERSION, "--package", "none", "--repo", fx.repo, "--worktree", fx.wt, "--out", fx.out], { runCommand: runner.runCommand });
    cap.restore();
    expect(code).toBe(1);
    expect(cap.out.error.join("\n")).toContain("esbuild cannot be resolved from cli");
    expect(runner.calls.some((c) => c.args.some((a) => a.endsWith("test-build-version.mjs"))), "nothing may be stamped").toBe(false);
    expect(runner.calls.some((c) => a_(c.args)), "nothing may be built").toBe(false);
    function a_(args) {
      return args.some((a) => a.endsWith("build-cli.js"));
    }
  });

  it("--json prints the record itself and nothing else on stdout", async () => {
    const fx = fixture();
    const r = await runBuild(fx, { refCommit: COMMIT, porcelain: porcelain(fx.repo, fx.wt, COMMIT) }, ["--json"]);
    expect(r.code).toBe(0);
    expect(r.log).toHaveLength(1);
    expect(JSON.parse(r.log[0])).toMatchObject({ target: "desktop", commit: COMMIT, buildId: "BldDesktop1" });
  });

  it("--json failure carries a stable reason code beside the human error text", async () => {
    const fx = fixture();
    const state = { refCommit: COMMIT, porcelain: porcelain(fx.repo, fx.wt, COMMIT) };
    expect((await runBuild(fx, state)).code).toBe(0);
    state.refCommit = OTHER;
    const again = await runBuild(fx, state, ["--json"]);
    expect(again.code).toBe(1);
    const env = JSON.parse(again.log[0]);
    expect(env).toMatchObject({ schemaVersion: 1, ok: false, target: "desktop", reason: "version-reused" });
    expect(env.error).toContain(`${VERSION} was already built from ${SHORT}`);
    const unknown = await runBuild(fixture(), { refCommit: null }, ["--json"]);
    expect(JSON.parse(unknown.log[0])).toMatchObject({ ok: false, reason: "ref-unknown" });
    // A step failure names the step too.
    const fx2 = fixture();
    const mainTree = await runBuild(fx2, { refCommit: COMMIT, porcelain: porcelain(fx2.wt, fx2.repo, COMMIT) }, ["--json"]);
    expect(mainTree.code).toBe(1);
    expect(JSON.parse(mainTree.log[0])).toMatchObject({ ok: false, reason: "worktree-unsafe" });
    // A real step that fails: the build script exits non-zero.
    const fx3 = fixture();
    const { build } = loadDev("en");
    const runner = fakeRunner((cmd, args) => {
      if (cmd === "git") return gitFake({ refCommit: COMMIT, porcelain: porcelain(fx3.repo, fx3.wt, COMMIT) })(cmd, args);
      if (cmd === process.execPath && args.some((a) => a.endsWith("build-cli.js"))) return { ok: false, status: 1, stdout: "", stderr: "boom from webpack" };
      return ok();
    });
    const cap = capture();
    const code = await build.run(["--target", "desktop", "--ref", "abc1234", "--version", VERSION, "--package", "none", "--repo", fx3.repo, "--worktree", fx3.wt, "--out", fx3.out, "--json"], { runCommand: runner.runCommand });
    cap.restore();
    expect(code).toBe(1);
    const stepEnv = JSON.parse(cap.out.log[0]);
    expect(stepEnv).toMatchObject({ ok: false, reason: "step-build-failed", step: "build" });
    expect(stepEnv.error).toContain("boom from webpack");
  });

  it("a ref that is on no remote branch is built, and the operator is told", async () => {
    const fx = fixture();
    const r = await runBuild(fx, { refCommit: COMMIT, pushed: false, porcelain: porcelain(fx.repo, fx.wt, COMMIT) });
    expect(r.code).toBe(0);
    expect(r.log.join("\n")).toContain(`note: abc1234 (${SHORT}) is on no remote branch`);
  });

  it("one version number, one payload: the same number from another commit into the same directory is refused", async () => {
    const fx = fixture();
    const state = { refCommit: COMMIT, porcelain: porcelain(fx.repo, fx.wt, COMMIT) };
    expect((await runBuild(fx, state)).code).toBe(0);
    state.refCommit = OTHER;
    const again = await runBuild(fx, state);
    expect(again.code).toBe(1);
    // The message names the commit that version already denotes, so the operator can tell the two apart.
    expect(again.error.join("\n")).toContain(`${VERSION} was already built from ${SHORT} into ${fx.out}`);
    expect(again.calls.map((c) => [c.cmd, ...c.args].join(" "))).toEqual([
      `git -C ${fx.repo} rev-parse --verify --quiet abc1234^{commit}`,
      `git -C ${fx.repo} branch -r --contains ${OTHER}`,
    ]);
    // The same commit again is fine (a rebuild), and another directory is fine too.
    state.refCommit = COMMIT;
    expect((await runBuild(fx, state)).code).toBe(0);
    state.refCommit = OTHER;
    expect((await runBuild(fx, state, ["--out", path.join(fx.root, "out2")])).code).toBe(0);
  });

  it("an unknown ref or a refused worktree exits 1 before anything is stamped", async () => {
    const fx = fixture();
    const unknown = await runBuild(fx, { refCommit: null });
    expect(unknown.code).toBe(1);
    expect(unknown.error.join("\n")).toContain("--ref abc1234 does not name a commit");
    const mainTree = await runBuild(fx, { refCommit: COMMIT, porcelain: porcelain(fx.wt, fx.repo, COMMIT) });
    expect(mainTree.code).toBe(1);
    expect(mainTree.error.join("\n")).toContain("refusing to reset or clean it");
    expect(mainTree.calls.some((c) => c.args.some((a) => a.endsWith("test-build-version.mjs")))).toBe(false);
  });
});

describe.runIf(process.platform !== "win32")("build — desktop elsewhere", () => {
  it("says it is Windows-only and exits 1, without spawning", async () => {
    const fx = fixture();
    const runner = fakeRunner(gitFake({ refCommit: COMMIT, porcelain: porcelain(fx.repo, fx.wt, COMMIT) }));
    const { build } = loadDev("en");
    const cap = capture();
    const code = await build.run(["--target", "desktop", "--ref", "abc1234", "--version", VERSION, "--repo", fx.repo, "--worktree", fx.wt, "--out", fx.out], { runCommand: runner.runCommand });
    cap.restore();
    expect(code).toBe(1);
    expect(cap.out.error.join("\n")).toContain("this runs on Windows only");
    expect(runner.calls.some((c) => c.cmd !== "git")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// build — run, nas
// ---------------------------------------------------------------------------

describe("build — run, nas", () => {
  const GATE = { schemaVersion: 1, ok: true, facts: { sizeMb: 37, entries: 3200, nodeModulesFiles: 400, buildId: "NasBld1", markers: [] }, fails: [] };

  function nasFiles(dir, { tar = "tar-bytes", fpk = "fpk-bytes" } = {}) {
    mkdirSync(dir, { recursive: true });
    write(path.join(dir, `10router-${VERSION}-url-x86_64.fpk`), fpk);
    write(path.join(dir, `10router-${VERSION}-iframe-x86_64.fpk`), fpk);
    write(path.join(dir, `${VERSION}-unrelated.txt`), "x");
    write(path.join(dir, `10router-1.9.0-test.2-server.tar.gz`), "older round, must not be picked up");
    if (tar !== null) write(path.join(dir, `10router-${VERSION}-server.tar.gz`), tar);
    if (fpk !== null) write(path.join(dir, `SHA256SUMS-fpk-${VERSION}.txt`), `${sha256(fpk)}  10router-${VERSION}-url-x86_64.fpk\n`);
  }

  async function runNas(fx, state, extra = [], answers) {
    const runner = fakeRunner((cmd, args, opts) => {
      const gate = answers?.(cmd, args, opts);
      if (gate !== undefined) return gate;
      if (cmd === "wsl.exe" || (cmd === "bash" && process.platform !== "win32")) return ok();
      if (cmd === process.execPath && String(args[0]).endsWith("fpk-deploy-gate.mjs")) return ok(JSON.stringify(GATE));
      return gitFake(state)(cmd, args);
    });
    const { build } = loadDev("en");
    const cap = capture();
    const code = await build.run(["--target", "nas", "--ref", "abc1234", "--version", VERSION, "--repo", fx.repo, "--out", fx.out, ...extra], { runCommand: runner.runCommand });
    cap.restore();
    return { code, ...cap.out, calls: runner.calls };
  }

  it("publishes a throwaway ref for the WSL build, runs fpk-local.sh --ref as LF, gates the tar, records, and removes the ref", async () => {
    const fx = fixture();
    nasFiles(fx.out);
    const state = { refCommit: COMMIT, pushed: false, staleRefs: "refs/10router-build/stale1\n" };
    const r = await runNas(fx, state);
    expect(r.code).toBe(0);
    const refName = state.createdRef;
    expect(refName).toMatch(/^refs\/10router-build\/[a-z0-9]+$/);
    expect(state.deleted).toEqual(["refs/10router-build/stale1", refName]);
    const wsl = r.calls.find((c) => c.cmd === "wsl.exe" || c.cmd === "bash");
    expect(wsl).toBeDefined();
    const [scriptArg, ...rest] = wsl.args.slice(process.platform === "win32" ? 4 : 0);
    expect([scriptArg, ...rest]).toEqual([asWsl(path.join(tmpdir(), "10router-build", "fpk-local.sh")), "--ref", refName, "--source", asWsl(fx.repo), "--version", VERSION, "--out", asWsl(fx.out)]);
    // The script WSL runs is the LF copy under %TEMP%, not the CRLF file in the checkout.
    const script = readFileSync(path.join(tmpdir(), "10router-build", "fpk-local.sh"), "utf8");
    expect(script).toBe("#!/usr/bin/env bash\nexit 0\n");
    if (process.platform === "win32") expect(wsl.args.slice(0, 4)).toEqual(["-u", "root", "--exec", "bash"]);
    const gate = r.calls.find((c) => c.cmd === process.execPath);
    expect(gate.args[0].replace(/\\/g, "/")).toMatch(/fpk-deploy-gate\.mjs$/);
    expect(gate.args.slice(1)).toEqual([path.join(fx.out, `10router-${VERSION}-server.tar.gz`), "--json"]);
    expect(gate.opts.echo).toBeNull();

    const record = JSON.parse(readFileSync(path.join(fx.out, "build-nas.json"), "utf8"));
    expect(record).toMatchObject({ target: "nas", version: VERSION, commit: COMMIT, pushed: false, buildId: "NasBld1", platform: "x86_64", gate: { sizeMb: 37, entries: 3200, nodeModulesFiles: 400 } });
    expect(record.artifacts.map((a) => a.name)).toEqual([
      `10router-${VERSION}-iframe-x86_64.fpk`,
      `10router-${VERSION}-server.tar.gz`,
      `10router-${VERSION}-url-x86_64.fpk`,
      `SHA256SUMS-fpk-${VERSION}.txt`,
    ]);
    expect(record.artifacts.find((a) => a.name.endsWith("server.tar.gz"))).toMatchObject({ bytes: 9, sha256: sha256("tar-bytes") });
    expect(r.log.join("\n")).toContain(`ref: publishing ${refName}`);
  });

  it("passes --clone / --no-smoke / --wsl-distro through", async () => {
    const fx = fixture();
    nasFiles(fx.out);
    const r = await runNas(fx, { refCommit: COMMIT }, ["--clone", "/root/projects/x", "--no-smoke", "--wsl-distro", "Ubuntu-22.04"]);
    expect(r.code).toBe(0);
    const wsl = r.calls.find((c) => c.cmd === "wsl.exe" || c.cmd === "bash");
    if (process.platform === "win32") expect(wsl.args.slice(0, 6)).toEqual(["-d", "Ubuntu-22.04", "-u", "root", "--exec", "bash"]);
    expect(wsl.args.slice(-3)).toEqual(["--clone", "/root/projects/x", "--no-smoke"]);
    // The gate is always asked for JSON, and never told to accept a release number.
    expect(r.calls.find((c) => c.cmd === process.execPath).args).not.toContain("--allow-release");
  });

  it("a failed WSL build, a failed gate or missing artifacts exit 1 — and the throwaway ref is gone either way", async () => {
    const wslFail = { refCommit: COMMIT };
    const a = await runNas(fixture(), wslFail, [], (cmd) => (cmd === "wsl.exe" || cmd === "bash" ? { ok: false, status: 2, stderr: "npm ERR! code ELIFECYCLE" } : undefined));
    expect(a.code).toBe(1);
    expect(a.error.join("\n")).toContain("WSL build (fpk-local.sh) failed (exit 2)");
    expect(wslFail.deleted).toEqual([wslFail.createdRef]);

    const gateFail = { refCommit: COMMIT };
    const fx = fixture();
    nasFiles(fx.out);
    const b = await runNas(fx, gateFail, [], (cmd) => (cmd === process.execPath ? { ok: false, status: 1, stdout: JSON.stringify({ ...GATE, ok: false, fails: ["size 2 MB < 30 MB"] }) } : undefined));
    expect(b.code).toBe(1);
    expect(b.error.join("\n")).toContain("size 2 MB < 30 MB");
    expect(gateFail.deleted).toEqual([gateFail.createdRef]);

    const empty = { refCommit: COMMIT };
    const c = await runNas(fixture(), empty);
    expect(c.code).toBe(1);
    expect(c.error.join("\n")).toContain("did not leave the expected artifacts");
    expect(empty.deleted).toEqual([empty.createdRef]);
  });

  it("no checkout, or a usage error, exits 2 before any spawn", async () => {
    const fx = fixture();
    const { build, shared } = loadDev("en");
    const runner = fakeRunner(() => undefined);
    const cap = capture();
    const noFs = { existsSync: () => false, readFileSync: () => { throw new Error("ENOENT"); } };
    expect(shared.findRepoRoot(undefined, { fsImpl: noFs })).toBeNull();
    const code = await build.run(["--target", "nas", "--ref", "a", "--version", VERSION], { runCommand: runner.runCommand, fsImpl: noFs });
    expect(code).toBe(2);
    expect(cap.out.error[0]).toContain("not inside a 10router source checkout");
    cap.restore();
    const cap2 = capture();
    expect(await build.run(["--target", "nas"], { runCommand: runner.runCommand, repoRoot: fx.repo })).toBe(2);
    cap2.restore();
    expect(runner.calls).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// messages — every locale, no orphans, no raw keys in human output
// ---------------------------------------------------------------------------

describe("build/deploy — messages exist in every locale", () => {
  const dicts = Object.fromEntries(LANGS.map((l) => [l, dict(l)]));
  const devKeys = (lang) => Object.keys(dicts[lang]).filter((k) => k.startsWith("dev."));
  const { build, deploy } = loadDev("en");
  const sources = ["shared", "manifest", "build", "deploy", "index"].map((n) => readFileSync(abs(`cli/src/cli/dev/${n}.js`), "utf8")).join("\n");

  it("every dev.* key is identical across the three locales, with identical placeholders", () => {
    expect(devKeys("en").length).toBeGreaterThan(70);
    for (const lang of LANGS.slice(1)) expect(devKeys(lang).sort()).toEqual(devKeys("en").sort());
    const placeholders = (s) => (s.match(/\{[a-zA-Z]+\}/g) || []).sort();
    for (const key of devKeys("en")) {
      for (const lang of LANGS.slice(1)) expect(placeholders(dicts[lang][key]), `${lang}: ${key}`).toEqual(placeholders(dicts.en[key]));
    }
  });

  it("English strings carry no CJK; the Chinese ones are translated (except symbols and tool names)", () => {
    const sameInAll = /(^dev\.deploy\.checkOk$|^dev\.(build|deploy)\.step\.(worktree|deps|ps1)$)/;
    for (const key of devKeys("en")) {
      expect(dicts.en[key], key).not.toMatch(/[\u3040-\u30ff\u4e00-\u9fff]/);
      if (!sameInAll.test(key)) expect(dicts["zh-CN"][key], key).not.toBe(dicts.en[key]);
      if (!sameInAll.test(key)) expect(dicts["zh-TW"][key], key).not.toBe(dicts.en[key]);
    }
  });

  it("advertises build and deploy in help.text, in every locale", () => {
    for (const lang of LANGS) {
      expect(dicts[lang]["help.text"], `${lang}: build`).toContain("build --target <desktop|nas>");
      expect(dicts[lang]["help.text"], `${lang}: deploy`).toContain("deploy --target <desktop|nas> --build <dir> [--yes]");
    }
  });

  it("every dev.* key the code can reach exists — and none is orphaned", () => {
    const literal = new Set([...sources.matchAll(/"(dev\.[a-z]+\.[a-zA-Z0-9.-]+)"/g)].map((m) => m[1]));
    const buildSteps = new Set([...build.planBuild({ target: "desktop", package: "full" }), ...build.planBuild({ target: "nas" })]);
    const deploySteps = new Set([
      ...deploy.stepsFor({ target: "nas" }),
      ...deploy.stepsFor({ target: "nas", backups: true }),
      ...deploy.stepsFor({ target: "nas", rollback: true }),
      ...deploy.stepsFor({ target: "desktop" }),
    ]);
    const dynamic = new Set([
      ...[...buildSteps].map((id) => `dev.build.step.${id}`),
      ...[...deploySteps].map((id) => `dev.deploy.step.${id}`),
      "dev.build.worktreeUnsafe.not-a-worktree",
      "dev.build.worktreeUnsafe.main-worktree",
      "dev.deploy.artifactBad.missing",
      "dev.deploy.artifactBad.changed",
      "dev.deploy.stagedBad.stale",
      "dev.deploy.stagedBad.missing",
      "dev.deploy.sumsBad.no-sums-file",
      "dev.deploy.sumsBad.sums-mismatch",
      "dev.deploy.noBuild.missing",
      "dev.deploy.noBuild.invalid",
    ]);
    const known = new Set([...literal, ...dynamic]);
    expect(literal.size).toBeGreaterThan(40);
    expect([...buildSteps].sort()).toEqual(["build", "deps", "export", "gate", "package", "ref", "stamp", "worktree", "wsl"]);
    expect([...deploySteps].sort()).toEqual(["artifacts", "backups", "gate", "ps1", "remote", "rollback", "ssh", "start", "stop", "upload", "verify"]);
    for (const lang of LANGS) for (const key of known) expect(typeof dicts[lang][key], `${lang}: ${key}`).toBe("string");
    expect(devKeys("en").filter((k) => !known.has(k))).toEqual([]);
    // The templates in the sources are exactly the ones enumerated above.
    const templates = new Set([...sources.matchAll(/`(dev\.[a-zA-Z.]+)\$\{/g)].map((m) => m[1]));
    expect([...templates].sort()).toEqual(["dev.build.step.", "dev.build.worktreeUnsafe.", "dev.deploy.artifactBad.", "dev.deploy.noBuild.", "dev.deploy.stagedBad.", "dev.deploy.step.", "dev.deploy.sumsBad."]);
  });
});

describe("build/deploy — dispatch and wiring", () => {
  it("recognises exactly build and deploy", () => {
    const { index } = loadDev("en");
    expect(Object.keys(index.COMMANDS).sort()).toEqual(["build", "deploy"]);
    for (const name of ["build", "deploy"]) expect(index.isDevCommand(name)).toBe(true);
    for (const name of ["status", "doctor", "Build", "__proto__", "constructor", "toString", undefined]) expect(index.isDevCommand(name), String(name)).toBe(false);
  });

  it("is dispatched after the ops commands and before the runtime self-heal and the disk-version stamp", () => {
    const cliSrc = readFileSync(CLI, "utf8");
    const dispatch = cliSrc.indexOf("isDevCommand(args[0])");
    expect(dispatch).toBeGreaterThan(cliSrc.indexOf("isOpsCommand(args[0])"));
    expect(dispatch).toBeLessThan(cliSrc.indexOf("ensureSqliteRuntime({ silent: true })"));
    expect(dispatch).toBeLessThan(cliSrc.indexOf("writeDiskVersion(getDataDir()"));
  });

  it("the real launcher answers build --help / deploy --help in a fresh process, before touching any runtime", () => {
    for (const command of ["build", "deploy"]) {
      const out = execFileSync(process.execPath, [CLI, command, "--help"], { cwd: CLI_DIR, encoding: "utf8", timeout: 30000, env: { ...process.env, TENROUTER_LANG: "en", ELECTRON_RUN_AS_NODE: "" } });
      expect(out).toContain(`Usage: 10router ${command} --target <desktop|nas>`);
    }
    expect(() => execFileSync(process.execPath, [CLI, "build"], { cwd: CLI_DIR, encoding: "utf8", stdio: "pipe", env: { ...process.env, TENROUTER_LANG: "en" } })).toThrow();
  });
});
