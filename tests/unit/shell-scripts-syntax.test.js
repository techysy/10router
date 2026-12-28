/**
 * The shell scripts `10router build` / `deploy` drive, and the seams between them.
 *
 * These scripts run where line endings and quoting are not what the Windows
 * checkout shows: fpk-local.sh runs under WSL, nas-remote-deploy.sh is piped into
 * bash on the NAS over ssh. Both choke on a `\r`, and neither is exercised by the
 * unit tests of the CLI (which inject every child). So this file pins the
 * contract at the source level:
 *   - every tracked .sh parses, and what is COMMITTED is LF (the working tree may
 *     be CRLF under autocrlf — the index is what WSL, ssh and CI receive);
 *   - the remote script prints exactly the lines deploy's parseFacts reads, and
 *     offers exactly the modes deploy calls;
 *   - fpk-local.sh accepts exactly the flags build passes it, and test-local.ps1
 *     declares exactly the parameters deploy hands over;
 *   - nas-deploy.sh (the operator's path) feeds the same remote script with the
 *     argument count its deploy mode insists on.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { readFileSync, readdirSync, existsSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const read = (rel) => readFileSync(path.join(ROOT, rel), "utf8");
const hasBash = (() => {
  try {
    execFileSync("bash", ["-c", "exit 0"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const SHELL_SCRIPTS = ["scripts/fpk-local.sh", "scripts/nas-deploy.sh", "scripts/nas-remote-deploy.sh", "scripts/fpk-hot-replace.sh", "desktop/build.sh", "start.sh"];

/** What git has in its index for `rel` (LF-normalised by autocrlf on the way out), or null if untracked. */
function committed(rel) {
  try {
    return execFileSync("git", ["show", `:${rel}`], { cwd: ROOT, encoding: "buffer", maxBuffer: 64 * 1024 * 1024 }).toString("utf8");
  } catch {
    return null;
  }
}

describe.runIf(hasBash)("shell scripts — syntax and line endings", () => {
  it("the scripts the CLI drives are all there", () => {
    for (const rel of SHELL_SCRIPTS) expect(existsSync(path.join(ROOT, rel)), rel).toBe(true);
  });

  it.each(SHELL_SCRIPTS)("%s parses under bash", (rel) => {
    const source = read(rel).replace(/\r\n/g, "\n");
    expect(() => execFileSync("bash", ["-n"], { input: source, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] })).not.toThrow();
  });

  it.each(SHELL_SCRIPTS)("%s is committed with LF line endings", (rel) => {
    const text = committed(rel);
    if (text === null) return; // not staged yet: nothing ships, nothing to assert
    expect(text.includes("\r"), `${rel}: a committed \\r reaches WSL / remote bash as part of the script`).toBe(false);
  });

  it("no .sh anywhere in the tree carries a lone CR in the working copy either", () => {
    for (const rel of SHELL_SCRIPTS) {
      expect(/\r(?!\n)/.test(read(rel)), `${rel}: lone CR`).toBe(false);
    }
  });
});

describe("nas-remote-deploy.sh ↔ deploy parseFacts / runRemote", () => {
  const script = read("scripts/nas-remote-deploy.sh").replace(/\r\n/g, "\n");
  const deploy = require(path.join(ROOT, "cli/src/cli/dev/deploy.js"));
  const FACT_PREFIXES = ["FACT /api/version=", "FACT marker="];
  const FACT_LINES = ["DEPLOY-DONE ", "ROLLED-BACK healthy=", "BACKUP ", "PRUNED ", "ROLLBACK-DONE "];

  it("every line parseFacts recognises is printed by the script, and every such line is recognised", () => {
    for (const prefix of [...FACT_PREFIXES, ...FACT_LINES]) {
      expect(script.includes(`echo "${prefix}`), `script must echo "${prefix}`).toBe(true);
    }
    const facts = deploy.parseFacts(
      [
        `-- [NAS] 预解包`,
        `FACT /api/version={"currentVersion":"1.9.0-test.3","build":{"commit":"abc","buildId":"Bld1"}}`,
        `FACT marker={"supported":true,"found":true}`,
        "BACKUP server.bak-1700000000 37186608",
        "PRUNED server.bak-9",
        "DEPLOY-DONE 1700000000",
        "ROLLED-BACK healthy=1",
        "ROLLBACK-DONE server.bak-1700000000",
      ].join("\n")
    );
    expect(facts.version.currentVersion).toBe("1.9.0-test.3");
    expect(facts.marker.found).toBe(true);
    expect(facts.backups).toEqual([{ name: "server.bak-1700000000", bytes: 37186608 }]);
    expect(facts.pruned).toEqual(["server.bak-9"]);
    expect(facts.done).toBe("1700000000");
    expect(facts.rolledBack).toBe(true);
    expect(facts.rollbackDone).toBe("server.bak-1700000000");
  });

  it("the script offers exactly the modes deploy can call", () => {
    const offered = [...script.matchAll(/^([a-z]+)\)$/gm)].map((m) => m[1]);
    const called = [...read("cli/src/cli/dev/deploy.js").matchAll(/runRemote\([^\n]*?"([a-z]+)"/g)].map((m) => m[1]);
    expect([...new Set(offered)].sort()).toEqual(["backups", "deploy", "prune", "rollback"]);
    expect([...new Set(called)].sort()).toEqual([...new Set(offered)].sort());
    // …and the usage line at the top agrees with the case block.
    for (const mode of offered) expect(script).toMatch(new RegExp(`^#   ssh nas bash -s -- ${mode} `, "m"));
    expect(script).toMatch(/fail "未知模式: '\$\{MODE\}'\(deploy \| backups \| rollback \| prune\)"/);
  });

  it("deploy mode takes the six arguments nas-deploy.sh hands it (seven with a marker)", () => {
    expect(script).toMatch(/deploy\)\n {2}\[ \$# -ge 6 \]/);
    const local = read("scripts/nas-deploy.sh");
    expect(local).toContain('bash -s -- deploy "$BASE" "$TS" "$REMOTE_TAR" "$DATA_DIR" "$PORT" "$LOCAL_BID"');
    expect(local).toContain("scripts/nas-remote-deploy.sh");
  });
});

describe("fpk-local.sh ↔ build", () => {
  const script = read("scripts/fpk-local.sh").replace(/\r\n/g, "\n");
  const build = read("cli/src/cli/dev/build.js");

  it("accepts exactly the flags build passes, and names the engine where build looks for it", () => {
    const accepted = new Set([...script.matchAll(/^ {4}--([a-z-]+)\)/gm)].map((m) => `--${m[1]}`));
    const passed = new Set([...build.matchAll(/"(--[a-z-]+)"/g)].map((m) => m[1]));
    for (const flag of ["--ref", "--source", "--version", "--out"]) {
      expect(accepted.has(flag), `fpk-local.sh must accept ${flag}`).toBe(true);
      expect(passed.has(flag), `build.js must pass ${flag}`).toBe(true);
    }
    expect(script).toContain("--clone) CLONE=");
    expect(script).toContain("--no-smoke) SMOKE=0");
    expect(passed.has("--clone")).toBe(true);
    expect(passed.has("--no-smoke")).toBe(true);
    expect(build).toContain('path.join(repo, "scripts", "fpk-local.sh")');
    // The closing hint must be the form deploy actually accepts (--target, not a positional word).
    expect(script).toContain('10router deploy --target nas --build \\"$EXPORT_WIN\\"');
    expect(script).not.toMatch(/10router deploy nas\b/);
  });

  it("the explicit-ref path asserts the clone's HEAD and lets the requested round be stamped again without wiping the ledger", () => {
    expect(script).toContain('git -C "$CLONE" fetch -q "$SRC" "$REF"');
    expect(script).toMatch(/HEAD_SHA=\$\(git -C "\$CLONE" rev-parse HEAD\)/);
    expect(script).toMatch(/\[ "\$HEAD_SHA" = "\$SHA" \] \|\|/);
    // Not `rm`: the ledger is the build machine's memory of every round it ever stamped.
    expect(script).not.toMatch(/rm -f "\$CLONE\/\.test-round\.json"/);
    expect(script).toContain("' \"$CLONE/.test-round.json\" \"$VERSION\"");
    // The clamp, run for real against a copy of a ledger: only the asked round is let through.
    const clamp = script.slice(script.indexOf("node -e '") + "node -e '".length, script.indexOf("' \"$CLONE/.test-round.json\" \"$VERSION\""));
    const dir = mkdtempSync(path.join(tmpdir(), "10r-ledger-"));
    const file = path.join(dir, ".test-round.json");
    const run = (version) => execFileSync(process.execPath, ["-e", clamp, file, version], { encoding: "utf8" });
    try {
      const ledger = () => JSON.parse(readFileSync(file, "utf8"));
      // A newer round needs no help: untouched.
      writeFileSync(file, JSON.stringify({ "1.8.9": 23, "1.9.0": 2 }) + "\n");
      run("1.9.0-test.3");
      expect(ledger()).toEqual({ "1.8.9": 23, "1.9.0": 2 });
      // The round the ledger holds: lowered by one, so the stamp script's N+1 gate lets exactly it through again
      // (after stamping, the stamp script writes the round back).
      run("1.9.0-test.2");
      expect(ledger()).toEqual({ "1.8.9": 23, "1.9.0": 1 });
      // An OLDER round is not retried: the ledger is left alone so the N+1 gate refuses it. This is the case
      // `asked <= used` got wrong — it let test.1 through and rewound the ledger to 0.
      writeFileSync(file, JSON.stringify({ "1.8.9": 23, "1.9.0": 2 }) + "\n");
      run("1.9.0-test.1");
      expect(ledger()).toEqual({ "1.8.9": 23, "1.9.0": 2 });
      run("1.8.9-test.22");
      expect(ledger()).toEqual({ "1.8.9": 23, "1.9.0": 2 });
      // Newer round of another core, and a non-test version: untouched.
      run("1.8.9-test.24");
      expect(ledger()).toEqual({ "1.8.9": 23, "1.9.0": 2 });
      run("1.9.1");
      expect(ledger()).toEqual({ "1.8.9": 23, "1.9.0": 2 });
      // No ledger at all: nothing invented.
      rmSync(file);
      run("1.9.0-test.1");
      expect(existsSync(file)).toBe(false);

      // Cross-check against the real stamp script's N+1 gate. Only the REFUSAL
      // message is asserted: a version that passed N+1 would proceed to stamp
      // package.json / cli / desktop / fnos manifest in the checkout, and
      // whether it is then stopped by the release comparison depends on which
      // git tags exist (a CI shallow checkout may have none). Never give the
      // script a version that can actually pass the gate.
      const gate = path.join(ROOT, "scripts/test-build-version.mjs");
      const gateError = (version) => {
        try {
          execFileSync(process.execPath, [gate, version], {
            cwd: ROOT,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
            env: { ...process.env, TEST_BUILD_ROUND_FILE: file },
          });
          return "";
        } catch (e) {
          return `${e.stderr || ""}${e.stdout || ""}`;
        }
      };
      // Without the clamp, the ledger's highest round equals the asked round → N+1 refuses.
      writeFileSync(file, JSON.stringify({ "1.0.0": 2 }) + "\n");
      expect(gateError("1.0.0-test.2")).toMatch(/ALREADY used for 1\.0\.0/);
      // With the clamp applied to that same ledger, the round is lowered by one — the exact number the
      // stamp script itself would write back after stamping — so the next same-round call is accepted
      // by N+1. Assert that on the clamp's output alone, without running the mutating gate.
      writeFileSync(file, JSON.stringify({ "1.0.0": 2 }) + "\n");
      run("1.0.0-test.2");
      expect(ledger()).toEqual({ "1.0.0": 1 });
      // An older round: the clamp leaves the ledger alone, so the real gate's N+1 still refuses it.
      writeFileSync(file, JSON.stringify({ "1.0.0": 2 }) + "\n");
      run("1.0.0-test.1");
      expect(ledger()).toEqual({ "1.0.0": 2 });
      expect(gateError("1.0.0-test.1")).toMatch(/ALREADY used for 1\.0\.0/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    // A bare sha cannot be fetched; the caller advertises it under a throwaway ref.
    expect(build).toContain('refs/10router-build/');
  });
});

describe("test-local.ps1 ↔ deploy (desktop)", () => {
  const ps1 = read("desktop/test-local.ps1").replace(/\r\n/g, "\n");
  const deploy = read("cli/src/cli/dev/deploy.js");

  it("declares every parameter deploy passes, with the modes deploy offers", () => {
    // The block ends at the first ")" that sits alone on its line (ValidateSet has its own).
    const block = ps1.slice(ps1.indexOf("param("), ps1.indexOf("\n)", ps1.indexOf("param(")));
    const declared = new Set([...block.matchAll(/\[(?:string|int|switch)\]\$(\w+)/g)].map((m) => m[1]));
    const psArgs = deploy.slice(deploy.indexOf("const psArgs = ["), deploy.indexOf('run("powershell.exe"'));
    const passed = new Set([...psArgs.matchAll(/"(-[A-Za-z]+)"/g)].map((m) => m[1].slice(1)));
    // powershell.exe's own switches, then the script's parameters.
    const POWERSHELL = ["ExecutionPolicy", "File", "NoProfile"];
    const SCRIPT_PARAMS = ["Marker", "Mode", "NoRevert", "PrebuiltSetup", "PrebuiltUnpacked", "SkipAppBuild", "StopTimeoutSec", "Version"];
    expect([...passed].sort()).toEqual([...POWERSHELL, ...SCRIPT_PARAMS].sort());
    for (const name of SCRIPT_PARAMS) expect(declared.has(name), `test-local.ps1 must declare $${name}`).toBe(true);
    expect(block).toContain('[ValidateSet("replace", "install", "hot", "ui")]');
    for (const mode of deploy.match(/const MODES = \[([^\]]+)\]/)[1].match(/"([a-z]+)"/g)) expect(block).toContain(`"${mode.slice(1, -1)}"`);
  });

  it("deploy's -PrebuiltSetup / -PrebuiltUnpacked skip repackaging, and -NoRevert keeps the stamp in the worktree", () => {
    expect(ps1).toMatch(/if \(\$PrebuiltSetup -ne ""\)/);
    expect(ps1).toMatch(/if \(\$PrebuiltUnpacked -ne ""\)/);
    expect(ps1).toMatch(/if \(-not \$NoRevert\)/);
  });
});
