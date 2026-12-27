import fs from "node:fs";
import path from "node:path";

/**
 * Identity of the RUNNING build — as opposed to the version string in
 * package.json, which a test-build stamp or a hot replace can change
 * independently of the code.
 *
 * Two sources, both written by the packaging lines themselves:
 *  - commit / dirty / builtAt: inlined at build time by next.config.mjs (`env`)
 *  - buildId: Next writes <distDir>/BUILD_ID; custom-server.js publishes the
 *    dist directory it booted with in TENROUTER_BUILD_DIST_DIR, because
 *    compiled route code cannot locate the app root on its own. Absent under
 *    `next dev` / a bare `next start` → null.
 *
 * An inlined empty string means "unknown" and is turned back into null here, so
 * consumers never have to tell "" from "not built".
 *
 * NOTE: the three reads below MUST stay direct member expressions
 * (`process.env.NAME`). Next's `env` is applied with DefinePlugin, which only
 * replaces that exact shape — a loop over names (`process.env[name]`) compiles
 * into a runtime lookup, and the build identity silently ships as null.
 * build-identity.test.js pins this.
 */

const known = (value) => (value === undefined || value === "" ? null : value);

let cached = null;
let cachedForDir = undefined;

export function getBuildInfo({ distDir = process.env.TENROUTER_BUILD_DIST_DIR || null } = {}) {
  if (cached && distDir === cachedForDir) return cached;
  let buildId = null;
  if (distDir) {
    try {
      buildId = fs.readFileSync(path.join(distDir, "BUILD_ID"), "utf8").trim() || null;
    } catch {
      buildId = null;
    }
  }
  const dirtyRaw = known(process.env.TENROUTER_BUILD_DIRTY);
  cachedForDir = distDir;
  cached = {
    commit: known(process.env.TENROUTER_BUILD_COMMIT),
    dirty: dirtyRaw === null ? null : dirtyRaw === "true",
    builtAt: known(process.env.TENROUTER_BUILD_TIME),
    buildId,
  };
  return cached;
}

/** Tests only: the values are read once per process, like the build itself. */
export function __resetBuildInfoCache() {
  cached = null;
  cachedForDir = undefined;
}
