// 未知签名审计仓储：只记录去重计数、样本与查询，不再承担出队/轮询语义。
import { getAdapter } from "../driver.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";

// 单样本最多保留的原始行数量。
export const UNKNOWN_SAMPLE_MAX_LINES = 5;

// 当前时间 ISO 字符串，允许调用方注入。
function nowIso(value) {
  // 显式时间优先，否则使用当前时间。
  return value || new Date().toISOString();
}

// 将数据库行转换为审计对象。
function mapRow(row) {
  // 空行返回 null。
  if (!row) return null;
  // 复制基础字段并还原样本行数组。
  return { ...row, sampleLines: parseJson(row.sampleLinesJson, []) || [] };
}

// 裁剪样本列表，最多保留最近 N 条且去重。
function appendSample(existing, line, maxLines = UNKNOWN_SAMPLE_MAX_LINES) {
  // 非字符串或空行不记录。
  if (typeof line !== "string" || !line.trim()) return existing;
  // 追加新样本并去掉重复行。
  const next = [...existing, line].filter((value, index, list) => list.indexOf(value) === index);
  // 只保留最近 N 条。
  return next.slice(-maxLines);
}

// 上滑一条未知签名：存在则计数加一，不存在则新建。
export async function upsertUnknownSignature(entry = {}) {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 签名为空无法记录。
  if (!entry.signature) throw new Error("unknown signature requires signature");
  // 当前时间用于首次/最后出现与更新时间。
  const now = nowIso(entry.now);
  // 查询是否已存在同签名记录。
  const existing = db.get(`SELECT * FROM optimizerUnknownSignatures WHERE signature = ?`, [entry.signature]);
  // 已存在：更新计数、最后出现时间与样本。
  if (existing) {
    // 合并样本行。
    const sampleLines = appendSample(parseJson(existing.sampleLinesJson, []) || [], entry.rawLine);
    // 写回更新。
    db.run(
      `UPDATE optimizerUnknownSignatures SET count = count + 1, lastSeen = ?, sampleLinesJson = ?, updatedAt = ? WHERE signature = ?`,
      [now, stringifyJson(sampleLines), now, entry.signature],
    );
    // 返回更新后的记录。
    return getUnknownSignature(entry.signature);
  }
  // 不存在：创建新记录。
  const sampleLines = appendSample([], entry.rawLine);
  db.run(
    `INSERT INTO optimizerUnknownSignatures(signature, provider, statusCode, count, firstSeen, lastSeen, sampleLinesJson, windowCountJson, queueStatus, aiAttemptCount, createdAt, updatedAt)
     VALUES(?, ?, ?, 1, ?, ?, ?, '{}', 'collecting', 0, ?, ?)`,
    [entry.signature, entry.provider || "unknown", Number(entry.statusCode) || 0, now, now, stringifyJson(sampleLines), now, now],
  );
  // 返回新记录。
  return getUnknownSignature(entry.signature);
}

// 按签名读取审计记录。
export async function getUnknownSignature(signature) {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 查询单行。
  const row = db.get(`SELECT * FROM optimizerUnknownSignatures WHERE signature = ?`, [signature]);
  // 转换并返回。
  return mapRow(row);
}

// 记录一次 AI 归纳尝试：持久化尝试次数与最后尝试时间，达到上限时把队列状态标记为 exhausted。
export async function bumpUnknownSignatureAttempt(signature, details = {}) {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 签名为空无法更新。
  if (!signature) throw new Error("unknown signature requires signature");
  // 当前时间用作更新时间。
  const now = nowIso(details.now);
  // 尝试次数与最后尝试时间由调用方给出。
  const count = Number(details.aiAttemptCount) || 0;
  const lastAttemptAt = details.lastAiAttemptAt || now;
  // 达到上限时标记 exhausted，之后不再自动识别。
  const queueStatus = details.queueStatus || "collecting";
  // 写回尝试记录。
  db.run(
    `UPDATE optimizerUnknownSignatures SET aiAttemptCount = ?, lastAiAttemptAt = ?, queueStatus = ?, updatedAt = ? WHERE signature = ?`,
    [count, lastAttemptAt, queueStatus, now, signature],
  );
  // 返回更新后的记录。
  return getUnknownSignature(signature);
}

// 查询审计列表。
export async function listUnknownSignatures(options = {}) {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 限制返回数量。
  const limit = Math.min(500, Math.max(1, Number(options.limit) || 100));
  // 按最后出现时间倒序返回。
  const rows = db.all(`SELECT * FROM optimizerUnknownSignatures ORDER BY lastSeen DESC LIMIT ?`, [limit]);
  // 转换所有行。
  return rows.map(mapRow);
}
