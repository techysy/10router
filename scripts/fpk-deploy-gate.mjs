#!/usr/bin/env node
// Pre-transfer gate for fpk hot-replace tarballs. Run on the build machine
// BEFORE the tarball leaves for the NAS — a payload that fails here must
// never be uploaded (2026-11-07 incident: a symlinked node_modules produced
// an 11.5MB tarball whose node_modules was a single dangling symlink; the
// NAS service never came back up and the operator had to reinstall 1.6.6).
//
// Usage:
//   node scripts/fpk-deploy-gate.mjs <server.tar.gz> //     [--expect-file <path-in-tar> --expect-regex <pattern>]... //     [--min-size-mb 30] [--min-entries 3000] [--min-nm-files 200] [--allow-release] [--json]
//
// --json prints one object { schemaVersion, ok, tarball, facts, fails } instead of the
// text report (same checks, same exit code) — `10router deploy --target nas` reads it.
//
// Gates: size floor · entry-count floor · node_modules real-file count ·
// absolute-symlink poison · version must be -test.N · BUILD_ID non-empty ·
// per-commit markers extracted from the tarball itself (not the build tree —
// on-disk checks pass through symlinks that the tarball may have flattened).
import { execFileSync } from "node:child_process";
import { statSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";

const argv = process.argv.slice(2);
// Tar runs from the tarball's directory on a bare file name: GNU tar (first on PATH
// inside Git Bash) reads "C:/…" as "host C" ("Cannot connect to C: resolve failed"),
// bsdtar does not — a bare name is the only form both accept.
const tarball = argv[0] ? resolve(argv[0]) : "";
const TAR_NAME = basename(tarball);
if (!tarball) { console.error("usage: fpk-deploy-gate.mjs <server.tar.gz> [--expect-file p --expect-regex r]..."); process.exit(1); }

const expects = [];
let minSizeMb = 30, minEntries = 3000, minNmFiles = 200, allowRelease = false, jsonMode = false;
for (let i = 1; i < argv.length; i++) {
  if (argv[i] === "--expect-file") expects.push({ file: argv[++i] });
  else if (argv[i] === "--expect-regex") { if (!expects.length) { console.error("--expect-regex without --expect-file"); process.exit(1); } expects[expects.length - 1].regex = argv[++i]; }
  else if (argv[i] === "--min-size-mb") minSizeMb = Number(argv[++i]);
  else if (argv[i] === "--min-entries") minEntries = Number(argv[++i]);
  else if (argv[i] === "--min-nm-files") minNmFiles = Number(argv[++i]);
  else if (argv[i] === "--allow-release") allowRelease = true;
  else if (argv[i] === "--json") jsonMode = true;
}
const want = new Map(expects.map((e) => [e.file, e]));

const fails = [];
const facts = { markers: {} };
const pass = (m) => { if (!jsonMode) console.log("  ok   " + m); };
const bad = (m) => { if (!jsonMode) console.log("  FAIL " + m); fails.push(m); };

if (!jsonMode) console.log("gate " + tarball);
const mb = statSync(tarball).size / 1048576;
facts.sizeMb = Number(mb.toFixed(1));
(mb >= minSizeMb ? pass : bad)("size " + mb.toFixed(1) + "MB (floor " + minSizeMb + "MB)");

const run = (cmd, opts = {}) => execFileSync("tar", cmd, { cwd: dirname(tarball), encoding: "utf8", maxBuffer: 256 * 1024 * 1024, ...opts });

const listing = run(["-tzf", TAR_NAME]).split("\n").map((l) => l.replace(/^\.\//, "")).filter(Boolean);
facts.entries = listing.length;
(listing.length >= minEntries ? pass : bad)("entries " + listing.length + " (floor " + minEntries + ")");

const nmFiles = listing.filter((p) => p.startsWith("node_modules/") && !p.endsWith("/")).length;
facts.nodeModulesFiles = nmFiles;
(nmFiles >= minNmFiles ? pass : bad)("node_modules real files " + nmFiles + " (floor " + minNmFiles + ") — a symlinked node_modules payloads as ~0");

// GNU/bsdtar long listings both render symlinks as '... -> target'; absolute
// targets are the poison pattern (they resolve on the build machine only).
const long = run(["-tvzf", TAR_NAME]);
const poison = long.split("\n").filter((l) => l.includes(" -> ") && / -> \//.test(l.slice(l.indexOf(" -> ") + 4)));
facts.absoluteSymlinks = poison.length;
(poison.length === 0 ? pass : bad)("absolute symlinks in payload: " + poison.length + (poison.length ? "\n    " + poison.slice(0, 5).join("\n    ") : ""));

const readTar = (path) => { for (const p of [path, "./" + path]) { try { return run(["-xzOf", TAR_NAME, p], { stdio: ["ignore", "pipe", "ignore"] }); } catch {} } return null; };

const pkg = readTar("package.json");
let version = "?";
try { version = JSON.parse(pkg).version; } catch {}
facts.version = version;
const versionOk = /-test\.\d+$/.test(version) || allowRelease;
(versionOk ? pass : bad)("version " + version + (versionOk ? "" : " — release numbers must never be hot-deployed (one version number = one payload)"));

const buildId = (readTar(".next/BUILD_ID") || "").trim();
facts.buildId = buildId;
(buildId.length >= 8 ? pass : bad)("BUILD_ID " + (buildId || "MISSING"));

for (const [file, e] of want) {
  const content = readTar(file);
  if (content === null) { facts.markers[file] = "missing"; bad("marker file missing from tarball: " + file); continue; }
  if (!e.regex) { facts.markers[file] = "present"; pass("marker file present: " + file); continue; }
  const hit = new RegExp(e.regex).test(content);
  facts.markers[file] = hit ? "match" : "no-match";
  (hit ? pass : bad)("marker /" + e.regex + "/ in " + file);
}

const ok = fails.length === 0;
if (jsonMode) {
  console.log(JSON.stringify({ schemaVersion: 1, ok, tarball, facts, fails }, null, 2));
  process.exit(ok ? 0 : 1);
}
if (!ok) { console.log("GATE FAIL (" + fails.length + ") — do NOT transfer"); process.exit(1); }
console.log("GATE PASS");

