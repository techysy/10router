import { execFileSync } from "node:child_process";

/**
 * Build identity, read once when next.config.mjs loads and inlined into the
 * server bundle through Next's `env`. One place covers all three packaging
 * lines (npm CLI, desktop, fnOS fpk) because every one of them runs
 * `next build`. Without git — a source tarball, a shallow export — the fields
 * stay null: "unknown" is honest, a guessed value is not.
 *
 * Exported separately from the config so the decision table is unit-testable
 * without loading Next.
 */
export function readBuildIdentity({
  projectRoot = process.cwd(),
  exec = execFileSync,
  now = () => new Date(),
} = {}) {
  const identity = { commit: null, dirty: null, builtAt: now().toISOString() };
  const git = (args) =>
    exec("git", args, {
      cwd: projectRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 15000,
    }).trim();

  try {
    identity.commit = git(["rev-parse", "HEAD"]) || null;
  } catch {
    return identity;
  }

  // Untracked files count: a new source file that was never `git add`ed still
  // compiles into the build, so "dirty" must mean "may contain more than the
  // commit says", not merely "tracked files were edited". Ignored files (build
  // output, node_modules) are not reported by --porcelain.
  try {
    identity.dirty = git(["status", "--porcelain"]).length > 0;
  } catch {
    /* keep null: the commit is known, the tree state is not */
  }
  return identity;
}
