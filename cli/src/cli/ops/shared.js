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

const path = require("path");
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
 * Git Bash (MSYS) on Windows rewrites any argument that starts with a single
 * "/" before node sees it: "/vol4/@appcenter" arrives as
 * "C:/Program Files/Git/vol4/@appcenter" (verified on the real shell). That is
 * right for a path typed for this machine, and wrong for the POSIX paths an
 * ssh / WSL / marker-filter target expects. MSYS_NO_PATHCONV=1 turns the
 * rewriting off, and a doubled leading slash ("//vol4/…") passes untouched.
 *
 * `detectMsys()` answers "is this Git Bash with rewriting on?" from what the
 * shell exports about itself: MSYSTEM, and an EXEPATH ending in \Git\bin.
 * The root prefix it writes is the EXEPATH directory (C:\Program Files\Git\bin
 * → C:/Program Files/Git). On any other shell, or with the escape hatch set,
 * it returns null and a Windows path is refused as what it is.
 */
function detectMsys(env = process.env, platform = process.platform) {
  if (platform !== "win32") return null;
  if (env.MSYS_NO_PATHCONV === "1") return null;
  const exepath = String(env.EXEPATH || "");
  if (!env.MSYSTEM && !exepath) return null;
  if (!/(^|[\\/])git[\\/]bin$/i.test(exepath)) return null;
  const root = path.win32.dirname(exepath).replace(/\\/g, "/").replace(/\/+$/, "");
  return root ? { root } : null;
}

/** Forward slashes, no trailing slash (except for "/" itself). */
function normalizePosixPath(raw) {
  const p = String(raw).replace(/\\/g, "/");
  return p.length > 1 ? p.replace(/\/+$/, "") || "/" : p;
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * A POSIX path from a value a Git Bash may have rewritten.
 *   { value, recoveredFrom? }  usable (recoveredFrom set when the MSYS root
 *                              prefix was stripped and the tail restored);
 *   { error }                  it cannot be a POSIX path.
 * A value without a drive letter passes through (so a Windows-native C:\…
 * path is never taken for a mangled POSIX one). A drive path is recovered only
 * when its prefix is the MSYS root and something follows it.
 */
function repairPosixPath(raw, { msys = detectMsys() } = {}) {
  const value = String(raw);
  const asWindows = value.replace(/\\/g, "/");
  if (/^[A-Za-z]:[\\/]/.test(value)) {
    const root = msys && msys.root;
    const m = root ? new RegExp(`^${escapeRe(root)}/(.*)$`, "i").exec(asWindows) : null;
    if (!m) {
      return { error: `expected a POSIX path starting with "/", got a Windows path: ${value} (on Git Bash use MSYS_NO_PATHCONV=1, or prefix an extra "/")` };
    }
    return { value: normalizePosixPath(`/${m[1]}`), recoveredFrom: value };
  }
  if (!value.startsWith("/")) return { error: `expected a POSIX path starting with "/": ${value}` };
  return { value: normalizePosixPath(value) };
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
  normalizePosixPath,
  repairPosixPath,
  detectMsys,
  parseCommon,
  request,
  resolveTarget,
  splitFlags,
  tokenHeaders,
  usageError,
};
