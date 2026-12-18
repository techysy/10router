// API key endpoint digest: the Endpoint & Key page shows, for each key we
// created, which API endpoint (e.g. /v1/messages, i.e. mirasim calling 10Router)
// was active today and which model that endpoint used most.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { vi } from "vitest";
import { KEYLESS_DIGEST_BUCKET } from "@/lib/db/repos/usageRepo.js";

const hashApiKey = async (key) => (await import("@/lib/db/crypto/apiKeyIdentity.js")).hashApiKey(key);

const originalDataDir = process.env.DATA_DIR;
let tempDir;
let db;

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "10router-key-endpoint-"));
  process.env.DATA_DIR = tempDir;
  vi.resetModules();
  db = await import("@/lib/db/index.js");
  await db.initDb();
});

afterAll(() => {
  try {
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch { /* OS temp reaper will collect it */ }
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

describe("getAllApiKeyEndpointDigests", () => {
  it("groups today's rows by API key and endpoint, with the busiest model per endpoint", async () => {
    const stamp = new Date().toISOString();
    let n = 0;
    const add = async (hash, endpoint, model, prompt, completion) => {
      await db.saveRequestUsage({
        provider: "demo", model, endpoint, status: "ok", timestamp: stamp,
        tokens: { prompt_tokens: prompt, completion_tokens: completion },
        usageKey: `key-digest-${++n}`,
        apiKey: hash,
      });
    };
    // hash A: /v1/messages (mirasim-style client) uses two models; /v1/chat/completions one.
    await add("hash-a", "/v1/messages", "claude-fable", 100, 20);
    await add("hash-a", "/v1/messages", "claude-fable", 50, 10);
    await add("hash-a", "/v1/messages", "gpt-astra", 10, 0);
    await add("hash-a", "/v1/chat/completions", "gpt-astra", 5, 5);
    // hash B: a different API key, one endpoint; rejected row with 0 tokens is noise.
    await add("hash-b", "/v1/responses", "kimi-k3", 1, 1);
    await add("hash-b", "/v1/responses", "kimi-k3", 0, 0);

    const hashA = await hashApiKey("hash-a");
    const hashB = await hashApiKey("hash-b");
    const digests = await db.getAllApiKeyEndpointDigests(db.localStartOfDayIso());
    expect(Object.keys(digests).sort()).toEqual([hashA, hashB].sort());
    expect(digests[hashA]).toMatchObject({ activeEndpoints: 2, requests: 4, tokens: 200 });
    expect(digests[hashA].endpoints[0]).toMatchObject({
      endpoint: "/v1/messages", requests: 3, tokens: 190,
      topModel: { rawModel: "claude-fable", requests: 2, tokens: 180 },
    });
    // The digest card renders the full model breakdown; topModel alone hides
    // the smaller models that actually contributed to the endpoint totals.
    expect(digests[hashA].endpoints[0].models.map((m) => [m.rawModel, m.requests, m.tokens])).toEqual([
      ["claude-fable", 2, 180],
      ["gpt-astra", 1, 10],
    ]);
    expect(digests[hashA].endpoints[1].topModel.rawModel).toBe("gpt-astra");
    expect(digests[hashB]).toMatchObject({ activeEndpoints: 1, requests: 1, tokens: 2 });
  });

  it("keeps keyless (synced/imported) rows in their own bucket, never under a key", async () => {
    const adapter = await (await import("@/lib/db/driver.js")).getAdapter();
    adapter.run(`DELETE FROM usageHistory`);
    const stamp = new Date().toISOString();
    const { importUsageRows } = await import("@/lib/db/repos/usageRepo.js");

    // What the Mirasim ledger sync writes: provider "mirasim-antigravity",
    // endpoint "mirasim://antigravity", no apiKey / apiKeyHash, meta.imported.
    const synced = await importUsageRows([
      {
        timestamp: stamp, provider: "mirasim-antigravity", model: "gemini-4-hydrogen",
        endpoint: "mirasim://antigravity", status: "ok",
        tokens: { prompt_tokens: 47859, completion_tokens: 664 },
        meta: { imported: true, source: "mirasim" },
      },
      {
        timestamp: stamp, provider: "mirasim-antigravity", model: "gemini-4-hydrogen",
        endpoint: "mirasim://antigravity", status: "ok",
        tokens: { prompt_tokens: 1000, completion_tokens: 100 },
        meta: { imported: true, source: "mirasim" },
      },
    ]);
    expect(synced.imported).toBe(2);

    const hashA = await hashApiKey("hash-a");
    await db.saveRequestUsage({
      provider: "demo", model: "claude-fable", endpoint: "/v1/messages", status: "ok", timestamp: stamp,
      tokens: { prompt_tokens: 10, completion_tokens: 5 },
      usageKey: "key-digest-keyed-1",
      apiKey: "hash-a",
    });

    const digests = await db.getAllApiKeyEndpointDigests(db.localRolling24hIso());
    expect(Object.keys(digests).sort()).toEqual([hashA, KEYLESS_DIGEST_BUCKET].sort());
    // The synced calls are counted, under the keyless bucket only.
    expect(digests[KEYLESS_DIGEST_BUCKET]).toMatchObject({ activeEndpoints: 1, requests: 2, tokens: 49623 });
    expect(digests[KEYLESS_DIGEST_BUCKET].endpoints[0]).toMatchObject({
      endpoint: "mirasim://antigravity", requests: 2, tokens: 49623,
      topModel: { rawModel: "gemini-4-hydrogen", provider: "mirasim-antigravity", requests: 2, tokens: 49623 },
    });
    // …and the keyed digest is untouched by them.
    expect(digests[hashA]).toMatchObject({ activeEndpoints: 1, requests: 1, tokens: 15 });
  });

  it("returns an empty map when nobody called today", async () => {
    const adapter = await (await import("@/lib/db/driver.js")).getAdapter();
    adapter.run(`DELETE FROM usageHistory`);
    expect(await db.getAllApiKeyEndpointDigests(db.localStartOfDayIso())).toEqual({});
  });
});
