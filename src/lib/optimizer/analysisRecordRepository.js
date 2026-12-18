// 分析记录仓储：逐条日志/签名的分析结果、未分析原因与 AI 用量，支持按来源/job/trace/签名查询。
import { randomUUID } from "node:crypto";
import { getAdapter } from "@/lib/db/driver.js";

// 固定列顺序，避免动态列名进入 SQL。
const RECORD_COLUMNS = [
  "id", "source", "jobId", "traceId", "requestId", "entryId", "entryFingerprint",
  "provider", "model", "statusCode", "signature", "rawLine", "stage", "result", "reason",
  "ruleId", "category", "action", "aiModel", "aiTarget", "attemptsJson", "promptTokens", "completionTokens", "durationMs", "createdAt",
];

// 插入语句在模块加载时固定下来。
const INSERT_SQL = `INSERT INTO optimizerAnalysisRecords(${RECORD_COLUMNS.join(", ")}) VALUES(${RECORD_COLUMNS.map(() => "?").join(", ")})`;

// 数字字段统一转 Number/null，避免 SQLite 存字符串。
function numberOrNull(value) {
  return Number.isFinite(Number(value)) ? Number(value) : null;
}

// 把尝试明细序列化为 JSON 字符串；数组直接序列化，字符串原样保留。
function attemptsToJson(value) {
  if (Array.isArray(value)) return value.length ? JSON.stringify(value).slice(0, 8000) : null;
  if (typeof value === "string" && value.trim()) return value.slice(0, 8000);
  return null;
}

// 把记录对象转成固定列参数。
function toParams(record = {}, fallbackId) {
  // 原始日志最多保留 1000 字符。
  const rawLine = typeof record.rawLine === "string" ? record.rawLine.slice(0, 1000) : null;
  // 原因最多保留 500 字符。
  const reason = typeof record.reason === "string" ? record.reason.slice(0, 500) : null;
  // 按固定列顺序生成参数。
  return [
    record.id || fallbackId,
    String(record.source || "unknown"),
    record.jobId || null,
    record.traceId || null,
    record.requestId || null,
    record.entryId || null,
    record.entryFingerprint || null,
    record.provider || null,
    record.model || null,
    numberOrNull(record.statusCode ?? record.status),
    record.signature || null,
    rawLine,
    String(record.stage || "unknown"),
    String(record.result || "unknown"),
    reason,
    record.ruleId || null,
    record.category || null,
    record.action || null,
    record.aiModel || null,
    record.aiTarget || null,
    attemptsToJson(record.attempts ?? record.attemptsJson),
    numberOrNull(record.promptTokens),
    numberOrNull(record.completionTokens),
    numberOrNull(record.durationMs),
    record.createdAt || new Date().toISOString(),
  ];
}

// 批量写入分析记录（单事务，历史任务一次落多条）。
export async function insertAnalysisRecords(records = []) {
  // 空数组直接返回。
  if (!Array.isArray(records) || records.length === 0) return 0;
  // 获取数据库适配器。
  const db = await getAdapter();
  // 预生成 id，保证参数与列一一对应。
  const rows = records.map((record) => toParams(record, randomUUID()));
  // 单事务写入，避免逐条提交放大 SQLite 锁。
  db.transaction(() => {
    for (const params of rows) db.run(INSERT_SQL, params);
  });
  // 返回写入条数。
  return rows.length;
}

// 写入单条分析记录。
export async function insertAnalysisRecord(record = {}) {
  // 先补齐 id，保证调用方能拿到主键。
  const withId = { ...record, id: record.id || randomUUID() };
  // 复用批量写入。
  await insertAnalysisRecords([withId]);
  // 返回补齐 id 后的记录。
  return withId;
}

// 反序列化尝试明细；损坏的 JSON 不影响记录列表。
function parseAttemptsJson(value) {
  if (typeof value !== "string" || !value.trim()) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

// 构造查询条件，所有值走参数绑定。
function buildWhere(filters = {}) {
  // 条件片段与参数。
  const where = [];
  const params = [];
  // 逐项追加过滤条件。
  for (const key of ["source", "jobId", "traceId", "signature", "result", "entryFingerprint"]) {
    if (filters[key]) {
      where.push(`${key} = ?`);
      params.push(String(filters[key]));
    }
  }
  // 多值结果过滤：页面的汇总 chip 一次可能对应多个 result。
  const results = Array.isArray(filters.results)
    ? filters.results.map((item) => String(item || "").trim()).filter(Boolean)
    : [];
  if (results.length) {
    where.push(`result IN (${results.map(() => "?").join(", ")})`);
    params.push(...results);
  }
  // 返回 WHERE 片段与参数。
  return { clause: where.length ? `WHERE ${where.join(" AND ")}` : "", params };
}

// 查询分析记录列表。
export async function listAnalysisRecords(filters = {}) {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 读取分页参数并夹取范围。
  const limit = Math.min(Math.max(Number(filters.limit) || 200, 1), 1000);
  const offset = Math.max(Number(filters.offset) || 0, 0);
  // 构造条件。
  const { clause, params } = buildWhere(filters);
  // 按时间倒序查询。
  const rows = db.all(
    `SELECT * FROM optimizerAnalysisRecords ${clause} ORDER BY createdAt DESC LIMIT ? OFFSET ?`,
    [...params, limit, offset],
  );
  // 数字字段恢复为 Number；尝试明细反序列化为数组，旧记录保持空数组。
  return rows.map((row) => ({
    ...row,
    statusCode: row.statusCode === null ? null : Number(row.statusCode),
    promptTokens: row.promptTokens === null ? null : Number(row.promptTokens),
    completionTokens: row.completionTokens === null ? null : Number(row.completionTokens),
    durationMs: row.durationMs === null ? null : Number(row.durationMs),
    attempts: parseAttemptsJson(row.attemptsJson),
  }));
}

// 统计符合条件的记录数。
export async function countAnalysisRecords(filters = {}) {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 构造条件。
  const { clause, params } = buildWhere(filters);
  // 执行 count。
  const row = db.get(`SELECT COUNT(*) AS total FROM optimizerAnalysisRecords ${clause}`, params);
  // 返回数字。
  return Number(row?.total) || 0;
}

// 按结果聚合，供 job 详情快速展示各阶段数量。
export async function summarizeAnalysisRecords(filters = {}) {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 构造条件。
  const { clause, params } = buildWhere(filters);
  // 按 result 分组统计。
  const rows = db.all(`SELECT result, COUNT(*) AS count FROM optimizerAnalysisRecords ${clause} GROUP BY result`, params);
  // 转成对象。
  return Object.fromEntries(rows.map((row) => [row.result, Number(row.count) || 0]));
}

// 清空分析记录：只删 optimizerAnalysisRecords，不触碰规则、事件、任务与设置。
export async function clearAnalysisRecords(filters = {}) {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 构造与列表一致的条件，支持“清空筛选结果”。
  const { clause, params } = buildWhere(filters);
  // 执行删除并返回受影响行数。
  const result = db.run(`DELETE FROM optimizerAnalysisRecords ${clause}`, params);
  return Number(result?.changes) || 0;
}
