"use strict";

/**
 * Shared plumbing for the agent-facing ops commands
 * (`10router status | token | api | verify`).
 *
 * Same contract as `doctor`:
 *   - read-only towards the install: nothing here spawns, heals, kills or stamps;
 *   - `--json` carries IDs, reason codes and raw facts — never translated text —
 *     and is versioned by `schemaVersion`;
 *   - exit code 0 = ok, 1 = a check failed / the server answered with an error,
 *     2 = usage error.
 *
 * Target resolution is the same for every command: `--base-url` or `--port`
 * (default http://127.0.0.1:20128, the npm/desktop port). Credentials come from
 * `--token` or TENROUTER_CLI_TOKEN; on a loopback target the machine's own CLI
 * token is derived when no explicit one is given. It is deliberately NOT sent to
 * a non-loopback host: that token unlocks this machine's dashboard, and a remote
 * box (the NAS) needs its own — `10router token --machine-id … --cli-secret …`.
 */

const { CLI_TOKEN_HEADERS, readLocalCliToken } = require("../cliToken");

const DEFAULT_PORT = 20128;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

function isLoopbackUrl(baseUrl) {
  try {
    return LOOPBACK_HOSTS.has(new URL(baseUrl).hostname);
  } catch {
    return false;
  }
}

/** `--flag value` and `--flag=value` are the same thing; short aliases too. */
function splitFlags(argv, { aliases = {} } = {}) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    let arg = argv[i];
    const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
    if (eq !== -1) {
      out.push(arg.slice(0, eq), arg.slice(eq + 1));
      continue;
    }
    if (aliases[arg]) arg = aliases[arg];
    out.push(arg);
  }
  return out;
}

function normalizeBaseUrl(raw) {
  const url = new URL(raw);
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("not http(s)");
  // URL keeps "/" for an empty path, and a base is joined to a request path
  // ("/api/x") by plain concatenation — so it must never end in a slash.
  return url.origin + url.pathname.replace(/\/+$/, "");
}

/**
 * Strip the flags every ops command understands; everything else is left in
 * `rest` for the command to interpret.
 */
function parseCommon(argv, { aliases = {} } = {}) {
  const opts = {
    rest: [],
    baseUrl: null,
    port: null,
    token: process.env.TENROUTER_CLI_TOKEN || null,
    tokenSource: process.env.TENROUTER_CLI_TOKEN ? "env" : null,
    json: false,
    help: false,
    errors: [],
  };
  const args = splitFlags(argv, { aliases: { "-p": "--port", ...aliases } });
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const value = () => {
      const next = args[i + 1];
      if (next === undefined || (next.startsWith("--") && next.length > 2)) {
        opts.errors.push(`${arg} needs a value`);
        return null;
      }
      i += 1;
      return next;
    };
    if (arg === "--json") opts.json = true;
    else if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg === "--base-url") {
      const raw = value();
      if (raw === null) continue;
      try {
        opts.baseUrl = normalizeBaseUrl(raw);
      } catch {
        opts.errors.push(`invalid --base-url: ${raw}`);
      }
    } else if (arg === "--port") {
      const raw = value();
      if (raw === null) continue;
      const port = Number.parseInt(raw, 10);
      if (Number.isInteger(port) && port > 0 && port < 65536) opts.port = port;
      else opts.errors.push(`invalid --port: ${raw}`);
    } else if (arg === "--token") {
      const token = value();
      if (token === null) continue;
      opts.token = token;
      opts.tokenSource = "flag";
    } else opts.rest.push(arg);
  }
  if (opts.baseUrl && opts.port !== null) opts.errors.push("use either --base-url or --port, not both");
  return opts;
}

/**
 * A request path is an absolute path on the target: one leading "/", no
 * control characters. Two shell quirks are repaired rather than rejected,
 * because neither can ever mean anything else here:
 *   - Git Bash (MSYS) rewrites a leading "/api/x" into
 *     "C:/Program Files/Git/api/x" before node sees it. The tail from "/api/"
 *     onwards is what was typed; anything else under a drive letter is an error
 *     that names the escape hatch.
 *   - the documented escape, "//api/x", reaches us with both slashes.
 */
function normalizeApiPath(raw) {
  const value = String(raw);
  if (/^\/{2,}(?!\/)/.test(value)) return { path: `/${value.replace(/^\/+/, "")}`, recovered: true };
  if (/^[A-Za-z]:[\\/]/.test(value)) {
    const mangled = /^[A-Za-z]:[\\/].*?[\\/]api[\\/](.*)$/.exec(value);
    if (!mangled) {
      return {
        error: `path looks like a Windows path (Git Bash rewrites a leading "/"; use MSYS_NO_PATHCONV=1 or a double leading slash): ${value}`,
      };
    }
    return { path: `/api/${mangled[1].replace(/\\/g, "/")}`, recovered: true };
  }
  if (!value.startsWith("/") || /[\x00-\x1f\x7f]/.test(value)) {
    return { error: `path must start with a single "/": ${value}` };
  }
  return { path: value, recovered: false };
}

/** Final target: URL plus the credential we are willing to send to it. */
function resolveTarget(opts, { localToken = readLocalCliToken } = {}) {
  const baseUrl = opts.baseUrl || `http://127.0.0.1:${opts.port || DEFAULT_PORT}`;
  if (opts.token) return { baseUrl, token: opts.token, tokenSource: opts.tokenSource };
  if (isLoopbackUrl(baseUrl)) {
    const token = localToken();
    return { baseUrl, token, tokenSource: token ? "local" : null };
  }
  return { baseUrl, token: null, tokenSource: null };
}

function tokenHeaders(token) {
  return token ? Object.fromEntries(CLI_TOKEN_HEADERS.map((h) => [h, token])) : {};
}

/**
 * One HTTP call. Never throws for an HTTP-level outcome: the caller decides
 * what a 401 or a 307 means. A network failure resolves to `{ reached: false }`.
 * `redirect: "manual"` so a login redirect is reported, not followed.
 */
async function request(url, { method = "GET", headers = {}, body, timeoutMs = 15000, fetchImpl = globalThis.fetch } = {}) {
  if (typeof fetchImpl !== "function") return { reached: false, error: "fetch unavailable" };
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const res = await fetchImpl(url, {
      method,
      headers,
      body,
      signal: controller ? controller.signal : undefined,
      redirect: "manual",
      cache: "no-store",
    });
    const text = method === "HEAD" ? "" : await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { reached: true, status: res.status, ok: res.ok, text, json };
  } catch (err) {
    return { reached: false, error: err?.name === "AbortError" ? `timeout after ${timeoutMs}ms` : String(err?.message || err) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function usageError(bin, command, message) {
  console.error(`usage error: ${message} (see: ${bin} ${command} --help)`);
  return 2;
}

module.exports = {
  DEFAULT_PORT,
  LOOPBACK_HOSTS,
  isLoopbackUrl,
  normalizeApiPath,
  normalizeBaseUrl,
  parseCommon,
  request,
  resolveTarget,
  splitFlags,
  tokenHeaders,
  usageError,
};
