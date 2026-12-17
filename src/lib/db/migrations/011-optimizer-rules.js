// 优化器规则引擎地基迁移：补齐映射所需列，并把旧动作数据映射到新状态机与隔离命名空间。
// 剩余规则引擎列和索引由 schema.js 的声明式同步自动补齐。
export default {
  // 迁移版本必须在现有 010 之后递增。
  version: 11,
  // 迁移名称用于版本记录和问题排查。
  name: "optimizer-rule-engine",
  // 只做 additive 补列与旧状态映射，不删除任何历史记录。
  up(db) {
    // 读取现有列名，避免重复 ADD COLUMN。
    const existing = new Set(db.all(`PRAGMA table_info(optimizerActions)`).map((row) => row.name));
    // 本次映射直接使用的列；其余字段交给声明式 schema 同步补齐。
    const columns = [
      ["matchType", "TEXT NOT NULL DEFAULT 'candidate'"],
      ["ruleKey", "TEXT"],
      ["namespace", "TEXT DEFAULT 'user'"],
      ["archivedAt", "TEXT"],
      ["archiveReason", "TEXT"],
    ];
    // 逐列补齐缺失字段。
    for (const [name, def] of columns) {
      // 已存在时跳过，保证迁移可重复执行。
      if (existing.has(name)) continue;
      // 执行 additive 加列。
      db.exec(`ALTER TABLE optimizerActions ADD COLUMN ${name} ${def}`);
    }
    // 旧 override 状态映射为新 active；user_override 行显式归入 user 命名空间。
    db.exec(`UPDATE optimizerActions SET status = 'active', namespace = 'user', matchType = 'candidate' WHERE status = 'override'`);
    // 其余旧行隔离到 migrated 命名空间，避免新规则 upsert 误覆盖旧 candidate 动作。
    db.exec(`UPDATE optimizerActions SET namespace = 'migrated', matchType = 'candidate' WHERE type != 'user_override'`);
    // 旧 expired 状态映射为 archived，并记录归档原因与时间。
    db.exec(`UPDATE optimizerActions SET status = 'archived', archiveReason = 'expired', archivedAt = COALESCE(undoneAt, updatedAt, createdAt) WHERE status = 'expired'`);
    // 旧 released 状态映射为 archived。
    db.exec(`UPDATE optimizerActions SET status = 'archived', archiveReason = 'released', archivedAt = COALESCE(undoneAt, updatedAt, createdAt) WHERE status = 'released'`);
    // 旧 undone 状态映射为 archived。
    db.exec(`UPDATE optimizerActions SET status = 'archived', archiveReason = 'undone', archivedAt = COALESCE(undoneAt, updatedAt, createdAt) WHERE status = 'undone'`);
    // 旧行 ruleKey 使用 migrated 前缀隔离，格式与新规则 ruleKey 天然不撞。
    db.exec(`UPDATE optimizerActions SET ruleKey = 'migrated|' || idempotencyKey WHERE ruleKey IS NULL`);
  },
};
