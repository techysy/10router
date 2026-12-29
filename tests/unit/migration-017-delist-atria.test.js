// Migration 017 — Atria Dawn delisting deactivates residual atria / atria-asi rows.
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
  const { default: m017 } = await import("@/lib/db/migrations/017-delist-atria-connections.js");
  return m017;
}

function insert(db, id, provider, data, isActive = 1) {
  const now = new Date().toISOString();
  db.run(
    `INSERT INTO providerConnections(id, provider, authType, name, email, priority, isActive, data, createdAt, updatedAt)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, provider, "api_key", id, null, 1, isActive, JSON.stringify(data), now, now],
  );
}

function readRow(db, id) {
  const row = db.all(`SELECT isActive, data FROM providerConnections WHERE id = ?`, [id])[0];
  return { isActive: row.isActive, data: JSON.parse(row.data) };
}

describe("migration 017: atria / atria-asi rows are deactivated without data loss", () => {
  it("flips active atria and atria-asi connections to inactive and stamps the reason", async () => {
    const db = await boot();
    insert(db, "at-1", "atria", { apiKey: "sk-atria-1" });
    insert(db, "at-2", "atria-asi", { apiKey: "sk-atria-2" });
    (await migration()).up(db);

    for (const id of ["at-1", "at-2"]) {
      const row = readRow(db, id);
      expect(row.isActive).toBe(0);
      expect(row.data.delistReason).toBe("atria_delisted_2026-12-29");
    }
    expect(readRow(db, "at-1").data.apiKey).toBe("sk-atria-1");
    expect(readRow(db, "at-2").data.apiKey).toBe("sk-atria-2");
  });

  it("leaves unrelated providers and already-inactive atria rows alone", async () => {
    const db = await boot();
    insert(db, "glm-1", "glm", { apiKey: "keep.glm" });
    insert(db, "at-off", "atria", { apiKey: "already.off" }, 0);
    (await migration()).up(db);

    expect(readRow(db, "glm-1").isActive).toBe(1);
    expect(readRow(db, "glm-1").data.delistReason).toBeUndefined();
    const off = readRow(db, "at-off");
    expect(off.isActive).toBe(0);
    expect(off.data.delistReason).toBeUndefined();
  });

  it("is idempotent — a second pass changes nothing", async () => {
    const db = await boot();
    insert(db, "at-3", "atria", { apiKey: "sk-three" });
    const m017 = await migration();
    m017.up(db);
    const afterFirst = db.all(`SELECT data FROM providerConnections WHERE id = ?`, ["at-3"])[0].data;
    m017.up(db);
    const afterSecond = db.all(`SELECT data FROM providerConnections WHERE id = ?`, ["at-3"])[0].data;

    expect(readRow(db, "at-3").isActive).toBe(0);
    expect(afterSecond).toBe(afterFirst);
  });

  it("is registered as the latest migration in the chain", async () => {
    const { MIGRATIONS } = await import("@/lib/db/migrations/index.js");
    const m017 = MIGRATIONS.find((m) => m.version === 17);
    expect(m017?.name).toBe("delist-atria-connections");
    expect(MIGRATIONS.at(-1).version).toBe(17);
    expect(MIGRATIONS.at(-1).name).toBe("delist-atria-connections");
    expect(MIGRATIONS.map((m) => m.version)).toEqual([...MIGRATIONS.map((m) => m.version)].sort((a, b) => a - b));
  });

  it("does not throw on an undecodable data blob (fail-open)", async () => {
    const db = await boot();
    const now = new Date().toISOString();
    db.run(
      `INSERT INTO providerConnections(id, provider, authType, name, email, priority, isActive, data, createdAt, updatedAt)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ["at-bad", "atria", "api_key", "at-bad", null, 1, 1, "not-json{{", now, now],
    );

    const m017 = await migration();
    expect(() => m017.up(db)).not.toThrow();
    const row = db.all(`SELECT isActive, data FROM providerConnections WHERE id = ?`, ["at-bad"])[0];
    expect(row.isActive).toBe(0);
    expect(row.data).toBe("not-json{{");
  });
});
