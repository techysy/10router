// Migration 018 — cloud backup state & log tables.
// 云端备份模块：按 provider 分多行（turso / cloudflare / supabase 可各自独立启用）
// 的状态表与备份/恢复日志表；只做 additive 建表，不改既有表。
// 声明式 schema 同步还会补齐缺失索引，重复执行安全。
const migration = {
  version: 18,
  name: "cloud-backup",
  up(db) {
    db.exec(`CREATE TABLE IF NOT EXISTS cloudBackupState (
      provider TEXT PRIMARY KEY,
      config TEXT NOT NULL DEFAULT '{}',
      enabled INTEGER NOT NULL DEFAULT 1,
      last_backup_at TEXT,
      last_status TEXT,
      last_error TEXT,
      interval_min INTEGER,
      updated_at TEXT
    )`);
    db.exec(`CREATE TABLE IF NOT EXISTS cloudBackupLog (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      provider TEXT,
      action TEXT NOT NULL DEFAULT 'backup',
      status TEXT NOT NULL,
      size_bytes INTEGER,
      chunks INTEGER,
      duration_ms INTEGER,
      error TEXT,
      started_at TEXT NOT NULL,
      finished_at TEXT
    )`);
    db.exec("CREATE INDEX IF NOT EXISTS idx_cbl_started ON cloudBackupLog(started_at DESC)");
    db.exec("CREATE INDEX IF NOT EXISTS idx_cbl_provider ON cloudBackupLog(provider, started_at DESC)");
  },
};

export default migration;
