// 自动优化器的运行摘要、可撤销动作和能力证据表。
// 迁移只负责补表；声明式 schema 同步还会补齐缺失索引。
export default {
  // 迁移版本必须在现有 009 之后递增。
  version: 10,
  // 迁移名称用于版本记录和问题排查。
  name: "auto-optimizer",
  // 执行 additive 建表，不修改任何既有业务表。
  up(db) {
    // 创建分析/评估运行表。
    db.exec(`CREATE TABLE IF NOT EXISTS optimizerRuns (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      status TEXT NOT NULL,
      startedAt TEXT NOT NULL,
      finishedAt TEXT,
      summary TEXT,
      stats TEXT,
      suggestions TEXT,
      cleanup TEXT,
      degradation TEXT,
      error TEXT,
      createdAt TEXT NOT NULL
    )`);
    // 创建可追踪和可撤销的优化动作表。
    db.exec(`CREATE TABLE IF NOT EXISTS optimizerActions (
      id TEXT PRIMARY KEY,
      runId TEXT,
      idempotencyKey TEXT UNIQUE NOT NULL,
      type TEXT NOT NULL,
      scope TEXT NOT NULL,
      comboId TEXT,
      comboName TEXT,
      model TEXT,
      reason TEXT,
      evidence TEXT,
      beforeSnapshot TEXT,
      afterSnapshot TEXT,
      status TEXT NOT NULL,
      startsAt TEXT NOT NULL,
      expiresAt TEXT,
      undoneAt TEXT,
      undoResult TEXT,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    )`);
    // 创建按模型和能力维度保存的评估证据表。
    db.exec(`CREATE TABLE IF NOT EXISTS optimizerAssessments (
      id TEXT PRIMARY KEY,
      runId TEXT,
      model TEXT NOT NULL,
      capability TEXT NOT NULL,
      status TEXT NOT NULL,
      evidenceSource TEXT NOT NULL,
      score REAL,
      latencyMs INTEGER,
      errorCategory TEXT,
      evidence TEXT,
      assessedAt TEXT NOT NULL,
      createdAt TEXT NOT NULL
    )`);
  },
};
