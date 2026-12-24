// Migration 017 — removes residual TeleAgent connections / kv rows and strips
// teleagent/* entries from combos.models and apiKeys.allowedModels.
// Also guards the shared purgeRemovedProviderData entry used by legacy JSON
// import and backup restore.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

// 保存原始 DATA_DIR，便于测试结束后还原。
const originalDataDir = process.env.DATA_DIR;
// 当前用例的临时数据目录。
let tempDir;

// 每个用例重建独立临时库。
beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "10router-mig017-"));
  process.env.DATA_DIR = tempDir;
  delete global._dbAdapter;
  vi.resetModules();
});

// 清理临时库与全局缓存。
afterEach(() => {
  try {
    global._dbAdapter?.instance?.close?.();
  } catch {}
  delete global._dbAdapter;
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

// 启动适配器（会先跑完整迁移链到 17）。
async function boot() {
  const { getAdapter } = await import("@/lib/db/driver.js");
  return getAdapter();
}

// 加载 017 迁移模块。
async function migration() {
  const { default: m017 } = await import("@/lib/db/migrations/017-remove-teleagent-data.js");
  return m017;
}

// 插入一条 providerConnections 记录。
function insertConnection(db, id, provider, data, isActive = 1) {
  const now = new Date().toISOString();
  db.run(
    `INSERT INTO providerConnections(id, provider, authType, name, email, priority, isActive, data, createdAt, updatedAt)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, provider, "oauth", id, null, 1, isActive, JSON.stringify(data), now, now],
  );
}

// 写入一条 kv 记录。
function insertKv(db, scope, key, value) {
  db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES(?, ?, ?)`, [scope, key, value]);
}

// 读取 kv 里某条记录的值。
function readKv(db, scope, key) {
  return db.all(`SELECT value FROM kv WHERE scope = ? AND key = ?`, [scope, key])[0]?.value;
}

describe("migration 017: teleagent removal", () => {
  it("deletes teleagent connections, keeps other providers", async () => {
    const db = await boot();
    insertConnection(db, "ta-1", "teleagent", { portalToken: "secret" });
    insertConnection(db, "keep-1", "openai", { apiKey: "keep" });
    await migration().then((m) => m.up(db));

    expect(db.all(`SELECT id FROM providerConnections WHERE provider = 'teleagent'`)).toHaveLength(0);
    expect(db.all(`SELECT id FROM providerConnections WHERE id = 'keep-1'`)).toHaveLength(1);
  });

  it("alias LIKE is anchored: quoted teleagent/* deleted, others kept", async () => {
    const db = await boot();
    // 正常的 JSON 字符串化别名（带前导引号）应被删除。
    insertKv(db, "modelAliases", "a1", JSON.stringify("teleagent/chat-pro"));
    // 仅中间含 teleagent/ 的值不应被误删（锚定前缀）。
    insertKv(db, "modelAliases", "a2", JSON.stringify("team/teleagent/x"));
    // 非 teleagent 与对象值保留。
    insertKv(db, "modelAliases", "a3", JSON.stringify("openai/gpt-4"));
    insertKv(db, "modelAliases", "a4", JSON.stringify({ provider: "teleagent", model: "x" }));
    // 无引号旧值不匹配，有意保留（正常写路径不会产生）。
    insertKv(db, "modelAliases", "a5", "teleagent/raw-unquoted");

    await migration().then((m) => m.up(db));

    expect(readKv(db, "modelAliases", "a1")).toBeUndefined();
    expect(readKv(db, "modelAliases", "a2")).toBeDefined();
    expect(readKv(db, "modelAliases", "a3")).toBeDefined();
    expect(readKv(db, "modelAliases", "a4")).toBeDefined();
    expect(readKv(db, "modelAliases", "a5")).toBe("teleagent/raw-unquoted");
  });

  it("deletes provider-scoped kv rows and strips combos/apiKeys whitelists", async () => {
    const db = await boot();
    const now = new Date().toISOString();
    // provider 级 kv 应全部删除。
    insertKv(db, "disabledModels", "teleagent", JSON.stringify(["m"]));
    insertKv(db, "modelCaps", "teleagent|m", JSON.stringify({ ctx: 1 }));
    insertKv(db, "customModels", "teleagent|m|llm", JSON.stringify({ id: "m" }));
    insertKv(db, "pricing", "teleagent", JSON.stringify({ m: 1 }));
    // 非 teleagent 的 kv 应保留。
    insertKv(db, "disabledModels", "openai", JSON.stringify(["x"]));
    // 组合里混有 teleagent 成员与其他成员。
    db.run(
      `INSERT INTO combos(id, name, kind, models, disabledModels, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?, ?)`,
      ["c1", "mix", null, JSON.stringify(["teleagent/chat-pro", "openai/gpt-4"]), "[]", now, now],
    );
    // Key 白名单只剩 teleagent 条目，清理后应变成空数组。
    db.run(
      `INSERT INTO apiKeys(id, key, name, machineId, isActive, dailyTokenLimit, allowedModels, allowedCombos, createdAt) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ["k1", "key-1", "only-ta", null, 1, null, JSON.stringify(["teleagent/chat-pro"]), null, now],
    );

    await migration().then((m) => m.up(db));

    expect(readKv(db, "disabledModels", "teleagent")).toBeUndefined();
    expect(readKv(db, "modelCaps", "teleagent|m")).toBeUndefined();
    expect(readKv(db, "customModels", "teleagent|m|llm")).toBeUndefined();
    expect(readKv(db, "pricing", "teleagent")).toBeUndefined();
    expect(readKv(db, "disabledModels", "openai")).toBeDefined();
    // 组合只剔除 teleagent 条目，其他成员不动且行仍在。
    const combo = db.all(`SELECT models FROM combos WHERE id = 'c1'`)[0];
    expect(JSON.parse(combo.models)).toEqual(["openai/gpt-4"]);
    // Key 白名单清成空数组，行保留。
    const keyRow = db.all(`SELECT allowedModels FROM apiKeys WHERE id = 'k1'`)[0];
    expect(JSON.parse(keyRow.allowedModels)).toEqual([]);
  });

  it("strips teleagent members from combos.disabledModels and deletes optimizerCooldownConfig rows", async () => {
    const db = await boot();
    const now = new Date().toISOString();
    // 组合的 disabledModels 混有 teleagent 成员与其他成员。
    db.run(
      `INSERT INTO combos(id, name, kind, models, disabledModels, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?, ?)`,
      ["c2", "dis", null, "[]", JSON.stringify(["teleagent/chat-pro", "openai/gpt-4"]), now, now],
    );
    // optimizerCooldownConfig 里的 teleagent 行应删除，其他供应商保留。
    db.run(
      `INSERT INTO optimizerCooldownConfig(provider, category, baseSeconds, retryAfterMaxSeconds, maxSeconds, backoffMultiplier, updatedAt, source)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
      ["teleagent", "llm", 60, 600, 3600, 2, now, "default"],
    );
    db.run(
      `INSERT INTO optimizerCooldownConfig(provider, category, baseSeconds, retryAfterMaxSeconds, maxSeconds, backoffMultiplier, updatedAt, source)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
      ["openai", "llm", 60, 600, 3600, 2, now, "default"],
    );

    await migration().then((m) => m.up(db));

    // disabledModels 只剔除 teleagent 条目，行保留。
    const combo = db.all(`SELECT disabledModels FROM combos WHERE id = 'c2'`)[0];
    expect(JSON.parse(combo.disabledModels)).toEqual(["openai/gpt-4"]);
    // optimizerCooldownConfig 中 teleagent 行删除，其他保留。
    expect(db.all(`SELECT provider FROM optimizerCooldownConfig WHERE provider = 'teleagent'`)).toHaveLength(0);
    expect(db.all(`SELECT provider FROM optimizerCooldownConfig WHERE provider = 'openai'`)).toHaveLength(1);
  });

  it("is idempotent — second run changes nothing", async () => {
    const db = await boot();
    insertConnection(db, "ta-2", "teleagent", {});
    insertKv(db, "pricing", "teleagent", "{}");
    const m017 = await migration();
    m017.up(db);
    const snapshot = JSON.stringify(db.all(`SELECT * FROM kv`));
    m017.up(db);
    expect(JSON.stringify(db.all(`SELECT * FROM kv`))).toBe(snapshot);
  });

  it("phase 3 write failure is fail-open — migration still completes", async () => {
    const db = await boot();
    const now = new Date().toISOString();
    db.run(
      `INSERT INTO combos(id, name, kind, models, disabledModels, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?, ?)`,
      ["c3", "wo", null, JSON.stringify(["teleagent/chat-pro", "openai/gpt-4"]), "[]", now, now],
    );
    // 注入：Phase 3 写回 combos.models 时抛错。
    const originalRun = db.run;
    db.run = function patchedRun(sql, params) {
      if (/^UPDATE combos SET models =/.test(sql)) throw new Error("injected write failure");
      return originalRun.call(db, sql, params);
    };

    const m017 = await migration();
    // 展示层清理失败不得拖垮整个迁移。
    expect(() => m017.up(db)).not.toThrow();
    // 写失败的行原样保留，不产生半成品。
    const combo = db.all(`SELECT models FROM combos WHERE id = 'c3'`)[0];
    expect(JSON.parse(combo.models)).toEqual(["teleagent/chat-pro", "openai/gpt-4"]);
    // 其余阶段不受影响：kv 与连接照常清理。
    expect(db.all(`SELECT id FROM providerConnections WHERE provider = 'teleagent'`)).toHaveLength(0);
  });

  it("importDb (backup restore) purges teleagent rows written back by old backups", async () => {
    const db = await boot();
    const { importDb } = await import("@/lib/db/index.js");
    // 旧备份恢复：payload 携带 teleagent 连接、别名与白名单引用。
    await importDb({
      providerConnections: [{ id: "legacy-ta", provider: "teleagent", name: "ta", isActive: true }],
      modelAliases: { old: "teleagent/chat-pro", ok: "openai/gpt-4" },
      combos: [{ id: "c-legacy", name: "c", models: ["teleagent/chat-pro", "openai/gpt-4"] }],
      apiKeys: [{ id: "k-legacy", key: "key-legacy", allowedModels: ["teleagent/chat-pro"] }],
    });

    // 恢复后不得残留 teleagent 连接、别名或组合成员。
    expect(db.all(`SELECT id FROM providerConnections WHERE provider = 'teleagent'`)).toHaveLength(0);
    expect(readKv(db, "modelAliases", "old")).toBeUndefined();
    expect(readKv(db, "modelAliases", "ok")).toBeDefined();
    const combo = db.all(`SELECT models FROM combos WHERE id = 'c-legacy'`)[0];
    expect(JSON.parse(combo.models)).toEqual(["openai/gpt-4"]);
    const keyRow = db.all(`SELECT allowedModels FROM apiKeys WHERE id = 'k-legacy'`)[0];
    expect(JSON.parse(keyRow.allowedModels)).toEqual([]);
  });

  it("delete failure throws inside transaction and rolls back everything", async () => {
    const db = await boot();
    insertConnection(db, "ta-3", "teleagent", { portalToken: "secret" });
    const { setMetaSync, getMetaSync } = await import("@/lib/db/helpers/metaStore.js");
    // 初始水位写为 16，模拟迁移前进度。
    setMetaSync(db, "schemaVersion", 16);
    // 注入：删除连接时抛错。
    const originalRun = db.run;
    db.run = function patchedRun(sql, params) {
      if (/DELETE FROM providerConnections/.test(sql)) throw new Error("injected delete failure");
      return originalRun.call(db, sql, params);
    };

    const m017 = await migration();
    // 模拟 migrate.js 的事务包裹：up 与写版本号在同一事务内。
    expect(() => db.transaction(() => {
      m017.up(db);
      setMetaSync(db, "schemaVersion", 17);
    })).toThrow(/injected delete failure/);

    // 回滚后版本号仍为 16，且连接未被停用/删除（与事务语义一致）。
    expect(getMetaSync(db, "schemaVersion", null)).toBe("16");
    const row = db.all(`SELECT isActive FROM providerConnections WHERE id = 'ta-3'`)[0];
    expect(row).toBeTruthy();
    expect(row.isActive).toBe(1);
  });
});
