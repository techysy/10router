#!/usr/bin/env node
/**
 * 10router usage exporter — supports ZCode, OpenCode, mirasim, Xiaomi MiMo,
 * LobsterAI *and* another 10Router/9Router instance.
 *
 * Reads a local model-usage ledger (ZCode: ~/.zcode/cli/db/db.sqlite,
 * OpenCode: ~/.local/share/opencode/opencode.db,
 * mirasim: ~/.mirasim/insights/usage-*.ndjson,
 * Xiaomi MiMo: ~/.local/share/mimocode/mimocode.db,
 * LobsterAI: %APPDATA%/LobsterAI/lobsterai.sqlite (or platform equivalent),
 * 10Router/9Router instance: its own data.sqlite via --db or auto-discovery)
 * and either POSTs to 10Router's /api/settings/database/import-usage (online)
 * or writes a JSON file for offline import.
 *
 * Modes:
 *   (default)  export + POST to --endpoint            (needs network + auth)
 *   --export F collect rows, write JSON file F        (no network, no auth)
 *   --import F read JSON file F, POST to --endpoint   (needs network + auth)
 *
 * Source selection:
 *   --source zcode      (default) read ZCode ledger
 *   --source opencode   read OpenCode desktop ledger
 *   --source mirasim    read mirasim desktop insights ledger
 *   --source mimo       read Xiaomi MiMo (mimocode) desktop ledger
 *   --source lobsterai  read LobsterAI desktop ledger (cowork_messages.metadata.turnUsage)
 *                       (--db or env LOBSTERAI_DB to override path)
 *   --source 10r        read another 10Router/9Router instance's data.sqlite
 *                       (aliases: 10router / 9r / 9router; --db to point at a
 *                       specific file — e.g. a NAS copy or a sibling relay)
 *
 * Auth (online modes): one of
 *   --key sk-…            virtual proxy key from 10router dashboard (preferred)
 *   --password <pass>     dashboard password (same as usage-import UI)
 * Config: --endpoint http://host:port (default http://127.0.0.1:20127)
 *
 * Manual smoke test:
 *   node export-usage.mjs --endpoint http://127.0.0.1:20127 --key sk-… --dry-run
 *   node export-usage.mjs --export zcode-usage.json
 *   node export-usage.mjs --source opencode --export opencode-usage.json
 *   node export-usage.mjs --source mirasim --export mirasim-usage.json
 *   node export-usage.mjs --source mimo --export mimo-usage.json
 *   node export-usage.mjs --source lobsterai --export lobsterai-usage.json
 *   node export-usage.mjs --source 10r --db /path/to/nas/data.sqlite --export 10r-usage.json
 *   node export-usage.mjs --import opencode-usage.json --endpoint http://nas:20128 --key sk-…
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";

// ---------------------------------------------------------------------------
// CLI args
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const args = {
    endpoint: process.env.TENROUTER_ENDPOINT || "http://127.0.0.1:20127",
    key: process.env.TENROUTER_KEY || "",
    password: process.env.TENROUTER_PASSWORD || "",
    source: "zcode", // "zcode" | "opencode" | "mirasim" | "mimo" | "lobsterai" | "10r"
    dbPath: null,    // 10r / lobsterai: explicit source db (else auto-discover)
    tag: null,       // 10r: label stamped into meta.syncedFrom (default: db path)
    force: false,    // 10r: bypass the same-instance import guard
    limit: 0,
    dryRun: false,
    quiet: false,
    exportFile: null,
    importFile: null,
    includeCustom: false, // zcode: also export non-builtin (custom/gateway) providers
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--endpoint") args.endpoint = argv[++i];
    else if (a === "--key") args.key = argv[++i];
    else if (a === "--password") args.password = argv[++i];
    else if (a === "--source") {
      const s = argv[++i];
      args.source = ({ mimocode: "mimo", "10router": "10r", "9r": "10r", "9router": "10r" })[s] || s;
    }
    else if (a === "--db") args.dbPath = argv[++i];
    else if (a === "--tag") args.tag = argv[++i];
    else if (a === "--force") args.force = true;
    else if (a === "--limit") args.limit = parseInt(argv[++i], 10) || 0;
    else if (a === "--export") args.exportFile = argv[++i];
    else if (a === "--import") args.importFile = argv[++i];
    else if (a === "--include-custom") args.includeCustom = true;
    else if (a === "--dry-run") args.dryRun = true;
    else if (a === "--quiet") args.quiet = true;
    else if (a === "--help" || a === "-h") {
      console.log(`Usage: node export-usage.mjs [mode] [options]

Modes (pick at most one; default = read db + POST online):
  --export <file>      read local db, write usageHistory JSON (no network/auth)
  --import <file>      POST a previously exported JSON to --endpoint

Source:
  --source zcode       (default) read ZCode ledger (~/.zcode/cli/db/db.sqlite)
  --source opencode    read OpenCode desktop ledger (~/.local/share/opencode/opencode.db)
  --source mirasim     read mirasim insights ledger (~/.mirasim/insights/usage-*.ndjson)
  --source mimo        read Xiaomi MiMo ledger (~/.local/share/mimocode/mimocode.db)
  --source lobsterai   read LobsterAI desktop ledger (cowork_messages.metadata.turnUsage)
  --source 10r         read another 10Router/9Router instance's data.sqlite
                       (aliases: 10router / 9r / 9router)

Options:
  --endpoint URL       10Router base URL (default http://127.0.0.1:20127)
  --key sk-...         virtual proxy key (recommended)   [online modes]
  --password PASS      dashboard password                 [online modes]
  --db PATH            10r / lobsterai: path to the source sqlite file
                       (10r default: auto-discover %APPDATA%\\10router|9router and
                       ~/.10router|~/.9router; env TENROUTER_DB also works.
                       lobsterai default: %APPDATA%\\LobsterAI\\lobsterai.sqlite on
                       Windows, ~/Library/Application Support/LobsterAI/lobsterai.sqlite
                       on macOS, ~/.config/LobsterAI/lobsterai.sqlite on Linux;
                       env LOBSTERAI_DB also works)
  --tag LABEL          10r: label stored in meta.syncedFrom (default: db path)
  --force              10r: import even when the db looks like it belongs to
                       the very instance behind --endpoint (see --source 10r)
  --limit N            keep only the newest N rows
  --include-custom     zcode: also export non-builtin providers (default: only
                       official builtin:* channels — custom/gateway providers are
                       already accounted elsewhere, exporting them double-counts)
  --dry-run            show what would be sent, send nothing
  --quiet              suppress progress output`);
      process.exit(0);
    }
  }
  if (args.exportFile && args.importFile) {
    console.error("error: --export and --import are mutually exclusive");
    process.exit(2);
  }
  if (!["zcode", "opencode", "mirasim", "mimo", "lobsterai", "10r"].includes(args.source)) {
    console.error(`error: --source must be "zcode", "opencode", "mirasim", "mimo", "lobsterai" or "10r", got "${args.source}"`);
    process.exit(2);
  }
  if (args.dbPath && args.source !== "10r" && args.source !== "lobsterai") {
    console.error(`error: --db only applies to --source 10r or --source lobsterai (got --source ${args.source})`);
    process.exit(2);
  }
  // Offline export needs neither endpoint nor credentials.
  if (!args.exportFile && !args.key && !args.password) {
    console.error("error: provide --key sk-… (virtual key, recommended) or --password <dashboard password>");
    process.exit(2);
  }
  return args;
}

const args = parseArgs(process.argv);
const log = (...m) => { if (!args.quiet) console.log(...m); };

// ---------------------------------------------------------------------------
// ZCode db discovery
// ---------------------------------------------------------------------------

function zcodeDbCandidates() {
  const home = os.homedir();
  const list = [];
  const primary = path.join(home, ".zcode", "cli", "db", "db.sqlite");
  if (fs.existsSync(primary)) list.push(primary);
  // Older / alternate layout: per-project dirs under ~/.zcode/projects.
  const projectsDir = path.join(home, ".zcode", "projects");
  try {
    for (const name of fs.readdirSync(projectsDir)) {
      const candidate = path.join(projectsDir, name, "db.sqlite");
      if (fs.existsSync(candidate)) list.push(candidate);
    }
  } catch { /* no projects dir */ }
  return list;
}

// Copy a live WAL sqlite set to a temp file before opening (never touch the
// original; node:sqlite cannot open a WAL db that another process is writing).
function snapshotDb(srcPath) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "zcode-usage-"));
  const dst = path.join(tmpDir, "db.sqlite");
  fs.copyFileSync(srcPath, dst);
  for (const suffix of ["-wal", "-shm"]) {
    const src = srcPath + suffix;
    if (fs.existsSync(src)) fs.copyFileSync(src, dst + suffix);
  }
  return { tmpDir, dst };
}

// ---------------------------------------------------------------------------
// OpenCode db discovery
// ---------------------------------------------------------------------------

function opencodeDbCandidates() {
  const home = os.homedir();
  const candidates = [];
  // Primary: ~/.local/share/opencode/opencode.db (works on all platforms)
  candidates.push(path.join(home, ".local", "share", "opencode", "opencode.db"));
  // Windows fallback: %LOCALAPPDATA%\opencode\opencode.db
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    candidates.push(path.join(localAppData, "opencode", "opencode.db"));
  }
  return candidates.filter((p) => fs.existsSync(p));
}

function convertOpenCodeSession(s) {
  // model field is JSON: {"id":"mimo-v2.5-free","providerID":"opencode","variant":"default"}
  let modelId = "unknown";
  let providerID = "opencode";
  if (s.model) {
    try {
      const m = typeof s.model === "string" ? JSON.parse(s.model) : s.model;
      modelId = m.id || "unknown";
      providerID = m.providerID || "opencode";
    } catch {
      modelId = String(s.model);
    }
  }
  const tokens = {
    prompt_tokens: s.tokens_input || 0,
    completion_tokens: s.tokens_output || 0,
  };
  if (s.tokens_cache_read) tokens.cache_read_input_tokens = s.tokens_cache_read;
  return {
    timestamp: new Date(s.time_created).toISOString(),
    provider: "opencode-" + providerID,
    model: modelId,
    connectionId: null,
    apiKey: null,
    endpoint: "opencode://desktop",
    cost: s.cost || 0,
    status: "ok",
    tokens,
    meta: {
      source: "opencode",
      opencodeSessionId: s.id || null,
      title: s.title || null,
      agent: s.agent || null,
      reasoning_tokens: s.tokens_reasoning || 0,
      cache_write_tokens: s.tokens_cache_write || 0,
    },
  };
}

// ---------------------------------------------------------------------------
// Xiaomi MiMo (mimocode) db discovery & conversion
// ---------------------------------------------------------------------------

function mimoDbCandidates() {
  const home = os.homedir();
  const candidates = [];
  // Primary: ~/.local/share/mimocode/mimocode.db
  candidates.push(path.join(home, ".local", "share", "mimocode", "mimocode.db"));
  // Fallbacks: AppData/Roaming or Local on Windows
  if (process.platform === "win32") {
    candidates.push(path.join(home, "AppData", "Roaming", "Xiaomi MiMo", "mimocode.db"));
    candidates.push(path.join(home, "AppData", "Roaming", "Xiaomi MiMo", "mimocode", "mimocode.db"));
    const localAppData = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    candidates.push(path.join(localAppData, "mimocode", "mimocode.db"));
  }
  return candidates.filter((p) => fs.existsSync(p));
}

const MIMO_PROVIDER_PREFIX = "mimo-";

function convertMimoMessage(row, d) {
  const t = d.tokens || {};
  const tokens = {
    prompt_tokens: t.input || 0,
    completion_tokens: t.output || 0,
    ...(t.reasoning ? { reasoning_tokens: t.reasoning } : {}),
    ...(t.cache?.read ? { cache_read_input_tokens: t.cache.read } : {}),
    ...(t.cache?.write ? { cache_creation_input_tokens: t.cache.write } : {}),
  };
  const providerId = d.providerID || "mimo";
  const modelId = d.modelID || "unknown";
  const ts = d.time?.completed || d.time?.created || row.time_created || Date.now();
  return {
    timestamp: new Date(ts).toISOString(),
    provider: MIMO_PROVIDER_PREFIX + providerId,
    model: modelId,
    connectionId: null,
    apiKey: null,
    endpoint: "mimo://" + (d.agent || "desktop"),
    cost: d.cost || 0,
    status: "ok",
    tokens,
    meta: {
      source: "mimo",
      mimoMessageId: row.id || null,
      sessionId: row.session_id || null,
      agent: d.agent || null,
      mode: d.mode || null,
      planUsage: true,
    },
  };
}

// ---------------------------------------------------------------------------
// model_usage → usageHistory conversion
// ---------------------------------------------------------------------------

// ZCode rows are exported for OFFICIAL channels only. Every other provider is
// a user-added custom provider, and in this user's setup those all point at
// local gateways (10Router itself, or a sibling relay) whose traffic is
// already accounted for by 10Router's own logging or another sync source —
// importing them here would double-count. This is structural (no reliance on
// provider names/URLs/model shapes) and survives provider delete+re-add,
// which changes the UUID and historically slipped past the old
// config-matching guard.
//
// Official prefixes:
//   builtin:  — ZCode's built-in official channels (bigmodel / zai / …)
//   account:  — subscription-account channels, introduced by a recent ZCode
//               major release: plan/quota traffic that used to be
//               builtin:bigmodel-start-plan now lands as
//               account:bigmodel-start-plan (verified 2026-09-20: 341 rows
//               since 09-18, subscription quota like the builtin form).
//
// Escape hatch: --include-custom exports the rest anyway (for setups where
// custom providers are genuine third-party channels not covered elsewhere).
const OFFICIAL_PROVIDER_PREFIXES = ["builtin:", "account:"];
function isOfficialProvider(id) {
  const s = String(id || "");
  return OFFICIAL_PROVIDER_PREFIXES.some((p) => s.startsWith(p));
}

function statusTo10r(status) {
  // model_usage: completed | error | cancelled → usageHistory: ok | error
  if (status === "completed") return "ok";
  if (status === "error") return "error";
  return "error"; // cancelled mid-flight still consumed tokens; count as error
}

const ZCODE_PROVIDER_PREFIX = "zcode-";

function convertRow(row) {
  const tokens = {
    prompt_tokens: row.input_tokens || 0,
    completion_tokens: row.output_tokens || 0,
    ...(row.reasoning_tokens ? { reasoning_tokens: row.reasoning_tokens } : {}),
    ...(row.cache_creation_input_tokens ? { cache_creation_input_tokens: row.cache_creation_input_tokens } : {}),
    ...(row.cache_read_input_tokens ? { cache_read_input_tokens: row.cache_read_input_tokens } : {}),
  };
  const startedMs = row.started_at || row.completed_at || Date.now();
  return {
    timestamp: new Date(startedMs).toISOString(),
    provider: ZCODE_PROVIDER_PREFIX + String(row.provider_id || "unknown").replace(/^(builtin:|account:)/, ""),
    model: row.model_id || "unknown",
    connectionId: null,
    apiKey: null,
    endpoint: "zcode://" + (row.agent || "session"),
    // cost stays 0: official channels are subscription plans, not metered API spend
    cost: 0,
    status: statusTo10r(row.status),
    tokens,
    meta: {
      source: "zcode",
      zcodeProviderId: row.provider_id || null,
      agent: row.agent || null,
      sessionId: row.session_id || null,
      durationMs: row.duration_ms ?? null,
      planUsage: true,
    },
  };
}

// ---------------------------------------------------------------------------
// Import POST
// ---------------------------------------------------------------------------

async function importBatch(entries, { endpoint, key, password }) {
  const headers = { "Content-Type": "application/json" };
  if (key) headers["Authorization"] = `Bearer ${key}`;
  // x-10r-password is the current name; x-9r-password keeps pre-rename servers working.
  if (password) Object.assign(headers, { "x-10r-password": password, "x-9r-password": password });
  const res = await fetch(`${endpoint.replace(/\/$/, "")}/api/settings/database/import-usage`, {
    method: "POST",
    headers,
    body: JSON.stringify({ usageHistory: entries }),
  });
  const text = await res.text();
  let data = {};
  try { data = JSON.parse(text); } catch { /* non-JSON error page */ }
  if (!res.ok) {
    throw new Error(`import failed: HTTP ${res.status} ${data.error || text.slice(0, 200)}`);
  }
  return data; // { imported, skipped, total, source }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

// Read every ZCode db snapshot and return converted usageHistory entries.
function collectZcodeEntries() {
  const dbs = zcodeDbCandidates();
  if (dbs.length === 0) {
    console.error("error: no ZCode db.sqlite found (~/.zcode/cli/db/db.sqlite)");
    process.exit(1);
  }

  const entries = [];
  const seenIds = new Set();
  let skippedCustom = 0;
  const skippedByProvider = {};
  for (const dbPath of dbs) {
    const { tmpDir, dst } = snapshotDb(dbPath);
    try {
      const db = new DatabaseSync(dst, { readOnly: true });
      try {
        // Schema drift tolerance: only select columns guaranteed by the current
        // schema; older builds may lack some — tolerate via try/catch below.
        let rows;
        try {
          rows = db.prepare(`SELECT logical_request_id, provider_id, model_id, agent, status, started_at, completed_at, duration_ms, input_tokens, output_tokens, reasoning_tokens, cache_creation_input_tokens, cache_read_input_tokens FROM model_usage ORDER BY started_at ASC`).all();
        } catch {
          rows = db.prepare(`SELECT logical_request_id, provider_id, model_id, agent, status, started_at, completed_at, duration_ms, input_tokens, output_tokens FROM model_usage ORDER BY started_at ASC`).all();
        }
        for (const row of rows) {
          // Official channels only (default): anything else is a user-added
          // custom provider pointing at a local gateway, already counted.
          if (!args.includeCustom && !isOfficialProvider(row.provider_id)) {
            skippedCustom++;
            const key = String(row.provider_id || "unknown");
            skippedByProvider[key] = (skippedByProvider[key] || 0) + 1;
            continue;
          }
          if (row.provider_id && row.logical_request_id) {
            const dedupId = `${row.provider_id}|${row.logical_request_id}`;
            if (seenIds.has(dedupId)) continue;
            seenIds.add(dedupId);
          }
          entries.push(convertRow(row));
        }
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
  if (skippedCustom > 0) {
    log(`zcode: skipped ${skippedCustom} rows from non-official providers (custom/gateway channels — already counted elsewhere)`);
    for (const [p, c] of Object.entries(skippedByProvider).sort((a, b) => b[1] - a[1]).slice(0, 8)) {
      log(`  - ${p}: ${c}`);
    }
  }
  return entries;
}

// Read OpenCode desktop db and return converted usageHistory entries.
function collectOpencodeEntries() {
  const dbs = opencodeDbCandidates();
  if (dbs.length === 0) {
    console.error("error: no OpenCode db found (~/.local/share/opencode/opencode.db)");
    process.exit(1);
  }

  const entries = [];
  for (const dbPath of dbs) {
    // OpenCode uses WAL too; snapshot before reading.
    const { tmpDir, dst } = snapshotDb(dbPath);
    try {
      const db = new DatabaseSync(dst, { readOnly: true });
      try {
        const rows = db.prepare(`SELECT id, title, model, agent, cost, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write, time_created, time_updated FROM session ORDER BY time_created ASC`).all();
        for (const row of rows) {
          entries.push(convertOpenCodeSession(row));
        }
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
  return entries;
}

// ---------------------------------------------------------------------------
// mirasim insights ledger (~/.mirasim/insights/usage-YYYY-MM.ndjson)
// ---------------------------------------------------------------------------

function mirasimLedgerFiles() {
  const dir = path.join(os.homedir(), ".mirasim", "insights");
  let files = [];
  try {
    files = fs.readdirSync(dir)
      .filter((f) => /^usage-\d{4}-\d{2}\.ndjson$/.test(f))
      .sort()
      .map((f) => path.join(dir, f));
  } catch { /* no insights dir */ }
  return files;
}

// mirasim rows are ndjson with per-call token counts; `id` is unique per call.
// HTTP >=400 rows are failed calls — mirasim logs 0 tokens on them, so keep
// only rows that actually consumed tokens to avoid zero-rows noise.
const MIRASIM_PROVIDER_PREFIX = "mirasim-";

// mirasim agents can be pointed at a 10Router instance (leg=direct, upstreamHost
// = that instance's host). Those calls are already counted in 10Router's own
// usageHistory — re-importing them would double-count (the row signatures can
// never collide across the two ledgers, so server-side dedup cannot save us).
// Heuristic: host is loopback/LAN-private AND (port is a common 10Router port
// OR the host matches the --endpoint we're importing into).
function isSelfHostedUpstream(upstreamHost, endpointUrl) {
  if (!upstreamHost) return false;
  let host = upstreamHost;
  let port = null;
  try {
    const u = new URL(upstreamHost.includes("://") ? upstreamHost : `http://${upstreamHost}`);
    host = u.hostname;
    port = u.port ? Number(u.port) : 80;
  } catch { /* bare host — fall through */ }
  const isPrivate = host === "localhost" || /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host);
  if (!isPrivate) return false;
  if (endpointUrl) {
    try {
      const ep = new URL(endpointUrl);
      if (ep.hostname === host) return true; // same machine as the 10Router we import into
    } catch { /* ignore */ }
  }
  return port === 20127 || port === 20128 || port === 80 || port === 443;
}

function convertMirasimRow(e) {
  // mirasim's ledger logs `input` as NET-NEW input only — cache reads/writes
  // live in separate fields and are excluded (verified across all three legs:
  // anthropic sum(input)=110K vs sum(cacheRead)=471M; openai-chat 16.5M vs
  // 123M; openai-responses 5.8M vs 145M). Report true input as
  // input + cacheRead + cacheWrite so dashboards don't show "input: 638,
  // cache: 113M" for a heavy cached session. The cache fields stay in `tokens`
  // for cache-hit accounting; only prompt_tokens carries the total.
  const inputTotal = (e.input || 0) + (e.cacheRead || 0) + (e.cacheWrite || 0);
  const tokens = {
    prompt_tokens: inputTotal,
    completion_tokens: e.output || 0,
  };
  if (e.cacheRead) tokens.cache_read_input_tokens = e.cacheRead;
  if (e.cacheWrite) tokens.cache_creation_input_tokens = e.cacheWrite;
  if (e.reasoning) tokens.reasoning_tokens = e.reasoning;
  const statusOk = (e.status || 0) >= 200 && (e.status || 0) < 400;
  return {
    timestamp: e.ts,
    provider: MIRASIM_PROVIDER_PREFIX + String(e.provider || "unknown"),
    model: e.model || "unknown",
    connectionId: null,
    apiKey: null,
    endpoint: "mirasim://" + (e.agent || e.leg || "relay"),
    cost: 0, // mirasim relay is plan-based, not metered API spend
    status: statusOk ? "ok" : "error",
    tokens,
    meta: {
      source: "mirasim",
      mirasimCallId: e.id || null,
      relayCallId: e.relayCallId || null,
      agent: e.agent || null,
      leg: e.leg || null,
      viaRelay: e.viaRelay ?? null,
      upstreamHost: e.upstreamHost || null,
      effort: e.effort || null,
      httpStatus: e.status ?? null,
      durationMs: e.durationMs ?? null,
      repo: e.repo || null,
      workspace: e.workspace || null,
      planUsage: true,
      // prompt_tokens already includes cache — normalize-mirasim-input.mjs
      // must not add it again (it also detects unflagged rows, e.g. CreditDaddy's).
      mirasimInputNormalized: true,
    },
  };
}

// Read every mirasim insights ledger and return converted usageHistory entries.
function collectMirasimEntries() {
  const files = mirasimLedgerFiles();
  if (files.length === 0) {
    console.error("error: no mirasim usage ledger found (~/.mirasim/insights/usage-*.ndjson)");
    process.exit(1);
  }

  const entries = [];
  const seenIds = new Set();
  let skippedNoTokens = 0;
  let skippedSelfHosted = 0;
  const endpointUrl = args.exportFile ? null : args.endpoint; // offline export can't compare against an endpoint
  for (const fp of files) {
    const raw = fs.readFileSync(fp, "utf8");
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      let e;
      try { e = JSON.parse(line); } catch { continue; } // tolerate torn tail lines
      if (!e || typeof e !== "object") continue;
      // Dedup across months: mirasim ids are globally unique (uuid:uuid).
      if (e.id) {
        if (seenIds.has(e.id)) continue;
        seenIds.add(e.id);
      }
      // Calls that went through a 10Router instance are already counted there.
      if (isSelfHostedUpstream(e.upstreamHost, endpointUrl)) { skippedSelfHosted++; continue; }
      const consumed = (e.input || 0) + (e.output || 0) + (e.cacheRead || 0) + (e.cacheWrite || 0);
      if (!consumed) { skippedNoTokens++; continue; } // failed calls log zero tokens
      entries.push(convertMirasimRow(e));
    }
  }
  if (skippedSelfHosted > 0) log(`mirasim: skipped ${skippedSelfHosted} rows routed via a 10Router instance (already counted there — anti double-count)`);
  if (skippedNoTokens > 0) log(`mirasim: skipped ${skippedNoTokens} rows without token counts (failed/empty calls)`);
  return entries;
}

// Read Xiaomi MiMo (mimocode) db and return converted usageHistory entries.
function collectMimoEntries() {
  const dbs = mimoDbCandidates();
  if (dbs.length === 0) {
    console.error("error: no Xiaomi MiMo db found (~/.local/share/mimocode/mimocode.db)");
    process.exit(1);
  }

  const entries = [];
  const seenIds = new Set();
  let skippedNoTokens = 0;

  for (const dbPath of dbs) {
    // mimocode uses WAL too; snapshot before reading.
    const { tmpDir, dst } = snapshotDb(dbPath);
    try {
      const db = new DatabaseSync(dst, { readOnly: true });
      try {
        const rows = db.prepare(`SELECT id, session_id, time_created, data FROM message ORDER BY time_created ASC`).all();
        for (const row of rows) {
          let d;
          try { d = JSON.parse(row.data); } catch { continue; }
          if (d.role !== "assistant") continue;

          // Dedup by message id if present
          if (row.id) {
            if (seenIds.has(row.id)) continue;
            seenIds.add(row.id);
          }

          const t = d.tokens || {};
          const consumed = (t.input || 0) + (t.output || 0) + (t.reasoning || 0) + (t.cache?.read || 0) + (t.cache?.write || 0);
          if (!consumed) {
            skippedNoTokens++;
            continue;
          }

          entries.push(convertMimoMessage(row, d));
        }
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  if (skippedNoTokens > 0) log(`mimo: skipped ${skippedNoTokens} rows without token counts (empty/aborted turns)`);
  return entries;
}

// ---------------------------------------------------------------------------
// Another 10Router / 9Router instance (source "10r")
// ---------------------------------------------------------------------------

// The other instance's data.sqlite already stores usageHistory rows in
// exactly the shape this script POSTs — import is a pass-through. Use case:
// aggregating a second instance (NAS box, sibling relay, 9Router legacy
// install) into the dashboard you actually watch.
//
// Locations mirror src/lib/dataDir.js: DATA_DIR/db/data.sqlite, where
// DATA_DIR = %APPDATA%\10router (Windows) or ~/.10router (Unix); 9Router
// legacy installs used %APPDATA%\9router / ~/.9router.
function routerDbCandidates() {
  const list = [];
  if (process.env.TENROUTER_DB) list.push(process.env.TENROUTER_DB);
  if (process.platform === "win32") {
    const appData = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
    list.push(path.join(appData, "10router", "db", "data.sqlite"));
    list.push(path.join(appData, "9router", "db", "data.sqlite"));
  } else {
    list.push(path.join(os.homedir(), ".10router", "db", "data.sqlite"));
    list.push(path.join(os.homedir(), ".9router", "db", "data.sqlite"));
  }
  return list;
}

function normPath(p) {
  const s = path.resolve(p);
  return process.platform === "win32" ? s.toLowerCase() : s;
}

function isLoopbackUrl(u) {
  try {
    // Tolerate schemeless endpoints ("127.0.0.1:20127") the same way
    // isSelfHostedUpstream() does — otherwise the guard silently fails open.
    const url = u.includes("://") ? u : `http://${u}`;
    const h = new URL(url).hostname;
    return h === "localhost" || h === "::1" || h === "[::1]" || /^127\./.test(h);
  } catch { return false; }
}

function safeParseJson(str) {
  if (!str) return {};
  if (typeof str !== "string") return str;
  try { return JSON.parse(str); } catch { return {}; }
}

function convertRouterRow(row, dbPath, tag) {
  const tokens = safeParseJson(row.tokens) || {};
  const meta = safeParseJson(row.meta) || {};
  if (!meta.source) meta.source = "10r";
  meta.syncedFrom = tag || dbPath;
  // Machine-checkable provenance, independent of the --tag label: the
  // --import same-instance guard reads this to refuse feeding a file back
  // into the very instance it was exported from.
  meta.sourceDbPath = dbPath;
  // Gateway-sync marker: rows NATIVE on the source instance are real gateway
  // observations — the target's health scoring keeps them (exception to the
  // imported-rows exclusion). Rows the source instance itself imported from a
  // client ledger (zcode/mirasim/mimo) stay excluded, however far they travel.
  if (meta.imported !== true) meta.gatewaySync = true;
  // connectionId is the SOURCE instance's connection uuid — meaningless here;
  // keep it under meta for tracing but null the column so the target's
  // byAccount aggregation doesn't render foreign uuid fragments.
  if (row.connectionId) meta.sourceConnectionId = row.connectionId;
  const promptTokens = row.promptTokens ?? tokens.prompt_tokens ?? tokens.input_tokens ?? 0;
  const completionTokens = row.completionTokens ?? tokens.completion_tokens ?? tokens.output_tokens ?? 0;
  return {
    timestamp: row.timestamp,
    provider: row.provider || "unknown",
    model: row.model || "unknown",
    connectionId: null,
    apiKey: row.apiKey || null,
    endpoint: row.endpoint || null,
    promptTokens,
    completionTokens,
    // cost/status pass through untouched: native 10r/9r rows may carry real
    // metered spend and error statuses — unlike the plan-based sources above,
    // there is nothing to zero out here.
    cost: row.cost || 0,
    status: row.status || "ok",
    tokens,
    meta,
  };
}

function collectRouterEntries() {
  const localDefaults = routerDbCandidates(); // includes TENROUTER_DB when set
  let dbPath = args.dbPath;
  if (dbPath) {
    if (!fs.existsSync(dbPath)) {
      console.error(`error: db not found: ${dbPath}`);
      process.exit(1);
    }
  } else {
    const found = localDefaults.filter((p) => { try { return fs.existsSync(p); } catch { return false; } });
    if (found.length === 0) {
      console.error("error: no 10Router/9Router db found. Looked at:");
      for (const p of localDefaults) console.error(`  - ${p}`);
      console.error("use --db <path/to/data.sqlite> to point at another instance's database");
      process.exit(1);
    }
    dbPath = found[0];
    if (found.length > 1) log(`10r: multiple local instance dbs found, using ${dbPath} (override with --db)`);
  }

  // Same-instance guard: importing a live instance's db into ITSELF is worse
  // than a no-op — every row dedup-hits, and importUsageRows stamps
  // meta.imported=true on dedup hits, which would relabel every LIVE row as an
  // import in the request-details view. Loopback endpoint + local default path
  // is the classic accident (both defaults point at the same local instance).
  if (!args.force && !args.exportFile && isLoopbackUrl(args.endpoint)
      && localDefaults.some((p) => normPath(p) === normPath(dbPath))) {
    console.error(`error: ${dbPath} looks like the database of the very instance behind ${args.endpoint}`);
    console.error("(loopback endpoint + local default db path). Importing it into itself would");
    console.error("mark all live rows as imported. If this really is a different instance,");
    console.error("re-run with --force; otherwise pick the source db explicitly with --db.");
    process.exit(2);
  }

  const { tmpDir, dst } = snapshotDb(dbPath);
  try {
    const db = new DatabaseSync(dst, { readOnly: true });
    try {
      // Same column set the server's readUsageFromSqlite() accepts (which in
      // turn is documented for 9router files). Fallback for schema drift in
      // very old instances.
      let rows;
      try {
        rows = db.prepare(`SELECT timestamp, provider, model, connectionId, apiKey, endpoint, promptTokens, completionTokens, cost, status, tokens, meta FROM usageHistory ORDER BY id ASC`).all();
      } catch {
        rows = db.prepare(`SELECT timestamp, provider, model, promptTokens, completionTokens, tokens FROM usageHistory ORDER BY id ASC`).all();
      }
      log(`10r: read ${rows.length} rows from ${dbPath}`);
      // A NULL-timestamp row must never reach the server: importUsageRows
      // backfills `new Date().toISOString()` for it, which differs per run and
      // defeats signature dedup — every re-run would insert it again.
      const usable = rows.filter((r) => r.timestamp);
      const noTs = rows.length - usable.length;
      if (noTs > 0) log(`10r: skipped ${noTs} rows without a timestamp (would defeat dedup)`);
      return usable.map((r) => convertRouterRow(r, dbPath, args.tag));
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// LobsterAI desktop ledger (lobsterai.sqlite)
// ---------------------------------------------------------------------------

// Same 1h settlement window as CreditDaddy src/usageSync.js: holds back
// recently settled turns so both tools agree on finalized row signatures.
const LOBSTERAI_SETTLE_MS = 60 * 60 * 1000;

function lobsteraiDbCandidates() {
  const home = os.homedir();
  const roaming = process.env.APPDATA || path.join(home, "AppData", "Roaming");
  if (process.platform === "win32") {
    return [path.join(roaming, "LobsterAI", "lobsterai.sqlite")];
  }
  if (process.platform === "darwin") {
    return [path.join(home, "Library", "Application Support", "LobsterAI", "lobsterai.sqlite")];
  }
  return [path.join(process.env.XDG_CONFIG_HOME || path.join(home, ".config"), "LobsterAI", "lobsterai.sqlite")];
}

// Official channel check: turnUsage comes from LobsterAI's official
// /api/usage/llm-traces endpoint. When usageContext.serverBaseUrl is present,
// require it to point at lobsterai-server.youdao.com so self-hosted/custom
// gateways are never miscounted as official LobsterAI usage.
function isOfficialLobsteraiTurn(meta) {
  const base = meta?.llmTrace?.usageContext?.serverBaseUrl;
  if (typeof base === "string" && base.trim()) {
    try { return /^lobsterai-server\.youdao\.com$/i.test(new URL(base).hostname); } catch { return false; }
  }
  return true;
}

// Matches CreditDaddy's convertLobsteraiTurn (commit 23fc527d) field-for-field so
// 10Router's row-signature dedup merges imports from both tools without double-counting.
function convertLobsteraiTurn(row, meta, sessionModelOverride = null) {
  const tu = meta?.turnUsage;
  if (!tu || typeof tu !== "object") return { entries: [], skippedReason: "no-usage" };
  if (tu.status !== "settled") return { entries: [], skippedReason: "unsettled" };
  if (!isOfficialLobsteraiTurn(meta)) return { entries: [], skippedReason: "non-official" };
  const baseMs = Number(meta?.llmTrace?.startedAt || row?.created_at);
  if (!Number.isFinite(baseMs) || baseMs <= 0) return { entries: [], skippedReason: "no-ts" };

  const billingScope = tu.billingScope === "enterprise" ? "enterprise" : "personal";
  const provider = "lobsterai-" + billingScope;
  const fallbackModel = (typeof meta?.resolvedModelId === "string" && meta.resolvedModelId.trim())
    || (Array.isArray(tu.models) && typeof tu.models[0] === "string" && tu.models[0].trim())
    || (typeof sessionModelOverride === "string" && sessionModelOverride.startsWith("lobsterai-server/") ? sessionModelOverride.slice("lobsterai-server/".length).trim() : "")
    || "unknown";
  const reqCount = Number(tu.requestCount) || 0;
  const failedCount = Number(tu.failedRequestCount) || 0;
  const status = (meta?.turnOutcome === "failed" || (failedCount > 0 && failedCount >= reqCount)) ? "error" : "ok";
  const traceId = tu.traceId || meta?.llmTrace?.traceId || null;

  const rawItems = Array.isArray(tu.modelUsage) && tu.modelUsage.length
    ? tu.modelUsage
    : [{
      type: "text",
      model: fallbackModel,
      count: reqCount || 1,
      creditsUsed: tu.creditsUsed,
      displayCreditsUsed: tu.displayCreditsUsed,
      uncachedInputTokens: tu.uncachedInputTokens,
      cacheReadTokens: tu.cacheReadTokens,
      cacheWriteTokens: tu.cacheWriteTokens,
      outputTokens: tu.outputTokens,
      _topInputTokens: tu.inputTokens,
    }];

  const entries = [];
  let skippedMedia = 0;
  const seenModels = new Map();
  for (const item of rawItems) {
    if (!item || typeof item !== "object") continue;
    const usageType = item.type || "text";
    if (usageType !== "text") { skippedMedia++; continue; }
    const uncached = Number(item.uncachedInputTokens) || 0;
    const cacheRead = Number(item.cacheReadTokens) || 0;
    const cacheWrite = Number(item.cacheWriteTokens) || 0;
    const promptTokens = Number.isFinite(Number(item._topInputTokens)) && Number(item._topInputTokens) > 0
      ? Number(item._topInputTokens)
      : (uncached + cacheRead + cacheWrite);
    const completionTokens = Number(item.outputTokens) || 0;
    if (promptTokens + completionTokens <= 0) continue;

    const model = (typeof item.model === "string" && item.model.trim()) ? item.model.trim() : fallbackModel;
    const seq = seenModels.get(model) || 0;
    seenModels.set(model, seq + 1);
    const tokens = {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      ...(cacheRead ? { cache_read_input_tokens: cacheRead } : {}),
      ...(cacheWrite ? { cache_creation_input_tokens: cacheWrite } : {}),
    };
    const creditsUsed = Number(item.creditsUsed ?? tu.creditsUsed);
    const displayCreditsUsed = Number(item.displayCreditsUsed ?? tu.displayCreditsUsed);
    entries.push({
      // Fixed on llmTrace.startedAt (fallback created_at), never updatedAt or Date.now().
      timestamp: new Date(baseMs + seq).toISOString(),
      provider,
      model,
      connectionId: null,
      apiKey: null,
      endpoint: "lobsterai://desktop",
      // cost stays 0: creditsUsed is platform credits, not USD.
      cost: 0,
      status,
      tokens,
      meta: {
        source: "lobsterai",
        traceId,
        billingScope,
        requestCount: Number(item.count ?? tu.requestCount) || 1,
        failedRequestCount: failedCount,
        ...(Number.isFinite(creditsUsed) ? { creditsUsed } : {}),
        ...(Number.isFinite(displayCreditsUsed) ? { displayCreditsUsed } : {}),
        ...(item.tokenCreditEstimate ? { tokenCreditEstimate: item.tokenCreditEstimate } : {}),
        usageType,
        sessionId: row?.session_id || null,
        messageId: row?.id || null,
        ...(meta?.turnOutcome ? { turnOutcome: meta.turnOutcome } : {}),
        planUsage: true,
      },
    });
  }
  return { entries, skippedMedia };
}

function collectLobsteraiEntries(now = Date.now()) {
  let dbs;
  if (args.dbPath) {
    if (!fs.existsSync(args.dbPath)) {
      console.error(`error: db not found: ${args.dbPath}`);
      process.exit(1);
    }
    dbs = [args.dbPath];
  } else if (process.env.LOBSTERAI_DB) {
    if (!fs.existsSync(process.env.LOBSTERAI_DB)) {
      console.error(`error: LOBSTERAI_DB not found: ${process.env.LOBSTERAI_DB}`);
      process.exit(1);
    }
    dbs = [process.env.LOBSTERAI_DB];
  } else {
    const defaults = lobsteraiDbCandidates();
    dbs = defaults.filter((p) => { try { return fs.existsSync(p); } catch { return false; } });
    if (dbs.length === 0) {
      console.error("error: no LobsterAI db found. Looked at:");
      for (const p of defaults) console.error(`  - ${p}`);
      console.error("use --db <path/to/lobsterai.sqlite> or env LOBSTERAI_DB to specify a path");
      process.exit(1);
    }
  }

  const out = [];
  const seenTrace = new Set();
  let unreadable = 0, unsettled = 0, skippedMedia = 0, skippedNonOfficial = 0, skippedNoTs = 0;

  for (const dbPath of dbs) {
    let tmpDir;
    try {
      const snap = snapshotDb(dbPath);
      tmpDir = snap.tmpDir;
      const db = new DatabaseSync(snap.dst, { readOnly: true });
      try {
        let cols;
        try {
          cols = new Set(db.prepare("PRAGMA table_info(cowork_messages)").all().map((c) => c.name));
        } catch { cols = new Set(); }
        if (!cols.has("id") || !cols.has("type") || !cols.has("metadata") || !cols.has("created_at")) {
          unreadable++;
          continue;
        }
        let hasSessions = false;
        try {
          const sCols = new Set(db.prepare("PRAGMA table_info(cowork_sessions)").all().map((c) => c.name));
          hasSessions = sCols.has("id") && sCols.has("model_override");
        } catch { /* optional table */ }
        const sql = hasSessions
          ? "SELECT m.id, m.session_id, m.metadata, m.created_at, s.model_override FROM cowork_messages m LEFT JOIN cowork_sessions s ON s.id = m.session_id WHERE m.type = 'user' ORDER BY m.created_at ASC"
          : "SELECT id, session_id, metadata, created_at, NULL AS model_override FROM cowork_messages WHERE type = 'user' ORDER BY created_at ASC";
        for (const r of db.prepare(sql).all()) {
          if (!r.metadata) continue;
          let meta;
          try { meta = JSON.parse(r.metadata); } catch { continue; }
          const tu = meta?.turnUsage;
          if (!tu || typeof tu !== "object") continue;
          if (tu.status !== "settled") { unsettled++; continue; }
          const startMs = Number(meta?.llmTrace?.startedAt || r.created_at);
          const settledMs = Number(tu.updatedAt || startMs);
          if (!Number.isFinite(startMs) || startMs <= 0) { skippedNoTs++; continue; }
          if (now - startMs < LOBSTERAI_SETTLE_MS || (Number.isFinite(settledMs) && now - settledMs < LOBSTERAI_SETTLE_MS)) {
            unsettled++;
            continue;
          }
          const traceId = tu.traceId || meta?.llmTrace?.traceId || null;
          if (traceId) {
            if (seenTrace.has(traceId)) continue;
            seenTrace.add(traceId);
          }
          const res = convertLobsteraiTurn(r, meta, r.model_override || null);
          if (res.skippedReason === "non-official") { skippedNonOfficial++; continue; }
          if (res.skippedReason === "no-ts") { skippedNoTs++; continue; }
          if (res.skippedReason === "unsettled") { unsettled++; continue; }
          if (res.skippedMedia) skippedMedia += res.skippedMedia;
          out.push(...res.entries);
        }
      } finally {
        db.close();
      }
    } catch {
      unreadable++;
    } finally {
      if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  if (unreadable > 0) log(`lobsterai: skipped ${unreadable} unreadable db(s) (corrupt or missing cowork_messages schema)`);
  if (unsettled > 0) log(`lobsterai: skipped ${unsettled} unsettled turn(s) (not settled or within 1h settlement window)`);
  if (skippedMedia > 0) log(`lobsterai: skipped ${skippedMedia} media billing item(s) (image/video without token counts)`);
  if (skippedNonOfficial > 0) log(`lobsterai: skipped ${skippedNonOfficial} turn(s) from non-official serverBaseUrl`);
  if (skippedNoTs > 0) log(`lobsterai: skipped ${skippedNoTs} turn(s) without valid timestamp`);
  return out;
}

function collectEntries() {
  if (args.source === "opencode") return collectOpencodeEntries();
  if (args.source === "mirasim") return collectMirasimEntries();
  if (args.source === "mimo") return collectMimoEntries();
  if (args.source === "lobsterai") return collectLobsteraiEntries();
  if (args.source === "10r") return collectRouterEntries();
  return collectZcodeEntries();
}

// POST entries in bounded batches; 10router dedups so re-runs are safe.
async function postEntries(selected) {
  const BATCH = 5000;
  let imported = 0, skipped = 0;
  for (let i = 0; i < selected.length; i += BATCH) {
    const data = await importBatch(selected.slice(i, i + BATCH), args);
    imported += data.imported || 0;
    skipped += data.skipped || 0;
  }
  log(`done: imported ${imported}, skipped ${skipped} (of ${selected.length})`);
}

function applyLimit(entries) {
  return args.limit > 0 ? entries.slice(-args.limit) : entries;
}

async function main() {
  // Offline import: read a previously exported JSON, POST it. No ZCode db
  // access — this runs on whatever machine can reach the 10Router instance.
  if (args.importFile) {
    let payload;
    try {
      payload = JSON.parse(fs.readFileSync(args.importFile, "utf8"));
    } catch (err) {
      console.error(`error: cannot read import file ${args.importFile}: ${err.message}`);
      process.exit(1);
    }
    const raw = payload.usageHistory || payload.usage;
    if (!Array.isArray(raw)) {
      console.error("error: file is not a usage export (expected { usageHistory: [...] })");
      process.exit(1);
    }
    const selected = applyLimit(raw);
    if (selected.length === 0) {
      log("nothing to import (0 rows in file)");
      return;
    }

    // Same-instance guard for offline files: a JSON exported by `--source 10r`
    // records its source db path in meta.sourceDbPath (meta.syncedFrom as a
    // fallback for label-only files). Feeding it back into the very instance
    // behind that path (loopback endpoint) is the same accident the online
    // mode refuses — every row dedup-hits and the server stamps
    // meta.imported=true on the LIVE rows.
    if (!args.force && isLoopbackUrl(args.endpoint)) {
      const localDefaults = routerDbCandidates();
      const seenPaths = new Set();
      for (const r of raw.slice(0, 200)) { // provenance is uniform per file; sample is enough
        const m = r && typeof r.meta === "object" ? r.meta : null;
        if (!m) continue;
        if (m.sourceDbPath) seenPaths.add(normPath(m.sourceDbPath));
        else if (m.source === "10r" && m.syncedFrom) seenPaths.add(normPath(m.syncedFrom));
      }
      if (localDefaults.some((p) => seenPaths.has(normPath(p)))) {
        console.error(`error: ${args.importFile} was exported from the database of the very instance behind ${args.endpoint}`);
        console.error("(loopback endpoint + local default db path in meta.sourceDbPath). Importing it");
        console.error("into itself would mark all live rows as imported. Use --force only if this");
        console.error("really is a different instance (e.g. the file was copied from elsewhere).");
        process.exit(2);
      }
    }
    if (args.dryRun) {
      log(`[dry-run] would import ${selected.length} rows from ${args.importFile} to ${args.endpoint}`);
      return;
    }
    log(`importing ${selected.length} rows from ${args.importFile} → ${args.endpoint}`);
    await postEntries(selected);
    return;
  }

  // Both remaining modes read the local ZCode ledger.
  const entries = applyLimit(collectEntries());
  if (entries.length === 0) {
    log("nothing to export (0 rows after filtering)");
    return;
  }

  // Offline export: write a JSON file shaped exactly like the import API's
  // payload — feed it back with --import, or load it in the dashboard's
  // JSON usage-import UI. No network, no credentials.
  if (args.exportFile) {
    const doc = {
      source: "zcode-plugin",
      exportedAt: new Date().toISOString(),
      rowCount: entries.length,
      usageHistory: entries,
    };
    fs.writeFileSync(args.exportFile, JSON.stringify(doc));
    const sizeKb = Math.round(fs.statSync(args.exportFile).size / 1024);
    log(`exported ${entries.length} rows → ${args.exportFile} (${sizeKb} KB)`);
    log(`next: carry the file to a machine that can reach 10Router and run`);
    log(`  node export-usage.mjs --import ${args.exportFile} --endpoint http://<host>:<port> --key sk-…`);
    return;
  }

  if (args.dryRun) {
    log(`[dry-run] would import ${entries.length} rows to ${args.endpoint}`);
    const byProvider = {};
    for (const e of entries) byProvider[e.provider] = (byProvider[e.provider] || 0) + 1;
    for (const [p, c] of Object.entries(byProvider).sort()) log(`  ${p}: ${c}`);
    log(`  sample: ${JSON.stringify(entries[entries.length - 1]).slice(0, 240)}`);
    return;
  }

  // One batch; 10router inserts in a single transaction. Keep payloads bounded
  // in case a ledger grows huge — 5k rows ≈ 2 MB JSON.
  await postEntries(entries);
}

main().catch((err) => {
  console.error(`error: ${err.message}`);
  process.exit(1);
});
