// Public API barrel — all DB functions
import { getAdapter } from "./driver.js";
import { stringifyJson, parseJson } from "./helpers/jsonCol.js";
import {
  encryptConnectionData,
  decryptConnectionData,
  restoreUnreadableCredentials,
  UNREADABLE_CREDENTIALS_KEY,
} from "./crypto/credentialCipher.js";

// Settings
export {
  getSettings, updateSettings, mutateSettingsMap, setProviderStrategyOverride,
  isCloudEnabled, getCloudUrl, exportSettings,
  getChannelBlock, setChannelBlock, clearChannelBlock,
} from "./repos/settingsRepo.js";

// Provider connections
export {
  getProviderConnections, getProviderConnectionById,
  createProviderConnection, updateProviderConnection,
  deleteProviderConnection, deleteProviderConnectionsByProvider,
  reorderProviderConnections, cleanupProviderConnections,
} from "./repos/connectionsRepo.js";

// Provider nodes
export {
  getProviderNodes, getProviderNodeById,
  createProviderNode, updateProviderNode, deleteProviderNode,
} from "./repos/nodesRepo.js";

// Proxy pools
export {
  getProxyPools, getProxyPoolById,
  createProxyPool, updateProxyPool, deleteProxyPool,
} from "./repos/proxyPoolsRepo.js";

// API keys
export {
  getApiKeys, getApiKeyById, getApiKeyByKey, createApiKey, updateApiKey, deleteApiKey, validateApiKey,
  normalizeDailyLimit, DAILY_LIMIT_MAX,
} from "./repos/apiKeysRepo.js";

// Combos
export {
  getCombos, getComboById, getComboByName,
  createCombo, updateCombo, deleteCombo,
} from "./repos/combosRepo.js";

// Aliases (model + custom + mitm)
export {
  getModelAliases, setModelAlias, deleteModelAlias,
  getCustomModels, addCustomModel, deleteCustomModel, deleteCustomModelsByProvider,
  getMitmAlias, setMitmAliasAll,
} from "./repos/aliasRepo.js";

// Pricing
export {
  getPricing, getPricingForModel, updatePricing, resetPricing, resetAllPricing,
} from "./repos/pricingRepo.js";

// Disabled models
export {
  getDisabledModels, getDisabledByProvider, disableModels, enableModels,
} from "./repos/disabledModelsRepo.js";

// Per-model capability overrides (context window / max output)
export {
  getModelCapsForProvider, getAllModelCaps, setModelCaps, clearModelCaps,
} from "./repos/modelCapsRepo.js";

// Usage
export {
  statsEmitter, trackPendingRequest, getActiveRequests,
  saveRequestUsage, getUsageHistory, getUsageStats, getChartData, getUsageDashboard,
  appendRequestLog, getRecentLogs,
  localStartOfDayIso, sumApiKeyTokensSince, sumAllApiKeyTokensSince, getAllApiKeyEndpointDigests, localRolling24hIso,
} from "./repos/usageRepo.js";

// Request details
export {
  saveRequestDetail, getRequestDetails, getRequestDetailById, getDistinctProviders,
} from "./repos/requestDetailsRepo.js";

// Auto optimizer runs, reversible actions and capability assessments
export {
  createOptimizerRun, updateOptimizerRun, getOptimizerRunById, listOptimizerRuns,
  deleteOptimizerRun, clearOptimizerRuns, pruneOptimizerRuns,
  createOptimizerAction, getOptimizerActionById, getOptimizerActionByIdempotencyKey,
  updateOptimizerAction, listOptimizerActions, listActiveOptimizerActions, listOptimizerUserOverrides, expireOptimizerActions,
  createOptimizerAssessment, getOptimizerAssessmentById, listOptimizerAssessments,
  getLatestOptimizerAssessments, getOptimizerUsageMetadata, clearOptimizerAssessments,
} from "./repos/optimizerRepo.js";

// Optimizer settings normalization helpers
export {
  DEFAULT_AUTO_OPTIMIZER, normalizeAutoOptimizer,
} from "./repos/settingsRepo.js";

// Optimizer rule engine: unknown signature queue
export {
  UNKNOWN_DEQUEUE_RULES, upsertUnknownSignature, getUnknownSignature, listUnknownSignatures,
  markUnknownSignatureStatus, isDequeueReady, listDequeueReadySignatures,
} from "./repos/unknownSignaturesRepo.js";

// Export/import full DB
//
// These two bypass connectionsRepo on purpose (they move whole tables), which
// means they have to handle credential encryption themselves — and they have to
// handle it in *opposite* directions:
//
//   * export DECRYPTS. The backup's whole purpose is to be restorable
//     elsewhere, and the key lives on this machine only (by design), so writing
//     ciphertext would produce a file that cannot be restored anywhere else. The
//     download is password-gated and the UI says it holds credentials in the
//     clear.
//   * import ENCRYPTS, so restoring an older plaintext backup does not quietly
//     put credentials back into the database unencrypted.
export async function exportDb() {
  const db = await getAdapter();
  const { exportSettings } = await import("./repos/settingsRepo.js");

  // Connections decrypt to portable plaintext for the backup. A row we CANNOT
  // decrypt (backup taken on a machine without its credential key) must not be
  // silently emptied: fold the ciphertext back so the row stays faithful (a
  // restore on the original-key machine recovers it; encryptSecret is idempotent
  // on enc:v1: so import re-encrypts it to a no-op) and record the id so the
  // caller can warn that those credentials are carried as-is, not in the clear.
  const credentialErrors = [];
  const providerConnections = db.all(`SELECT * FROM providerConnections`).map((r) => {
    const { data, error, unreadable } = decryptConnectionData(parseJson(r.data, {}));
    const conn = error ? restoreUnreadableCredentials({ ...data, [UNREADABLE_CREDENTIALS_KEY]: unreadable }) : data;
    if (error) credentialErrors.push(r.id);
    return { ...conn, id: r.id, provider: r.provider, authType: r.authType, name: r.name, email: r.email, priority: r.priority, isActive: r.isActive === 1, createdAt: r.createdAt, updatedAt: r.updatedAt };
  });

  const out = {
    settings: await exportSettings(),
    providerConnections,
    credentialErrors,
    providerNodes: db.all(`SELECT * FROM providerNodes`).map((r) => ({ ...parseJson(r.data, {}), id: r.id, type: r.type, name: r.name, createdAt: r.createdAt, updatedAt: r.updatedAt })),
    proxyPools: db.all(`SELECT * FROM proxyPools`).map((r) => ({ ...parseJson(r.data, {}), id: r.id, isActive: r.isActive === 1, testStatus: r.testStatus, createdAt: r.createdAt, updatedAt: r.updatedAt })),
    apiKeys: db.all(`SELECT * FROM apiKeys`).map((r) => ({ id: r.id, key: r.key, name: r.name, machineId: r.machineId, isActive: r.isActive === 1, dailyTokenLimit: r.dailyTokenLimit ?? null, allowedModels: parseJson(r.allowedModels, null), allowedCombos: parseJson(r.allowedCombos, null), createdAt: r.createdAt })),
    combos: db.all(`SELECT * FROM combos`).map((r) => ({ id: r.id, name: r.name, kind: r.kind, models: parseJson(r.models, []), disabledModels: parseJson(r.disabledModels, []), createdAt: r.createdAt, updatedAt: r.updatedAt })),
    modelAliases: {},
    customModels: [],
    mitmAlias: {},
    pricing: {},
    // 优化记录只含结构化摘要、快照和评估证据，可随配置一起备份。
    optimizerRuns: db.all(`SELECT * FROM optimizerRuns`).map((r) => ({
      ...r,
      stats: parseJson(r.stats, null),
      suggestions: parseJson(r.suggestions, null),
      cleanup: parseJson(r.cleanup, null),
      degradation: parseJson(r.degradation, null),
    })),
    optimizerActions: db.all(`SELECT * FROM optimizerActions`).map((r) => ({
      ...r,
      evidence: parseJson(r.evidence, null),
      beforeSnapshot: parseJson(r.beforeSnapshot, null),
      afterSnapshot: parseJson(r.afterSnapshot, null),
      undoResult: parseJson(r.undoResult, null),
      matchJson: parseJson(r.matchJson, null),
      compiledJson: parseJson(r.compiledJson, null),
      extractJson: parseJson(r.extractJson, null),
      decayJson: parseJson(r.decayJson, null),
      evidenceJson: parseJson(r.evidenceJson, null),
    })),
    optimizerAssessments: db.all(`SELECT * FROM optimizerAssessments`).map((r) => ({
      ...r,
      evidence: parseJson(r.evidence, null),
    })),
    // 规则引擎六张新表：表为空时导出空数组，恢复逻辑据此判断是否替换。
    optimizerCooldownConfig: db.all(`SELECT * FROM optimizerCooldownConfig`),
    optimizerUnknownSignatures: db.all(`SELECT * FROM optimizerUnknownSignatures`).map((r) => ({
      ...r,
      sampleLinesJson: parseJson(r.sampleLinesJson, null),
      windowCountJson: parseJson(r.windowCountJson, null),
    })),
    optimizerErrorEvents: db.all(`SELECT * FROM optimizerErrorEvents`).map((r) => ({
      ...r,
      extractedJson: parseJson(r.extractedJson, null),
      decisionJson: parseJson(r.decisionJson, null),
    })),
    optimizerRuleEvents: db.all(`SELECT * FROM optimizerRuleEvents`).map((r) => ({
      ...r,
      payloadJson: parseJson(r.payloadJson, null),
    })),
    optimizerAnalysisJobs: db.all(`SELECT * FROM optimizerAnalysisJobs`).map((r) => ({
      ...r,
      paramsJson: parseJson(r.paramsJson, null),
      statsJson: parseJson(r.statsJson, null),
    })),
    optimizerRuleCandidates: db.all(`SELECT * FROM optimizerRuleCandidates`).map((r) => ({
      ...r,
      matchJson: parseJson(r.matchJson, null),
      extractJson: parseJson(r.extractJson, null),
      replayJson: parseJson(r.replayJson, null),
    })),
    // 分析记录为可审计数据，随配置备份导出。
    optimizerAnalysisRecords: db.all(`SELECT * FROM optimizerAnalysisRecords`),
  };

  for (const r of db.all(`SELECT key, value FROM kv WHERE scope = 'modelAliases'`)) out.modelAliases[r.key] = parseJson(r.value);
  for (const r of db.all(`SELECT key, value FROM kv WHERE scope = 'customModels'`)) out.customModels.push(parseJson(r.value));
  for (const r of db.all(`SELECT key, value FROM kv WHERE scope = 'mitmAlias'`)) out.mitmAlias[r.key] = parseJson(r.value);
  for (const r of db.all(`SELECT key, value FROM kv WHERE scope = 'pricing'`)) out.pricing[r.key] = parseJson(r.value);

  return out;
}

// 优化器备份允许恢复的列名固定在代码中，避免把备份对象的键直接拼进 SQL。
const OPTIMIZER_IMPORT_COLUMNS = {
  optimizerRuns: ["id", "type", "status", "startedAt", "finishedAt", "summary", "stats", "suggestions", "cleanup", "degradation", "error", "createdAt"],
  optimizerActions: ["id", "runId", "idempotencyKey", "type", "scope", "comboId", "comboName", "model", "reason", "evidence", "beforeSnapshot", "afterSnapshot", "status", "startsAt", "expiresAt", "undoneAt", "undoResult", "createdAt", "updatedAt", "matchType", "ruleKey", "provider", "category", "action", "weight", "signature", "matchJson", "compiledJson", "extractJson", "decayJson", "evidenceJson", "ttlMs", "maxTtlMs", "activatedAt", "hitCount", "lastHitAt", "falsePositiveCount", "source", "namespace", "confidence", "archivedAt", "archiveReason", "cooldownUntil", "version", "currentStep", "lastDecayAt"],
  optimizerAssessments: ["id", "runId", "model", "capability", "status", "evidenceSource", "score", "latencyMs", "errorCategory", "evidence", "assessedAt", "createdAt"],
  optimizerCooldownConfig: ["provider", "category", "baseSeconds", "retryAfterMaxSeconds", "maxSeconds", "backoffMultiplier", "updatedAt", "source"],
  optimizerUnknownSignatures: ["signature", "provider", "statusCode", "count", "firstSeen", "lastSeen", "sampleLinesJson", "windowCountJson", "queueStatus", "aiAttemptCount", "lastAiAttemptAt", "resolvedRuleId", "createdAt", "updatedAt"],
  optimizerErrorEvents: ["eventId", "traceId", "requestId", "provider", "model", "statusCode", "rawLine", "signature", "matchedRuleId", "category", "confidence", "extractedJson", "decisionJson", "createdAt"],
  optimizerRuleEvents: ["id", "ruleId", "eventType", "payloadJson", "createdAt"],
  optimizerAnalysisJobs: ["jobId", "paramsJson", "status", "statsJson", "startedAt", "finishedAt", "createdBy"],
  optimizerRuleCandidates: ["candidateId", "jobId", "provider", "category", "action", "matchJson", "extractJson", "source", "confidence", "replayJson", "status", "createdAt"],
  optimizerAnalysisRecords: ["id", "source", "jobId", "traceId", "requestId", "entryId", "entryFingerprint", "provider", "model", "statusCode", "signature", "rawLine", "stage", "result", "reason", "ruleId", "category", "action", "aiModel", "promptTokens", "completionTokens", "durationMs", "createdAt"],
};

// 恢复一张优化器备份表，JSON 列在写入前重新序列化。
function restoreOptimizerBackupRows(db, table, rows, jsonColumns) {
  // 旧备份没有优化记录时直接跳过。
  if (!Array.isArray(rows)) return;
  // 读取该表固定的可导入列。
  const columns = OPTIMIZER_IMPORT_COLUMNS[table];
  // 构造固定字段的 INSERT 语句。
  const sql = `INSERT OR REPLACE INTO ${table}(${columns.join(", ")}) VALUES(${columns.map(() => "?").join(", ")})`;
  // 逐行恢复，避免动态列名进入 SQL。
  for (const row of rows) {
    // 按固定列顺序生成参数。
    const values = columns.map((column) => {
      // 对象和数组列需要序列化。
      if (jsonColumns.has(column) && row[column] != null) return stringifyJson(row[column]);
      // 其余标量直接写入。
      return row[column] ?? null;
    });
    // 执行参数化插入。
    db.run(sql, values);
  }
}

export async function importDb(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("Invalid database payload");
  }
  const db = await getAdapter();

  db.transaction(() => {
    // Wipe all tables (keep _meta)
    db.run(`DELETE FROM settings`);
    db.run(`DELETE FROM providerConnections`);
    db.run(`DELETE FROM providerNodes`);
    db.run(`DELETE FROM proxyPools`);
    db.run(`DELETE FROM apiKeys`);
    db.run(`DELETE FROM combos`);
    // Not part of a portable backup (see BACKUP_EXCLUDE_TABLES), but a restore
    // still has to clear it: leftover continuations would resolve against the
    // conversation the backup did not carry.
    db.run(`DELETE FROM responsesStore`);
    // 旧版备份不含优化器表时保留现有审计；新版备份在下方按表整体替换。
    db.run(`DELETE FROM kv WHERE scope IN ('modelAliases', 'customModels', 'mitmAlias', 'pricing')`);

    // Settings
    if (payload.settings) {
      db.run(`INSERT INTO settings(id, data) VALUES(1, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data`, [stringifyJson(payload.settings)]);
    }

    for (const c of payload.providerConnections || []) {
      const { id, provider, authType, name, email, priority, isActive, createdAt, updatedAt, ...rest } = c;
      db.run(
        `INSERT OR REPLACE INTO providerConnections(id, provider, authType, name, email, priority, isActive, data, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, provider, authType || "oauth", name || null, email || null, priority || null, isActive === false ? 0 : 1, stringifyJson(encryptConnectionData(rest)), createdAt || new Date().toISOString(), updatedAt || new Date().toISOString()]
      );
    }
    for (const n of payload.providerNodes || []) {
      const { id, type, name, createdAt, updatedAt, ...rest } = n;
      db.run(
        `INSERT OR REPLACE INTO providerNodes(id, type, name, data, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?)`,
        [id, type || null, name || null, stringifyJson(rest), createdAt || new Date().toISOString(), updatedAt || new Date().toISOString()]
      );
    }
    for (const p of payload.proxyPools || []) {
      const { id, isActive, testStatus, createdAt, updatedAt, ...rest } = p;
      db.run(
        `INSERT OR REPLACE INTO proxyPools(id, isActive, testStatus, data, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?)`,
        [id, isActive === false ? 0 : 1, testStatus || "unknown", stringifyJson(rest), createdAt || new Date().toISOString(), updatedAt || new Date().toISOString()]
      );
    }
    for (const k of payload.apiKeys || []) {
      db.run(
        `INSERT OR REPLACE INTO apiKeys(id, key, name, machineId, isActive, dailyTokenLimit, allowedModels, allowedCombos, createdAt) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [k.id, k.key, k.name || null, k.machineId || null, k.isActive === false ? 0 : 1, k.dailyTokenLimit || null, stringifyJson(k.allowedModels ?? null), stringifyJson(k.allowedCombos ?? null), k.createdAt || new Date().toISOString()]
      );
    }
    for (const c of payload.combos || []) {
      db.run(
        `INSERT OR REPLACE INTO combos(id, name, kind, models, disabledModels, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?, ?)`,
        // 旧备份没有 disabledModels 字段：持久化为空数组，而不是丢失禁用状态
        [c.id, c.name, c.kind || null, stringifyJson(c.models || []), stringifyJson(Array.isArray(c.disabledModels) ? c.disabledModels : []), c.createdAt || new Date().toISOString(), c.updatedAt || new Date().toISOString()]
      );
    }
    for (const [a, m] of Object.entries(payload.modelAliases || {})) {
      db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('modelAliases', ?, ?)`, [a, stringifyJson(m)]);
    }
    for (const m of payload.customModels || []) {
      const k = `${m.providerAlias}|${m.id}|${m.type || "llm"}`;
      db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('customModels', ?, ?)`, [k, stringifyJson(m)]);
    }
    for (const [tool, mappings] of Object.entries(payload.mitmAlias || {})) {
      db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('mitmAlias', ?, ?)`, [tool, stringifyJson(mappings || {})]);
    }
    for (const [provider, models] of Object.entries(payload.pricing || {})) {
      db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('pricing', ?, ?)`, [provider, stringifyJson(models || {})]);
    }
    // 只有显式携带数组的新版备份才清空并替换对应优化器表。
    if (Array.isArray(payload.optimizerRuns)) {
      db.run(`DELETE FROM optimizerRuns`);
      restoreOptimizerBackupRows(db, "optimizerRuns", payload.optimizerRuns, new Set(["stats", "suggestions", "cleanup", "degradation"]));
    }
    // 恢复动作快照和撤销状态；旧备份没有动作时归档现有活动动作，避免作用于新组合。
    if (Array.isArray(payload.optimizerActions)) {
      db.run(`DELETE FROM optimizerActions`);
      restoreOptimizerBackupRows(db, "optimizerActions", payload.optimizerActions, new Set(["evidence", "beforeSnapshot", "afterSnapshot", "undoResult", "matchJson", "compiledJson", "extractJson", "decayJson", "evidenceJson"]));
    } else {
      db.run(`UPDATE optimizerActions SET status = 'archived', archiveReason = 'restored', archivedAt = ?, updatedAt = ? WHERE status = 'active'`, [new Date().toISOString(), new Date().toISOString()]);
    }
    // 恢复模型能力评估证据。
    if (Array.isArray(payload.optimizerAssessments)) {
      db.run(`DELETE FROM optimizerAssessments`);
      restoreOptimizerBackupRows(db, "optimizerAssessments", payload.optimizerAssessments, new Set(["evidence"]));
    }
    // 恢复规则引擎六张新表；旧备份不含这些数组时保留现有数据不动。
    if (Array.isArray(payload.optimizerCooldownConfig)) {
      db.run(`DELETE FROM optimizerCooldownConfig`);
      restoreOptimizerBackupRows(db, "optimizerCooldownConfig", payload.optimizerCooldownConfig, new Set());
    }
    if (Array.isArray(payload.optimizerUnknownSignatures)) {
      db.run(`DELETE FROM optimizerUnknownSignatures`);
      restoreOptimizerBackupRows(db, "optimizerUnknownSignatures", payload.optimizerUnknownSignatures, new Set(["sampleLinesJson", "windowCountJson"]));
    }
    if (Array.isArray(payload.optimizerErrorEvents)) {
      db.run(`DELETE FROM optimizerErrorEvents`);
      restoreOptimizerBackupRows(db, "optimizerErrorEvents", payload.optimizerErrorEvents, new Set(["extractedJson", "decisionJson"]));
    }
    if (Array.isArray(payload.optimizerRuleEvents)) {
      db.run(`DELETE FROM optimizerRuleEvents`);
      restoreOptimizerBackupRows(db, "optimizerRuleEvents", payload.optimizerRuleEvents, new Set(["payloadJson"]));
    }
    if (Array.isArray(payload.optimizerAnalysisJobs)) {
      db.run(`DELETE FROM optimizerAnalysisJobs`);
      restoreOptimizerBackupRows(db, "optimizerAnalysisJobs", payload.optimizerAnalysisJobs, new Set(["paramsJson", "statsJson"]));
    }
    if (Array.isArray(payload.optimizerRuleCandidates)) {
      db.run(`DELETE FROM optimizerRuleCandidates`);
      restoreOptimizerBackupRows(db, "optimizerRuleCandidates", payload.optimizerRuleCandidates, new Set(["matchJson", "extractJson", "replayJson"]));
    }
    // 分析记录：旧备份不含该数组时保留现有记录不动。
    if (Array.isArray(payload.optimizerAnalysisRecords)) {
      db.run(`DELETE FROM optimizerAnalysisRecords`);
      restoreOptimizerBackupRows(db, "optimizerAnalysisRecords", payload.optimizerAnalysisRecords, new Set());
    }
  });

  return await exportDb();
}

// Eager init helper (optional)
export async function initDb() {
  await getAdapter();
}
