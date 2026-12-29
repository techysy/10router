// Migration 010 — ZCode Start Plan delisting deactivates residual zcode-cn / zcode-free rows.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

let tempDir;
const originalDataDir = process.env.DATA_DIR;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "10router-mig010-"));
  process.env.DATA_DIR = tempDir;
  delete global._dbAdapter;
  vi.resetModules();
});

afterEach(() => {
  try {
    global._dbAdapter?.instance?.close?.();
  } catch {}
  delete global._dbAdapter;
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

async function boot() {
  const { getAdapter } = await import("@/lib/db/driver.js");
  return getAdapter();
}

async function migration() {
  const { default: m010 } = await import("@/lib/db/migrations/010-delist-zcode-connections.js");
  return m010;
}

function insert(db, id, provider, data, isActive = 1) {
  const now = new Date().toISOString();
  db.run(
    `INSERT INTO providerConnections(id, provider, authType, name, email, priority, isActive, data, createdAt, updatedAt)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, provider, "oauth", id, null, 1, isActive, JSON.stringify(data), now, now],
  );
}

function readRow(db, id) {
  const row = db.all(`SELECT isActive, data FROM providerConnections WHERE id = ?`, [id])[0];
  return { isActive: row.isActive, data: JSON.parse(row.data) };
}

describe("migration 010: zcode-cn / zcode-free rows are deactivated, glm lines untouched", () => {
  it("flips active zcode-cn and zcode-free connections to inactive and stamps the reason", async () => {
    const db = await boot();
    insert(db, "zc-1", "zcode-cn", { accessToken: "jwt.fixture" });
    insert(db, "zf-1", "zcode-free", { accessToken: "public" });
    (await migration()).up(db);

    for (const id of ["zc-1", "zf-1"]) {
      const row = readRow(db, id);
      expect(row.isActive).toBe(0);
      expect(row.data.delistReason).toBe("zcode_delisted_2026-12-26");
    }
    expect(readRow(db, "zc-1").data.accessToken).toBe("jwt.fixture");
    expect(readRow(db, "zf-1").data.accessToken).toBe("public");
  });

  it("leaves paid glm / glm-cn and already-inactive zcode rows alone", async () => {
    const db = await boot();
    insert(db, "glm-1", "glm", { apiKey: "keep.glm" });
    insert(db, "glm-cn-1", "glm-cn", { apiKey: "keep.glm-cn" });
    insert(db, "zc-off", "zcode-cn", { accessToken: "already.off" }, 0);
    (await migration()).up(db);

    expect(readRow(db, "glm-1").isActive).toBe(1);
    expect(readRow(db, "glm-1").data.delistReason).toBeUndefined();
    expect(readRow(db, "glm-cn-1").isActive).toBe(1);
    expect(readRow(db, "glm-cn-1").data.delistReason).toBeUndefined();
    const off = readRow(db, "zc-off");
    expect(off.isActive).toBe(0);
    expect(off.data.delistReason).toBeUndefined();
  });

  it("is idempotent — a second pass changes nothing", async () => {
    const db = await boot();
    insert(db, "zc-2", "zcode-cn", { accessToken: "jwt.two" });
    const m010 = await migration();
    m010.up(db);
    const afterFirst = db.all(`SELECT data FROM providerConnections WHERE id = ?`, ["zc-2"])[0].data;
    m010.up(db);
    const afterSecond = db.all(`SELECT data FROM providerConnections WHERE id = ?`, ["zc-2"])[0].data;

    expect(readRow(db, "zc-2").isActive).toBe(0);
    expect(afterSecond).toBe(afterFirst);
  });

  it("is registered in the migration chain (watermark follows later migrations)", async () => {
    const { MIGRATIONS } = await import("@/lib/db/migrations/index.js");
    const m010 = MIGRATIONS.find((m) => m.version === 10);
    expect(m010?.name).toBe("delist-zcode-connections");
    // 020（cloud-backup-multi-provider）是当前最新水位；010 之后依次为 011–016、019–020。
    expect(MIGRATIONS.at(-1).version).toBe(20);
    expect(MIGRATIONS.at(-1).name).toBe("cloud-backup-multi-provider");
    expect(MIGRATIONS.map((m) => m.version)).toEqual([...MIGRATIONS.map((m) => m.version)].sort((a, b) => a - b));
  });

  it("does not throw on an undecodable data blob (fail-open)", async () => {
    const db = await boot();
    const now = new Date().toISOString();
    db.run(
      `INSERT INTO providerConnections(id, provider, authType, name, email, priority, isActive, data, createdAt, updatedAt)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ["zc-bad", "zcode-cn", "oauth", "zc-bad", null, 1, 1, "not-json{{", now, now],
    );

    const m010 = await migration();
    expect(() => m010.up(db)).not.toThrow();
    const row = db.all(`SELECT isActive, data FROM providerConnections WHERE id = ?`, ["zc-bad"])[0];
    expect(row.isActive).toBe(0);
    expect(row.data).toBe("not-json{{");
  });
});
