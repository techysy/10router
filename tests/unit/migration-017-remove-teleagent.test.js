// Migration 017 — TeleAgent 残留清理。
//
// 真实仓储写入后断言，覆盖：
//   * 模型别名必须按“带引号 JSON”匹配（stringifyJson 会把裸字符串加引号）
//   * provider-scoped kv（disabledModels / modelCaps / customModels / pricing）
//   * combos.models 与 apiKeys.allowedModels 只剔条目、不删行
//   * 幂等
//   * 缺表时逐语句 fail-open，但连接删除失败必须阻断
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

let tempDir;
const originalDataDir = process.env.DATA_DIR;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "10router-mig017-"));
  process.env.DATA_DIR = tempDir;
  delete global._dbAdapter;
  vi.resetModules();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  try { global._dbAdapter?.instance?.close?.(); } catch {}
  delete global._dbAdapter;
  vi.restoreAllMocks();
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

async function boot() {
  const { getAdapter } = await import("@/lib/db/driver.js");
  return getAdapter();
}

async function migration() {
  return (await import("@/lib/db/migrations/017-remove-teleagent-data.js")).default;
}

function kvValue(db, scope, key) {
  const row = db.get(`SELECT value FROM kv WHERE scope = ? AND key = ?`, [scope, key]);
  return row ? row.value : undefined;
}

async function seedResidue() {
  const connectionsRepo = await import("@/lib/db/repos/connectionsRepo.js");
  const combosRepo = await import("@/lib/db/repos/combosRepo.js");
  const apiKeysRepo = await import("@/lib/db/repos/apiKeysRepo.js");
  const aliasRepo = await import("@/lib/db/repos/aliasRepo.js");
  const capsRepo = await import("@/lib/db/repos/modelCapsRepo.js");
  const disabledRepo = await import("@/lib/db/repos/disabledModelsRepo.js");
  const pricingRepo = await import("@/lib/db/repos/pricingRepo.js");

<<<<<<< HEAD
  await connectionsRepo.createProviderConnection({ provider: "teleagent", name: "TA", accessToken: "REDACTED_TEST_SECRET" });
  await connectionsRepo.createProviderConnection({ provider: "openai", name: "OA", authType: "apikey", apiKey: "REDACTED_TEST_SECRET" });
=======
  await connectionsRepo.createProviderConnection({ provider: "teleagent", name: "TA", accessToken: "ta-token" });
  await connectionsRepo.createProviderConnection({ provider: "openai", name: "OA", authType: "apikey", apiKey: "sk-oa" });
>>>>>>> origin/fix/model-tools-reachability
  await combosRepo.createCombo({ name: "mixed", models: ["teleagent/chat-pro", "openai/gpt-4"] });
  await apiKeysRepo.createApiKey("key-17", "machine-17", null, ["teleagent/chat-pro", "openai/gpt-4"]);
  await aliasRepo.setModelAlias("ta-alias", "teleagent/chat-pro");
  await aliasRepo.setModelAlias("keep-alias", "openai/gpt-4");
  await aliasRepo.addCustomModel({ providerAlias: "teleagent", id: "chat-pro", type: "llm" });
  await aliasRepo.addCustomModel({ providerAlias: "openai", id: "gpt-4", type: "llm" });
  await capsRepo.setModelCaps("teleagent", "chat-pro", { contextWindow: 128000 });
  await capsRepo.setModelCaps("openai", "gpt-4", { contextWindow: 200000 });
  await disabledRepo.disableModels("teleagent", ["chat-pro"]);
  await pricingRepo.updatePricing({
    teleagent: { "chat-pro": { input: 1 } },
    openai: { "gpt-4": { input: 2 } },
  });
}

describe("migration 017: removes TeleAgent residue without touching other providers", () => {
  it("cleans connections, quoted aliases, scoped kv, combos and API key whitelists", async () => {
    const db = await boot();
    await seedResidue();

    // 别名 value 是 JSON 字面量（带引号）——这正是原 bug 的根因。
    expect(kvValue(db, "modelAliases", "ta-alias")).toBe('"teleagent/chat-pro"');

    await (await migration()).up(db);

    const providers = db.all(`SELECT provider FROM providerConnections`).map((r) => r.provider);
    expect(providers).toEqual(["openai"]);

    expect(kvValue(db, "modelAliases", "ta-alias")).toBeUndefined();
    expect(kvValue(db, "modelAliases", "keep-alias")).toBe('"openai/gpt-4"');
    expect(kvValue(db, "modelCaps", "teleagent|chat-pro")).toBeUndefined();
    expect(kvValue(db, "modelCaps", "openai|gpt-4")).toBeTruthy();
    expect(kvValue(db, "customModels", "teleagent|chat-pro|llm")).toBeUndefined();
    expect(kvValue(db, "customModels", "openai|gpt-4|llm")).toBeTruthy();
    expect(kvValue(db, "disabledModels", "teleagent")).toBeUndefined();
    expect(kvValue(db, "pricing", "teleagent")).toBeUndefined();
    expect(kvValue(db, "pricing", "openai")).toBeTruthy();

    const combo = db.get(`SELECT models FROM combos WHERE name = 'mixed'`);
    expect(JSON.parse(combo.models)).toEqual(["openai/gpt-4"]);

    const key = db.get(`SELECT allowedModels FROM apiKeys WHERE name = 'key-17'`);
    expect(JSON.parse(key.allowedModels)).toEqual(["openai/gpt-4"]);
  });

  it("keeps the combo/key rows even when every member was TeleAgent", async () => {
    const db = await boot();
    const combosRepo = await import("@/lib/db/repos/combosRepo.js");
    const apiKeysRepo = await import("@/lib/db/repos/apiKeysRepo.js");
    await combosRepo.createCombo({ name: "only-ta", models: ["teleagent/chat-pro"] });
    await apiKeysRepo.createApiKey("only-ta-key", "machine-only-ta", null, ["teleagent/chat-pro"]);

    await (await migration()).up(db);

    const combo = db.get(`SELECT models FROM combos WHERE name = 'only-ta'`);
    expect(combo).toBeTruthy();
    expect(JSON.parse(combo.models)).toEqual([]);
    const key = db.get(`SELECT allowedModels FROM apiKeys WHERE name = 'only-ta-key'`);
    expect(key).toBeTruthy();
    expect(JSON.parse(key.allowedModels)).toEqual([]);
  });

  it("is idempotent — a second pass changes nothing", async () => {
    const db = await boot();
    await seedResidue();
    const m017 = await migration();
    m017.up(db);

    const snapshot = () => ({
      connections: db.all(`SELECT id, provider, isActive, data FROM providerConnections ORDER BY id`),
      kv: db.all(`SELECT scope, key, value FROM kv ORDER BY scope, key`),
      combos: db.all(`SELECT id, models FROM combos ORDER BY id`),
      keys: db.all(`SELECT id, allowedModels FROM apiKeys ORDER BY id`),
    });
    const first = snapshot();
    expect(() => m017.up(db)).not.toThrow();
    expect(snapshot()).toEqual(first);
  });

  it("fails open per kv statement when the kv table is missing", async () => {
    const db = await boot();
    await seedResidue();
    const m017 = await migration();

    const noKv = {
      all: (sql, params) => db.all(sql, params),
      run: (sql, params) => {
        if (/\bkv\b/.test(sql)) throw new Error("no such table: kv");
        return db.run(sql, params);
      },
    };

    expect(() => m017.up(noKv)).not.toThrow();

    // 连接与数组列仍然被清理（fail-open 只影响 kv 语句）。
    expect(db.all(`SELECT provider FROM providerConnections`).map((r) => r.provider)).toEqual(["openai"]);
    const combo = db.get(`SELECT models FROM combos WHERE name = 'mixed'`);
    expect(JSON.parse(combo.models)).toEqual(["openai/gpt-4"]);
  });

  it("fails open when combos / apiKeys tables are missing", async () => {
    const db = await boot();
    await seedResidue();
    const m017 = await migration();

    const noArrayTables = {
      all: (sql, params) => {
        if (sql.includes("FROM combos") || sql.includes("FROM apiKeys")) throw new Error("no such table");
        return db.all(sql, params);
      },
      run: (sql, params) => db.run(sql, params),
    };

    expect(() => m017.up(noArrayTables)).not.toThrow();
    // kv 与连接清理不受影响。
    expect(kvValue(db, "modelAliases", "ta-alias")).toBeUndefined();
    expect(db.all(`SELECT provider FROM providerConnections`).map((r) => r.provider)).toEqual(["openai"]);
  });

  it("blocks when providerConnections cannot be read or deleted", async () => {
    const db = await boot();
    await seedResidue();
    const m017 = await migration();

    // 读不到表：直接抛错（不能静默留下会回退到 openai 的凭据）。
    const noRead = {
      all: (sql, params) => {
        if (sql.includes("providerConnections")) throw new Error("database is locked");
        return db.all(sql, params);
      },
      run: (sql, params) => db.run(sql, params),
    };
    expect(() => m017.up(noRead)).toThrow(/cannot read providerConnections/);

    // 删除失败：先把行停用，再抛错阻断。
    const noDelete = {
      all: (sql, params) => db.all(sql, params),
      run: (sql, params) => {
        if (/DELETE\s+FROM\s+providerConnections/i.test(sql)) throw new Error("database is locked");
        return db.run(sql, params);
      },
    };
    expect(() => m017.up(noDelete)).toThrow(/failed to delete teleagent connections/);

    const row = db.get(`SELECT isActive FROM providerConnections WHERE provider = 'teleagent'`);
    expect(row).toBeTruthy();
    expect(row.isActive).toBe(0);
  });
});
