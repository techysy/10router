// ⚠️ AGENT/DEV: Bump this by +1 EVERY TIME you change the schema below
// (add/remove/alter a table, column, or index in TABLES). It drives the
// pre-change safety backup in migrate.js: when the stored version is lower,
// one lightweight DB backup is taken before applying schema changes. Forgetting
// to bump only skips that backup — it does NOT break the additive auto-sync.
export const SCHEMA_VERSION = 6;

export const PRAGMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA temp_store = MEMORY;
PRAGMA mmap_size = 30000000;
PRAGMA cache_size = -64000;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
`;

// Declarative current schema. Used by syncSchemaFromTables() to
// auto-add missing tables/columns/indexes after versioned migrations.
// For destructive changes (drop/rename/type-change), write a migration file.
export const TABLES = {
  _meta: {
    columns: {
      key: "TEXT PRIMARY KEY",
      value: "TEXT NOT NULL",
    },
  },
  settings: {
    columns: {
      id: "INTEGER PRIMARY KEY CHECK (id = 1)",
      data: "TEXT NOT NULL",
    },
  },
  providerConnections: {
    columns: {
      id: "TEXT PRIMARY KEY",
      provider: "TEXT NOT NULL",
      authType: "TEXT NOT NULL",
      name: "TEXT",
      email: "TEXT",
      priority: "INTEGER",
      isActive: "INTEGER DEFAULT 1",
      data: "TEXT NOT NULL",
      createdAt: "TEXT NOT NULL",
      updatedAt: "TEXT NOT NULL",
    },
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_pc_provider ON providerConnections(provider)",
      "CREATE INDEX IF NOT EXISTS idx_pc_provider_active ON providerConnections(provider, isActive)",
      "CREATE INDEX IF NOT EXISTS idx_pc_priority ON providerConnections(provider, priority)",
    ],
  },
  providerNodes: {
    columns: {
      id: "TEXT PRIMARY KEY",
      type: "TEXT",
      name: "TEXT",
      data: "TEXT NOT NULL",
      createdAt: "TEXT NOT NULL",
      updatedAt: "TEXT NOT NULL",
    },
    indexes: ["CREATE INDEX IF NOT EXISTS idx_pn_type ON providerNodes(type)"],
  },
  proxyPools: {
    columns: {
      id: "TEXT PRIMARY KEY",
      isActive: "INTEGER DEFAULT 1",
      testStatus: "TEXT",
      data: "TEXT NOT NULL",
      createdAt: "TEXT NOT NULL",
      updatedAt: "TEXT NOT NULL",
    },
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_pp_active ON proxyPools(isActive)",
      "CREATE INDEX IF NOT EXISTS idx_pp_status ON proxyPools(testStatus)",
    ],
  },
  apiKeys: {
    columns: {
      id: "TEXT PRIMARY KEY",
      key: "TEXT UNIQUE NOT NULL",
      name: "TEXT",
      machineId: "TEXT",
      isActive: "INTEGER DEFAULT 1",
      // Per-key daily token cap (prompt+completion, reset at server-local
      // midnight). NULL / 0 = unlimited. Additive via syncSchemaFromTables —
      // legacy-imported and pre-existing keys simply land on NULL.
      dailyTokenLimit: "INTEGER",
      // Whitelists of permitted models and combos (JSON arrays of strings).
      // NULL / empty = unrestricted. Additive via syncSchemaFromTables.
      allowedModels: "TEXT",
      allowedCombos: "TEXT",
      createdAt: "TEXT NOT NULL",
    },
    indexes: ["CREATE INDEX IF NOT EXISTS idx_ak_key ON apiKeys(key)"],
  },
  combos: {
    columns: {
      id: "TEXT PRIMARY KEY",
      name: "TEXT UNIQUE NOT NULL",
      kind: "TEXT",
      models: "TEXT NOT NULL",
      createdAt: "TEXT NOT NULL",
      updatedAt: "TEXT NOT NULL",
    },
    indexes: ["CREATE INDEX IF NOT EXISTS idx_combo_name ON combos(name)"],
  },
  kv: {
    columns: {
      scope: "TEXT NOT NULL",
      key: "TEXT NOT NULL",
      value: "TEXT NOT NULL",
    },
    primaryKey: "PRIMARY KEY (scope, key)",
    indexes: ["CREATE INDEX IF NOT EXISTS idx_kv_scope ON kv(scope)"],
  },
  usageHistory: {
    columns: {
      id: "INTEGER PRIMARY KEY AUTOINCREMENT",
      timestamp: "TEXT NOT NULL",
      provider: "TEXT",
      model: "TEXT",
      connectionId: "TEXT",
      apiKey: "TEXT",
      // SHA-256 of the key (issue #9, item 5): the `apiKey` column keeps only a
      // masked value for display, and grouping / name lookup go through this.
      apiKeyHash: "TEXT",
      endpoint: "TEXT",
      promptTokens: "INTEGER DEFAULT 0",
      completionTokens: "INTEGER DEFAULT 0",
      cost: "REAL DEFAULT 0",
      status: "TEXT",
      tokens: "TEXT",
      meta: "TEXT",
    },
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_uh_ts ON usageHistory(timestamp DESC)",
      "CREATE INDEX IF NOT EXISTS idx_uh_provider ON usageHistory(provider)",
      "CREATE INDEX IF NOT EXISTS idx_uh_model ON usageHistory(model)",
      "CREATE INDEX IF NOT EXISTS idx_uh_conn ON usageHistory(connectionId)",
      "CREATE INDEX IF NOT EXISTS idx_uh_apikey_hash ON usageHistory(apiKeyHash)",
    ],
  },
  usageDaily: {
    columns: {
      dateKey: "TEXT PRIMARY KEY",
      data: "TEXT NOT NULL",
    },
  },
  requestDetails: {
    columns: {
      id: "TEXT PRIMARY KEY",
      timestamp: "TEXT NOT NULL",
      provider: "TEXT",
      model: "TEXT",
      connectionId: "TEXT",
      status: "TEXT",
      data: "TEXT NOT NULL",
    },
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_rd_ts ON requestDetails(timestamp DESC)",
      "CREATE INDEX IF NOT EXISTS idx_rd_provider ON requestDetails(provider)",
      "CREATE INDEX IF NOT EXISTS idx_rd_model ON requestDetails(model)",
      "CREATE INDEX IF NOT EXISTS idx_rd_conn ON requestDetails(connectionId)",
    ],
  },
  responsesStore: {
    columns: {
      id: "TEXT NOT NULL",
      apiKeyHash: "TEXT NOT NULL",
      data: "TEXT NOT NULL",
      expiresAt: "INTEGER NOT NULL",
    },
    primaryKey: "PRIMARY KEY (id, apiKeyHash)",
    indexes: ["CREATE INDEX IF NOT EXISTS idx_responses_store_expires ON responsesStore(expiresAt)"],
  },
  optimizerRuns: {
    columns: {
      id: "TEXT PRIMARY KEY",
      type: "TEXT NOT NULL",
      status: "TEXT NOT NULL",
      startedAt: "TEXT NOT NULL",
      finishedAt: "TEXT",
      summary: "TEXT",
      stats: "TEXT",
      suggestions: "TEXT",
      cleanup: "TEXT",
      degradation: "TEXT",
      error: "TEXT",
      createdAt: "TEXT NOT NULL",
    },
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_opt_run_started ON optimizerRuns(startedAt DESC)",
      "CREATE INDEX IF NOT EXISTS idx_opt_run_type_status ON optimizerRuns(type, status)",
    ],
  },
  optimizerActions: {
    columns: {
      id: "TEXT PRIMARY KEY",
      runId: "TEXT",
      idempotencyKey: "TEXT UNIQUE NOT NULL",
      type: "TEXT NOT NULL",
      scope: "TEXT NOT NULL",
      comboId: "TEXT",
      comboName: "TEXT",
      model: "TEXT",
      reason: "TEXT",
      evidence: "TEXT",
      beforeSnapshot: "TEXT",
      afterSnapshot: "TEXT",
      status: "TEXT NOT NULL",
      startsAt: "TEXT NOT NULL",
      expiresAt: "TEXT",
      undoneAt: "TEXT",
      undoResult: "TEXT",
      createdAt: "TEXT NOT NULL",
      updatedAt: "TEXT NOT NULL",
      // 规则引擎区分语义：candidate 为旧动作语义，error_signature 为错误签名规则语义。
      matchType: "TEXT NOT NULL DEFAULT 'candidate'",
      // 规则幂等键：migrated|<id> 隔离旧行，新规则使用 namespace|provider|category（动作变化共用同一槽位）。
      ruleKey: "TEXT",
      // 规则作用供应商（canonical id）。
      provider: "TEXT",
      // 规则类别：short_rate_limit / quota_exhausted / auth / transport / server_error / unknown。
      category: "TEXT",
      // 规则动作：cooldown / avoid / prefer / exclude / excludeAll / observe / pause。
      action: "TEXT",
      // avoid/prefer 的权重。
      weight: "REAL",
      // 待匹配的错误签名。
      signature: "TEXT",
      // 结构化匹配条件 JSON：{status,bodyContains,bodyNotContains,headerContains}。
      matchJson: "TEXT",
      // 系统编译后的匹配器 JSON（Phase 0 为空）。
      compiledJson: "TEXT",
      // 参数提取配置 JSON：{retryAfterFrom,path,resetAtPath}。
      extractJson: "TEXT",
      // 衰减配置 JSON：{intervalMs,factor,maxSteps,resetOnHit}。
      decayJson: "TEXT",
      // 规则证据 JSON：入队样本与签名统计。
      evidenceJson: "TEXT",
      // 规则 TTL 与最大 TTL（毫秒）。
      ttlMs: "INTEGER",
      maxTtlMs: "INTEGER",
      // 用户可在规则管理页停用/启用单条规则；停用后不进入请求路径快照。
      enabled: "INTEGER DEFAULT 1",
      // 单条规则的冷却时长覆盖（毫秒）；为空时按类别默认配置计算。
      cooldownMs: "INTEGER",
      // 首次人工编辑前的管理字段快照，供“恢复默认”使用。
      defaultsJson: "TEXT",
      // 规则激活时间与命中统计。
      activatedAt: "TEXT",
      hitCount: "INTEGER DEFAULT 0",
      lastHitAt: "TEXT",
      falsePositiveCount: "INTEGER DEFAULT 0",
      // 规则来源与命名空间隔离。
      source: "TEXT DEFAULT 'user'",
      namespace: "TEXT DEFAULT 'user'",
      confidence: "REAL DEFAULT 1.0",
      // 生命周期字段：归档时间/原因/冷却期截止/乐观锁/衰减步进。
      archivedAt: "TEXT",
      archiveReason: "TEXT",
      // 降权恢复基线：到期按写入前权重/状态恢复，并记录实际恢复结果。
      baselineWeight: "REAL",
      baselineStatus: "TEXT",
      restoredAt: "TEXT",
      restoredWeight: "REAL",
      cooldownUntil: "TEXT",
      // 最近一次规则冷却的作用域与目标模型：重启恢复时按原作用域写回，
      // 避免模型级冷却被升级成供应商级（第三轮确认 1）。
      cooldownScope: "TEXT",
      cooldownModel: "TEXT",
      version: "INTEGER DEFAULT 1",
      currentStep: "INTEGER DEFAULT 0",
      lastDecayAt: "TEXT",
    },
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_opt_action_status_expiry ON optimizerActions(status, expiresAt)",
      "CREATE INDEX IF NOT EXISTS idx_opt_action_run ON optimizerActions(runId)",
      "CREATE INDEX IF NOT EXISTS idx_opt_action_combo ON optimizerActions(comboId)",
      "CREATE INDEX IF NOT EXISTS idx_opt_action_model ON optimizerActions(model)",
      // 同一 ruleKey 的活跃规则唯一；归档行不占键，供退出冷却期查询。
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_optimizer_actions_active_key ON optimizerActions(ruleKey) WHERE ruleKey IS NOT NULL AND status IN ('active','decaying','pending_review')",
      // 实时匹配按供应商 + 语义 + 状态分桶查询。
      "CREATE INDEX IF NOT EXISTS idx_optimizer_actions_provider_match ON optimizerActions(provider, matchType, status)",
      // 退出冷却期查询：同 ruleKey 的归档记录。
      "CREATE INDEX IF NOT EXISTS idx_optimizer_actions_archived_cooldown ON optimizerActions(ruleKey, status, archivedAt)",
    ],
  },
  optimizerAssessments: {
    columns: {
      id: "TEXT PRIMARY KEY",
      runId: "TEXT",
      model: "TEXT NOT NULL",
      capability: "TEXT NOT NULL",
      status: "TEXT NOT NULL",
      evidenceSource: "TEXT NOT NULL",
      score: "REAL",
      latencyMs: "INTEGER",
      errorCategory: "TEXT",
      evidence: "TEXT",
      assessedAt: "TEXT NOT NULL",
      createdAt: "TEXT NOT NULL",
    },
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_opt_assess_model_time ON optimizerAssessments(model, assessedAt DESC)",
      "CREATE INDEX IF NOT EXISTS idx_opt_assess_run ON optimizerAssessments(runId)",
    ],
  },
  // 限流冷却参数覆盖表：provider + category 级覆盖，缺省回退引擎默认值。
  optimizerCooldownConfig: {
    columns: {
      provider: "TEXT NOT NULL",
      category: "TEXT NOT NULL",
      baseSeconds: "REAL",
      retryAfterMaxSeconds: "REAL",
      maxSeconds: "REAL",
      backoffMultiplier: "REAL",
      updatedAt: "TEXT NOT NULL",
      source: "TEXT DEFAULT 'default'",
    },
    primaryKey: "PRIMARY KEY (provider, category)",
  },
  // 未知签名队列：未命中任何规则的错误签名去重聚合，供模板/AI 归纳出队。
  optimizerUnknownSignatures: {
    columns: {
      signature: "TEXT PRIMARY KEY",
      provider: "TEXT NOT NULL",
      statusCode: "INTEGER",
      count: "INTEGER DEFAULT 1",
      firstSeen: "TEXT NOT NULL",
      lastSeen: "TEXT NOT NULL",
      sampleLinesJson: "TEXT",
      windowCountJson: "TEXT",
      queueStatus: "TEXT DEFAULT 'collecting'",
      aiAttemptCount: "INTEGER DEFAULT 0",
      lastAiAttemptAt: "TEXT",
      resolvedRuleId: "TEXT",
      createdAt: "TEXT NOT NULL",
      updatedAt: "TEXT NOT NULL",
    },
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_unknown_status ON optimizerUnknownSignatures(queueStatus, lastSeen)",
    ],
  },
  // 错误事件表：每条错误归一化 + 匹配 + 决策结果，支持按 ruleId/signature 追溯。
  optimizerErrorEvents: {
    columns: {
      eventId: "TEXT PRIMARY KEY",
      traceId: "TEXT",
      requestId: "TEXT",
      provider: "TEXT",
      model: "TEXT",
      statusCode: "INTEGER",
      rawLine: "TEXT",
      signature: "TEXT",
      matchedRuleId: "TEXT",
      category: "TEXT",
      confidence: "REAL",
      extractedJson: "TEXT",
      decisionJson: "TEXT",
      createdAt: "TEXT NOT NULL",
    },
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_events_rule ON optimizerErrorEvents(matchedRuleId, createdAt)",
      "CREATE INDEX IF NOT EXISTS idx_events_sig ON optimizerErrorEvents(signature, createdAt)",
    ],
  },
  // 规则生命周期事件表：created/activated/hit/decayed/archived/restored 审计。
  optimizerRuleEvents: {
    columns: {
      id: "INTEGER PRIMARY KEY AUTOINCREMENT",
      ruleId: "TEXT NOT NULL",
      eventType: "TEXT NOT NULL",
      payloadJson: "TEXT",
      createdAt: "TEXT NOT NULL",
    },
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_rule_events_rule ON optimizerRuleEvents(ruleId, createdAt)",
    ],
  },
  // 限流窗口表：只存归一化后的 provider/account/model 窗口状态，供重启后预测恢复。
  // 不保存响应头原文或响应体；容量与保留期由 rateLimitWindowStore 裁剪。
  rateLimitWindows: {
    columns: {
      provider: "TEXT NOT NULL",
      accountId: "TEXT NOT NULL DEFAULT ''",
      model: "TEXT NOT NULL DEFAULT ''",
      dimension: "TEXT NOT NULL",
      limitValue: "INTEGER",
      remaining: "INTEGER",
      resetAt: "INTEGER",
      retryAfterMs: "INTEGER",
      observedAt: "INTEGER NOT NULL",
      source: "TEXT NOT NULL DEFAULT ''",
      statusCode: "INTEGER DEFAULT 0",
      updatedAt: "TEXT NOT NULL",
    },
    primaryKey: "PRIMARY KEY (provider, accountId, model, dimension)",
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_rlw_observed ON rateLimitWindows(observedAt DESC)",
      "CREATE INDEX IF NOT EXISTS idx_rlw_provider ON rateLimitWindows(provider, observedAt DESC)",
    ],
  },
  // AIMD 拥塞估计持久化：只存 provider|model 的 cwnd 与采样事件，供重启后恢复。
  // 与 rateLimitWindows 分离：AIMD 是无头 429 的退化估计，恢复慢、容量小。
  // 写入防抖、fail-open，不阻塞请求热路径；容量与保留期由调用方裁剪。
  rateLimitAimd: {
    columns: {
      provider: "TEXT NOT NULL",
      model: "TEXT NOT NULL DEFAULT ''",
      cwnd: "INTEGER NOT NULL DEFAULT 4",
      eventsJson: "TEXT NOT NULL DEFAULT '[]'",
      lastRateLimitAt: "INTEGER NOT NULL DEFAULT 0",
      lastGrowthAt: "INTEGER NOT NULL DEFAULT 0",
      lastRetryAfterMs: "INTEGER",
      lastSaturatedAt: "INTEGER NOT NULL DEFAULT 0",
      updatedAt: "TEXT NOT NULL",
    },
    primaryKey: "PRIMARY KEY (provider, model)",
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_rla_updated ON rateLimitAimd(updatedAt DESC)",
    ],
  },
  // 冷启动/分析 job 表：手动触发的一次性规则生成任务。
  optimizerAnalysisJobs: {
    columns: {
      jobId: "TEXT PRIMARY KEY",
      paramsJson: "TEXT NOT NULL",
      status: "TEXT NOT NULL",
      statsJson: "TEXT",
      startedAt: "TEXT",
      finishedAt: "TEXT",
      createdBy: "TEXT",
    },
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_analysis_jobs_status ON optimizerAnalysisJobs(status, startedAt)",
    ],
  },
  // 分析记录表：逐条日志/签名的分析结果与未分析原因，支持按 job/trace/签名查询。
  optimizerAnalysisRecords: {
    columns: {
      id: "TEXT PRIMARY KEY",
      source: "TEXT NOT NULL",
      jobId: "TEXT",
      traceId: "TEXT",
      requestId: "TEXT",
      entryId: "TEXT",
      entryFingerprint: "TEXT",
      provider: "TEXT",
      model: "TEXT",
      statusCode: "INTEGER",
      signature: "TEXT",
      rawLine: "TEXT",
      stage: "TEXT NOT NULL",
      result: "TEXT NOT NULL",
      reason: "TEXT",
      ruleId: "TEXT",
      category: "TEXT",
      action: "TEXT",
      aiModel: "TEXT",
      aiTarget: "TEXT",
      attemptsJson: "TEXT",
      promptTokens: "INTEGER",
      completionTokens: "INTEGER",
      durationMs: "INTEGER",
      createdAt: "TEXT NOT NULL",
    },
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_analysis_records_source ON optimizerAnalysisRecords(source, createdAt DESC)",
      "CREATE INDEX IF NOT EXISTS idx_analysis_records_signature ON optimizerAnalysisRecords(signature, createdAt DESC)",
      "CREATE INDEX IF NOT EXISTS idx_analysis_records_job ON optimizerAnalysisRecords(jobId, result)",
      "CREATE INDEX IF NOT EXISTS idx_analysis_records_trace ON optimizerAnalysisRecords(traceId)",
      "CREATE INDEX IF NOT EXISTS idx_analysis_records_fingerprint ON optimizerAnalysisRecords(entryFingerprint)",
    ],
  },
  // 路由决策与结果账本：每条请求的候选、L2 排序前后、尝试序列与最终状态，
  // 供离线评估“智能路由是否真的有收益”。只存脱敏后的模型/分数/状态字段，
  // 不存请求正文、密钥。默认保留期与采样由 routingDecisionsRepo 控制。
  optimizerRoutingDecisions: {
    columns: {
      id: "TEXT PRIMARY KEY",
      atMs: "INTEGER NOT NULL",
      at: "TEXT NOT NULL",
      requestId: "TEXT",
      comboName: "TEXT",
      requestedModel: "TEXT",
      kind: "TEXT",
      status: "INTEGER",
      outcome: "TEXT",
      durationMs: "INTEGER",
      routerSource: "TEXT",
      routerReason: "TEXT",
      routerPicked: "TEXT",
      l2Applied: "INTEGER DEFAULT 0",
      allCoolingFallback: "INTEGER DEFAULT 0",
      attemptsCount: "INTEGER DEFAULT 0",
      attemptsJson: "TEXT",
      routerCandidatesJson: "TEXT",
      l2BeforeJson: "TEXT",
      l2AfterJson: "TEXT",
      settingsJson: "TEXT",
      policyJson: "TEXT",
      // 影子对比（短窗劣化 / 额度节奏）：只记录「若启用会改谁先发」，不改实际排序。
      shadowJson: "TEXT",
      createdAt: "TEXT NOT NULL",
    },
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_route_dec_at ON optimizerRoutingDecisions(atMs DESC)",
      "CREATE INDEX IF NOT EXISTS idx_route_dec_combo ON optimizerRoutingDecisions(comboName, atMs DESC)",
      "CREATE INDEX IF NOT EXISTS idx_route_dec_outcome ON optimizerRoutingDecisions(outcome, atMs DESC)",
    ],
  },
  // 云端备份：按 provider 分多行（turso / cloudflare / supabase 可各自独立启用）+ 备份恢复日志。
  // 两张表都不进 exportDb/importDb：云端 token 不能被自身备份打包回云端，
  // 恢复整库配置时也应保留本机的云端备份连接。
  cloudBackupState: {
    columns: {
      provider: "TEXT PRIMARY KEY",
      config: "TEXT NOT NULL DEFAULT '{}'",
      enabled: "INTEGER NOT NULL DEFAULT 1",
      last_backup_at: "TEXT",
      last_status: "TEXT",
      last_error: "TEXT",
      interval_min: "INTEGER",
      updated_at: "TEXT",
    },
  },
  cloudBackupLog: {
    columns: {
      id: "INTEGER PRIMARY KEY AUTOINCREMENT",
      provider: "TEXT",
      action: "TEXT NOT NULL DEFAULT 'backup'",
      status: "TEXT NOT NULL",
      size_bytes: "INTEGER",
      chunks: "INTEGER",
      duration_ms: "INTEGER",
      error: "TEXT",
      started_at: "TEXT NOT NULL",
      finished_at: "TEXT",
    },
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_cbl_started ON cloudBackupLog(started_at DESC)",
      "CREATE INDEX IF NOT EXISTS idx_cbl_provider ON cloudBackupLog(provider, started_at DESC)",
    ],
  },
};

export function buildCreateTableSql(name, def) {
  const cols = Object.entries(def.columns).map(([k, v]) => `${k} ${v}`);
  if (def.primaryKey) cols.push(def.primaryKey);
  return `CREATE TABLE IF NOT EXISTS ${name} (${cols.join(", ")})`;
}
