// 自动优化器持久化仓库：运行摘要、可撤销动作和能力评估。
import { v4 as uuidv4 } from "uuid";
import { getAdapter } from "../driver.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";

// 运行记录中需要 JSON 序列化的字段。
const RUN_JSON_FIELDS = new Set(["stats", "suggestions", "cleanup", "degradation"]);
// 动作记录中需要 JSON 序列化的字段（含规则引擎新增 JSON 列）。
const ACTION_JSON_FIELDS = new Set(["evidence", "beforeSnapshot", "afterSnapshot", "undoResult", "matchJson", "compiledJson", "extractJson", "decayJson", "evidenceJson"]);
// 评估记录中需要 JSON 序列化的字段。
const ASSESSMENT_JSON_FIELDS = new Set(["evidence"]);

// 将数据库行转换为运行对象。
function mapRun(row) {
  // 空行直接返回 null。
  if (!row) return null;
  // 复制基础字段并还原 JSON 列。
  const result = { ...row };
  // 逐个解析 JSON 字段，异常时由 parseJson 回退为 null。
  for (const key of RUN_JSON_FIELDS) result[key] = parseJson(row[key], null);
  // 返回面板可直接消费的对象。
  return result;
}

// 将数据库行转换为动作对象。
function mapAction(row) {
  // 空行直接返回 null。
  if (!row) return null;
  // 复制基础字段。
  const result = { ...row };
  // 还原证据和快照等 JSON 字段。
  for (const key of ACTION_JSON_FIELDS) result[key] = parseJson(row[key], null);
  // 返回动作对象。
  return result;
}

// 将数据库行转换为评估对象。
function mapAssessment(row) {
  // 空行直接返回 null。
  if (!row) return null;
  // 复制基础字段。
  const result = { ...row };
  // 还原结构化证据字段。
  result.evidence = parseJson(row.evidence, null);
  // 返回评估对象。
  return result;
}

// 生成当前 ISO 时间，允许调用方显式传入时间。
function nowIso(value) {
  // 有显式时间时优先使用。
  return value || new Date().toISOString();
}

// 创建一次分析、评估或生成运行。
export async function createOptimizerRun(data = {}) {
  // 获取已初始化的数据库适配器。
  const db = await getAdapter();
  // 生成稳定的运行 ID。
  const id = data.id || uuidv4();
  // 记录创建和开始时间。
  const startedAt = nowIso(data.startedAt);
  // 创建时间默认与开始时间一致。
  const createdAt = nowIso(data.createdAt || startedAt);
  // 插入运行基础数据。
  db.run(
    `INSERT INTO optimizerRuns(id, type, status, startedAt, finishedAt, summary, stats, suggestions, cleanup, degradation, error, createdAt)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      data.type || "analysis",
      data.status || "running",
      startedAt,
      data.finishedAt || null,
      data.summary || null,
      data.stats == null ? null : stringifyJson(data.stats),
      data.suggestions == null ? null : stringifyJson(data.suggestions),
      data.cleanup == null ? null : stringifyJson(data.cleanup),
      data.degradation == null ? null : stringifyJson(data.degradation),
      data.error || null,
      createdAt,
    ],
  );
  // 返回完整运行记录。
  return getOptimizerRunById(id);
}

// 更新运行记录中的白名单字段。
export async function updateOptimizerRun(id, patch = {}) {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 允许更新的列，防止调用方拼接任意 SQL 字段。
  const allowed = new Set(["status", "finishedAt", "summary", "stats", "suggestions", "cleanup", "degradation", "error"]);
  // 收集参数化 SET 片段。
  const assignments = [];
  // 收集与片段对应的参数。
  const values = [];
  // 遍历补丁字段。
  for (const [key, value] of Object.entries(patch)) {
    // 忽略不在白名单中的字段。
    if (!allowed.has(key)) continue;
    // 字段名来自固定白名单，可以安全进入 SQL。
    assignments.push(`${key} = ?`);
    // JSON 字段先序列化，其余字段原样保存。
    values.push(RUN_JSON_FIELDS.has(key) && value != null ? stringifyJson(value) : value ?? null);
  }
  // 没有有效字段时直接返回原记录。
  if (!assignments.length) return getOptimizerRunById(id);
  // 追加运行 ID 条件参数。
  values.push(id);
  // 执行参数化更新。
  db.run(`UPDATE optimizerRuns SET ${assignments.join(", ")} WHERE id = ?`, values);
  // 返回更新后的记录。
  return getOptimizerRunById(id);
}

// 按 ID 获取运行。
export async function getOptimizerRunById(id) {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 查询单行。
  const row = db.get(`SELECT * FROM optimizerRuns WHERE id = ?`, [id]);
  // 转换并返回。
  return mapRun(row);
}

// 查询运行列表，默认最新在前。
export async function listOptimizerRuns(options = {}) {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 限制分页大小，避免一次读取过多摘要。
  const limit = Math.min(200, Math.max(1, Number(options.limit) || 50));
  // 计算偏移量。
  const offset = Math.max(0, Number(options.offset) || 0);
  // 可选运行类型条件。
  const where = options.type ? `WHERE type = ?` : ``;
  // 条件参数只在指定类型时加入。
  const params = options.type ? [options.type, limit, offset] : [limit, offset];
  // 查询当前页。
  const rows = db.all(`SELECT * FROM optimizerRuns ${where} ORDER BY startedAt DESC LIMIT ? OFFSET ?`, params);
  // 转换所有行。
  return rows.map(mapRun);
}

// 删除一条运行摘要。
export async function deleteOptimizerRun(id) {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 只删除运行，不级联删除动作。
  db.run(`DELETE FROM optimizerRuns WHERE id = ?`, [id]);
  // 返回删除请求的 ID。
  return { id, deleted: true };
}

// 清空运行摘要，可按类型限定。
export async function clearOptimizerRuns(type = null) {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 按类型删除或删除全部。
  const result = type ? db.run(`DELETE FROM optimizerRuns WHERE type = ?`, [type]) : db.run(`DELETE FROM optimizerRuns`);
  // 返回清理范围。
  return { deleted: result?.changes ?? null, type };
}

// 仅保留最近 N 条运行摘要。
export async function pruneOptimizerRuns(retention, type = "analysis") {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 规范化保留数量。
  const keep = Math.max(1, Number(retention) || 50);
  // 查询需要删除的旧运行 ID。
  const stale = db.all(
    `SELECT id FROM optimizerRuns WHERE type = ? ORDER BY startedAt DESC LIMIT -1 OFFSET ?`,
    [type, keep],
  );
  // 没有旧记录时无需写入。
  if (!stale.length) return { deleted: 0 };
  // 在事务中逐条删除，避免构造动态 IN 参数。
  db.transaction(() => {
    // 逐个删除超出保留范围的摘要。
    for (const row of stale) db.run(`DELETE FROM optimizerRuns WHERE id = ?`, [row.id]);
  });
  // 返回实际尝试删除的数量。
  return { deleted: stale.length };
}

// 创建动作；相同幂等键返回既有记录而不是重复写入。
export async function createOptimizerAction(data = {}) {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 幂等键是防止重复停用和重复组合写入的必要条件。
  if (!data.idempotencyKey) throw new Error("optimizer action requires idempotencyKey");
  // 先查询既有动作。
  const existing = await getOptimizerActionByIdempotencyKey(data.idempotencyKey);
  // 已存在时直接返回，保证调用方幂等。
  if (existing) return existing;
  // 生成动作 ID。
  const id = data.id || uuidv4();
  // 记录开始时间。
  const startsAt = nowIso(data.startsAt);
  // 记录更新时间。
  const updatedAt = nowIso(data.updatedAt || startsAt);
  // 插入动作及快照。
  db.run(
    `INSERT INTO optimizerActions(id, runId, idempotencyKey, type, scope, comboId, comboName, model, reason, evidence, beforeSnapshot, afterSnapshot, status, startsAt, expiresAt, undoneAt, undoResult, createdAt, updatedAt)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      data.runId || null,
      data.idempotencyKey,
      data.type || "pause_model",
      data.scope || "optimizer",
      data.comboId || null,
      data.comboName || null,
      data.model || null,
      data.reason || null,
      data.evidence == null ? null : stringifyJson(data.evidence),
      data.beforeSnapshot == null ? null : stringifyJson(data.beforeSnapshot),
      data.afterSnapshot == null ? null : stringifyJson(data.afterSnapshot),
      data.status || "active",
      startsAt,
      data.expiresAt || null,
      data.undoneAt || null,
      data.undoResult == null ? null : stringifyJson(data.undoResult),
      data.createdAt || updatedAt,
      updatedAt,
    ],
  );
  // 返回完整动作。
  return getOptimizerActionById(id);
}

// 按 ID 查询动作。
export async function getOptimizerActionById(id) {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 查询动作行。
  const row = db.get(`SELECT * FROM optimizerActions WHERE id = ?`, [id]);
  // 返回还原后的对象。
  return mapAction(row);
}

// 按幂等键查询动作。
export async function getOptimizerActionByIdempotencyKey(key) {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 查询唯一索引字段。
  const row = db.get(`SELECT * FROM optimizerActions WHERE idempotencyKey = ?`, [key]);
  // 返回动作或 null。
  return mapAction(row);
}

// 更新动作状态、到期时间或撤销结果。
export async function updateOptimizerAction(id, patch = {}) {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 限定可更新字段，包含规则生命周期相关字段。
  const allowed = new Set(["status", "expiresAt", "undoneAt", "undoResult", "afterSnapshot", "updatedAt", "archivedAt", "archiveReason", "cooldownUntil", "activatedAt", "ttlMs", "maxTtlMs", "weight", "hitCount", "lastHitAt", "falsePositiveCount", "currentStep", "lastDecayAt", "version"]);
  // 收集 SET 片段。
  const assignments = [];
  // 收集参数。
  const values = [];
  // 遍历补丁。
  for (const [key, value] of Object.entries(patch)) {
    // 忽略非法字段。
    if (!allowed.has(key)) continue;
    // 添加固定字段片段。
    assignments.push(`${key} = ?`);
    // JSON 字段先序列化。
    values.push(ACTION_JSON_FIELDS.has(key) && value != null ? stringifyJson(value) : value ?? null);
  }
  // 没有有效更新时直接返回。
  if (!assignments.length) return getOptimizerActionById(id);
  // 自动刷新更新时间。
  assignments.push(`updatedAt = ?`);
  // 加入当前更新时间。
  values.push(nowIso());
  // 加入动作 ID。
  values.push(id);
  // 执行更新。
  db.run(`UPDATE optimizerActions SET ${assignments.join(", ")} WHERE id = ?`, values);
  // 返回最新动作。
  return getOptimizerActionById(id);
}

// 查询动作列表，可按状态、运行或组合过滤。
export async function listOptimizerActions(options = {}) {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 收集条件和参数。
  const clauses = [];
  // 收集查询参数。
  const params = [];
  // 状态过滤。
  if (options.status) {
    clauses.push(`status = ?`);
    params.push(options.status);
  }
  // 运行过滤。
  if (options.runId) {
    clauses.push(`runId = ?`);
    params.push(options.runId);
  }
  // 组合过滤。
  if (options.comboId) {
    clauses.push(`comboId = ?`);
    params.push(options.comboId);
  }
  // 模型过滤。
  if (options.model) {
    clauses.push(`model = ?`);
    params.push(options.model);
  }
  // 规则语义过滤：candidate 旧动作 / error_signature 错误规则。
  if (options.matchType) {
    clauses.push(`matchType = ?`);
    params.push(options.matchType);
  }
  // 拼接可选 WHERE。
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : ``;
  // 限制返回数量，单页最多 500；批量撤销通过 offset 遍历所有页。
  const limit = Math.min(500, Math.max(1, Number(options.limit) || 100));
  // 偏移量必须是非负整数，防止非法分页参数进入 SQL。
  const offset = Math.max(0, Math.floor(Number(options.offset) || 0));
  // 追加 LIMIT/OFFSET 参数；id 作为同毫秒创建时间的稳定次序。
  params.push(limit, offset);
  // 执行查询。
  const rows = db.all(`SELECT * FROM optimizerActions ${where} ORDER BY createdAt DESC, id DESC LIMIT ? OFFSET ?`, params);
  // 转换动作行。
  return rows.map(mapAction);
}

// 查询当前可能生效的动作；是否到期由策略层按当前时间判断。
export async function listActiveOptimizerActions() {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 只取活动状态且限定 candidate 语义，避免错误规则与用户覆盖进入候选排序热路径。
  const rows = db.all(`SELECT * FROM optimizerActions WHERE status = 'active' AND matchType = 'candidate' AND type != 'user_override' ORDER BY startsAt DESC`);
  // 返回动作对象。
  return rows.map(mapAction);
}

// 查询用户覆盖记录，供下一轮分析跳过同一事件。
export async function listOptimizerUserOverrides() {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 只读取覆盖类型，迁移后 override 已映射为 active + user 命名空间。
  const rows = db.all(`SELECT * FROM optimizerActions WHERE type = 'user_override' AND namespace = 'user' AND status = 'active' ORDER BY createdAt DESC LIMIT 1000`);
  // 还原证据 JSON。
  return rows.map(mapAction);
}

// 将已经到期的 candidate 活动动作归档（archiveReason=expired）。
export async function expireOptimizerActions(now = nowIso()) {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 批量归档到期记录，保留审计内容。
  const result = db.run(
    `UPDATE optimizerActions SET status = 'archived', archiveReason = 'expired', archivedAt = ?, updatedAt = ? WHERE status = 'active' AND matchType = 'candidate' AND type != 'user_override' AND expiresAt IS NOT NULL AND expiresAt <= ?`,
    [now, now, now],
  );
  // 返回影响行数。
  return { expired: result?.changes ?? null };
}

// 创建一条模型能力评估。
export async function createOptimizerAssessment(data = {}) {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 生成评估 ID。
  const id = data.id || uuidv4();
  // 记录评估时间。
  const assessedAt = nowIso(data.assessedAt);
  // 插入结构化评估结果。
  db.run(
    `INSERT INTO optimizerAssessments(id, runId, model, capability, status, evidenceSource, score, latencyMs, errorCategory, evidence, assessedAt, createdAt)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      data.runId || null,
      data.model,
      data.capability,
      data.status || "unknown",
      data.evidenceSource || "probe",
      data.score == null ? null : Number(data.score),
      data.latencyMs == null ? null : Math.max(0, Math.round(Number(data.latencyMs) || 0)),
      data.errorCategory || null,
      data.evidence == null ? null : stringifyJson(data.evidence),
      assessedAt,
      nowIso(data.createdAt || assessedAt),
    ],
  );
  // 返回完整评估。
  return getOptimizerAssessmentById(id);
}

// 按 ID 获取评估。
export async function getOptimizerAssessmentById(id) {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 查询单行。
  const row = db.get(`SELECT * FROM optimizerAssessments WHERE id = ?`, [id]);
  // 返回转换结果。
  return mapAssessment(row);
}

// 查询评估历史，可按模型或运行过滤。
export async function listOptimizerAssessments(options = {}) {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 收集过滤条件。
  const clauses = [];
  // 收集参数。
  const params = [];
  // 模型过滤。
  if (options.model) {
    clauses.push(`model = ?`);
    params.push(options.model);
  }
  // 运行过滤。
  if (options.runId) {
    clauses.push(`runId = ?`);
    params.push(options.runId);
  }
  // 能力过滤。
  if (options.capability) {
    clauses.push(`capability = ?`);
    params.push(options.capability);
  }
  // 拼接 WHERE。
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : ``;
  // 限制条数。
  const limit = Math.min(1000, Math.max(1, Number(options.limit) || 200));
  // 追加限制参数。
  params.push(limit);
  // 执行查询。
  const rows = db.all(`SELECT * FROM optimizerAssessments ${where} ORDER BY assessedAt DESC LIMIT ?`, params);
  // 转换结果。
  return rows.map(mapAssessment);
}

// 获取每个模型、每种能力最近一次评估。
export async function getLatestOptimizerAssessments() {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 使用 NOT EXISTS 选择同模型同能力中没有更新记录的行。
  const rows = db.all(`
    SELECT a.* FROM optimizerAssessments a
    WHERE NOT EXISTS (
      SELECT 1 FROM optimizerAssessments b
      WHERE b.model = a.model AND b.capability = a.capability AND b.assessedAt > a.assessedAt
    )
    ORDER BY a.model, a.capability
  `);
  // 返回最新评估列表。
  return rows.map(mapAssessment);
}

// 读取优化分析所需的用量元数据，刻意不读取连接 ID、API Key 和请求正文。
export async function getOptimizerUsageMetadata(limit = 2000) {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 限制读取条数。
  const safeLimit = Math.min(10000, Math.max(100, Number(limit) || 2000));
  // 只查询聚合分析需要的非身份字段。
  return db.all(
    `SELECT timestamp, provider, model, status, promptTokens, completionTokens
     FROM usageHistory ORDER BY id DESC LIMIT ?`,
    [safeLimit],
  );
}

// 清空评估历史，可选按模型清理。
export async function clearOptimizerAssessments(model = null) {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 按模型删除或全部删除。
  const result = model ? db.run(`DELETE FROM optimizerAssessments WHERE model = ?`, [model]) : db.run(`DELETE FROM optimizerAssessments`);
  // 返回删除范围。
  return { deleted: result?.changes ?? null, model };
}

// 清空动作表。
export async function clearOptimizerActions() {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 删除全部。
  const result = db.run(`DELETE FROM optimizerActions`);
  // 返回删除范围。
  return { deleted: result?.changes ?? null };
}

// 一次性清空三张优化器表，开发期间快速回退旧数据。
export async function deleteAllOptimizerData() {
  // 并行清空运行、动作和评估表。
  const [runs, actions, assessments] = await Promise.all([
    clearOptimizerRuns(),
    clearOptimizerActions(),
    clearOptimizerAssessments(),
  ]);
  // 返回清理统计。
  return { runs, actions, assessments };
}
