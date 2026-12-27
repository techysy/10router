/**
 * `10router status | token | api | verify` — the agent-facing ops surface.
 *
 * Same hermetic rules as doctor.test.js: no real port, no real data dir, every
 * machine-touching dependency injected. What is locked down here:
 *   - the credential rule: the machine's own CLI token is only ever sent to a
 *     loopback target; a remote box needs an explicit --token;
 *   - the report contract: `--json` is versioned, carries IDs / reason codes /
 *     raw facts and no translated text; exit 0 ok · 1 failed · 2 usage error;
 *   - every (check, reason) has a string in ALL THREE locales and every
 *     placeholder is satisfied by the facts the check produces;
 *   - the commands stay read-only and stay loadable without api/client.js
 *     (http stack + native machine-id binding) — they are diagnostics, and
 *     must work when the rest of the launcher is broken.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync, mkdirSync, writeFileSync, readdirSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";

const require = createRequire(import.meta.url);
const LANGS = ["en", "zh-CN", "zh-TW"];
const abs = (rel) => fileURLToPath(new URL(`../../${rel}`, import.meta.url));
const CLI_DIR = abs("cli");
const CLI = abs("cli/cli.js");
const dict = (lang) => JSON.parse(readFileSync(abs(`cli/src/cli/i18n/locales/${lang}/core.json`), "utf8"));
const NO_CJK = /[\u3040-\u30ff\u4e00-\u9fff]/;
const RAW_KEY = /\bops\.[a-z]+\.[a-zA-Z.-]+/;
const PLACEHOLDER = /\{[a-zA-Z]+\}/;

const originalLang = process.env.TENROUTER_LANG;
const originalEnvToken = process.env.TENROUTER_CLI_TOKEN;
const originalDataDir = process.env.DATA_DIR;
afterAll(() => {
  for (const [name, value] of [
    ["TENROUTER_LANG", originalLang],
    ["TENROUTER_CLI_TOKEN", originalEnvToken],
    ["DATA_DIR", originalDataDir],
  ]) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

/** The ops modules capture `t` at require time, so reload them per language. */
function loadOps(lang) {
  process.env.TENROUTER_LANG = lang;
  for (const key of Object.keys(require.cache)) {
    const k = key.replace(/\\/g, "/");
    if (k.includes("/cli/src/cli/ops/") || k.includes("/cli/src/cli/i18n/")) delete require.cache[key];
  }
  return require("../../cli/src/cli/ops/index.js").COMMANDS;
}

const cliToken = require("../../cli/src/cli/cliToken.js");
const ops = loadOps("en");
const { status, token, api, verify } = ops;
const shared = require("../../cli/src/cli/ops/shared.js");

beforeEach(() => {
  delete process.env.TENROUTER_CLI_TOKEN;
});

/** Console capture: everything a command printed, split by stream. */
function capture(fn) {
  const out = { log: [], error: [], warn: [] };
  const spies = ["log", "error", "warn"].map((name) => vi.spyOn(console, name));
  for (const [name, spy] of [["log", spies[0]], ["error", spies[1]], ["warn", spies[2]]]) {
    spy.mockImplementation((line) => out[name].push(String(line)));
  }
  const restore = () => spies.forEach((s) => s.mockRestore());
  return { out, restore, run: async () => { try { return await fn(); } finally { restore(); } } };
}

/**
 * A fetch stand-in. `route(url, init)` returns `{ status, text }`, or throws.
 * Every call is recorded so tests can assert on headers.
 */
function fakeFetch(route) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    const hit = route(String(url), init);
    if (hit instanceof Error) throw hit;
    return {
      status: hit.status,
      ok: hit.status >= 200 && hit.status < 300,
      text: async () => hit.text ?? "",
    };
  };
  return { fetchImpl, calls };
}

const json = (status, body) => ({ status, text: JSON.stringify(body) });

/** Routes by pathname; anything unlisted is a 404. */
function byPath(table) {
  return fakeFetch((url) => table[new URL(url).pathname] ?? { status: 404, text: "" });
}

const HEALTHY = {
  "/api/health": json(200, { ok: true }),
  "/api/version": json(200, {
    currentVersion: "1.9.0-test.3",
    installChannel: "cli",
    build: { commit: "72b1ae5cd0ab", dirty: false, builtAt: "2026-12-28T00:00:00.000Z", buildId: "Bld1" },
  }),
  "/login": { status: 200, text: "<html>login</html>" },
  "/dashboard": { status: 307, text: "" },
  "/api/build/marker": json(200, { supported: true, found: true, matched: ["/_next/static/chunks/a.js"], scanned: 12 }),
};
const VERSION_BODY = JSON.parse(HEALTHY["/api/version"].text);

const tokenHeaderOf = (call) => call.init.headers?.["x-10r-cli-token"];

// ---------------------------------------------------------------------------
// shared — target resolution and the credential rule
// ---------------------------------------------------------------------------

describe("ops shared — argument plumbing", () => {
  it("accepts --flag=value and short aliases", () => {
    expect(shared.splitFlags(["--port=9999", "-p", "1"])).toEqual(["--port", "9999", "-p", "1"]);
    expect(shared.parseCommon(["-p", "9999"]).port).toBe(9999);
    expect(shared.parseCommon(["--port=9999"]).port).toBe(9999);
  });

  it("defaults to no explicit target; the command decides the default port", () => {
    const opts = shared.parseCommon([]);
    expect(opts).toMatchObject({ baseUrl: null, port: null, token: null, tokenSource: null, json: false, help: false, errors: [] });
    expect(shared.resolveTarget(opts, { localToken: () => null }).baseUrl).toBe(`http://127.0.0.1:${shared.DEFAULT_PORT}`);
  });

  it("normalizes --base-url and refuses both selectors at once", () => {
    // A base with no path must join to "/api/x" without a double slash.
    expect(shared.normalizeBaseUrl("http://192.168.31.101:20127") + "/api/x").toBe("http://192.168.31.101:20127/api/x");
    expect(shared.normalizeBaseUrl("http://192.168.31.101:20127///")).toBe("http://192.168.31.101:20127");
    expect(shared.normalizeBaseUrl("http://nas.local:20127/v1?x=1#frag")).toBe("http://nas.local:20127/v1");
    expect(shared.normalizeBaseUrl("http://[::1]:20128")).toBe("http://[::1]:20128");
    expect(() => shared.normalizeBaseUrl("ftp://x")).toThrow();
    expect(shared.parseCommon(["--base-url", "http://nas:1", "--port", "2"]).errors).toEqual([
      "use either --base-url or --port, not both",
    ]);
    expect(shared.parseCommon(["--base-url", "nope"]).errors[0]).toContain("invalid --base-url");
  });

  it("flags a missing value instead of swallowing the next flag", () => {
    expect(shared.parseCommon(["--token", "--json"]).errors).toEqual(["--token needs a value"]);
    expect(shared.parseCommon(["--port"]).errors).toEqual(["--port needs a value"]);
    for (const bad of ["0", "-1", "abc", "70000"]) {
      expect(shared.parseCommon(["--port", bad]).errors[0]).toContain("invalid --port");
    }
  });

  it("takes the token from --token or TENROUTER_CLI_TOKEN, flag wins", () => {
    expect(shared.parseCommon(["--token", "T"]).tokenSource).toBe("flag");
    process.env.TENROUTER_CLI_TOKEN = "E";
    expect(shared.parseCommon([])).toMatchObject({ token: "E", tokenSource: "env" });
    expect(shared.parseCommon(["--token", "T"])).toMatchObject({ token: "T", tokenSource: "flag" });
  });
});

describe("ops shared — the local CLI token never leaves the machine", () => {
  const localToken = () => "LOCAL-TOKEN";
  const loopbacks = ["http://127.0.0.1:20128", "http://localhost:20127", "http://[::1]:20128", "http://LOCALHOST:20128"];
  const remotes = [
    "http://192.168.31.101:20127",
    "http://nas.local:20127",
    "http://127.0.0.1.nip.io:20128",
    "http://localhost.evil.example:20128",
    "https://router.example.com",
  ];

  it.each(loopbacks)("derives the local token for %s", (baseUrl) => {
    const target = shared.resolveTarget({ baseUrl, port: null, token: null, tokenSource: null }, { localToken });
    expect(target).toMatchObject({ baseUrl, token: "LOCAL-TOKEN", tokenSource: "local" });
  });

  it.each(remotes)("sends NO credential to %s unless one is given explicitly", (baseUrl) => {
    const bare = shared.resolveTarget({ baseUrl, port: null, token: null, tokenSource: null }, { localToken });
    expect(bare).toMatchObject({ token: null, tokenSource: null });
    const explicit = shared.resolveTarget({ baseUrl, port: null, token: "REMOTE-TOKEN", tokenSource: "flag" }, { localToken });
    expect(explicit).toMatchObject({ token: "REMOTE-TOKEN", tokenSource: "flag" });
  });

  it("an explicit token is used verbatim on loopback too", () => {
    const target = shared.resolveTarget({ baseUrl: "http://127.0.0.1:20128", port: null, token: "T", tokenSource: "env" }, { localToken });
    expect(target).toMatchObject({ token: "T", tokenSource: "env" });
  });

  it("no local token is no error — the call is just made unauthenticated", () => {
    const target = shared.resolveTarget({ baseUrl: "http://127.0.0.1:20128", port: null, token: null, tokenSource: null }, { localToken: () => null });
    expect(target).toMatchObject({ token: null, tokenSource: null });
    expect(shared.tokenHeaders(null)).toEqual({});
  });

  it("sends the token under both the current and the legacy header", () => {
    expect(shared.tokenHeaders("T")).toEqual({ "x-10r-cli-token": "T", "x-9r-cli-token": "T" });
  });
});

describe("ops shared — request()", () => {
  it("returns status / text / parsed json and never follows redirects itself", async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({ status: 307, text: "" }));
    const res = await shared.request("http://127.0.0.1:1/login", { fetchImpl });
    expect(res).toMatchObject({ reached: true, status: 307, ok: false, text: "", json: null });
    expect(calls[0].init).toMatchObject({ method: "GET", redirect: "manual", cache: "no-store" });
  });

  it("parses JSON when the body is JSON, leaves it null otherwise", async () => {
    const jsonRes = await shared.request("http://127.0.0.1:1/a", { fetchImpl: fakeFetch(() => json(200, { a: 1 })).fetchImpl });
    expect(jsonRes.json).toEqual({ a: 1 });
    const htmlRes = await shared.request("http://127.0.0.1:1/b", { fetchImpl: fakeFetch(() => ({ status: 200, text: "<html>" })).fetchImpl });
    expect(htmlRes.json).toBeNull();
    expect(htmlRes.text).toBe("<html>");
  });

  it("a network failure resolves to reached:false with the cause — it never throws", async () => {
    const { fetchImpl } = fakeFetch(() => new Error("ECONNREFUSED"));
    expect(await shared.request("http://127.0.0.1:1/a", { fetchImpl })).toMatchObject({ reached: false, error: "ECONNREFUSED" });
    expect(await shared.request("http://127.0.0.1:1/a", { fetchImpl: null })).toEqual({ reached: false, error: "fetch unavailable" });
  });

  it("names a timeout as such", async () => {
    const err = new Error("The operation was aborted");
    err.name = "AbortError";
    expect(await shared.request("http://127.0.0.1:1/a", { fetchImpl: fakeFetch(() => err).fetchImpl })).toMatchObject({
      reached: false,
      error: "timeout after 15000ms",
    });
  });

  it("does not read a body for HEAD", async () => {
    const { fetchImpl } = fakeFetch(() => ({ status: 200, text: "should not be read" }));
    expect(await shared.request("http://127.0.0.1:1/a", { method: "HEAD", fetchImpl })).toMatchObject({ text: "" });
  });
});

describe("ops shared — request paths survive the shell", () => {
  it("keeps a well-formed path as-is", () => {
    expect(shared.normalizeApiPath("/api/version")).toEqual({ path: "/api/version", recovered: false });
    expect(shared.normalizeApiPath("/api/build/marker?needle=a&path=b").path).toBe("/api/build/marker?needle=a&path=b");
  });

  it("repairs the two Git Bash forms of a leading slash", () => {
    // MSYS leaves the documented "//" escape alone…
    expect(shared.normalizeApiPath("//api/version")).toEqual({ path: "/api/version", recovered: true });
    // …and rewrites a single slash into "<msys root>/api/version" before node sees it.
    expect(shared.normalizeApiPath("C:/Program Files/Git/api/settings")).toEqual({ path: "/api/settings", recovered: true });
    expect(shared.normalizeApiPath("D:\\msys64\\api\\v1/models").path).toBe("/api/v1/models");
  });

  it("refuses anything else that is not an absolute path, and says why", () => {
    for (const bad of ["api/version", "", "/api/ver\u0000sion", "/api/x\n"]) {
      expect(shared.normalizeApiPath(bad).error, bad).toContain('path must start with a single "/"');
    }
    const mangled = shared.normalizeApiPath("C:/Program Files/Git/v1/models");
    expect(mangled.error).toContain("MSYS_NO_PATHCONV=1");
    expect(mangled.path).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// cliToken — the shared formula, read-only
// ---------------------------------------------------------------------------

describe("cliToken", () => {
  let tmp;
  beforeEach(() => {
    tmp = mkdtempSync(path.join(tmpdir(), "10router-ops-"));
    process.env.DATA_DIR = tmp;
  });
  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("derives the same 16 hex chars the server computes from the two files", () => {
    const derived = cliToken.deriveCliToken("machine", "secret");
    expect(derived).toMatch(/^[0-9a-f]{16}$/);
    expect(derived).toBe(cliToken.deriveCliToken("machine", "secret"));
    expect(cliToken.deriveCliToken("machine", "other")).not.toBe(derived);
    // Never a token from half a secret.
    expect(cliToken.deriveCliToken("", "secret")).toBe("");
    expect(cliToken.deriveCliToken("machine", "")).toBe("");
  });

  it("readLocalCliToken is null before the first run and creates nothing", () => {
    expect(cliToken.readLocalCliToken()).toBeNull();
    expect(existsSync(tmp) ? readdirSync(tmp) : []).toEqual([]);
  });

  it("readLocalCliToken reads both files and trims them", () => {
    mkdirSync(path.join(tmp, "auth"));
    writeFileSync(path.join(tmp, "machine-id"), "machine\n");
    writeFileSync(path.join(tmp, "auth", "cli-secret"), "  secret \n");
    expect(cliToken.readLocalCliToken()).toBe(cliToken.deriveCliToken("machine", "secret"));
    // One file missing is still null, still no write.
    rmSync(path.join(tmp, "auth"), { recursive: true });
    expect(cliToken.readLocalCliToken()).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// token
// ---------------------------------------------------------------------------

describe("token — argument parsing", () => {
  it("takes no target and no positional argument", () => {
    expect(token.parseTokenArgs([])).toMatchObject({ json: false, help: false, errors: [], machineId: null, cliSecret: null });
    expect(token.parseTokenArgs(["--base-url", "http://x"]).errors).toEqual(["token does not take --base-url / --port"]);
    expect(token.parseTokenArgs(["--port", "1"]).errors[0]).toContain("--base-url");
    expect(token.parseTokenArgs(["extra"]).errors).toEqual(["unknown argument: extra"]);
  });

  it("--machine-id and --cli-secret go together", () => {
    expect(token.parseTokenArgs(["--machine-id", "m"]).errors).toEqual(["--machine-id and --cli-secret must be given together"]);
    expect(token.parseTokenArgs(["--cli-secret", "s"]).errors).toEqual(["--machine-id and --cli-secret must be given together"]);
    expect(token.parseTokenArgs(["--machine-id", "m", "--cli-secret", "s"])).toMatchObject({ machineId: "m", cliSecret: "s", errors: [] });
  });
});

describe("token — resolution", () => {
  it("prefers the explicit pair, falls back to this machine, and says which", () => {
    expect(token.resolveToken({ machineId: "m", cliSecret: "s", localToken: () => "LOCAL" })).toEqual({
      token: cliToken.deriveCliToken("m", "s"),
      source: "args",
    });
    expect(token.resolveToken({ machineId: null, cliSecret: null, localToken: () => "LOCAL" })).toEqual({ token: "LOCAL", source: "local" });
    expect(token.resolveToken({ machineId: null, cliSecret: null, localToken: () => null })).toEqual({ token: null, source: null });
  });

  it("prints the token as one bare stdout line; the source note goes to stderr", async () => {
    const cap = capture(() => token.run([], { localToken: () => "LOCAL" }));
    const code = await cap.run();
    expect(code).toBe(0);
    expect(cap.out.log).toEqual(["LOCAL"]);
    expect(cap.out.error).toHaveLength(1);
    expect(cap.out.error[0]).toContain("local");
  });

  it("exit 1 with a reason when there is nothing to print", async () => {
    const cap = capture(() => token.run([], { localToken: () => null }));
    expect(await cap.run()).toBe(1);
    expect(cap.out.log).toEqual([]);
    expect(cap.out.error[0]).toContain("No local token");
    expect(cap.out.error[0]).not.toMatch(RAW_KEY);
  });

  it("--json is the versioned envelope", async () => {
    const cap = capture(() => token.run(["--json", "--machine-id", "m", "--cli-secret", "s"]));
    expect(await cap.run()).toBe(0);
    expect(JSON.parse(cap.out.log[0])).toEqual({ schemaVersion: 1, token: cliToken.deriveCliToken("m", "s"), source: "args" });
  });

  it("usage error exits 2 before touching anything", async () => {
    const cap = capture(() => token.run(["--machine-id", "m"], { localToken: () => { throw new Error("must not be called"); } }));
    expect(await cap.run()).toBe(2);
    expect(cap.out.error[0]).toContain("usage error:");
  });
});

// ---------------------------------------------------------------------------
// api
// ---------------------------------------------------------------------------

describe("api — argument parsing", () => {
  it("takes a method and a path", () => {
    expect(api.parseApiArgs(["get", "/api/settings"])).toMatchObject({ method: "GET", path: "/api/settings", errors: [], body: undefined });
    expect(api.parseApiArgs(["POST", "/api/x", "--body", "{}", "--timeout-ms", "5"])).toMatchObject({
      method: "POST",
      path: "/api/x",
      body: "{}",
      timeoutMs: 5,
    });
    expect(api.parseApiArgs(["POST", "/api/x", "--body=@run.json"]).body).toBe("@run.json");
    expect(api.parseApiArgs(["POST", "/api/x", "-d", "1"]).body).toBe("1");
  });

  it("rejects what it cannot send", () => {
    expect(api.parseApiArgs([]).errors).toEqual(["expected: api <METHOD> <path>"]);
    expect(api.parseApiArgs(["GET"]).errors).toEqual(["expected: api <METHOD> <path>"]);
    expect(api.parseApiArgs(["GET", "/a", "extra"]).errors).toEqual(["expected: api <METHOD> <path>"]);
    expect(api.parseApiArgs(["TRACE", "/a"]).errors[0]).toContain("unsupported method");
    expect(api.parseApiArgs(["GET", "/a", "--body"]).errors[0]).toContain("--body needs a value");
    expect(api.parseApiArgs(["GET", "/a", "--timeout-ms", "0"]).errors[0]).toContain("invalid --timeout-ms");
    expect(api.parseApiArgs(["GET", "relative"]).errors[0]).toContain('path must start with a single "/"');
  });

  it("repairs a Git Bash path and remembers what the shell did to it", () => {
    const opts = api.parseApiArgs(["GET", "C:/Program Files/Git/api/version"]);
    expect(opts).toMatchObject({ path: "/api/version", pathRecoveredFrom: "C:/Program Files/Git/api/version", errors: [] });
    expect(api.parseApiArgs(["GET", "/api/version"]).pathRecoveredFrom).toBeUndefined();
  });

  it("keeps --base-url / --token on the parsed options — resolveTarget() reads them there", () => {
    // Dropping them once made `api --base-url <nas> --token <t>` quietly talk to
    // 127.0.0.1 with the local token instead.
    const opts = api.parseApiArgs(["GET", "/api/settings", "--base-url", "http://192.168.31.101:20127/", "--token", "REMOTE"]);
    expect(opts).toMatchObject({ baseUrl: "http://192.168.31.101:20127", token: "REMOTE", tokenSource: "flag", errors: [] });
  });
});

describe("api — body", () => {
  it("is optional, must be JSON, and may come from a file", () => {
    expect(api.resolveBody(undefined)).toEqual({ body: undefined });
    expect(api.resolveBody("   ")).toEqual({ body: undefined });
    expect(api.resolveBody('{"a":1}')).toEqual({ body: '{"a":1}' });
    expect(api.resolveBody("{oops").error).toContain("not valid JSON");
    const file = path.join(tmpdir(), `10router-ops-body-${process.pid}.json`);
    writeFileSync(file, '["x"]\n');
    try {
      expect(api.resolveBody(`@${file}`)).toEqual({ body: '["x"]\n' });
    } finally {
      rmSync(file, { force: true });
    }
    expect(api.resolveBody("@/definitely/missing.json").error).toContain("cannot read body file");
  });
});

describe("api — calls", () => {
  it("prints a JSON body pretty-printed and exits 0 on 2xx", async () => {
    const { fetchImpl, calls } = byPath({ "/api/settings": json(200, { b: 2, a: 1 }) });
    const cap = capture(() => api.run(["GET", "/api/settings"], { fetchImpl, localToken: () => null }));
    expect(await cap.run()).toBe(0);
    expect(calls[0]).toMatchObject({ url: "http://127.0.0.1:20128/api/settings" });
    expect(calls[0].init.method).toBe("GET");
    expect(calls[0].init.body).toBeUndefined();
    expect(cap.out.log).toEqual([JSON.stringify({ b: 2, a: 1 }, null, 2)]);
  });

  it("sends the method, the JSON content type and the body", async () => {
    const { fetchImpl, calls } = byPath({ "/api/settings": json(200, {}) });
    expect(await api.run(["PATCH", "/api/settings", "--body", '{"meooCheckin":true}'], { fetchImpl, localToken: () => null })).toBe(0);
    expect(calls[0].init).toMatchObject({
      method: "PATCH",
      body: '{"meooCheckin":true}',
      headers: { "Content-Type": "application/json" },
    });
  });

  it("attaches the local token on loopback and nothing off-box", async () => {
    const local = byPath({ "/api/settings": json(200, {}) });
    await api.run(["GET", "/api/settings"], { fetchImpl: local.fetchImpl, localToken: () => "LOCAL" });
    expect(local.calls[0].init.headers).toEqual({ "x-10r-cli-token": "LOCAL", "x-9r-cli-token": "LOCAL" });

    const remote = byPath({ "/api/settings": json(401, { error: "Unauthorized" }) });
    const cap = capture(() => api.run(["GET", "/api/settings", "--base-url", "http://192.168.31.101:20127"], { fetchImpl: remote.fetchImpl, localToken: () => "LOCAL" }));
    expect(await cap.run()).toBe(1);
    expect(remote.calls[0].url).toBe("http://192.168.31.101:20127/api/settings");
    expect(remote.calls[0].init.headers).toEqual({});
    // The one refusal an agent cannot see coming is named, with the fix.
    expect(cap.out.error.join("\n")).toContain("--token");
  });

  it("an explicit token reaches a remote box", async () => {
    const { fetchImpl, calls } = byPath({ "/api/settings": json(200, {}) });
    expect(
      await api.run(["GET", "/api/settings", "--base-url", "http://192.168.31.101:20127", "--token", "REMOTE"], { fetchImpl, localToken: () => "LOCAL" })
    ).toBe(0);
    expect(calls[0].url).toBe("http://192.168.31.101:20127/api/settings");
    expect(tokenHeaderOf(calls[0])).toBe("REMOTE");
  });

  it("exit 1 on an HTTP error, and the server's explanation is still shown", async () => {
    const { fetchImpl } = byPath({ "/api/settings": json(500, { error: "boom" }) });
    const cap = capture(() => api.run(["GET", "/api/settings"], { fetchImpl, localToken: () => null }));
    expect(await cap.run()).toBe(1);
    expect(cap.out.log[0]).toContain("boom");
    expect(cap.out.error[0]).toContain("500");
  });

  it("exit 1 with the cause when the server is not there", async () => {
    const { fetchImpl } = fakeFetch(() => new Error("fetch failed"));
    const cap = capture(() => api.run(["GET", "/api/settings"], { fetchImpl, localToken: () => null }));
    expect(await cap.run()).toBe(1);
    expect(cap.out.error[0]).toContain("fetch failed");
    expect(cap.out.error.join("\n")).not.toMatch(RAW_KEY);
  });

  it("a 204 prints nothing and is a success", async () => {
    const { fetchImpl } = byPath({ "/api/x": { status: 204, text: "" } });
    const cap = capture(() => api.run(["DELETE", "/api/x"], { fetchImpl, localToken: () => null }));
    expect(await cap.run()).toBe(0);
    expect(cap.out.log).toEqual([]);
  });

  it("--json wraps any outcome so an error page or an empty body still parses", async () => {
    const ok = capture(() => api.run(["GET", "/api/settings", "--json"], { fetchImpl: byPath({ "/api/settings": json(200, { a: 1 }) }).fetchImpl, localToken: () => null }));
    await ok.run();
    expect(JSON.parse(ok.out.log[0])).toEqual({ schemaVersion: 1, status: 200, ok: true, body: { a: 1 }, error: null });

    const html = capture(() =>
      api.run(["GET", "/api/x", "--json"], { fetchImpl: byPath({ "/api/x": { status: 502, text: "<html>bad</html>" } }).fetchImpl, localToken: () => null })
    );
    expect(await html.run()).toBe(1);
    expect(JSON.parse(html.out.log[0])).toEqual({ schemaVersion: 1, status: 502, ok: false, body: "<html>bad</html>", error: null });

    const down = capture(() => api.run(["GET", "/api/x", "--json"], { fetchImpl: fakeFetch(() => new Error("fetch failed")).fetchImpl, localToken: () => null }));
    expect(await down.run()).toBe(1);
    expect(JSON.parse(down.out.log[0])).toMatchObject({ status: null, ok: false, body: null, error: "fetch failed" });
  });

  it("requests the repaired path and says so on stderr", async () => {
    const { fetchImpl, calls } = byPath({ "/api/version": json(200, {}) });
    const cap = capture(() => api.run(["GET", "C:/Program Files/Git/api/version"], { fetchImpl, localToken: () => null }));
    expect(await cap.run()).toBe(0);
    expect(calls[0].url).toBe("http://127.0.0.1:20128/api/version");
    expect(cap.out.log).toEqual(["{}"]);
    expect(cap.out.warn[0]).toContain("/api/version");
  });

  it("usage error exits 2 before any request", async () => {
    const { fetchImpl, calls } = byPath({});
    const cap = capture(() => api.run(["GET", "/a", "/b"], { fetchImpl, localToken: () => null }));
    expect(await cap.run()).toBe(2);
    expect(calls).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// status
// ---------------------------------------------------------------------------

describe("status — report contract", () => {
  const target = { baseUrl: "http://127.0.0.1:20128", token: "LOCAL", tokenSource: "local" };
  const base = { target, launcherVersion: "1.8.9", diskVersion: "1.9.0-test.2", dataDir: "D:\\data" };

  it("reports the three versions and the build identity when the server answers", async () => {
    const probe = await status.collectStatus({ baseUrl: target.baseUrl, token: "LOCAL", fetchImpl: byPath(HEALTHY).fetchImpl });
    const report = status.summarize({ ...base, probe });
    expect(report).toEqual({
      schemaVersion: 1,
      ok: true,
      launcher: { version: "1.8.9" },
      disk: { version: "1.9.0-test.2" },
      dataDir: "D:\\data",
      server: {
        url: "http://127.0.0.1:20128",
        reachable: true,
        healthStatus: 200,
        health: { ok: true },
        versionStatus: 200,
        version: "1.9.0-test.3",
        installChannel: "cli",
        build: VERSION_BODY.build,
      },
    });
    expect(JSON.stringify(report)).not.toMatch(NO_CJK);
  });

  it("build is null — not a guess — on a server without build identity", async () => {
    const probe = await status.collectStatus({
      baseUrl: target.baseUrl,
      token: "LOCAL",
      fetchImpl: byPath({ "/api/health": json(200, { ok: true }), "/api/version": json(200, { currentVersion: "1.8.9" }) }).fetchImpl,
    });
    const report = status.summarize({ ...base, probe });
    expect(report.server).toMatchObject({ version: "1.8.9", installChannel: null, build: null });
    expect(report.ok).toBe(true);
  });

  it("not ok when unreachable, or reachable but unhealthy", async () => {
    const down = status.summarize({ ...base, probe: { reachable: false, error: "fetch failed" } });
    expect(down).toMatchObject({ ok: false, server: { reachable: false, error: "fetch failed" } });
    expect(down.server.version).toBeUndefined();

    const sick = status.summarize({
      ...base,
      probe: { reachable: true, healthStatus: 503, health: { ok: false }, versionStatus: 200, version: { currentVersion: "1.9.0" } },
    });
    expect(sick.ok).toBe(false);
  });

  it("run exits 1 and prints the cause when nothing answers", async () => {
    const { fetchImpl } = fakeFetch(() => new Error("fetch failed"));
    const cap = capture(() => status.run([], { fetchImpl, launcherVersion: "1.8.9", diskVersion: "1.9.0-test.2", dataDir: "D:\\data", localToken: () => null }));
    expect(await cap.run()).toBe(1);
    expect(cap.out.log.join("\n")).toContain("not reachable");
    expect(cap.out.log.join("\n")).not.toMatch(RAW_KEY);
  });

  it("run --json is the report", async () => {
    const { fetchImpl, calls } = byPath(HEALTHY);
    const cap = capture(() => status.run(["--json"], { fetchImpl, launcherVersion: "1.8.9", diskVersion: null, dataDir: "D", localToken: () => "LOCAL" }));
    expect(await cap.run()).toBe(0);
    expect(JSON.parse(cap.out.log[0])).toMatchObject({ schemaVersion: 1, ok: true, launcher: { version: "1.8.9" }, disk: { version: null } });
    // Token goes to the authenticated endpoint only.
    expect(tokenHeaderOf(calls.find((c) => c.url.endsWith("/api/version")))).toBe("LOCAL");
    expect(tokenHeaderOf(calls.find((c) => c.url.endsWith("/api/health")))).toBeUndefined();
  });

  it("a positional argument is a usage error", async () => {
    const cap = capture(() => status.run(["extra"], { fetchImpl: null, localToken: () => null }));
    expect(await cap.run()).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// verify — decision table
// ---------------------------------------------------------------------------

const SHA = "72b1ae5cd0ab";
const cases = [
  // --- health -------------------------------------------------------------
  { name: "health: unreachable", run: () => verify.checkHealth({ reached: false }), status: "red", reason: "unreachable" },
  { name: "health: 503 is red", run: () => verify.checkHealth({ reached: true, status: 503, json: { ok: false } }), status: "red", reason: "not-ok" },
  { name: "health: non-JSON body is red", run: () => verify.checkHealth({ reached: true, status: 200, json: null }), status: "red", reason: "not-ok" },
  { name: "health: 200 without ok:true is red", run: () => verify.checkHealth({ reached: true, status: 200, json: { ok: "yes" } }), status: "red", reason: "not-ok" },
  { name: "health: ok", run: () => verify.checkHealth({ reached: true, status: 200, json: { ok: true } }), status: "ok", reason: "ok" },

  // --- version ------------------------------------------------------------
  { name: "version: 401 from a remote box without --token", run: () => verify.checkVersion({ version: null, expected: null, status: 401 }), status: "red", reason: "refused" },
  { name: "version: the token that was sent was rejected", run: () => verify.checkVersion({ version: null, expected: null, status: 401, tokenSent: true }), status: "red", reason: "bad-token" },
  { name: "version: no version reported", run: () => verify.checkVersion({ version: null, expected: null, status: 200 }), status: "red", reason: "no-server-version" },
  { name: "version: fact only when nothing is expected", run: () => verify.checkVersion({ version: "1.9.0", expected: null, status: 200 }), status: "ok", reason: "ok" },
  { name: "version: mismatch", run: () => verify.checkVersion({ version: "1.8.9", expected: "1.9.0", status: 200 }), status: "red", reason: "mismatch" },
  { name: "version: match", run: () => verify.checkVersion({ version: "1.9.0", expected: "1.9.0", status: 200 }), status: "ok", reason: "ok" },

  // --- commit -------------------------------------------------------------
  { name: "commit: older server, no identity", run: () => verify.checkCommit({ build: null, expectedSha: SHA, versionStatus: 200 }), status: "red", reason: "no-build-info" },
  { name: "commit: endpoint refused", run: () => verify.checkCommit({ build: null, expectedSha: SHA, versionStatus: 401 }), status: "red", reason: "refused" },
  { name: "commit: token rejected", run: () => verify.checkCommit({ build: null, expectedSha: SHA, versionStatus: 403, tokenSent: true }), status: "red", reason: "bad-token" },
  { name: "commit: mismatch", run: () => verify.checkCommit({ build: { commit: "ffffffff" }, expectedSha: SHA }), status: "red", reason: "mismatch" },
  { name: "commit: prefix must be at least 7 chars", run: () => verify.checkCommit({ build: { commit: SHA }, expectedSha: "72b1ae" }), status: "red", reason: "mismatch" },
  { name: "commit: short sha matches (case-insensitive)", run: () => verify.checkCommit({ build: { commit: SHA, dirty: true, buildId: "B" }, expectedSha: "72B1AE5" }), status: "ok", reason: "ok" },

  // --- page ---------------------------------------------------------------
  { name: "page: /login broken", run: () => verify.checkPage({ loginStatus: 500, dashboardStatus: 200 }), status: "red", reason: "login" },
  { name: "page: /dashboard broken", run: () => verify.checkPage({ loginStatus: 200, dashboardStatus: 500 }), status: "red", reason: "dashboard" },
  { name: "page: /login unreachable (null)", run: () => verify.checkPage({ loginStatus: null, dashboardStatus: null }), status: "red", reason: "login" },
  { name: "page: dashboard redirects to login", run: () => verify.checkPage({ loginStatus: 200, dashboardStatus: 307 }), status: "ok", reason: "ok" },
  { name: "page: dashboard renders", run: () => verify.checkPage({ loginStatus: 200, dashboardStatus: 200 }), status: "ok", reason: "ok" },

  // --- marker -------------------------------------------------------------
  { name: "marker: 401", run: () => verify.checkMarker({ marker: null, markerStatus: 401 }), status: "red", reason: "unauthorized" },
  { name: "marker: 403", run: () => verify.checkMarker({ marker: null, markerStatus: 403 }), status: "red", reason: "unauthorized" },
  { name: "marker: token rejected", run: () => verify.checkMarker({ marker: null, markerStatus: 401, tokenSent: true }), status: "red", reason: "bad-token" },
  { name: "marker: route missing on an older server", run: () => verify.checkMarker({ marker: null, markerStatus: 404 }), status: "red", reason: "unsupported" },
  { name: "marker: route exists but cannot see a build dir", run: () => verify.checkMarker({ marker: { supported: false, reason: "no-build-dir" }, markerStatus: 200 }), status: "red", reason: "unsupported" },
  { name: "marker: not in the bundle", run: () => verify.checkMarker({ marker: { found: false, scanned: 40 }, markerStatus: 200, path: "dashboard" }), status: "red", reason: "not-found" },
  { name: "marker: found", run: () => verify.checkMarker({ marker: { found: true, matched: ["/_next/static/chunks/a.js"], scanned: 40 }, markerStatus: 200, path: "dashboard" }), status: "ok", reason: "ok" },
];

const messageKey = (c) => {
  // renderHuman folds every non-health "cannot reach" into one shared string.
  if (c.status === "red" && c.reason === "unreachable" && c.id !== "health") return "ops.verify.unreachable";
  return c.status === "ok" ? `ops.verify.${c.id}.ok` : `ops.verify.${c.id}.${c.reason}`;
};

describe("verify — check decision table", () => {
  for (const c of cases) {
    it(c.name, () => {
      const out = c.run();
      expect(out.status, c.name).toBe(c.status);
      expect(out.reason, c.name).toBe(c.reason);
      expect(typeof out.id).toBe("string");
      expect(out.facts).toBeTypeOf("object");
    });
  }

  it("covers every check id", () => {
    expect([...new Set(cases.map((c) => c.run().id))].sort()).toEqual([...verify.ORDER].sort());
  });

  it("commit facts carry the dirty flag as true/false/null and the buildId", () => {
    expect(verify.checkCommit({ build: { commit: SHA, dirty: null, buildId: "B1" }, expectedSha: SHA }).facts).toEqual({ commit: SHA, dirty: null, buildId: "B1" });
    expect(verify.checkCommit({ build: { commit: SHA, dirty: false, buildId: "B1" }, expectedSha: SHA }).facts.dirty).toBe(false);
    expect(verify.checkCommit({ build: { commit: SHA }, expectedSha: SHA }).facts).toMatchObject({ dirty: null, buildId: null });
  });

  it("only uses ok / red", () => {
    for (const c of cases) expect([verify.OK, verify.RED]).toContain(c.run().status);
  });
});

describe("verify — messages exist in every locale", () => {
  const dicts = Object.fromEntries(LANGS.map((l) => [l, dict(l)]));

  it("every outcome the checks can produce has a string in all three locales", () => {
    for (const c of cases) {
      const key = messageKey(c.run());
      for (const lang of LANGS) {
        expect(typeof dicts[lang][key], `${lang}: ${key}`).toBe("string");
        expect(dicts[lang][key].length, `${lang}: ${key}`).toBeGreaterThan(0);
      }
    }
  });

  it("every ops.* key is identical across the three locales", () => {
    const keys = LANGS.map((l) => Object.keys(dicts[l]).filter((k) => k.startsWith("ops.")).sort());
    expect(keys[0].length).toBeGreaterThan(40);
    expect(JSON.stringify(keys[1])).toBe(JSON.stringify(keys[0]));
    expect(JSON.stringify(keys[2])).toBe(JSON.stringify(keys[0]));
  });

  it("advertises all four commands in help.text, in every locale", () => {
    for (const lang of LANGS) {
      for (const command of ["status ", "token ", "api <METHOD>", "verify "]) {
        expect(dicts[lang]["help.text"], `${lang}: ${command}`).toContain(command);
      }
    }
  });

  it("no ops.* key is orphaned: each is reachable from a check, a template or a usage message", () => {
    const sources = ["status", "token", "api", "verify"].map((n) => readFileSync(abs(`cli/src/cli/ops/${n}.js`), "utf8")).join("\n");
    // Keys written out verbatim in a t("…") call…
    const literal = new Set([...sources.matchAll(/"(ops\.[a-z]+\.[a-zA-Z.-]+)"/g)].map((m) => m[1]));
    // …plus the two templates: `ops.verify.${id}.${reason}` and the folded unreachable row.
    const dynamic = new Set(cases.map((c) => messageKey(c.run())));
    for (const id of verify.ORDER) dynamic.add(id === "health" ? "ops.verify.health.unreachable" : "ops.verify.unreachable");
    const known = new Set([...literal, ...dynamic]);
    expect(Object.keys(dicts.en).filter((k) => k.startsWith("ops.") && !known.has(k))).toEqual([]);
    expect(literal.size).toBeGreaterThan(15);
  });
});

describe("verify — rendered report", () => {
  const checks = cases.map((c) => c.run());

  for (const lang of LANGS) {
    it(`leaves no unresolved {placeholder} and no raw key behind (${lang})`, () => {
      const v = loadOps(lang).verify;
      const text = v.renderHuman({ schemaVersion: 1, ok: false, baseUrl: "http://127.0.0.1:20128", server: {}, checks });
      expect(text, lang).not.toMatch(PLACEHOLDER);
      expect(text, lang).not.toMatch(RAW_KEY);
      expect(text, lang).toContain("127.0.0.1");
    });
  }

  it("each check prints one line with its verdict", () => {
    const text = verify.renderHuman({ schemaVersion: 1, ok: false, baseUrl: "http://127.0.0.1:20128", server: {}, checks: cases.slice(0, 2).map((c) => c.run()) });
    expect(text.split("\n").filter((l) => /^(✅|❌) /.test(l))).toHaveLength(2);
    expect(text).toContain("Verification FAILED");
  });
});

describe("verify — argument parsing", () => {
  it("all checks are optional and default to fact-only", () => {
    expect(verify.parseVerifyArgs([])).toMatchObject({
      json: false,
      help: false,
      errors: [],
      expectVersion: null,
      expectSha: null,
      marker: null,
      path: null,
      page: true,
    });
    expect(verify.parseVerifyArgs(["--no-page"]).page).toBe(false);
  });

  it("keeps --base-url / --token, like api does", () => {
    expect(verify.parseVerifyArgs(["--port", "20197", "--token", "T"])).toMatchObject({ port: 20197, token: "T", tokenSource: "flag", errors: [] });
    expect(verify.parseVerifyArgs(["--base-url", "http://nas:1", "--token", "T"]).baseUrl).toBe("http://nas:1");
  });

  it("refuses a malformed sha and a --path without --marker", () => {
    for (const bad of ["abc", "72b1ae", "zzzzzzz", "72b1ae5cd0abg"]) {
      expect(verify.parseVerifyArgs(["--expect-sha", bad]).errors[0]).toContain("--expect-sha");
    }
    for (const good of ["72b1ae5", "72b1ae5cd0ab", "72B1AE5"]) {
      expect(verify.parseVerifyArgs(["--expect-sha", good]).errors, good).toEqual([]);
    }
    expect(verify.parseVerifyArgs(["--path", "x"]).errors).toEqual(["--path needs --marker"]);
    expect(verify.parseVerifyArgs(["--marker"]).errors).toEqual(["--marker needs a value"]);
    expect(verify.parseVerifyArgs(["--marker", "  "]).errors).toEqual(["--marker needs a value"]);
    expect(verify.parseVerifyArgs(["--nonsense"]).errors).toEqual(["unknown argument: --nonsense"]);
  });
});

describe("verify — report contract", () => {
  const opts = { expectVersion: "1.9.0-test.3", expectSha: "72b1ae5", marker: "text-success-ink", path: "dashboard", page: true };
  const baseUrl = "http://127.0.0.1:20128";
  const facts = async (table) => verify.collect({ baseUrl, token: "LOCAL", opts, fetchImpl: byPath(table).fetchImpl });

  it("all green: every requested check is present, in the declared order", async () => {
    const report = verify.summarize({ baseUrl, opts, facts: await facts(HEALTHY) });
    expect(report.ok).toBe(true);
    expect(report.checks.map((c) => c.id)).toEqual(verify.ORDER);
    expect(report.checks.every((c) => c.status === "ok")).toBe(true);
    expect(report.server).toEqual({ version: "1.9.0-test.3", build: VERSION_BODY.build });
    expect(report.schemaVersion).toBe(1);
    expect(JSON.stringify(report)).not.toMatch(NO_CJK);
    for (const c of report.checks) expect(c).not.toHaveProperty("message");
  });

  it("only the requested checks appear", () => {
    const minimal = verify.summarize({ baseUrl, opts: { expectVersion: null, expectSha: null, marker: null, path: null, page: false }, facts: { health: { reached: false } } });
    expect(minimal.checks.map((c) => c.id)).toEqual(["health", "version"]);
    const pages = verify.summarize({ baseUrl, opts: { expectVersion: null, expectSha: null, marker: null, path: null, page: true }, facts: { health: { reached: false } } });
    expect(pages.checks.map((c) => c.id)).toEqual(["health", "version", "page"]);
  });

  it("an unreachable server makes every requested check say exactly that", () => {
    const report = verify.summarize({ baseUrl, opts, facts: { health: { reached: false, error: "fetch failed" } } });
    expect(report.ok).toBe(false);
    expect(report.checks.map((c) => [c.id, c.reason])).toEqual(verify.ORDER.map((id) => [id, "unreachable"]));
    expect(report.server).toEqual({ version: null, build: null });
  });

  it("one red check fails the run and the rest still report", async () => {
    const table = { ...HEALTHY, "/api/version": json(200, { currentVersion: "1.8.9", build: { commit: "72b1ae5cd0ab", dirty: false, buildId: "B" } }) };
    const report = verify.summarize({ baseUrl, opts, facts: await facts(table) });
    expect(report.ok).toBe(false);
    expect(report.checks.find((c) => c.id === "version").reason).toBe("mismatch");
    expect(report.checks.find((c) => c.id === "marker").status).toBe("ok");
  });

  it("collect never sends the token to the public routes", async () => {
    const spy = byPath(HEALTHY);
    await verify.collect({ baseUrl, token: "LOCAL", opts, fetchImpl: spy.fetchImpl });
    const tokened = spy.calls.filter((c) => tokenHeaderOf(c) === "LOCAL").map((c) => new URL(c.url).pathname).sort();
    expect(tokened).toEqual(["/api/build/marker", "/api/version"]);
    const markerUrl = spy.calls.find((c) => c.url.includes("/api/build/marker")).url;
    expect(markerUrl).toContain("needle=text-success-ink");
    expect(markerUrl).toContain("path=dashboard");
  });
});

describe("verify — run", () => {
  const localToken = () => "LOCAL";

  it("exit 0 on the build you expected", async () => {
    const cap = capture(() => verify.run(["--expect-version", "1.9.0-test.3", "--expect-sha", "72b1ae5cd", "--marker", "text-success-ink"], { fetchImpl: byPath(HEALTHY).fetchImpl, localToken }));
    expect(await cap.run()).toBe(0);
    expect(cap.out.log.join("\n")).toContain("All requested checks passed");
  });

  it("exit 1 when the marker is not in the served bundle", async () => {
    const table = { ...HEALTHY, "/api/build/marker": json(200, { supported: true, found: false, matched: [], scanned: 300 }) };
    const cap = capture(() => verify.run(["--marker", "nope"], { fetchImpl: byPath(table).fetchImpl, localToken }));
    expect(await cap.run()).toBe(1);
    expect(cap.out.log.join("\n")).toContain("not found");
  });

  it("exit 1 on an older server asked to confirm a commit — it must not pass silently", async () => {
    const table = { "/api/health": HEALTHY["/api/health"], "/api/version": json(200, { currentVersion: "1.8.9" }) };
    const cap = capture(() => verify.run(["--expect-sha", "72b1ae5cd", "--no-page"], { fetchImpl: byPath(table).fetchImpl, localToken: () => null }));
    expect(await cap.run()).toBe(1);
    expect(cap.out.log.join("\n")).toContain("no build identity");
  });

  it("exit 1 with the fix named when a remote target refuses without --token", async () => {
    const table = { "/api/health": HEALTHY["/api/health"], "/api/version": json(401, { error: "nope" }) };
    const cap = capture(() => verify.run(["--no-page", "--base-url", "http://192.168.31.101:20127"], { fetchImpl: byPath(table).fetchImpl, localToken: () => "LOCAL" }));
    expect(await cap.run()).toBe(1);
    expect(cap.out.log[0]).toContain("192.168.31.101");
    expect(cap.out.log.join("\n")).toContain("--token");
  });

  it("a rejected token is reported as that, not as 'needs --token'", async () => {
    const table = { "/api/health": HEALTHY["/api/health"], "/api/version": json(401, { error: "nope" }), "/api/build/marker": json(403, { error: "nope" }) };
    const cap = capture(() =>
      verify.run(["--no-page", "--expect-sha", "72b1ae5cd", "--marker", "x", "--base-url", "http://192.168.31.101:20127", "--token", "STALE"], {
        fetchImpl: byPath(table).fetchImpl,
        localToken: () => "LOCAL",
      })
    );
    expect(await cap.run()).toBe(1);
    const text = cap.out.log.join("\n");
    expect(text).toContain("rejected the token");
    expect(text).not.toContain("needs --token");
    expect(text.match(/rejected the token/g)).toHaveLength(3);
  });

  it("--port selects the instance on another port (the local token still applies on loopback)", async () => {
    const { fetchImpl, calls } = byPath(HEALTHY);
    const cap = capture(() => verify.run(["--no-page", "--port", "20197", "--json"], { fetchImpl, localToken: () => "LOCAL" }));
    expect(await cap.run()).toBe(0);
    expect(calls.every((c) => c.url.startsWith("http://127.0.0.1:20197/"))).toBe(true);
    expect(tokenHeaderOf(calls.find((c) => c.url.endsWith("/api/version")))).toBe("LOCAL");
  });

  it("--json is the report, with ids and reasons and no translated text", async () => {
    const cap = capture(() => verify.run(["--json", "--no-page"], { fetchImpl: byPath(HEALTHY).fetchImpl, localToken }));
    expect(await cap.run()).toBe(0);
    const report = JSON.parse(cap.out.log[0]);
    expect(report.schemaVersion).toBe(1);
    expect(report.checks.map((c) => c.id)).toEqual(["health", "version"]);
    expect(JSON.stringify(report)).not.toMatch(NO_CJK);
    expect(cap.out.log).toHaveLength(1);
  });

  it("usage error exits 2 before any request", async () => {
    const { fetchImpl, calls } = byPath({});
    const cap = capture(() => verify.run(["--expect-sha", "nope"], { fetchImpl, localToken }));
    expect(await cap.run()).toBe(2);
    expect(calls).toEqual([]);
  });
});

describe("ops — human output in every locale", () => {
  it("api / status / token messages render without placeholders or raw keys", async () => {
    for (const lang of LANGS) {
      const o = loadOps(lang);
      const down = fakeFetch(() => new Error("fetch failed"));
      const refused = byPath({ "/api/settings": json(401, {}) });
      const scenarios = [
        () => o.api.run(["GET", "/api/settings"], { fetchImpl: down.fetchImpl, localToken: () => null }),
        () => o.api.run(["GET", "/api/settings", "--base-url", "http://192.168.31.101:20127"], { fetchImpl: refused.fetchImpl, localToken: () => "LOCAL" }),
        () => o.api.run(["GET", "C:/Program Files/Git/api/settings"], { fetchImpl: refused.fetchImpl, localToken: () => null }),
        () => o.status.run([], { fetchImpl: down.fetchImpl, launcherVersion: "1", diskVersion: null, dataDir: "D", localToken: () => null }),
        () => o.status.run(["--base-url", "http://192.168.31.101:20127"], {
          fetchImpl: byPath({ "/api/health": json(200, { ok: true }), "/api/version": json(401, {}) }).fetchImpl,
          launcherVersion: "1",
          diskVersion: "1",
          dataDir: "D",
          localToken: () => "LOCAL",
        }),
        () => o.token.run([], { localToken: () => null }),
        () => o.verify.run(["--expect-sha", "72b1ae5cd"], { fetchImpl: down.fetchImpl, localToken: () => null }),
      ];
      for (const scenario of scenarios) {
        const cap = capture(scenario);
        await cap.run();
        const text = [...cap.out.log, ...cap.out.error, ...cap.out.warn].join("\n");
        expect(text, lang).not.toMatch(PLACEHOLDER);
        expect(text, lang).not.toMatch(RAW_KEY);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// wiring and the read-only promise
// ---------------------------------------------------------------------------

describe("ops — dispatch and wiring", () => {
  it("recognises exactly the four commands and nothing else", () => {
    const index = require("../../cli/src/cli/ops/index.js");
    for (const name of ["status", "token", "api", "verify"]) expect(index.isOpsCommand(name)).toBe(true);
    for (const name of ["doctor", "start", "stop", "statusx", "Status", "__proto__", "constructor", "toString", undefined]) {
      expect(index.isOpsCommand(name), String(name)).toBe(false);
    }
  });

  it("dispatch hands the arguments after the command to that command", async () => {
    const index = require("../../cli/src/cli/ops/index.js");
    const seen = [];
    const deps = Object.fromEntries(
      Object.keys(index.COMMANDS).map((name) => [
        name,
        { run: async (argv, d) => (seen.push([name, argv, d]), name.length) },
      ])
    );
    // Swap the implementations for spies through the registry the dispatcher reads.
    const saved = { ...index.COMMANDS };
    for (const name of Object.keys(saved)) index.COMMANDS[name] = deps[name];
    try {
      expect(await index.dispatch("api", ["GET", "/x"], {})).toBe(3);
      expect(seen).toEqual([["api", ["GET", "/x"], {}]]);
    } finally {
      Object.assign(index.COMMANDS, saved);
    }
  });

  it("is dispatched before the runtime self-heal hooks and the disk-version stamp", () => {
    const cliSrc = readFileSync(CLI, "utf8");
    const dispatch = cliSrc.indexOf("isOpsCommand(args[0])");
    expect(dispatch).toBeGreaterThan(cliSrc.indexOf('args[0] === "doctor"'));
    expect(dispatch).toBeLessThan(cliSrc.indexOf("ensureSqliteRuntime({ silent: true })"));
    expect(dispatch).toBeLessThan(cliSrc.indexOf("writeDiskVersion(getDataDir()"));
    expect(cliSrc).toMatch(/process\.exit\(code\)/);
  });

  it("the command sources never write, install, kill or spawn", () => {
    const forbidden = ["writeFileSync", "appendFileSync", "mkdirSync", "unlinkSync", "rmSync", "ensureSqliteRuntime", "npmInstall", "killPid", "child_process", "spawnSync", "execSync", "execFileSync"];
    for (const file of ["ops/status.js", "ops/token.js", "ops/api.js", "ops/verify.js", "ops/shared.js", "cliToken.js"]) {
      const src = readFileSync(abs(`cli/src/cli/${file}`), "utf8");
      for (const marker of forbidden) expect(src.includes(marker), `${file} must not contain ${marker}`).toBe(false);
    }
  });

  it("status / token / api / verify load without api/client.js or the native machine-id binding", () => {
    // Fresh process: the vitest worker's require cache already holds those.
    const script = [
      `require(${JSON.stringify(path.join(CLI_DIR, "src", "cli", "ops", "index.js"))});`,
      "const loaded = Object.keys(require.cache).map((p) => p.split(path.sep).join('/'));",
      "console.log(JSON.stringify({ client: loaded.some((p) => p.includes('/src/cli/api/client.js')), machineId: loaded.some((p) => p.includes('node-machine-id')) }));",
    ].join("\n");
    const out = JSON.parse(execFileSync(process.execPath, ["-e", `const path = require("path");\n${script}`], { cwd: CLI_DIR, encoding: "utf8", timeout: 20000 }));
    expect(out).toEqual({ client: false, machineId: false });
  });

  it("status reports the launcher version of the package it ships in", async () => {
    const pkg = JSON.parse(readFileSync(abs("cli/package.json"), "utf8"));
    const cap = capture(() => status.run(["--json"], { fetchImpl: fakeFetch(() => new Error("down")).fetchImpl, localToken: () => null }));
    expect(await cap.run()).toBe(1);
    expect(JSON.parse(cap.out.log[0]).launcher.version).toBe(pkg.version);
  });
});
