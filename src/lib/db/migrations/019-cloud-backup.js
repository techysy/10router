// Migration 019 — cloud backup state & log tables.
// 云端备份模块的单行状态表与备份/恢复日志表；只做 additive 建表，不改既有表。
// 声明式 schema 同步还会补齐缺失索引，重复执行安全。
const migration = {
  // 迁移版本在 018 之后递增。
  version: 19,
  // 迁移名称用于版本记录与问题排查。
  name: "cloud-backup",
  // 建表：cloudBackupState 固定 id=1 单行；cloudBackupLog 追加写。
  up(db) {
    db.exec(`CREATE TABLE IF NOT EXISTS cloudBackupState (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      provider TEXT NOT NULL DEFAULT '',
      config TEXT NOT NULL DEFAULT '{}',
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
  },
};

export default migration;
