"use strict";

/**
 * `10router token` — print the CLI token that authenticates `10router api` /
 * `10router verify` against a server's `/api/*` (the `x-10r-cli-token` the
 * dashboard guard already accepts for local tooling).
 *
 * Default: this machine's token, derived from the two files the local server
 * keeps in its data dir (machine-id + auth/cli-secret). With both
 * `--machine-id` and `--cli-secret` it derives the token for ANOTHER machine —
 * the NAS — from values fetched over ssh, so an agent on a workstation can
 * operate a remote box without a password session.
 *
 * Read-only: nothing is created when the files are missing (the server writes
 * them on first run), and the inputs are never echoed — only the derived token.
 */

const { t } = require("../i18n");
const { deriveCliToken, readLocalCliToken } = require("../cliToken");
const { parseCommon, usageError } = require("./shared");

const SCHEMA_VERSION = 1;

function parseTokenArgs(argv) {
  const opts = parseCommon(argv);
  const out = {
    ...opts,
    errors: [...opts.errors],
    machineId: null,
    cliSecret: null,
  };
  for (let i = 0; i < opts.rest.length; i++) {
    const arg = opts.rest[i];
    const value = () => {
      const next = opts.rest[i + 1];
      i += 1;
      return next === undefined ? "" : next;
    };
    if (arg === "--machine-id") out.machineId = value().trim() || null;
    else if (arg === "--cli-secret") out.cliSecret = value().trim() || null;
    else out.errors.push(`unknown argument: ${arg}`);
  }
  // --base-url / --port are meaningless here (no request is made).
  if (opts.baseUrl || opts.port !== null) out.errors.push("token does not take --base-url / --port");
  if ((out.machineId || out.cliSecret) && !(out.machineId && out.cliSecret)) {
    out.errors.push("--machine-id and --cli-secret must be given together");
  }
  return out;
}

/** Pure: which token, from where. */
function resolveToken({ machineId, cliSecret, localToken }) {
  if (machineId && cliSecret) {
    return { token: deriveCliToken(machineId, cliSecret) || null, source: "args" };
  }
  const token = localToken();
  return { token: token || null, source: token ? "local" : null };
}

/**
 * Human output. stdout carries the token and nothing else — one bare line, so
 * `10router token` composes into a shell variable; where it came from, and the
 * reason there is none, go to stderr.
 */
function printHuman(result) {
  if (!result.token) {
    console.error(t(result.source === "args" ? "ops.token.noneFromArgs" : "ops.token.noneLocal"));
    return;
  }
  console.error(t("ops.token.source", { source: result.source }));
  console.log(result.token);
}

async function run(argv = [], deps = {}) {
  const bin = deps.bin || "10router";
  const opts = parseTokenArgs(argv);
  if (opts.help) {
    console.log(t("ops.token.help", { bin }));
    return 0;
  }
  if (opts.errors.length) return usageError(bin, "token", opts.errors[0]);

  const result = resolveToken({
    machineId: opts.machineId,
    cliSecret: opts.cliSecret,
    localToken: deps.localToken || readLocalCliToken,
  });
  if (opts.json) {
    console.log(JSON.stringify({ schemaVersion: SCHEMA_VERSION, token: result.token, source: result.source }, null, 2));
  } else {
    printHuman(result);
  }
  return result.token ? 0 : 1;
}

module.exports = {
  SCHEMA_VERSION,
  parseTokenArgs,
  printHuman,
  resolveToken,
  run,
};
