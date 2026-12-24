// 分析记录表迁移：新增逐条日志/签名的分析结果表与查询索引。
// 只做 additive 建表，不改动既有规则、候选和 job 数据。
const migration = {
  // 迁移版本在 011 之后递增。
  version: 12,
  // 迁移名称用于版本记录与问题排查。
  name: "optimizer-analysis-records",
  // 建表与索引；重复执行安全。
  up(db) {
    db.exec(`CREATE TABLE IF NOT EXISTS optimizerAnalysisRecords (
      id TEXT PRIMARY KEY,
      source TEXT NOT NULL,
      jobId TEXT,
      traceId TEXT,
      requestId TEXT,
      entryId TEXT,
      entryFingerprint TEXT,
      provider TEXT,
      model TEXT,
      statusCode INTEGER,
      signature TEXT,
      rawLine TEXT,
      stage TEXT NOT NULL,
      result TEXT NOT NULL,
      reason TEXT,
      ruleId TEXT,
      category TEXT,
      action TEXT,
      aiModel TEXT,
      promptTokens INTEGER,
      completionTokens INTEGER,
      durationMs INTEGER,
      createdAt TEXT NOT NULL
    )`);
    // 按来源/时间查询。
    db.exec(`CREATE INDEX IF NOT EXISTS idx_analysis_records_source ON optimizerAnalysisRecords(source, createdAt DESC)`);
    // 按签名查询单条日志链路。
    db.exec(`CREATE INDEX IF NOT EXISTS idx_analysis_records_signature ON optimizerAnalysisRecords(signature, createdAt DESC)`);
    // 按 job 与结果统计。
    db.exec(`CREATE INDEX IF NOT EXISTS idx_analysis_records_job ON optimizerAnalysisRecords(jobId, result)`);
    // 按 traceId 串联请求。
    db.exec(`CREATE INDEX IF NOT EXISTS idx_analysis_records_trace ON optimizerAnalysisRecords(traceId)`);
    // 按日志指纹定位单条日志。
    db.exec(`CREATE INDEX IF NOT EXISTS idx_analysis_records_fingerprint ON optimizerAnalysisRecords(entryFingerprint)`);
  },
};

export default migration;
