// 规则恢复基线迁移：记录降权规则写入前的权重/状态，以及到期恢复结果。
// 只做 additive 列，不改动既有规则数据；新库建表已包含这些列时跳过。
const migration = {
  // 迁移版本在 012 之后递增。
  version: 13,
  // 迁移名称用于版本记录与问题排查。
  name: "optimizer-rule-restore-baseline",
  // 增加恢复基线字段；重复执行安全。
  up(db) {
    // 读取现有列名，避免重复 ADD COLUMN。
    const existing = new Set(db.all(`PRAGMA table_info(optimizerActions)`).map((row) => row.name));
    // 本次新增的恢复基线/恢复审计列。
    const columns = [
      ["baselineWeight", "REAL"],
      ["baselineStatus", "TEXT"],
      ["restoredAt", "TEXT"],
      ["restoredWeight", "REAL"],
    ];
    // 逐列补齐缺失字段。
    for (const [name, def] of columns) {
      // 已存在时跳过。
      if (existing.has(name)) continue;
      // 执行 additive 加列。
      db.exec(`ALTER TABLE optimizerActions ADD COLUMN ${name} ${def}`);
    }
  },
};

export default migration;
