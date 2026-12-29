// 云端备份状态与日志持久化：cloudBackupState（按 provider 分多行，支持三家同时启用）+ cloudBackupLog。
import { getAdapter } from "@/lib/db/driver.js";

function emptyState(provider) {
  return {
    provider: provider || "",
    config: "{}",
    enabled: 0,
    last_backup_at: null,
    last_status: "",
    last_error: "",
    interval_min: null,
    updated_at: null,
  };
}

function normalizeRow(row) {
  if (!row) return null;
  return {
    ...emptyState(row.provider),
    ...row,
    enabled: row.enabled ? 1 : 0,
    config: typeof row.config === "string" ? row.config : "{}",
  };
}

export async function listStates() {
  const db = await getAdapter();
  const rows = db.all("SELECT * FROM cloudBackupState ORDER BY provider");
  return (rows || []).map(normalizeRow);
}

export async function readState(provider) {
  if (!provider) return emptyState("");
  const db = await getAdapter();
  const row = db.get("SELECT * FROM cloudBackupState WHERE provider = ?", [provider]);
  return normalizeRow(row) || emptyState(provider);
}

// 按 provider 写入状态：patch 里的字段覆盖旧值；updated_at 每次刷新（定时判定以此为上次尝试时间）。
export async function saveState(provider, patch = {}) {
  if (!provider) throw new Error("saveState 需要 provider");
  const db = await getAdapter();
  const cur = await readState(provider);
  const next = { ...cur, ...patch, provider, updated_at: new Date().toISOString() };
  db.run(
    `INSERT INTO cloudBackupState (provider, config, enabled, last_backup_at, last_status, last_error, interval_min, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(provider) DO UPDATE SET
       config=excluded.config, enabled=excluded.enabled,
       last_backup_at=excluded.last_backup_at, last_status=excluded.last_status,
       last_error=excluded.last_error, interval_min=excluded.interval_min, updated_at=excluded.updated_at`,
    [
      provider,
      typeof next.config === "string" ? next.config : JSON.stringify(next.config || {}),
      next.enabled ? 1 : 0,
      next.last_backup_at ?? null,
      next.last_status || "",
      next.last_error || "",
      next.interval_min ?? null,
      next.updated_at,
    ],
  );
  return next;
}

export async function deleteState(provider) {
  const db = await getAdapter();
  const res = db.run("DELETE FROM cloudBackupState WHERE provider = ?", [provider]);
  return res?.changes ?? 0;
}

export async function appendLog(entry = {}) {
  const db = await getAdapter();
  const startedAt = entry.startedAt || new Date().toISOString();
  const finishedAt = entry.finishedAt || new Date().toISOString();
  const durationMs = entry.durationMs ?? Math.max(0, Date.parse(finishedAt) - Date.parse(startedAt) || 0);
  db.run(
    `INSERT INTO cloudBackupLog (provider, action, status, size_bytes, chunks, duration_ms, error, started_at, finished_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      entry.provider || "",
      entry.action || "backup",
      entry.status || "ok",
      entry.sizeBytes ?? null,
      entry.chunks ?? null,
      durationMs,
      entry.error || "",
      startedAt,
      finishedAt,
    ],
  );
}

export async function listLogs({ limit = 20, provider = "" } = {}) {
  const db = await getAdapter();
  const safeLimit = Math.min(100, Math.max(1, Number(limit) || 20));
  if (provider) {
    return db.all(
      `SELECT id, provider, action, status, size_bytes, chunks, duration_ms, error, started_at, finished_at
       FROM cloudBackupLog WHERE provider = ? ORDER BY started_at DESC, id DESC LIMIT ?`,
      [provider, safeLimit],
    );
  }
  return db.all(
    `SELECT id, provider, action, status, size_bytes, chunks, duration_ms, error, started_at, finished_at
     FROM cloudBackupLog ORDER BY started_at DESC, id DESC LIMIT ?`,
    [safeLimit],
  );
}

export async function clearLogs({ provider = "" } = {}) {
  const db = await getAdapter();
  const res = provider
    ? db.run("DELETE FROM cloudBackupLog WHERE provider = ?", [provider])
    : db.run("DELETE FROM cloudBackupLog");
  return res?.changes ?? 0;
}
