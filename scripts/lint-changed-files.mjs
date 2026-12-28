#!/usr/bin/env node
/**
 * `npm run lint:changed` — ESLint over the files a change actually touched.
 *
 * The whole-repository lint is not clean (≈146 errors, nearly all React-hooks
 * rules from the newer eslint-config-next), so a full gate would hold every PR
 * hostage to code it did not touch. This lints what the change touched — an
 * error fails, a warning only prints — so new code is held to the rules while
 * old code is not punished. Errors only ever go down.
 *
 * Base of the diff: $BASE_REF (a sha or ref). Without it, origin/main when that
 * ref exists, else HEAD~1 (a push, a manual run, a detached checkout).
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const LINTABLE = new Set([".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx"]);
/** Windows caps a command line at 32K characters; long paths × thousands of files would hit it. */
const BATCH = 60;

const git = (args) => execFileSync("git", args, { encoding: "utf8" });

/** Files from `git diff --name-only` that ESLint can lint and that exist on disk. */
export function selectLintableFiles(changed, { exists = existsSync, cwd = process.cwd() } = {}) {
  return changed.filter((file) => LINTABLE.has(path.extname(file)) && exists(path.join(cwd, file)));
}

/** Added / copied / modified / renamed files between the base and HEAD. */
export function changedFiles(baseRef, { run = git } = {}) {
  const out = run(["diff", "--name-only", "-z", "--diff-filter=ACMR", `${baseRef}...HEAD`]);
  return out.split("\0").filter(Boolean);
}

function resolveBaseRef(env = process.env, { run = git } = {}) {
  if (env.BASE_REF) return env.BASE_REF;
  try {
    run(["rev-parse", "--verify", "--quiet", "origin/main"]);
    return "origin/main";
  } catch {
    return "HEAD~1";
  }
}

function main() {
  let base = resolveBaseRef();
  let changed;
  try {
    changed = changedFiles(base);
  } catch {
    // A base that is not an ancestor and shares no merge-base (force-push, an
    // unrelated history): fall back to the previous commit rather than skip.
    base = "HEAD~1";
    changed = changedFiles(base);
  }
  const files = selectLintableFiles(changed);
  if (!files.length) {
    console.log(`lint: no lintable files changed since ${base}`);
    return 0;
  }
  console.log(`lint: ${files.length} file(s) changed since ${base}`);
  const eslintBin = path.join(path.dirname(createRequire(import.meta.url).resolve("eslint/package.json")), "bin", "eslint.js");
  let worst = 0;
  for (let i = 0; i < files.length; i += BATCH) {
    const res = spawnSync(process.execPath, [eslintBin, ...files.slice(i, i + BATCH)], { stdio: "inherit" });
    worst = Math.max(worst, res.status === null ? 1 : res.status);
  }
  return worst;
}

// Imported by the unit test; run only when invoked directly.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main());
}
