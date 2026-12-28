"use strict";

/**
 * build-<target>.json — the record a build leaves next to its artifacts, and the
 * only thing `deploy` trusts about them. It carries what the build was made from
 * (version, commit, BUILD_ID) and what it produced (name, size, sha256 of every
 * artifact), so the deploy side can refuse a tampered or half-copied file before
 * touching anything, and judge the machine afterwards against what was built
 * rather than against what the operator remembers.
 *
 * One file per target, so a desktop and a nas build of the same version can live
 * in one directory (the way test packages are kept) without overwriting each
 * other's record.
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { TARGETS } = require("./shared");

const SCHEMA_VERSION = 1;
const SHA256 = /^[0-9a-f]{64}$/;
const COMMIT = /^[0-9a-f]{40}$/;

const manifestName = (target) => `build-${target}.json`;

function artifactFacts(dir, names, { fsImpl = fs } = {}) {
  return names.map((name) => {
    const file = path.join(dir, name);
    return { name, bytes: fsImpl.statSync(file).size, sha256: crypto.createHash("sha256").update(fsImpl.readFileSync(file)).digest("hex") };
  });
}

/** Pure: null when the manifest is fit to deploy from, else the problem. */
function validateManifest(manifest, target = null) {
  if (!manifest || typeof manifest !== "object") return "not an object";
  if (manifest.schemaVersion !== SCHEMA_VERSION) return `unsupported schemaVersion ${manifest.schemaVersion}`;
  if (!TARGETS.includes(manifest.target)) return `unknown target ${manifest.target}`;
  if (target && manifest.target !== target) return `a ${manifest.target} build, not ${target}`;
  if (typeof manifest.version !== "string" || !manifest.version) return "missing version";
  if (!COMMIT.test(manifest.commit || "")) return "missing commit";
  if (!Array.isArray(manifest.artifacts)) return "artifacts must be an array";
  if (manifest.artifacts.length === 0) {
    // A desktop build with --package dir|none deploys live trees, not files; its
    // integrity anchor is the BUILD_ID of that tree. A nas build is always files.
    if (manifest.target !== "desktop" || typeof manifest.worktree !== "string" || !manifest.worktree) return "no artifacts";
  }
  for (const a of manifest.artifacts) {
    if (!a || typeof a.name !== "string" || !SHA256.test(a.sha256 || "") || !Number.isInteger(a.bytes)) return `bad artifact entry ${JSON.stringify(a)}`;
  }
  return null;
}

/**
 * Load the `<target>` build of a directory. Never throws: a missing or broken
 * record is a reason for the caller to word, not a stack trace.
 */
function readBuildManifest(dir, target, { fsImpl = fs } = {}) {
  const file = path.join(dir, manifestName(target));
  let manifest;
  try {
    manifest = JSON.parse(fsImpl.readFileSync(file, "utf8"));
  } catch {
    return { ok: false, reason: "missing", file };
  }
  const problem = validateManifest(manifest, target);
  return problem ? { ok: false, reason: "invalid", file, problem } : { ok: true, manifest, file };
}

function writeBuildManifest(dir, manifest, { fsImpl = fs } = {}) {
  const problem = validateManifest(manifest);
  if (problem) throw new Error(`refusing to write an invalid manifest: ${problem}`);
  fsImpl.mkdirSync(dir, { recursive: true });
  fsImpl.writeFileSync(path.join(dir, manifestName(manifest.target)), JSON.stringify(manifest, null, 2) + "\n");
}

/**
 * Re-hash every artifact right now. A file that went missing, shrank or changed
 * since the build is reported, not deployed.
 */
function verifyArtifacts(dir, manifest, { fsImpl = fs } = {}) {
  return manifest.artifacts.map((a) => {
    const file = path.join(dir, a.name);
    if (!fsImpl.existsSync(file)) return { name: a.name, ok: false, reason: "missing", expected: a.sha256, actual: null };
    const actual = crypto.createHash("sha256").update(fsImpl.readFileSync(file)).digest("hex");
    return { name: a.name, ok: actual === a.sha256, reason: actual === a.sha256 ? null : "changed", expected: a.sha256, actual };
  });
}

/**
 * Does what the target reports match what was built? `served` is the target's
 * /api/version body; `marker` the /api/build/marker answer when one was asked
 * for. Pure — `deploy nas` feeds it facts printed by the remote script, the
 * desktop deploy feeds it the local probe.
 */
function judgeServed(manifest, served, marker = undefined) {
  const checks = [];
  const build = (served && served.build) || null;
  checks.push({
    id: "version",
    ok: Boolean(served) && served.currentVersion === manifest.version,
    expected: manifest.version,
    actual: served ? served.currentVersion ?? null : null,
  });
  checks.push({
    id: "commit",
    ok: Boolean(build) && build.commit === manifest.commit,
    expected: manifest.commit,
    actual: build ? build.commit ?? null : null,
    reason: !build || !build.commit ? "no-build-info" : null,
  });
  if (manifest.buildId) {
    checks.push({
      id: "buildId",
      ok: Boolean(build) && build.buildId === manifest.buildId,
      expected: manifest.buildId,
      actual: build ? build.buildId ?? null : null,
    });
  }
  if (marker !== undefined) {
    const supported = Boolean(marker) && marker.supported !== false;
    const found = supported && marker.found === true;
    checks.push({
      id: "marker",
      ok: found,
      expected: "found",
      actual: found ? "found" : !marker ? "no-answer" : !supported ? `unsupported (${marker.reason || "no-build-dir"})` : "not-found",
      reason: found ? null : !marker ? "no-answer" : !supported ? "unsupported" : "not-found",
    });
  }
  return checks;
}

module.exports = {
  COMMIT,
  SCHEMA_VERSION,
  SHA256,
  artifactFacts,
  judgeServed,
  manifestName,
  readBuildManifest,
  validateManifest,
  verifyArtifacts,
  writeBuildManifest,
};
