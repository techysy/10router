// End-to-end regressions for `zcode-plugin/scripts/export-usage.mjs --source lobsterai`.
// Verifies schema parsing, billingScope provider mapping, cache-inclusive token
// math, settlement/official/media filtering, path overrides, error handling, and
// row-signature deduplication compatibility with CreditDaddy commit 23fc527d.
import { describe, it, expect, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const SCRIPT = fileURLToPath(new URL("../../zcode-plugin/scripts/export-usage.mjs", import.meta.url));
const dirs = [];

function mkTmpDir(prefix = "10router-export-lobsterai-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const d of dirs) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* sqlite handle on Windows */ }
  }
});

function runCli(args, env = {}) {
  return spawnSync(process.execPath, ["--no-warnings", SCRIPT, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

function dedupSignature(entry) {
  const tokens = entry.tokens || {};
  const promptTokens = tokens.prompt_tokens || tokens.input_tokens || entry.promptTokens || 0;
  const completionTokens = tokens.completion_tokens || tokens.output_tokens || entry.completionTokens || 0;
  return [
    entry.timestamp || "",
    entry.provider || "",
    entry.model || "",
    entry.connectionId || "",
    entry.apiKeyHash || "",
    promptTokens,
    completionTokens,
  ].join("\0");
}

function mkTurnMeta({
  traceId,
  status = "settled",
  startedAt,
  updatedAt,
  billingScope = "personal",
  serverBaseUrl = "https://lobsterai-server.youdao.com",
  turnOutcome = "completed",
  resolvedModelId,
  requestCount = 1,
  failedRequestCount = 0,
  creditsUsed = 2.5,
  displayCreditsUsed = 2.49,
  uncachedInputTokens = 100,
  cacheReadTokens = 50,
  cacheWriteTokens = 20,
  inputTokens,
  outputTokens = 25,
  models,
  modelUsage,
}) {
  return JSON.stringify({
    ...(resolvedModelId ? { resolvedModelId } : {}),
    turnOutcome,
    llmTrace: {
      traceId,
      startedAt,
      usageContext: serverBaseUrl === undefined ? {} : { serverBaseUrl },
    },
    turnUsage: {
      traceId,
      status,
      billingScope,
      requestCount,
      failedRequestCount,
      ...(models ? { models } : {}),
      creditsUsed,
      displayCreditsUsed,
      uncachedInputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      ...(inputTokens !== undefined ? { inputTokens } : {}),
      outputTokens,
      updatedAt,
      ...(modelUsage !== undefined ? { modelUsage } : {}),
    },
  });
}

function createSyntheticDb(filePath, { includeSessions = true, rows = [], sessions = [] } = {}) {
  const db = new DatabaseSync(filePath);
  if (includeSessions) {
    db.exec("CREATE TABLE cowork_sessions (id TEXT PRIMARY KEY, model_override TEXT)");
    const insS = db.prepare("INSERT INTO cowork_sessions VALUES (?, ?)");
    for (const s of sessions) insS.run(s.id, s.model_override);
  }
  db.exec("CREATE TABLE cowork_messages (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, content TEXT, metadata TEXT, created_at INTEGER)");
  const insM = db.prepare("INSERT INTO cowork_messages VALUES (?, ?, ?, ?, ?, ?)");
  for (const r of rows) {
    insM.run(r.id, r.session_id ?? "s1", r.type ?? "user", r.content ?? "secret prompt never exported", r.metadata ?? null, r.created_at ?? null);
  }
  db.close();
}

describe("export-usage.mjs --source lobsterai CLI contract", () => {
  it("lists lobsterai and LOBSTERAI_DB in --help and rejects invalid flags", () => {
    const help = runCli(["--help"]);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("--source lobsterai");
    expect(help.stdout).toContain("LOBSTERAI_DB");

    const badSrc = runCli(["--source", "unknown-src", "--export", path.join(mkTmpDir(), "x.json")]);
    expect(badSrc.status).toBe(2);
    expect(badSrc.stderr).toContain("lobsterai");

    const badDb = runCli(["--source", "zcode", "--db", "foo.sqlite", "--export", path.join(mkTmpDir(), "x.json")]);
    expect(badDb.status).toBe(2);
    expect(badDb.stderr).toContain("10r or --source lobsterai");

    const missingDb = runCli(["--source", "lobsterai", "--db", path.join(mkTmpDir(), "missing.sqlite"), "--export", path.join(mkTmpDir(), "x.json")]);
    expect(missingDb.status).toBe(1);
    expect(missingDb.stderr).toContain("db not found");

    const missingEnv = runCli(
      ["--source", "lobsterai", "--export", path.join(mkTmpDir(), "x.json")],
      { LOBSTERAI_DB: path.join(mkTmpDir(), "missing-env.sqlite") },
    );
    expect(missingEnv.status).toBe(1);
    expect(missingEnv.stderr).toContain("LOBSTERAI_DB not found");
  });
});

describe("export-usage.mjs --source lobsterai parsing & CreditDaddy parity", () => {
  it("parses settled turns, handles personal/enterprise scopes, cache tokens, media skips, dedup, and keeps cost=0", () => {
    const dir = mkTmpDir();
    const dbPath = path.join(dir, "lobsterai.sqlite");
    const outPath = path.join(dir, "out.json");
    const now = Date.now();
    const oldMs = now - 3 * 3600e3;
    const freshMs = now - 15 * 60e3;

    createSyntheticDb(dbPath, {
      sessions: [
        { id: "s1", model_override: "lobsterai-server/kimi-k3.2-flash" },
        { id: "s2", model_override: "lobsterai-server/deepseek-flash" },
      ],
      rows: [
        // 1. Personal turn with cache read + cache write + duplicate model item + media item
        {
          id: "u-personal",
          session_id: "s1",
          created_at: oldMs - 500,
          metadata: mkTurnMeta({
            traceId: "1".repeat(32),
            status: "settled",
            startedAt: oldMs,
            updatedAt: oldMs + 300_000,
            billingScope: "personal",
            requestCount: 10,
            creditsUsed: 45.980624,
            displayCreditsUsed: 45.97,
            modelUsage: [
              {
                type: "text",
                model: "kimi-k3.2-flash",
                count: 9,
                creditsUsed: 40.5,
                displayCreditsUsed: 40.49,
                uncachedInputTokens: 1000,
                cacheReadTokens: 5000,
                cacheWriteTokens: 200,
                outputTokens: 300,
                tokenCreditEstimate: { uncachedInput: 10, cacheRead: 1, cacheWrite: 0.5, output: 2 },
              },
              {
                type: "text",
                model: "kimi-k3.2-flash",
                count: 1,
                creditsUsed: 5.480624,
                uncachedInputTokens: 100,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                outputTokens: 40,
              },
              { type: "image", model: "img-gen", count: 1, creditsUsed: 5 },
            ],
          }),
        },
        // 2. Duplicate traceId — must be deduplicated
        {
          id: "u-dup",
          session_id: "s1",
          created_at: oldMs + 1000,
          metadata: mkTurnMeta({
            traceId: "1".repeat(32),
            status: "settled",
            startedAt: oldMs + 1000,
            updatedAt: oldMs + 2000,
            billingScope: "personal",
            modelUsage: [{ type: "text", model: "kimi-k3.2-flash", count: 1, uncachedInputTokens: 10, outputTokens: 5 }],
          }),
        },
        // 3. Enterprise turn without modelUsage (fallback to top-level + session model_override) and failed outcome
        {
          id: "u-enterprise",
          session_id: "s2",
          created_at: oldMs + 5000,
          metadata: mkTurnMeta({
            traceId: "2".repeat(32),
            status: "settled",
            startedAt: oldMs + 5000,
            updatedAt: oldMs + 6000,
            billingScope: "enterprise",
            turnOutcome: "failed",
            requestCount: 1,
            failedRequestCount: 1,
            creditsUsed: 1.5,
            displayCreditsUsed: 1.5,
            uncachedInputTokens: 400,
            cacheReadTokens: 100,
            cacheWriteTokens: 0,
            inputTokens: 500,
            outputTokens: 20,
          }),
        },
        // 4. Unsettled (partial) — skipped
        {
          id: "u-partial",
          session_id: "s1",
          created_at: oldMs,
          metadata: mkTurnMeta({
            traceId: "3".repeat(32),
            status: "partial",
            startedAt: oldMs,
            updatedAt: oldMs + 1000,
            modelUsage: [{ type: "text", model: "kimi-k3.2-flash", uncachedInputTokens: 10, outputTokens: 5 }],
          }),
        },
        // 5. Settled within 1h window — skipped
        {
          id: "u-fresh",
          session_id: "s1",
          created_at: oldMs,
          metadata: mkTurnMeta({
            traceId: "4".repeat(32),
            status: "settled",
            startedAt: oldMs,
            updatedAt: freshMs,
            modelUsage: [{ type: "text", model: "kimi-k3.2-flash", uncachedInputTokens: 10, outputTokens: 5 }],
          }),
        },
        // 6. Non-official serverBaseUrl — skipped
        {
          id: "u-third-party",
          session_id: "s1",
          created_at: oldMs,
          metadata: mkTurnMeta({
            traceId: "5".repeat(32),
            status: "settled",
            startedAt: oldMs,
            updatedAt: oldMs + 1000,
            serverBaseUrl: "https://other.example.com",
            modelUsage: [{ type: "text", model: "kimi-k3.2-flash", uncachedInputTokens: 10, outputTokens: 5 }],
          }),
        },
        // 7. Assistant message — ignored
        {
          id: "a-skip",
          session_id: "s1",
          type: "assistant",
          created_at: oldMs,
          metadata: mkTurnMeta({
            traceId: "6".repeat(32),
            status: "settled",
            startedAt: oldMs,
            updatedAt: oldMs + 1000,
            modelUsage: [{ type: "text", model: "kimi-k3.2-flash", uncachedInputTokens: 10, outputTokens: 5 }],
          }),
        },
        // 8. User message without turnUsage — ignored
        {
          id: "u-empty",
          session_id: "s1",
          created_at: oldMs,
          metadata: JSON.stringify({}),
        },
      ],
    });

    const res = runCli(["--source", "lobsterai", "--db", dbPath, "--export", outPath]);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("skipped 2 unsettled turn(s)");
    expect(res.stdout).toContain("skipped 1 media billing item(s)");
    expect(res.stdout).toContain("skipped 1 turn(s) from non-official serverBaseUrl");
    // Ensure prompt content is never leaked in stdout/stderr
    expect(res.stdout + res.stderr).not.toContain("secret prompt never exported");

    const rawJson = fs.readFileSync(outPath, "utf8");
    expect(rawJson).not.toContain("secret prompt never exported");
    const doc = JSON.parse(rawJson);
    expect(doc.rowCount).toBe(3);
    expect(doc.usageHistory).toHaveLength(3);

    const [p0, p1, ent] = doc.usageHistory;
    // First item: cache-inclusive prompt_tokens = 1000 + 5000 + 200 = 6200
    expect(p0).toMatchObject({
      timestamp: new Date(oldMs).toISOString(),
      provider: "lobsterai-personal",
      model: "kimi-k3.2-flash",
      connectionId: null,
      apiKey: null,
      endpoint: "lobsterai://desktop",
      cost: 0,
      status: "ok",
      tokens: {
        prompt_tokens: 6200,
        completion_tokens: 300,
        cache_read_input_tokens: 5000,
        cache_creation_input_tokens: 200,
      },
      meta: {
        source: "lobsterai",
        traceId: "1".repeat(32),
        billingScope: "personal",
        requestCount: 9,
        failedRequestCount: 0,
        creditsUsed: 40.5,
        displayCreditsUsed: 40.49,
        tokenCreditEstimate: { uncachedInput: 10, cacheRead: 1, cacheWrite: 0.5, output: 2 },
        usageType: "text",
        sessionId: "s1",
        messageId: "u-personal",
        turnOutcome: "completed",
        planUsage: true,
      },
    });
    // Second item of same model in same turn shifts timestamp by +1ms
    expect(p1.timestamp).toBe(new Date(oldMs + 1).toISOString());
    expect(p1.tokens).toEqual({ prompt_tokens: 100, completion_tokens: 40 });
    expect(p1.cost).toBe(0);

    // Enterprise fallback item
    expect(ent).toMatchObject({
      timestamp: new Date(oldMs + 5000).toISOString(),
      provider: "lobsterai-enterprise",
      model: "deepseek-flash",
      endpoint: "lobsterai://desktop",
      cost: 0,
      status: "error",
      tokens: {
        prompt_tokens: 500,
        completion_tokens: 20,
        cache_read_input_tokens: 100,
      },
      meta: {
        source: "lobsterai",
        traceId: "2".repeat(32),
        billingScope: "enterprise",
        requestCount: 1,
        failedRequestCount: 1,
        creditsUsed: 1.5,
        displayCreditsUsed: 1.5,
        usageType: "text",
        sessionId: "s2",
        messageId: "u-enterprise",
        turnOutcome: "failed",
        planUsage: true,
      },
    });

    // Dedup signature parity with CreditDaddy's convertLobsteraiTurn output
    const creditDaddyTwin = {
      timestamp: new Date(oldMs).toISOString(),
      provider: "lobsterai-personal",
      model: "kimi-k3.2-flash",
      connectionId: null,
      apiKeyHash: null,
      tokens: { prompt_tokens: 6200, completion_tokens: 300 },
    };
    expect(dedupSignature(p0)).toBe(dedupSignature(creditDaddyTwin));

    // LOBSTERAI_DB env var override + --dry-run mode
    const dry = runCli(
      ["--source", "lobsterai", "--endpoint", "http://127.0.0.1:20127", "--key", "sk-test", "--dry-run"],
      { LOBSTERAI_DB: dbPath },
    );
    expect(dry.status).toBe(0);
    expect(dry.stdout).toContain("[dry-run] would import 3 rows");
    expect(dry.stdout).toContain("lobsterai-personal: 2");
    expect(dry.stdout).toContain("lobsterai-enterprise: 1");
    expect(dry.stdout).not.toContain("secret prompt never exported");
  });

  it("works without cowork_sessions table and skips unreadable/missing-table sqlite files gracefully", () => {
    const dir = mkTmpDir();
    const noSessionsDb = path.join(dir, "no-sessions.sqlite");
    const outPath = path.join(dir, "out.json");
    const oldMs = Date.now() - 4 * 3600e3;

    createSyntheticDb(noSessionsDb, {
      includeSessions: false,
      rows: [
        {
          id: "u-1",
          session_id: "s-only",
          created_at: oldMs,
          metadata: mkTurnMeta({
            traceId: "a".repeat(32),
            status: "settled",
            startedAt: oldMs,
            updatedAt: oldMs + 1000,
            resolvedModelId: "MiniMax-M4",
            modelUsage: [{ type: "text", model: "MiniMax-M4", count: 1, uncachedInputTokens: 200, cacheReadTokens: 80, outputTokens: 50 }],
          }),
        },
      ],
    });
    const r1 = runCli(["--source", "lobsterai", "--db", noSessionsDb, "--export", outPath]);
    expect(r1.status).toBe(0);
    const doc = JSON.parse(fs.readFileSync(outPath, "utf8"));
    expect(doc.rowCount).toBe(1);
    expect(doc.usageHistory[0].model).toBe("MiniMax-M4");
    expect(doc.usageHistory[0].tokens).toEqual({
      prompt_tokens: 280,
      completion_tokens: 50,
      cache_read_input_tokens: 80,
    });

    const bogusDb = path.join(dir, "bogus.sqlite");
    const bdb = new DatabaseSync(bogusDb);
    bdb.exec("CREATE TABLE other (x INTEGER)");
    bdb.close();
    const r2 = runCli(["--source", "lobsterai", "--db", bogusDb, "--export", path.join(dir, "bogus.json")]);
    expect(r2.status).toBe(0);
    expect(r2.stdout).toContain("skipped 1 unreadable db(s)");
    expect(r2.stdout).toContain("nothing to export");
  });
});
