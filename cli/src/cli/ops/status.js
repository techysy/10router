"use strict";

/**
 * `10router status [--json]` — what is installed, what is running, and which
 * build is answering, in one read-only call.
 *
 * Three version notions live on one machine and drift independently after an
 * upgrade or a hot replace; doctor exists to judge them, this command exists to
 * REPORT them so an agent can:
 *   launcher  — the version of the package this very command was run from
 *   disk      — the on-disk marker the launcher stamps when it starts
 *   server    — /api/version of whatever answers on the port, including the
 *               build identity (commit / buildId) baked in at build time
 * Nothing is judged here except reachability: status is the "look" step,
 * `verify` is the "assert" step.
 */

const { t } = require("../i18n");
const { getDataDir } = require("../cliToken");
const { readDiskVersion } = require("../staleServer");
const { parseCommon, resolveTarget, request, tokenHeaders, usageError } = require("./shared");

const SCHEMA_VERSION = 1;

/** The only part that touches the machine / network. */
async function collectStatus({ baseUrl, token, fetchImpl, timeoutMs = 5000 }) {
  const headers = tokenHeaders(token);
  const [health, version] = await Promise.all([
    request(`${baseUrl}/api/health`, { timeoutMs, fetchImpl }),
    request(`${baseUrl}/api/version`, { headers, timeoutMs, fetchImpl }),
  ]);
  if (!health.reached) return { reachable: false, error: health.error || "unreachable" };
  return {
    reachable: true,
    healthStatus: health.status,
    health: health.json,
    versionStatus: version.status,
    version: version.json,
  };
}

/** Pure: the report contract. */
function summarize({ target, probe, launcherVersion, diskVersion, dataDir }) {
  const v = probe.reachable ? probe.version : null;
  const server = { url: target.baseUrl, reachable: Boolean(probe.reachable) };
  if (!probe.reachable) {
    server.error = probe.error || "unreachable";
  } else {
    server.healthStatus = probe.healthStatus;
    server.health = probe.health;
    server.versionStatus = probe.versionStatus;
    server.version = (v && v.currentVersion) || null;
    server.installChannel = (v && v.installChannel) || null;
    // Null when the server predates build identity (older than this command).
    server.build = (v && v.build) || null;
  }
  return {
    schemaVersion: SCHEMA_VERSION,
    ok: Boolean(probe.reachable && probe.health && probe.health.ok === true),
    launcher: { version: launcherVersion },
    disk: { version: diskVersion },
    dataDir,
    server,
  };
}

function renderHuman(report, { bin = "10router" } = {}) {
  const fmt = (value) => (value === null || value === undefined || value === "" ? "—" : String(value));
  const lines = [
    t("ops.status.title"),
    `  ${t("ops.status.launcher", { version: fmt(report.launcher.version) })}`,
    `  ${t("ops.status.disk", { version: fmt(report.disk.version) })}`,
  ];
  const s = report.server;
  if (!s.reachable) {
    lines.push(`  ${t("ops.status.serverOff", { url: s.url, error: fmt(s.error) })}`);
  } else {
    const b = s.build || {};
    lines.push(
      `  ${t("ops.status.serverOn", {
        url: s.url,
        version: fmt(s.version),
        channel: fmt(s.installChannel),
        commit: b.commit ? b.commit.slice(0, 9) : "—",
        buildId: fmt(b.buildId),
      })}`
    );
    // The local token is never sent off-box, so a remote target without
    // --token answers the version endpoint with a 401 — name the fix.
    if (s.versionStatus === 401 || s.versionStatus === 403) {
      lines.push(`  ${t("ops.status.needsToken", { bin, status: s.versionStatus })}`);
    }
  }
  lines.push(report.ok ? t("ops.status.ok") : t("ops.status.fail"));
  return lines.join("\n");
}

async function run(argv = [], deps = {}) {
  const bin = deps.bin || "10router";
  const opts = parseCommon(argv);
  if (opts.help) {
    console.log(t("ops.status.help", { bin }));
    return 0;
  }
  if (opts.errors.length) return usageError(bin, "status", opts.errors[0]);
  if (opts.rest.length) return usageError(bin, "status", `unknown argument: ${opts.rest[0]}`);

  const target = resolveTarget(opts, { localToken: deps.localToken });
  const probe = await collectStatus({ baseUrl: target.baseUrl, token: target.token, fetchImpl: deps.fetchImpl });
  const report = summarize({
    target,
    probe,
    launcherVersion: deps.launcherVersion || require("../../../package.json").version,
    diskVersion: deps.diskVersion !== undefined ? deps.diskVersion : readDiskVersion(getDataDir()),
    dataDir: deps.dataDir || getDataDir(),
  });
  if (opts.json) console.log(JSON.stringify(report, null, 2));
  else console.log(renderHuman(report, { bin }));
  return report.ok ? 0 : 1;
}

module.exports = {
  SCHEMA_VERSION,
  collectStatus,
  parseCommon,
  renderHuman,
  run,
  summarize,
};
