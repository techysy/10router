"use strict";

/**
 * `10router verify` — the closed loop after an install, an upgrade or a hot
 * replace: is the build I just made the one answering?
 *
 *   10router verify --expect-version 1.9.0-test.2 --expect-sha 7e4a89eba
 *   10router verify --marker "text-success-ink" --path dashboard/experimental
 *   10router verify --base-url http://192.168.31.101:20127 --token "$(…)"
 *
 * Every check is a pure function over collected facts (same layout as doctor);
 * `collect()` is the only part that talks to the server. The checks:
 *   health   /api/health answers ok:true
 *   version  /api/version currentVersion equals --expect-version (fact only otherwise)
 *   commit   /api/version build.commit starts with --expect-sha (only when asked);
 *            a server without build identity fails rather than passes silently
 *   page     /login is 200 and /dashboard answers 200 or the 307 login redirect —
 *            either proves the SSR route is alive (health was green while a page
 *            500'd more than once), without needing a password
 *   marker   the running build's client bundle still contains a literal, via
 *            /api/build/marker (only when asked)
 * Exit code 0 only when every requested check passed.
 */

const { t } = require("../i18n");
const { parseCommon, repairPosixPath, resolveTarget, request, tokenHeaders, usageError } = require("./shared");

const SCHEMA_VERSION = 1;
const OK = "ok";
const RED = "red";
const UNREACHABLE = "unreachable";
const STATUS_ICON = { [OK]: "✅", [RED]: "❌" };
const ORDER = ["health", "version", "commit", "page", "marker"];

const result = (id, status, reason, facts = {}) => ({ id, status, reason, facts });

function checkHealth({ reached, status, json }) {
  if (!reached) return result("health", RED, "unreachable");
  if (!json || json.ok !== true) return result("health", RED, "not-ok", { status });
  return result("health", OK, "ok", { status });
}

function checkVersion({ version, expected, status, tokenSent = false }) {
  // Reached the server but it would not say. Without a token that is the
  // remote-target case (the local one is never sent off-box); with one, the
  // token itself was rejected — another machine's, or another data dir's.
  if (!version && status && status !== 200) return result("version", RED, tokenSent ? "bad-token" : "refused", { status });
  if (!version) return result("version", RED, "no-server-version");
  if (expected !== null && version !== expected) {
    return result("version", RED, "mismatch", { expected, actual: version });
  }
  return result("version", OK, "ok", { version });
}

function checkCommit({ build, expectedSha, versionStatus = 200, tokenSent = false }) {
  const commit = (build && build.commit) || null;
  if (!commit) {
    // Same refusal as the version check: no identity was reported because
    // nothing was reported at all — that is not "an older build".
    if (versionStatus !== 200) return result("commit", RED, tokenSent ? "bad-token" : "refused", { status: versionStatus });
    return result("commit", RED, "no-build-info");
  }
  const expected = String(expectedSha).toLowerCase();
  const actual = commit.toLowerCase();
  // Prefix match on purpose: agents pass the short sha git prints.
  if (expected.length < 7 || !actual.startsWith(expected)) {
    return result("commit", RED, "mismatch", { expected: expectedSha, actual: commit });
  }
  return result("commit", OK, "ok", { commit, dirty: build.dirty == null ? null : Boolean(build.dirty), buildId: build.buildId || null });
}

function checkPage({ loginStatus, dashboardStatus }) {
  if (loginStatus !== 200) return result("page", RED, "login", { status: loginStatus });
  if (dashboardStatus !== 200 && dashboardStatus !== 307) {
    return result("page", RED, "dashboard", { status: dashboardStatus });
  }
  return result("page", OK, "ok", { dashboardStatus });
}

/**
 * `marker` is the /api/build/marker answer: `null` when the route did not
 * answer 200 — it does not exist on a server older than this feature, or the
 * call was refused; `supported:false` when it exists but that server cannot
 * see its own build directory (next dev). Either way the fact carried is a
 * short machine-readable cause: "HTTP 404", or the route's own `reason`.
 */
function checkMarker({ marker, markerStatus, path: pathFilter, tokenSent = false }) {
  if (!marker || typeof marker !== "object") {
    if (markerStatus === 401 || markerStatus === 403) {
      return result("marker", RED, tokenSent ? "bad-token" : "unauthorized", { status: markerStatus });
    }
    return result("marker", RED, "unsupported", { reason: markerStatus ? `HTTP ${markerStatus}` : "no answer" });
  }
  if (marker.supported === false) return result("marker", RED, "unsupported", { reason: marker.reason || "unsupported" });
  if (!marker.found) return result("marker", RED, "not-found", { scanned: marker.scanned || 0, path: pathFilter || null });
  return result("marker", OK, "ok", { matched: marker.matched || [], path: pathFilter || null });
}

function parseVerifyArgs(argv) {
  // Common fields ride along: resolveTarget() reads --base-url / --token here.
  const opts = parseCommon(argv);
  const out = {
    ...opts,
    errors: [...opts.errors],
    expectVersion: null,
    expectSha: null,
    marker: null,
    path: null,
    page: true,
  };
  for (let i = 0; i < opts.rest.length; i++) {
    const arg = opts.rest[i];
    const value = () => {
      const next = opts.rest[i + 1];
      i += 1;
      return next === undefined ? "" : next;
    };
    if (arg === "--expect-version") out.expectVersion = value().trim() || null;
    else if (arg === "--expect-sha") out.expectSha = value().trim() || null;
    else if (arg === "--marker") out.marker = value();
    else if (arg === "--path") out.path = value().trim() || null;
    else if (arg === "--no-page") out.page = false;
    else out.errors.push(`unknown argument: ${arg}`);
  }
  if (out.path && out.marker === null) out.errors.push("--path needs --marker");
  if (out.marker !== null && out.marker.trim() === "") out.errors.push("--marker needs a value");
  if (out.expectSha && !/^[0-9a-f]{7,40}$/i.test(out.expectSha)) out.errors.push("--expect-sha must be a git sha (7-40 hex chars)");
  // --path is a substring of the served asset URL (e.g. "dashboard/experimental",
  // "/css/"), so unlike --base it may be relative. Only values Git Bash actually
  // rewrote are repaired: a drive path (restored from the MSYS root) or the
  // documented "//x" escape, which MSYS leaves alone and which becomes "/x".
  if (out.path !== null) {
    const raw = out.path;
    if (/^[A-Za-z]:[\\/]/.test(raw)) {
      const repaired = repairPosixPath(raw);
      if (repaired.error) out.errors.push(`--path: ${repaired.error}`);
      else {
        out.path = repaired.value;
        if (repaired.recoveredFrom) out.pathRecoveredFrom = repaired.recoveredFrom;
      }
    } else if (raw.startsWith("//") && !raw.startsWith("///")) {
      out.path = `/${raw.replace(/^\/+/, "")}`;
      out.pathRecoveredFrom = raw;
    }
  }
  return out;
}

/** The only part that touches the server. */
async function collect({ baseUrl, token, opts, fetchImpl, timeoutMs = 15000 }) {
  const headers = tokenHeaders(token);
  const [health, version, login, dashboard, marker] = await Promise.all([
    request(`${baseUrl}/api/health`, { timeoutMs, fetchImpl }),
    request(`${baseUrl}/api/version`, { headers, timeoutMs, fetchImpl }),
    opts.page ? request(`${baseUrl}/login`, { timeoutMs, fetchImpl }) : Promise.resolve(null),
    opts.page ? request(`${baseUrl}/dashboard`, { timeoutMs, fetchImpl }) : Promise.resolve(null),
    opts.marker !== null
      ? request(
          `${baseUrl}/api/build/marker?needle=${encodeURIComponent(opts.marker)}${opts.path ? `&path=${encodeURIComponent(opts.path)}` : ""}`,
          { headers, timeoutMs: 60000, fetchImpl }
        )
      : Promise.resolve(null),
  ]);
  return {
    health,
    version,
    loginStatus: login ? login.status : null,
    dashboardStatus: dashboard ? dashboard.status : null,
    marker: marker && marker.reached && marker.status === 200 ? marker.json : null,
    markerStatus: marker && marker.reached ? marker.status : null,
    // A 401 means something different when a credential was actually sent.
    tokenSent: Boolean(token),
  };
}

/** Pure: the report contract. */
function summarize({ baseUrl, opts, facts }) {
  // One probe decides reachability (health). When the server is not there,
  // every requested check reports exactly that — "no build identity" or
  // "HTTP —" would each be a different, wrong diagnosis of the same silence.
  const reached = Boolean(facts.health && facts.health.reached);
  const versionStatus = reached && facts.version.reached ? facts.version.status : null;
  const versionSaid = versionStatus === 200;
  const info = versionSaid ? facts.version.json || {} : {};
  const tokenSent = Boolean(facts.tokenSent);
  const requested = [
    ["health", () => checkHealth(facts.health)],
    ["version", () => checkVersion({ version: info.currentVersion || null, expected: opts.expectVersion, status: versionStatus, tokenSent })],
  ];
  if (opts.expectSha) {
    requested.push(["commit", () => checkCommit({ build: info.build || null, expectedSha: opts.expectSha, versionStatus, tokenSent })]);
  }
  if (opts.page) {
    requested.push(["page", () => checkPage({ loginStatus: facts.loginStatus, dashboardStatus: facts.dashboardStatus })]);
  }
  if (opts.marker !== null) {
    requested.push(["marker", () => checkMarker({ marker: facts.marker, markerStatus: facts.markerStatus, path: opts.path, tokenSent })]);
  }
  const checks = requested.map(([id, evaluate]) => (reached ? evaluate() : result(id, RED, UNREACHABLE)));
  return {
    schemaVersion: SCHEMA_VERSION,
    ok: checks.every((c) => c.status === OK),
    baseUrl,
    server: { version: info.currentVersion || null, build: info.build || null },
    checks,
  };
}

function renderHuman(report) {
  const fmt = (value) => {
    if (value === null || value === undefined || value === "") return "—";
    if (Array.isArray(value)) return value.join(", ") || "—";
    return String(value);
  };
  const lines = [t("ops.verify.title", { url: report.baseUrl })];
  for (const c of report.checks) {
    let key = c.status === OK ? `ops.verify.${c.id}.ok` : `ops.verify.${c.id}.${c.reason}`;
    if (c.status === RED && c.reason === UNREACHABLE && c.id !== "health") key = "ops.verify.unreachable";
    const params = {};
    for (const [name, value] of Object.entries(c.facts)) params[name] = fmt(value);
    lines.push(`${STATUS_ICON[c.status]} ${c.id}: ${t(key, params)}`);
  }
  lines.push(report.ok ? t("ops.verify.summaryOk") : t("ops.verify.summaryRed"));
  return lines.join("\n");
}

async function run(argv = [], deps = {}) {
  const bin = deps.bin || "10router";
  const opts = parseVerifyArgs(argv);
  if (opts.help) {
    console.log(t("ops.verify.help", { bin }));
    return 0;
  }
  if (opts.errors.length) return usageError(bin, "verify", opts.errors[0]);

  const target = resolveTarget(opts, { localToken: deps.localToken });
  const facts = await collect({ baseUrl: target.baseUrl, token: target.token, opts, fetchImpl: deps.fetchImpl });
  const report = summarize({ baseUrl: target.baseUrl, opts, facts });
  if (opts.json) console.log(JSON.stringify(report, null, 2));
  else console.log(renderHuman(report));
  return report.ok ? 0 : 1;
}

module.exports = {
  ORDER,
  RED,
  OK,
  SCHEMA_VERSION,
  UNREACHABLE,
  checkCommit,
  checkHealth,
  checkMarker,
  checkPage,
  checkVersion,
  collect,
  parseVerifyArgs,
  renderHuman,
  run,
  summarize,
};
