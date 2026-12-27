"use strict";

/**
 * `10router api <METHOD> <path> [--body <json|@file>] [--json]`
 *
 * One generic call against the gateway's own dashboard API, authenticated with
 * the CLI token the guard already accepts — so an agent can read settings or
 * flip one switch without minting a dashboard session or parsing HTML.
 *
 *   10router api GET  /api/settings
 *   10router api PATCH /api/settings --body '{"meooCheckin":true}'
 *   10router api POST /api/checkin/run --body @run.json
 *
 * Output: the server's body (pretty-printed when it is JSON). With `--json` it
 * is wrapped as `{ schemaVersion, status, ok, body }` so a non-JSON error page
 * or an empty 204 still parses. Exit code follows the HTTP status: 2xx → 0,
 * anything else → 1, usage problem → 2. There is no dry run and no allow-list
 * on purpose — this is the operator's own box and the command they typed.
 */

const fs = require("fs");
const { t } = require("../i18n");
const { normalizeApiPath, parseCommon, resolveTarget, request, tokenHeaders, usageError } = require("./shared");

const SCHEMA_VERSION = 1;
const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
const DEFAULT_TIMEOUT_MS = 30000;

function parseApiArgs(argv) {
  // The common fields ride along (target, token, --json): resolveTarget() reads
  // them off this object, so dropping them would silently ignore --base-url.
  const opts = parseCommon(argv);
  const out = {
    ...opts,
    errors: [...opts.errors],
    method: null,
    path: null,
    body: undefined,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  };
  const positional = [];
  for (let i = 0; i < opts.rest.length; i++) {
    const arg = opts.rest[i];
    if (arg === "--body" || arg === "--data" || arg === "-d") {
      const next = opts.rest[i + 1];
      i += 1;
      if (next === undefined) {
        out.errors.push(`${arg} needs a value`);
        continue;
      }
      out.body = next;
    } else if (arg === "--timeout-ms") {
      const ms = Number.parseInt(opts.rest[i + 1], 10);
      i += 1;
      if (Number.isInteger(ms) && ms > 0) out.timeoutMs = ms;
      else out.errors.push("invalid --timeout-ms");
    } else positional.push(arg);
  }
  if (positional.length !== 2) {
    out.errors.push("expected: api <METHOD> <path>");
    return out;
  }
  const [method, path] = positional;
  if (!METHODS.has(method.toUpperCase())) out.errors.push(`unsupported method: ${method}`);
  else out.method = method.toUpperCase();
  // Must be an absolute path on the target; concatenated (not URL-resolved) so
  // it can never leave the host the operator pointed at.
  const normalized = normalizeApiPath(path);
  if (normalized.error) out.errors.push(normalized.error);
  else {
    out.path = normalized.path;
    if (normalized.recovered) out.pathRecoveredFrom = path;
  }
  return out;
}

/** `@file` reads a body from disk; anything else is used verbatim. JSON is validated up front. */
function resolveBody(raw, { fsImpl = fs } = {}) {
  if (raw === undefined) return { body: undefined };
  let text = raw;
  if (raw.startsWith("@")) {
    const file = raw.slice(1);
    try {
      text = fsImpl.readFileSync(file, "utf8");
    } catch {
      return { error: `cannot read body file: ${file}` };
    }
  }
  if (text.trim() === "") return { body: undefined };
  try {
    JSON.parse(text);
  } catch {
    return { error: "body is not valid JSON (wrap it in quotes to send a string)" };
  }
  return { body: text };
}

function renderHuman(res) {
  if (!res.reached) return null;
  if (res.text === "") return "";
  return res.json !== null ? JSON.stringify(res.json, null, 2) : res.text;
}

async function run(argv = [], deps = {}) {
  const bin = deps.bin || "10router";
  const opts = parseApiArgs(argv);
  if (opts.help) {
    console.log(t("ops.api.help", { bin }));
    return 0;
  }
  if (opts.errors.length) return usageError(bin, "api", opts.errors[0]);
  if (opts.pathRecoveredFrom) {
    console.warn(t("ops.api.pathRecovered", { path: opts.path, raw: opts.pathRecoveredFrom }));
  }

  const body = resolveBody(opts.body, { fsImpl: deps.fsImpl });
  if (body.error) return usageError(bin, "api", body.error);

  const target = resolveTarget(opts, { localToken: deps.localToken });
  const headers = {
    ...(body.body !== undefined ? { "Content-Type": "application/json" } : {}),
    ...tokenHeaders(target.token),
  };
  const res = await request(`${target.baseUrl}${opts.path}`, {
    method: opts.method,
    headers,
    body: body.body,
    timeoutMs: opts.timeoutMs,
    fetchImpl: deps.fetchImpl,
  });

  const ok = Boolean(res.reached && res.status >= 200 && res.status < 300);
  if (opts.json) {
    console.log(
      JSON.stringify(
        { schemaVersion: SCHEMA_VERSION, status: res.reached ? res.status : null, ok, body: res.reached ? res.json ?? res.text : null, error: res.reached ? null : res.error || null },
        null,
        2
      )
    );
  } else if (!res.reached) {
    console.error(t("ops.api.unreachable", { url: target.baseUrl, error: res.error || "" }));
  } else {
    const text = renderHuman(res);
    if (text) console.log(text);
    if (!ok) console.error(t("ops.api.httpError", { status: res.status }));
  }
  // The local token is never sent off-box, so this is the one refusal an agent
  // cannot see coming — name the fix instead of leaving a bare 401.
  if (res.reached && !ok && !target.token && (res.status === 401 || res.status === 403)) {
    console.error(t("ops.api.needsToken", { bin }));
  }
  return ok ? 0 : 1;
}

module.exports = {
  METHODS,
  SCHEMA_VERSION,
  parseApiArgs,
  renderHuman,
  resolveBody,
  run,
};
