// TeleAgent 移除后的两条“后门”导入路径：
//   1. legacy db.json 一次性导入（runMigrationOnce 里在迁移链之后执行）
//   2. 备份恢复 importDb（用户从旧备份还原）
// 两条路径都发生在迁移 017 之后，如果不在这里过滤，残留连接/模型配置会被
// 重新写回，017 的清理等于没做。这里用真实仓储写入后断言。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

let tempDir;
const originalDataDir = process.env.DATA_DIR;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "10router-teleagent-import-"));
  process.env.DATA_DIR = tempDir;
  delete global._dbAdapter;
  vi.resetModules();
});

afterEach(() => {
  try { global._dbAdapter?.instance?.close?.(); } catch {}
  delete global._dbAdapter;
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

async function boot() {
  const { getAdapter } = await import("@/lib/db/driver.js");
  return getAdapter();
}

function kvValue(db, scope, key) {
  const row = db.get(`SELECT value FROM kv WHERE scope = ? AND key = ?`, [scope, key]);
  return row ? JSON.parse(row.value) : undefined;
}

describe("legacy db.json import filters removed TeleAgent data", () => {
  it("skips teleagent connections and provider-scoped records, keeps everything else", async () => {
    const now = new Date().toISOString();
    fs.writeFileSync(
      path.join(tempDir, "db.json"),
      JSON.stringify({
        settings: { keep: true },
        providerConnections: [
          { id: "ta-1", provider: "teleagent", authType: "oauth", name: "TA", accessToken: "REDACTED_TEST_SECRET" },
          { id: "oa-1", provider: "openai", authType: "apikey", name: "OA", apiKey: "REDACTED_TEST_SECRET" },
        ],
        combos: [
          { id: "c1", name: "mixed", models: ["teleagent/chat-pro", "openai/gpt-4"], createdAt: now, updatedAt: now },
          { id: "c2", name: "only-ta", models: ["teleagent/chat-pro"], createdAt: now, updatedAt: now },
        ],
        modelAliases: { "keep-alias": "openai/gpt-4", "ta-alias": "teleagent/chat-pro" },
        customModels: [
          { providerAlias: "teleagent", id: "chat-pro", type: "llm" },
          { providerAlias: "openai", id: "gpt-4", type: "llm" },
        ],
        pricing: { teleagent: { "chat-pro": { input: 1 } }, openai: { "gpt-4": { input: 2 } } },
      }),
    );
    fs.writeFileSync(
      path.join(tempDir, "disabledModels.json"),
      JSON.stringify({ disabled: { teleagent: ["chat-pro"], openai: ["gpt-4"] } }),
    );

    const db = await boot();

    const providers = db.all(`SELECT provider FROM providerConnections`).map((r) => r.provider);
    expect(providers).toEqual(["openai"]);

    const combos = db.all(`SELECT name, models FROM combos ORDER BY name`).map((r) => ({
      name: r.name,
      models: JSON.parse(r.models),
    }));
    expect(combos).toEqual([
      { name: "mixed", models: ["openai/gpt-4"] },
      { name: "only-ta", models: [] },
    ]);

    expect(kvValue(db, "modelAliases", "ta-alias")).toBeUndefined();
    expect(kvValue(db, "modelAliases", "keep-alias")).toBe("openai/gpt-4");
    expect(kvValue(db, "customModels", "teleagent|chat-pro|llm")).toBeUndefined();
    expect(kvValue(db, "customModels", "openai|gpt-4|llm")).toEqual({ providerAlias: "openai", id: "gpt-4", type: "llm" });
    expect(kvValue(db, "pricing", "teleagent")).toBeUndefined();
    expect(kvValue(db, "pricing", "openai")).toEqual({ "gpt-4": { input: 2 } });
    expect(kvValue(db, "disabledModels", "teleagent")).toBeUndefined();
    expect(kvValue(db, "disabledModels", "openai")).toEqual(["gpt-4"]);

    // The legacy import still ran to completion and stamped its marker.
    expect(fs.existsSync(path.join(tempDir, "db", ".migrated-from-json"))).toBe(true);
  });
});

describe("backup restore (importDb) filters removed TeleAgent data", () => {
  it("drops teleagent rows and model references while restoring user data", async () => {
    await boot();
    const connectionsRepo = await import("@/lib/db/repos/connectionsRepo.js");
    const combosRepo = await import("@/lib/db/repos/combosRepo.js");
    const apiKeysRepo = await import("@/lib/db/repos/apiKeysRepo.js");
    const aliasRepo = await import("@/lib/db/repos/aliasRepo.js");
    const pricingRepo = await import("@/lib/db/repos/pricingRepo.js");

    // 真实仓储写入：模拟一份 TeleAgent 移除前导出的备份内容。
    await connectionsRepo.createProviderConnection({ provider: "teleagent", name: "TA", accessToken: "REDACTED_TEST_SECRET" });
    await connectionsRepo.createProviderConnection({ provider: "openai", name: "OA", authType: "apikey", apiKey: "REDACTED_TEST_SECRET" });
    await combosRepo.createCombo({ name: "mixed", models: ["teleagent/chat-pro", "openai/gpt-4"] });
    await apiKeysRepo.createApiKey("restore-key", "machine-restore", null, ["teleagent/chat-pro", "openai/gpt-4"]);
    await aliasRepo.setModelAlias("ta-alias", "teleagent/chat-pro");
    await aliasRepo.setModelAlias("keep-alias", "openai/gpt-4");
    await aliasRepo.addCustomModel({ providerAlias: "teleagent", id: "chat-pro", type: "llm" });
    await aliasRepo.addCustomModel({ providerAlias: "openai", id: "gpt-4", type: "llm" });
    await pricingRepo.updatePricing({
      teleagent: { "chat-pro": { input: 1 } },
      openai: { "gpt-4": { input: 2 } },
    });

    const backup = await exportBackup();
    // 备份本身确实带着残留（否则这条用例没有意义）。
    expect(backup.providerConnections.map((c) => c.provider)).toEqual(
      expect.arrayContaining(["teleagent", "openai"]),
    );
    expect(backup.modelAliases["ta-alias"]).toBe("teleagent/chat-pro");

    const restored = await restoreBackup(backup);

    expect(restored.providerConnections.map((c) => c.provider)).toEqual(["openai"]);
    expect(restored.combos[0].models).toEqual(["openai/gpt-4"]);
    expect(restored.apiKeys[0].allowedModels).toEqual(["openai/gpt-4"]);
    expect(restored.modelAliases["ta-alias"]).toBeUndefined();
    expect(restored.modelAliases["keep-alias"]).toBe("openai/gpt-4");
    expect(restored.customModels.map((m) => m.providerAlias)).toEqual(["openai"]);
    expect(restored.pricing.teleagent).toBeUndefined();
    expect(restored.pricing.openai).toEqual({ "gpt-4": { input: 2 } });
  });
});

async function exportBackup() {
  const { exportDb } = await import("@/lib/db/index.js");
  return await exportDb();
}

async function restoreBackup(payload) {
  const { importDb } = await import("@/lib/db/index.js");
  return await importDb(payload);
}
