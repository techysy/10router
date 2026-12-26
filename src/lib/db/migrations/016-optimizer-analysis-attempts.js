// 分析记录尝试明细迁移：新增分析目标与每次尝试 JSON，支持组合/预算归因。
// 只做 additive 列，不改动旧记录；新库建表已包含这些列时跳过。
const migration = {
  // 迁移版本在 015 之后递增。
  version: 16,
  // 迁移名称用于版本记录与问题排查。
  name: "optimizer-analysis-attempts",
  // 补齐 aiTarget / attemptsJson 两列；重复执行安全。
  up(db) {
    // 读取现有列名，避免重复 ADD COLUMN。
    const existing = new Set(db.all(`PRAGMA table_info(optimizerAnalysisRecords)`).map((row) => row.name));
    // 本次新增的分析目标与尝试明细列。
    const columns = [
      ["aiTarget", "TEXT"],
      ["attemptsJson", "TEXT"],
    ];
    // 逐列补齐缺失字段。
    for (const [name, def] of columns) {
      if (existing.has(name)) continue;
      db.exec(`ALTER TABLE optimizerAnalysisRecords ADD COLUMN ${name} ${def}`);
    }
  },
};

export default migration;
