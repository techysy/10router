/**
 * scripts/lint-changed-files.mjs — the PR lint gate's file selection.
 *
 * The gate lints only what a change touched (the whole-repository lint is not
 * clean yet), so "which files count" is the whole gate: a file ESLint cannot
 * lint, or one that was deleted or renamed away, must not reach the command,
 * and everything the diff lists as added / modified must.
 */
import { describe, it, expect } from "vitest";
import { selectLintableFiles, changedFiles } from "../../scripts/lint-changed-files.mjs";

describe("lint-changed-files: what gets linted", () => {
  it("keeps JS/TS sources and drops everything else", () => {
    const changed = [
      "src/lib/a.js",
      "scripts/b.mjs",
      "open-sse/providers/c.jsx",
      "shared/d.tsx",
      "README.md",
      ".github/workflows/test.yml",
      "package.json",
      "package-lock.json",
      "src/app/api/x/route.js.snap",
      "noext",
    ];
    expect(selectLintableFiles(changed, { exists: () => true })).toEqual([
      "src/lib/a.js",
      "scripts/b.mjs",
      "open-sse/providers/c.jsx",
      "shared/d.tsx",
    ]);
  });

  it("drops files that are no longer on disk", () => {
    expect(selectLintableFiles(["src/gone.js", "src/here.js"], { exists: (file) => file.endsWith("here.js") })).toEqual(["src/here.js"]);
  });

  it("splits the -z separated diff into file names, keeping paths with spaces", () => {
    const run = (args) => {
      expect(args).toEqual(["diff", "--name-only", "-z", "--diff-filter=ACMR", "abc123...HEAD"]);
      return "src/a.js\0docs/zh-CN/a b.md\0";
    };
    expect(changedFiles("abc123", { run })).toEqual(["src/a.js", "docs/zh-CN/a b.md"]);
  });
});
