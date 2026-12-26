// 旧版候选确认链路清退：删除不再写入的候选表。
// 旧版从未投产，不做数据迁移；重复执行安全。
const migration = {
  // 迁移版本在 013 之后递增。
  version: 14,
  // 迁移名称用于版本记录与问题排查。
  name: "drop-optimizer-rule-candidates",
  // 删除候选表及其索引；表不存在时跳过。
  up(db) {
    db.exec(`DROP TABLE IF EXISTS optimizerRuleCandidates`);
  },
};

export default migration;
