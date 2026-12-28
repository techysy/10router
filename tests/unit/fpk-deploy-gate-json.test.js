/**
 * scripts/fpk-deploy-gate.mjs --json — the pre-upload gate as a machine-readable
 * verdict, which is how `10router build --target nas` and `10router deploy --target nas` consume it.
 *
 * The gate reads a tarball with the platform's `tar` through a real child process
 * (that is the point of it), so this suite runs the real script against a tiny
 * archive built here. What is locked down:
 *   - --json prints ONE JSON object on stdout and nothing else — a stray text
 *     line would make JSON.parse() fail in the caller and read as "no verdict";
 *   - the exit code is the verdict (0 pass / 1 fail) in both modes;
 *   - facts carry what the callers compare: version, BUILD_ID, size, entries,
 *     node_modules real-file count, absolute symlinks, per-file markers;
 *   - the checks are the same with and without --json (same fails, same exit);
 *   - the tarball path is handled in a form both GNU tar and bsdtar accept.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";

const GATE = fileURLToPath(new URL("../../scripts/fpk-deploy-gate.mjs", import.meta.url));
const hasTar = spawnSync("tar", ["--version"], { stdio: "ignore" }).status === 0;

/** Runs the gate and returns { code, stdout, stderr } — never throws for a failing verdict. */
function gate(args) {
  const res = spawnSync(process.execPath, [GATE, ...args], { encoding: "utf8", timeout: 60000 });
  return { code: res.status, stdout: res.stdout, stderr: res.stderr };
}

describe.runIf(hasTar)("fpk-deploy-gate --json", () => {
  let root;
  let tiny;
  let release;
  beforeAll(() => {
    root = mkdtempSync(path.join(tmpdir(), "10r-gate-"));
    // The archive is written OUTSIDE the directory it packs, or it packs itself.
    const make = (name, files) => {
      const src = path.join(root, `src-${name}`);
      for (const [rel, content] of Object.entries(files)) {
        mkdirSync(path.dirname(path.join(src, rel)), { recursive: true });
        writeFileSync(path.join(src, rel), content);
      }
      const out = `${name}.tar.gz`;
      // From the root, on bare names: GNU tar (first on PATH in Git Bash) reads "C:/…" as "host C".
      execFileSync("tar", ["czf", out, "-C", `src-${name}`, "."], { cwd: root });
      return path.join(root, out);
    };
    const payload = {
      "package.json": JSON.stringify({ name: "app", version: "1.9.0-test.3" }),
      ".next/BUILD_ID": "TinyBuildId1\n",
      "custom-server.js": "// the quick brown fox\n",
      "node_modules/one/index.js": "module.exports = 1;\n",
      "node_modules/two/index.js": "module.exports = 2;\n",
    };
    tiny = make("tiny", payload);
    release = make("release", { ...payload, "package.json": JSON.stringify({ name: "app", version: "1.9.0" }) });
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const LOW = ["--min-size-mb", "0", "--min-entries", "0", "--min-nm-files", "0"];

  it("with the floors lowered, --json is one object with ok:true and the facts, exit 0", () => {
    const r = gate([tiny, ...LOW, "--expect-file", "custom-server.js", "--expect-regex", "quick brown", "--json"]);
    expect(r.code).toBe(0);
    expect(r.stderr).toBe("");
    expect(r.stdout.trim().startsWith("{")).toBe(true);
    const out = JSON.parse(r.stdout);
    expect(out.schemaVersion).toBe(1);
    expect(out.ok).toBe(true);
    expect(out.fails).toEqual([]);
    expect(path.resolve(out.tarball)).toBe(path.resolve(tiny));
    // Directory entries are listed too and differ between tar flavours; files do not.
    expect(out.facts.entries).toBeGreaterThanOrEqual(5);
    expect(out.facts.nodeModulesFiles).toBe(2);
    expect(out.facts.absoluteSymlinks).toBe(0);
    expect(out.facts.markers).toEqual({ "custom-server.js": "match" });
    expect(out.facts.sizeMb).toBeGreaterThanOrEqual(0);
  });

  it("the default floors fail a tiny archive — same verdict and same fails with and without --json", () => {
    const json = gate([tiny, "--json"]);
    expect(json.code).toBe(1);
    const out = JSON.parse(json.stdout);
    expect(out.ok).toBe(false);
    expect(out.fails.length).toBeGreaterThanOrEqual(3);
    expect(out.facts.entries).toBeGreaterThanOrEqual(5);
    expect(out.facts.nodeModulesFiles).toBe(2);
    const text = gate([tiny]);
    expect(text.code).toBe(1);
    expect(text.stdout).toContain("GATE FAIL");
    expect(text.stdout).not.toContain("GATE PASS");
    for (const prefix of ["size ", "entries ", "node_modules real files "]) {
      expect(out.fails.some((f) => f.startsWith(prefix)), `${prefix} must be among the fails`).toBe(true);
      expect(text.stdout).toContain(`FAIL ${prefix}`);
    }
    expect(text.stdout).not.toMatch(/^\s*\{/m);
  });

  it("a marker that is not in the file is a fail; a missing marker file is named as such", () => {
    const noMatch = JSON.parse(gate([tiny, ...LOW, "--expect-file", "custom-server.js", "--expect-regex", "slow white", "--json"]).stdout);
    expect(noMatch.ok).toBe(false);
    expect(noMatch.facts.markers["custom-server.js"]).toBe("no-match");
    const missing = JSON.parse(gate([tiny, ...LOW, "--expect-file", "nope.js", "--expect-regex", "x", "--json"]).stdout);
    expect(missing.ok).toBe(false);
    expect(missing.facts.markers["nope.js"]).toBe("missing");
  });

  it("a release number is refused unless --allow-release — the one-number-one-payload rule holds in the gate", () => {
    const refused = JSON.parse(gate([release, ...LOW, "--json"]).stdout);
    expect(refused.ok).toBe(false);
    expect(refused.facts.version).toBe("1.9.0");
    expect(refused.fails.some((f) => f.startsWith("version 1.9.0"))).toBe(true);
    expect(gate([release, ...LOW, "--allow-release", "--json"]).code).toBe(0);
  });

  it("a missing tarball is a usage error on stderr, not a crash", () => {
    const none = gate([path.join(root, "nope.tar.gz"), "--json"]);
    expect(none.code).not.toBe(0);
    const usage = gate([]);
    expect(usage.code).toBe(1);
    expect(usage.stderr).toContain("usage: fpk-deploy-gate.mjs <server.tar.gz>");
  });

  it("the script source keeps its tar invocation in the form both tars accept", () => {
    const src = readFileSync(GATE, "utf8");
    expect(src).toContain('const run = (cmd, opts = {}) => execFileSync("tar", cmd, { cwd: dirname(tarball)');
    expect(src).toContain("TAR_NAME = basename(tarball)");
    expect(src).not.toMatch(/execFileSync\("tar", \[[^\]]*tarball/);
  });
});
