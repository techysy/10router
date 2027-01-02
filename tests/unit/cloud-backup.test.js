// 云端备份模块单测：分片快照 / 三 provider 协议与安全校验 / 多 provider 独立配置与同时启用 /
// 批量备份 / 指定来源恢复 / 定时判定 / 迁移 018 建表 / 凭据加密落库 / 路由校验。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import { fileURLToPath } from "node:url";

// 路由鉴权 mock：只验证路由层参数校验与 401，不依赖 next/headers 请求上下文。
const authMock = vi.hoisted(() => ({ value: false }));
vi.mock("@/lib/cloudBackup/routeAuth", () => ({
  isCloudBackupAuthorized: vi.fn(async () => authMock.value),
}));

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "10router-cloudbackup-"));
const originalDataDir = process.env.DATA_DIR;
process.env.DATA_DIR = tempDir;

const dbApi = await import("@/lib/db/index.js");
const { pushSnapshotBlob, pullSnapshotBlob, splitTextByBytes } = await import("@/lib/cloudBackup/snapshot.js");
const { getProvider, listProviders } = await import("@/lib/cloudBackup/providers.js");
const service = await import("@/lib/cloudBackup/service.js");
const store = await import("@/lib/cloudBackup/store.js");
const scheduler = await import("@/lib/cloudBackup/scheduler.js");
const { BACKUP_KEY } = await import("@/lib/cloudBackup/constants.js");
const migration018 = await import("@/lib/db/migrations/018-cloud-backup.js");
const { GET: getState, PUT: putConfig, DELETE: deleteConfig } = await import("@/app/api/cloud-backup/route.js");
const { POST: runBackupRoute } = await import("@/app/api/cloud-backup/run/route.js");
const { POST: restoreRoute } = await import("@/app/api/cloud-backup/restore/route.js");
const { GET: getLogRoute } = await import("@/app/api/cloud-backup/log/route.js");

const originalFetch = globalThis.fetch;

beforeAll(async () => {
  await dbApi.initDb();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  globalThis.__cloudBackupRunning = false;
  authMock.value = false;
  vi.restoreAllMocks();
});

afterAll(() => {
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* open sqlite handle on Windows */ }
});

function memoryAdapter() {
  const map = new Map();
  return {
    map,
    async put(key, payload) { map.set(key, payload); },
    async get(key) { return map.has(key) ? map.get(key) : null; },
    async list(prefix) { return [...map.keys()].filter((k) => k.startsWith(prefix)); },
    async del(keys) { for (const k of keys) map.delete(k); },
  };
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

// 模拟 Turso SQL over HTTP /v2/pipeline（内存表 + 协议断言）。
function makeTursoFetch(storeMap) {
  return async (url, init = {}) => {
    if (!String(url).endsWith("/v2/pipeline")) throw new Error(`unexpected turso url: ${url}`);
    if (init.headers?.Authorization !== "Bearer turso-token") {
      return jsonResponse({ results: [{ type: "error", error: { message: "401 unauthorized" } }] }, 401);
    }
    const body = JSON.parse(init.body);
    const stmt = body.requests?.[0]?.stmt || {};
    const sql = stmt.sql || "";
    const args = (stmt.args || []).map((a) => (a.type === "null" ? null : a.value));
    let rows = [];
    if (/^CREATE TABLE/i.test(sql)) rows = [];
    else if (/^INSERT INTO sync_blob/i.test(sql)) storeMap.set(args[0], args[1]);
    else if (/^SELECT payload FROM sync_blob/i.test(sql)) {
      if (storeMap.has(args[0])) rows = [[{ type: "text", value: storeMap.get(args[0]) }]];
    } else if (/^SELECT project_id FROM sync_blob WHERE project_id LIKE/i.test(sql)) {
      const prefix = String(args[0]).replace(/%$/, "");
      rows = [...storeMap.keys()].filter((k) => k.startsWith(prefix)).map((k) => [{ type: "text", value: k }]);
    } else if (/^DELETE FROM sync_blob/i.test(sql)) storeMap.delete(args[0]);
    const cols = /SELECT payload/i.test(sql)
      ? [{ name: "payload" }]
      : /SELECT project_id/i.test(sql) ? [{ name: "project_id" }] : [];
    return jsonResponse({
      results: [
        { type: "ok", response: { type: "execute", result: { cols, rows } } },
        { type: "ok", response: { type: "close" } },
      ],
    });
  };
}

// 模拟 Cloudflare D1 REST API。
function makeD1Fetch(storeMap) {
  return async (url, init = {}) => {
    if (!String(url).includes("/accounts/acc-1/d1/database/db-1/query")) {
      throw new Error(`unexpected d1 url: ${url}`);
    }
    if (init.headers?.Authorization !== "Bearer cf-token") {
      return jsonResponse({ success: false, errors: [{ message: "Authentication error" }] }, 403);
    }
    const { sql, params = [] } = JSON.parse(init.body);
    let results = [];
    if (/^INSERT INTO sync_blob/i.test(sql)) storeMap.set(params[0], params[1]);
    else if (/^SELECT payload FROM sync_blob/i.test(sql)) {
      if (storeMap.has(params[0])) results = [{ payload: storeMap.get(params[0]) }];
    } else if (/^SELECT project_id FROM sync_blob WHERE project_id LIKE/i.test(sql)) {
      const prefix = String(params[0]).replace(/%$/, "");
      results = [...storeMap.keys()].filter((k) => k.startsWith(prefix)).map((k) => ({ project_id: k }));
    } else if (/^DELETE FROM sync_blob/i.test(sql)) storeMap.delete(params[0]);
    return jsonResponse({ success: true, result: [{ results }] });
  };
}

// 模拟 Supabase PostgREST /rest/v1/sync_blob。
function makeSupabaseFetch(storeMap) {
  return async (url, init = {}) => {
    const u = String(url);
    if (!u.startsWith("https://demo.supabase.co/rest/v1/sync_blob")) throw new Error(`unexpected supabase url: ${u}`);
    if (init.headers?.apikey !== "sb-secret" || init.headers?.Authorization !== "Bearer sb-secret") {
      return jsonResponse({ message: "Invalid API key" }, 401);
    }
    const method = init.method || "GET";
    if (method === "POST") {
      for (const row of JSON.parse(init.body)) storeMap.set(row.project_id, row.payload);
      return new Response(null, { status: 201 });
    }
    if (method === "DELETE") {
      const m = u.match(/project_id=in\.\((.*)\)$/);
      const keys = decodeURIComponent(m?.[1] || "").split(",").map((s) => s.replace(/^"|"$/g, "")).filter(Boolean);
      for (const k of keys) storeMap.delete(k);
      return new Response(null, { status: 204 });
    }
    const eqMatch = u.match(/project_id=eq\.([^&]+)/);
    if (eqMatch) {
      const key = decodeURIComponent(eqMatch[1]);
      return jsonResponse(storeMap.has(key) ? [{ payload: storeMap.get(key) }] : []);
    }
    const likeMatch = u.match(/project_id=like\.([^&]+)/);
    if (likeMatch) {
      const prefix = decodeURIComponent(likeMatch[1]).replace(/\*$/, "");
      return jsonResponse([...storeMap.keys()].filter((k) => k.startsWith(prefix)).map((k) => ({ project_id: k })));
    }
    return jsonResponse([]);
  };
}

// 按 URL 分发到三家的 mock fetch。
function makeMultiFetch(tursoTable, d1Table, supabaseTable) {
  return async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith("/v2/pipeline")) return makeTursoFetch(tursoTable)(url, init);
    if (u.includes("/d1/database/")) return makeD1Fetch(d1Table)(url, init);
    if (u.includes("/rest/v1/sync_blob")) return makeSupabaseFetch(supabaseTable)(url, init);
    throw new Error(`unexpected url: ${u}`);
  };
}

describe("cloud backup snapshot", () => {
  it("splits by UTF-8 bytes without breaking surrogate pairs", () => {
    const text = `a😀中文${"b".repeat(50)}`;
    const chunks = splitTextByBytes(text, 5);
    expect(chunks.join("")).toBe(text);
    for (const chunk of chunks) expect(Buffer.byteLength(chunk, "utf8")).toBeLessThanOrEqual(5);
    expect(chunks.some((c) => c.includes("😀"))).toBe(true);
  });

  it("push/pull round-trips a large payload and prunes stale chunks", async () => {
    const adapter = memoryAdapter();
    const payload = {
      settings: { siteName: "snap" },
      providerConnections: Array.from({ length: 40 }, (_, i) => ({ id: `c${i}`, data: "中文内容".repeat(600) })),
    };
    const res = await pushSnapshotBlob(adapter, payload);
    expect(res.chunks).toBeGreaterThan(1);
    expect(adapter.map.size).toBe(res.chunks + 1); // 分片 + 清单
    const pulled = await pullSnapshotBlob(adapter);
    expect(pulled.payload).toEqual(payload);
    expect(pulled.meta.chunks).toBe(res.chunks);

    const firstKeys = [...adapter.map.keys()];
    const res2 = await pushSnapshotBlob(adapter, { settings: { siteName: "v2" } });
    expect(res2.chunks).toBe(1);
    const secondKeys = [...adapter.map.keys()];
    expect(secondKeys.length).toBe(2);
    // 旧 gen 分片全部被清理
    for (const k of firstKeys) if (k !== BACKUP_KEY) expect(secondKeys.includes(k)).toBe(false);
    expect((await pullSnapshotBlob(adapter)).payload).toEqual({ settings: { siteName: "v2" } });
  });

  it("returns null when no snapshot and throws on missing chunk", async () => {
    const adapter = memoryAdapter();
    expect(await pullSnapshotBlob(adapter)).toBeNull();
    const payload = { settings: { pad: "x".repeat(200000) } };
    const res = await pushSnapshotBlob(adapter, payload);
    expect(res.chunks).toBeGreaterThan(1);
    adapter.map.delete(`${BACKUP_KEY}::${res.gen}::c0`);
    await expect(pullSnapshotBlob(adapter)).rejects.toThrow(/分片缺失/);
  });
});

describe("cloud backup providers", () => {
  it("registers turso / cloudflare / supabase", () => {
    expect(listProviders().sort()).toEqual(["cloudflare", "supabase", "turso"]);
  });

  it("turso provider pushes and pulls through /v2/pipeline", async () => {
    const table = new Map();
    globalThis.fetch = vi.fn(makeTursoFetch(table));
    const provider = getProvider("turso");
    const config = { tursoUrl: "libsql://demo.turso.io", token: "turso-token" };
    const payload = { settings: { siteName: "t" }, providerConnections: [{ id: "a", data: "中文".repeat(30000) }] };
    const res = await provider.push(BACKUP_KEY, payload, config);
    expect(res.chunks).toBeGreaterThan(1);
    const pulled = await provider.pull(BACKUP_KEY, config);
    expect(pulled.payload).toEqual(payload);

    const calls = globalThis.fetch.mock.calls;
    expect(calls[0][0]).toBe("https://demo.turso.io/v2/pipeline");
    expect(calls[0][1].headers.Authorization).toBe("Bearer turso-token");
    const firstBody = JSON.parse(calls[0][1].body);
    expect(firstBody.requests[0].stmt.sql).toMatch(/^CREATE TABLE IF NOT EXISTS sync_blob/);
    expect(firstBody.requests[1].type).toBe("close");
  });

  it("turso provider maps 401 to a readable auth error", async () => {
    globalThis.fetch = vi.fn(makeTursoFetch(new Map()));
    await expect(getProvider("turso").push(BACKUP_KEY, { a: 1 }, { tursoUrl: "libsql://demo.turso.io", token: "bad" }))
      .rejects.toThrow(/鉴权失败/);
  });

  it("cloudflare provider pushes and pulls through D1 REST API", async () => {
    const table = new Map();
    globalThis.fetch = vi.fn(makeD1Fetch(table));
    const provider = getProvider("cloudflare");
    const config = { accountId: "acc-1", databaseId: "db-1", apiToken: "cf-token" };
    const payload = { settings: { siteName: "cf" }, combos: [{ id: "x", models: ["a"] }] };
    const res = await provider.push(BACKUP_KEY, payload, config);
    expect(res.size_bytes).toBeGreaterThan(0);
    const pulled = await provider.pull(BACKUP_KEY, config);
    expect(pulled.payload).toEqual(payload);
    const calls = globalThis.fetch.mock.calls;
    expect(calls[0][0]).toContain("/accounts/acc-1/d1/database/db-1/query");
    expect(calls[0][1].headers.Authorization).toBe("Bearer cf-token");
  });

  it("supabase provider pushes and pulls through PostgREST", async () => {
    const table = new Map();
    globalThis.fetch = vi.fn(makeSupabaseFetch(table));
    const provider = getProvider("supabase");
    const config = { supabaseUrl: "https://demo.supabase.co", apiKey: "sb-secret" };
    const payload = { settings: { siteName: "sb" }, apiKeys: [{ id: "k", key: "sk-x" }] };
    await provider.push(BACKUP_KEY, payload, config);
    const pulled = await provider.pull(BACKUP_KEY, config);
    expect(pulled.payload).toEqual(payload);
    const calls = globalThis.fetch.mock.calls;
    expect(calls[0][0]).toContain("/rest/v1/sync_blob");
    expect(calls[0][1].headers.apikey).toBe("sb-secret");
  });

  it("supabase provider explains a missing sync_blob table", async () => {
    globalThis.fetch = vi.fn(async () => jsonResponse({ message: 'relation "sync_blob" does not exist' }, 404));
    await expect(getProvider("supabase").push(BACKUP_KEY, { a: 1 }, { supabaseUrl: "https://demo.supabase.co", apiKey: "sb-secret" }))
      .rejects.toThrow(/未找到 sync_blob 表/);
  });

  it("supabase provider turns 403 permission denied into a GRANT hint", async () => {
    globalThis.fetch = vi.fn(async () => jsonResponse({
      code: "42501",
      message: "permission denied for table sync_blob",
      hint: "Grant the required privileges to the current role with: GRANT SELECT, INSERT, UPDATE ON public.sync_blob TO service_role;",
    }, 403));
    await expect(getProvider("supabase").push(BACKUP_KEY, { a: 1 }, { supabaseUrl: "https://demo.supabase.co", apiKey: "sb-secret" }))
      .rejects.toThrow(/没有 sync_blob 表权限.*GRANT SELECT, INSERT, UPDATE, DELETE ON public\.sync_blob TO service_role/s);
  });

  it("supabase table SQL grants service_role and keeps anon out via RLS", async () => {
    const { SUPABASE_TABLE_SQL } = await import("@/lib/cloudBackup/constants.js");
    expect(SUPABASE_TABLE_SQL).toMatch(/GRANT SELECT, INSERT, UPDATE, DELETE ON public\.sync_blob TO service_role/);
    expect(SUPABASE_TABLE_SQL).toMatch(/ENABLE ROW LEVEL SECURITY/);
    expect(SUPABASE_TABLE_SQL).not.toMatch(/TO anon/);
  });

  it("validates required provider fields", () => {
    expect(() => getProvider("turso").validate({ tursoUrl: "", token: "" })).toThrow(/缺少配置/);
    expect(() => getProvider("cloudflare").validate({ accountId: "a" })).toThrow(/缺少配置/);
    expect(() => getProvider("supabase").validate({ supabaseUrl: "ftp://x", apiKey: "k" })).toThrow(/Project URL/);
    expect(() => getProvider("turso").validate({ tursoUrl: "libsql://x.turso.io", token: "t" })).not.toThrow();
  });

  it("rejects http://, loopback and private/link-local outbound URLs", () => {
    const turso = getProvider("turso");
    const supabase = getProvider("supabase");
    for (const url of [
      "http://demo.turso.io", "https://127.0.0.1", "https://localhost",
      "https://169.254.169.254", "https://10.0.0.1", "https://[::1]",
    ]) {
      expect(() => turso.validate({ tursoUrl: url, token: "t" })).toThrow(/https:\/\/|内网|本机/);
      expect(() => supabase.validate({ supabaseUrl: url, apiKey: "k" })).toThrow(/https:\/\/|内网|本机/);
    }
    expect(() => turso.validate({ tursoUrl: "https://user:pass@demo.turso.io", token: "t" })).toThrow(/用户名或密码/);
  });

  it("blocks IPv4-mapped/compatible IPv6 literals that WHATWG URL serializes to hex", () => {
    const turso = getProvider("turso");
    const supabase = getProvider("supabase");
    // new URL("https://[::ffff:127.0.0.1]/").hostname 是 "[::ffff:7f00:1]"（十六进制），
    // 早期实现拿 "7f00:1" 递归既不是 IPv4 也不是 IPv6 而漏放行。
    for (const url of [
      "https://[::ffff:127.0.0.1]", "https://[::ffff:10.0.0.1]", "https://[::ffff:169.254.169.254]",
      "https://[::ffff:172.16.0.1]", "https://[::ffff:192.168.1.1]", "https://[::ffff:0.0.0.0]",
      "https://[::ffff:0:127.0.0.1]", "https://[::127.0.0.1]", "https://[64:ff9b::127.0.0.1]",
      "https://[2002:7f00:1::]", "https://[fd12:3456::1]", "https://[fe80::1]",
    ]) {
      expect(() => turso.validate({ tursoUrl: url, token: "t" }), url).toThrow(/内网|本机/);
      expect(() => supabase.validate({ supabaseUrl: url, apiKey: "k" }), url).toThrow(/内网|本机/);
    }
    // 公网 IPv6（含公网 IPv4 映射形式）仍放行
    expect(() => turso.validate({ tursoUrl: "https://[::ffff:8.8.8.8]", token: "t" })).not.toThrow();
    expect(() => turso.validate({ tursoUrl: "https://[2606:4700:4700::1111]", token: "t" })).not.toThrow();
  });

  it("sets a fetch timeout on all provider requests", async () => {
    const table = new Map();
    globalThis.fetch = vi.fn(makeMultiFetch(table, table, table));
    await getProvider("turso").push(BACKUP_KEY, { a: 1 }, { tursoUrl: "libsql://demo.turso.io", token: "turso-token" });
    await getProvider("cloudflare").push(BACKUP_KEY, { a: 1 }, { accountId: "acc-1", databaseId: "db-1", apiToken: "cf-token" });
    await getProvider("supabase").push(BACKUP_KEY, { a: 1 }, { supabaseUrl: "https://demo.supabase.co", apiKey: "sb-secret" });
    for (const [, init] of globalThis.fetch.mock.calls) {
      expect(init.signal).toBeInstanceOf(AbortSignal);
    }
  });

  it("forbids following redirects on every provider request", async () => {
    const table = new Map();
    globalThis.fetch = vi.fn(makeMultiFetch(table, table, table));
    await getProvider("turso").push(BACKUP_KEY, { a: 1 }, { tursoUrl: "libsql://demo.turso.io", token: "turso-token" });
    await getProvider("cloudflare").push(BACKUP_KEY, { a: 1 }, { accountId: "acc-1", databaseId: "db-1", apiToken: "cf-token" });
    await getProvider("supabase").push(BACKUP_KEY, { a: 1 }, { supabaseUrl: "https://demo.supabase.co", apiKey: "sb-secret" });
    expect(globalThis.fetch.mock.calls.length).toBeGreaterThan(0);
    for (const [, init] of globalThis.fetch.mock.calls) {
      expect(init.redirect).toBe("error");
    }
  });

  it("turns a blocked redirect into a readable error", async () => {
    const err = new TypeError("fetch failed");
    err.cause = new Error("unexpected redirect");
    globalThis.fetch = vi.fn(async () => { throw err; });
    await expect(getProvider("turso").push(BACKUP_KEY, { a: 1 }, { tursoUrl: "libsql://demo.turso.io", token: "turso-token" }))
      .rejects.toThrow(/重定向/);
    await expect(getProvider("supabase").push(BACKUP_KEY, { a: 1 }, { supabaseUrl: "https://demo.supabase.co", apiKey: "sb-secret" }))
      .rejects.toThrow(/重定向/);
  });

  it("cloudflare missing-table hint points at accountId / databaseId", async () => {
    globalThis.fetch = vi.fn(async () => jsonResponse({ success: false, errors: [{ message: "no such table: sync_blob" }] }, 200));
    await expect(getProvider("cloudflare").push(BACKUP_KEY, { a: 1 }, { accountId: "acc-1", databaseId: "db-1", apiToken: "cf-token" }))
      .rejects.toThrow(/accountId \/ databaseId/);
  });
});

describe("cloud backup multi-provider config", () => {
  async function resetStates() {
    for (const name of listProviders()) await store.deleteState(name);
  }

  it("saves three providers independently, masks secrets and keeps saved secret when blank", async () => {
    await resetStates();
    const view = await service.saveCloudBackupConfig({
      provider: "turso",
      enabled: true,
      config: { tursoUrl: " libsql://demo.turso.io ", token: "super-secret" },
      intervalMin: 30,
    });
    expect(view.providers.map((p) => p.provider).sort()).toEqual(["cloudflare", "supabase", "turso"]);
    const turso = view.providers.find((p) => p.provider === "turso");
    expect(turso.enabled).toBe(true);
    expect(turso.config.tursoUrl).toBe("libsql://demo.turso.io");
    expect(turso.config.token).toBe("***");
    expect(turso.interval_min).toBe(30);
    expect(JSON.parse((await store.readState("turso")).config).token).toBe("super-secret");
    // 落库密文：数据库中不能出现明文 token
    const { getAdapter } = await import("@/lib/db/driver.js");
    const rawRow = (await getAdapter()).get("SELECT config FROM cloudBackupState WHERE provider = 'turso'");
    expect(rawRow.config).toMatch(/^enc:v1:/);
    expect(rawRow.config).not.toContain("super-secret");

    await service.saveCloudBackupConfig({
      provider: "cloudflare",
      enabled: true,
      config: { accountId: "acc-1", databaseId: "db-1", apiToken: "cf-secret" },
      intervalMin: 60,
    });
    await service.saveCloudBackupConfig({
      provider: "supabase",
      enabled: true,
      config: { supabaseUrl: "https://demo.supabase.co", apiKey: "sb-secret" },
      intervalMin: null,
    });
    const all = await service.getStateView();
    expect(all.providers.filter((p) => p.enabled)).toHaveLength(3);
    expect(all.providers.find((p) => p.provider === "turso").interval_min).toBe(30);
    expect(all.providers.find((p) => p.provider === "cloudflare").config.apiToken).toBe("***");
    expect(all.providers.find((p) => p.provider === "supabase").interval_min).toBeNull();

    // 空白密钥保留旧值，且不影响其它 provider
    const saved2 = await service.saveCloudBackupConfig({
      provider: "turso",
      config: { tursoUrl: "libsql://demo.turso.io", token: "" },
      intervalMin: null,
    });
    expect(JSON.parse((await store.readState("turso")).config).token).toBe("super-secret");
    expect(saved2.providers.find((p) => p.provider === "cloudflare").enabled).toBe(true);
    expect(saved2.providers.find((p) => p.provider === "turso").interval_min).toBeNull();

    // 单独停用某一家，不影响另外两家
    const disabled = await service.saveCloudBackupConfig({ provider: "supabase", enabled: false });
    expect(disabled.providers.filter((p) => p.enabled).map((p) => p.provider).sort()).toEqual(["cloudflare", "turso"]);

    // 删除配置
    const removed = await service.removeCloudBackupConfig("cloudflare");
    expect(removed.providers.find((p) => p.provider === "cloudflare").configured).toBeFalsy();
    expect(removed.providers.find((p) => p.provider === "turso").enabled).toBe(true);
    await resetStates();
  });

  it("rejects unknown provider, invalid interval and missing fields", async () => {
    await expect(service.saveCloudBackupConfig({ provider: "nope", config: {} })).rejects.toThrow(/未知 provider/);
    await expect(service.saveCloudBackupConfig({ provider: "turso", config: {}, intervalMin: 0 })).rejects.toThrow(/1-4320/);
    await expect(service.saveCloudBackupConfig({ provider: "cloudflare", enabled: true, config: {}, intervalMin: 10 })).rejects.toThrow(/缺少配置/);
  });

  it("migration 018 creates provider-keyed state and log tables", () => {
    const sqlite = new DatabaseSync(":memory:");
    const adapter = {
      get: (sql, args) => sqlite.prepare(sql).get(...(args || [])),
      all: (sql, args) => sqlite.prepare(sql).all(...(args || [])),
      run: (sql, args) => sqlite.prepare(sql).run(...(args || [])),
      exec: (sql) => sqlite.exec(sql),
    };
    expect(migration018.default.version).toBe(18);
    expect(migration018.default.name).toBe("cloud-backup");
    migration018.default.up(adapter);
    const cols = adapter.all("PRAGMA table_info(cloudBackupState)").map((r) => r.name);
    expect(cols).toEqual(expect.arrayContaining(["provider", "config", "enabled", "interval_min", "updated_at"]));
    const indexes = adapter.all("PRAGMA index_list(cloudBackupLog)").map((r) => r.name);
    expect(indexes).toEqual(expect.arrayContaining(["idx_cbl_started", "idx_cbl_provider"]));
    sqlite.close();
  });
});

describe("cloud backup run & restore", () => {
  it("backs up all three enabled providers at once, restores from a chosen source", async () => {
    const tursoTable = new Map();
    const d1Table = new Map();
    const supabaseTable = new Map();
    globalThis.fetch = vi.fn(makeMultiFetch(tursoTable, d1Table, supabaseTable));
    await service.saveCloudBackupConfig({
      provider: "turso", enabled: true,
      config: { tursoUrl: "libsql://demo.turso.io", token: "turso-token" }, intervalMin: null,
    });
    await service.saveCloudBackupConfig({
      provider: "cloudflare", enabled: true,
      config: { accountId: "acc-1", databaseId: "db-1", apiToken: "cf-token" }, intervalMin: null,
    });
    await service.saveCloudBackupConfig({
      provider: "supabase", enabled: true,
      config: { supabaseUrl: "https://demo.supabase.co", apiKey: "sb-secret" }, intervalMin: null,
    });

    await dbApi.updateSettings({ siteName: "snapshot-value" });
    const run = await service.runCloudBackup();
    expect(run.success).toBe(true);
    expect(run.results.map((r) => r.provider).sort()).toEqual(["cloudflare", "supabase", "turso"]);
    for (const r of run.results) expect(r.ok).toBe(true);
    expect(tursoTable.size).toBeGreaterThan(0);
    expect(d1Table.size).toBeGreaterThan(0);
    expect(supabaseTable.size).toBeGreaterThan(0);
    for (const name of ["turso", "cloudflare", "supabase"]) {
      const st = await store.readState(name);
      expect(st.last_status).toBe("ok");
      expect(st.last_backup_at).toBeTruthy();
    }
    const logs = await store.listLogs();
    expect(logs.length).toBeGreaterThanOrEqual(3);

    // 三家快照内容一致；让云端内容与本地不同以验证「恢复来源」选择
    await dbApi.updateSettings({ siteName: "changed-later" });
    const restored = await service.restoreCloudBackup("supabase");
    expect(restored.provider).toBe("supabase");
    expect((await dbApi.getSettings()).siteName).toBe("snapshot-value");
    expect((await store.listLogs())[0].provider).toBe("supabase");
    expect((await store.listLogs())[0].action).toBe("restore");
    // 恢复前自动生成本地安全备份，内容为「恢复前」的本机状态（changed-later）
    expect(restored.local_backup).toBeTruthy();
    expect(fs.existsSync(restored.local_backup)).toBe(true);
    expect(restored.local_backup).toMatch(/pre-cloud-restore/);
    const safety = new DatabaseSync(restored.local_backup);
    try {
      const row = safety.prepare("SELECT data FROM settings WHERE id = 1").get();
      expect(JSON.parse(row.data).siteName).toBe("changed-later");
    } finally {
      safety.close();
    }
    // 三家配置都还在
    expect((await service.getStateView()).providers.filter((p) => p.enabled)).toHaveLength(3);
  });

  it("one provider failing does not block the others", async () => {
    const tursoTable = new Map();
    const d1Table = new Map();
    globalThis.fetch = vi.fn(async (url, init) => {
      const u = String(url);
      if (u.endsWith("/v2/pipeline")) return makeTursoFetch(tursoTable)(url, init);
      if (u.includes("/d1/database/")) return makeD1Fetch(d1Table)(url, init);
      return jsonResponse({ message: "boom" }, 500);
    });
    await service.saveCloudBackupConfig({
      provider: "turso", enabled: true,
      config: { tursoUrl: "libsql://demo.turso.io", token: "turso-token" }, intervalMin: null,
    });
    await service.saveCloudBackupConfig({
      provider: "cloudflare", enabled: true,
      config: { accountId: "acc-1", databaseId: "db-1", apiToken: "cf-token" }, intervalMin: null,
    });
    await service.saveCloudBackupConfig({
      provider: "supabase", enabled: true,
      config: { supabaseUrl: "https://demo.supabase.co", apiKey: "sb-secret" }, intervalMin: null,
    });
    const run = await service.runCloudBackup();
    expect(run.success).toBe(false);
    expect(run.results.find((r) => r.provider === "turso").ok).toBe(true);
    expect(run.results.find((r) => r.provider === "cloudflare").ok).toBe(true);
    expect(run.results.find((r) => r.provider === "supabase").ok).toBe(false);
    expect((await store.readState("supabase")).last_status).toBe("error");
    expect((await store.readState("turso")).last_status).toBe("ok");
    expect((await store.listLogs({ provider: "supabase" }))[0].status).toBe("error");
  });

  it("records failure state and error log when single targeted cloud rejects", async () => {
    globalThis.fetch = vi.fn(async () => jsonResponse({ results: [{ type: "error", error: { message: "boom" } }] }, 500));
    await service.saveCloudBackupConfig({
      provider: "turso", enabled: true,
      config: { tursoUrl: "libsql://demo.turso.io", token: "turso-token" }, intervalMin: null,
    });
    const run = await service.runCloudBackup("turso");
    expect(run.success).toBe(false);
    const st = await store.readState("turso");
    expect(st.last_status).toBe("error");
    expect(st.last_error).toBeTruthy();
  });

  it("redacts configured secrets and token patterns before writing error state/logs", async () => {
    globalThis.fetch = vi.fn(async () => jsonResponse({
      results: [{ type: "error", error: { message: "boom leaked turso-token and Bearer abc.def.ghi" } }],
    }, 500));
    await service.saveCloudBackupConfig({
      provider: "turso", enabled: true,
      config: { tursoUrl: "libsql://demo.turso.io", token: "turso-token" }, intervalMin: null,
    });
    await service.runCloudBackup("turso");
    const st = await store.readState("turso");
    expect(st.last_error).toContain("boom");
    expect(st.last_error).not.toContain("turso-token");
    expect(st.last_error).not.toContain("abc.def.ghi");
    const log = (await store.listLogs({ provider: "turso" }))[0];
    expect(log.error).not.toContain("turso-token");
    expect(log.error).not.toContain("abc.def.ghi");
  });

  it("restore requires a provider when multiple are enabled and fails when cloud has no snapshot", async () => {
    globalThis.fetch = vi.fn(makeTursoFetch(new Map()));
    await service.saveCloudBackupConfig({
      provider: "turso", enabled: true,
      config: { tursoUrl: "libsql://demo.turso.io", token: "turso-token" }, intervalMin: null,
    });
    await service.saveCloudBackupConfig({
      provider: "cloudflare", enabled: true,
      config: { accountId: "acc-1", databaseId: "db-1", apiToken: "cf-token" }, intervalMin: null,
    });
    await expect(service.restoreCloudBackup()).rejects.toThrow(/请指定要恢复的云端来源/);
    await expect(service.restoreCloudBackup("turso")).rejects.toThrow(/云端还没有备份快照/);
  });
});

describe("cloud backup scheduler", () => {
  it("shouldRunScheduled respects enabled, interval and running flag", () => {
    const now = Date.parse("2026-12-28T04:00:00Z");
    const ago = (min) => new Date(now - min * 60 * 1000).toISOString();
    expect(scheduler.shouldRunScheduled({ provider: "turso", enabled: 0, interval_min: 30, updated_at: ago(60) }, now)).toBe(false);
    expect(scheduler.shouldRunScheduled({ provider: "turso", enabled: 1, interval_min: null, updated_at: ago(60) }, now)).toBe(false);
    expect(scheduler.shouldRunScheduled({ provider: "turso", enabled: 1, interval_min: 30, updated_at: ago(10) }, now)).toBe(false);
    expect(scheduler.shouldRunScheduled({ provider: "turso", enabled: 1, interval_min: 30, updated_at: ago(31) }, now)).toBe(true);
    globalThis.__cloudBackupRunning = true;
    expect(scheduler.shouldRunScheduled({ provider: "turso", enabled: 1, interval_min: 30, updated_at: ago(31) }, now)).toBe(false);
  });

  it("dueProviders returns only enabled providers whose interval elapsed", () => {
    const now = Date.parse("2026-12-28T04:00:00Z");
    const ago = (min) => new Date(now - min * 60 * 1000).toISOString();
    const states = [
      { provider: "turso", enabled: 1, interval_min: 30, updated_at: ago(31) },
      { provider: "cloudflare", enabled: 1, interval_min: 60, updated_at: ago(10) },
      { provider: "supabase", enabled: 1, interval_min: 15, updated_at: ago(20) },
      { provider: "other", enabled: 0, interval_min: 5, updated_at: ago(60) },
    ];
    expect(scheduler.dueProviders(states, now)).toEqual(["turso", "supabase"]);
  });
});

describe("cloud backup UI warnings", () => {
  // tests/ 目录下跑 vitest 时 cwd 是 tests/，用测试文件自身位置定位仓库根。
  const ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
  const clientPath = path.join(ROOT, "src/app/(dashboard)/dashboard/cloud-backup/CloudBackupClient.js");
  const CARD_WARNING = "The snapshot contains plaintext provider credentials — keep this cloud database private and never share it.";
  const RESTORE_WARNING = "Restoring overwrites local configuration with the cloud snapshot, which contains plaintext provider credentials — keep the cloud database private. A local safety backup is created first.";

  it("shows the plaintext-snapshot warning on provider cards and in the restore dialog", () => {
    const src = fs.readFileSync(clientPath, "utf8");
    expect(src).toContain(CARD_WARNING);
    expect(src).toContain(RESTORE_WARNING);
    // 卡片警示在三家 provider 循环内（不按 provider 区分），三家都显示
    expect(src.indexOf(CARD_WARNING)).toBeLessThan(src.indexOf("tutorialOpen === provider"));
  });

  it("ships zh-CN / zh-TW translations for both warnings", () => {
    for (const locale of ["zh-CN", "zh-TW"]) {
      const literals = JSON.parse(fs.readFileSync(path.join(ROOT, `public/i18n/literals/${locale}.json`), "utf8"));
      expect(literals[CARD_WARNING], `${locale} 缺卡片警示文案`).toBeTruthy();
      expect(literals[RESTORE_WARNING], `${locale} 缺恢复确认警示文案`).toBeTruthy();
    }
  });
});

describe("cloud backup log redaction", () => {
  it("sanitizeErrorText masks bearer tokens, JWTs, API keys and long opaque secrets", () => {
    const raw = "401 Authorization: Bearer abc.def.ghi; apikey=sb-secret; sb_secret_ABC123; JWT eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U; hex 0123456789abcdef0123456789abcdef";
    const out = store.sanitizeErrorText(raw);
    for (const leaked of [
      "abc.def.ghi", "sb-secret", "sb_secret_ABC123",
      "eyJhbGciOiJIUzI1NiJ9", "0123456789abcdef0123456789abcdef",
    ]) {
      expect(out).not.toContain(leaked);
    }
    expect(out).toContain("Bearer ***");
  });

  it("sanitizes last_error and appendLog before persisting", async () => {
    await store.saveState("turso", { last_error: "failed with token=abc123secret and Bearer xyz.123" });
    const st = await store.readState("turso");
    expect(st.last_error).not.toContain("abc123secret");
    expect(st.last_error).not.toContain("xyz.123");
    await store.appendLog({ provider: "turso", action: "backup", status: "error", error: "apiKey=sb-secret-value" });
    const log = (await store.listLogs({ provider: "turso" }))[0];
    expect(log.error).not.toContain("sb-secret-value");
    await store.deleteState("turso");
  });
});

describe("cloud backup routes", () => {
  it("returns 401 when unauthorized", async () => {
    authMock.value = false;
    expect((await getState(new Request("http://localhost/api/cloud-backup"))).status).toBe(401);
    expect((await runBackupRoute(new Request("http://localhost/api/cloud-backup/run", { method: "POST" }))).status).toBe(401);
    expect((await deleteConfig(new Request("http://localhost/api/cloud-backup?provider=turso", { method: "DELETE" }))).status).toBe(401);
  });

  it("validates config payload on PUT and supports DELETE provider", async () => {
    authMock.value = true;
    const badProvider = await putConfig(new Request("http://localhost/api/cloud-backup", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider: "nope", config: {} }),
    }));
    expect(badProvider.status).toBe(400);
    expect((await badProvider.json()).error).toMatch(/未知 provider/);

    const badInterval = await putConfig(new Request("http://localhost/api/cloud-backup", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        provider: "turso",
        config: { tursoUrl: "libsql://demo.turso.io", token: "turso-token" },
        intervalMin: 99999,
      }),
    }));
    expect(badInterval.status).toBe(400);
    expect((await badInterval.json()).error).toMatch(/1-4320/);

    const ok = await putConfig(new Request("http://localhost/api/cloud-backup", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        provider: "turso",
        enabled: true,
        config: { tursoUrl: "libsql://demo.turso.io", token: "turso-token" },
        intervalMin: 60,
      }),
    }));
    expect(ok.status).toBe(200);
    const body = await ok.json();
    expect(Array.isArray(body.providers)).toBe(true);
    expect(body.providers.find((p) => p.provider === "turso").config.token).toBe("***");
    expect(body.providers.find((p) => p.provider === "turso").interval_min).toBe(60);

    const del = await deleteConfig(new Request("http://localhost/api/cloud-backup?provider=turso", { method: "DELETE" }));
    expect(del.status).toBe(200);
    expect((await del.json()).providers.find((p) => p.provider === "turso").enabled).toBe(false);
  });

  it("restore requires confirm=true and logs route returns history", async () => {
    authMock.value = true;
    const noConfirm = await restoreRoute(new Request("http://localhost/api/cloud-backup/restore", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider: "turso" }),
    }));
    expect(noConfirm.status).toBe(400);
    expect((await noConfirm.json()).error).toMatch(/confirm=true/);

    const logsRes = await getLogRoute(new Request("http://localhost/api/cloud-backup/log?limit=5"));
    expect(logsRes.status).toBe(200);
    const logsBody = await logsRes.json();
    expect(Array.isArray(logsBody.logs)).toBe(true);
    expect(logsBody.logs.length).toBeGreaterThan(0);
  });
});
