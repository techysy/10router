// Migration 020 — 云端备份从单行状态升级为按 provider 多行，支持三家同时启用。
// 兼容迁移 019 已写入的单行配置（id=1）：把 provider/config/上次结果/定时间隔
// 原样搬到以 provider 为主键的新行，并把 enabled 置为 1。
const migration = {
  // 迁移版本在 019 之后递增。
  version: 20,
  // 迁移名称用于版本记录与问题排查。
  name: "cloud-backup-multi-provider",
  // 重建 cloudBackupState（SQLite 不支持直接修改主键），然后回填旧单行数据。
  up(db) {
    let old = null;
    try {
      old = db.get("SELECT * FROM cloudBackupState WHERE id = 1");
    } catch { /* 新库或旧表不存在时忽略 */ }
    db.exec(`DROP TABLE IF EXISTS cloudBackupState`);
    db.exec(`CREATE TABLE cloudBackupState (
      provider TEXT PRIMARY KEY,
      config TEXT NOT NULL DEFAULT '{}',
      enabled INTEGER NOT NULL DEFAULT 1,
      last_backup_at TEXT,
      last_status TEXT,
      last_error TEXT,
      interval_min INTEGER,
      updated_at TEXT
    )`);
    if (old && old.provider) {
      db.run(
        `INSERT INTO cloudBackupState (provider, config, enabled, last_backup_at, last_status, last_error, interval_min, updated_at)
         VALUES (?, ?, 1, ?, ?, ?, ?, ?)`,
        [old.provider, old.config || "{}", old.last_backup_at ?? null, old.last_status || "", old.last_error || "", old.interval_min ?? null, old.updated_at ?? null],
      );
    }
  },
};

export default migration;
