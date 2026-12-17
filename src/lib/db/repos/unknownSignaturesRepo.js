// 未知签名队列仓储：去重计数、样本收集与三条出队路径。
import { getAdapter } from "../driver.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";

// 队列出队阈值与窗口配置，集中声明避免散落硬编码。
export const UNKNOWN_DEQUEUE_RULES = Object.freeze({
  // 单样本最多保留的原始行数量。
  sampleMaxLines: 5,
  // 10 分钟内同一签名出现 5 次即可出队。
  minWindowCount: 5,
  // 滑动窗口长度（毫秒）。
  windowMs: 10 * 60 * 1000,
  // 累计出现 10 次即可出队。
  minTotalCount: 10,
  // 慢性低频兜底：跨度超过 24 小时且累计 20 次。
  chronicMinSpanMs: 24 * 60 * 60 * 1000,
  // 慢性低频兜底所需累计次数。
  chronicMinCount: 20,
  // 超过 7 天未出现的记录不再出队。
  maxAgeMs: 7 * 24 * 60 * 60 * 1000,
});

// 当前时间 ISO 字符串，允许调用方注入。
function nowIso(value) {
  // 显式时间优先，否则使用当前时间。
  return value || new Date().toISOString();
}

// 将数据库行转换为队列对象。
function mapRow(row) {
  // 空行返回 null。
  if (!row) return null;
  // 复制基础字段。
  const result = { ...row };
  // 还原样本行数组。
  result.sampleLines = parseJson(row.sampleLinesJson, []) || [];
  // 还原分钟窗口计数对象。
  result.windowCount = parseJson(row.windowCountJson, {}) || {};
  // 返回队列对象。
  return result;
}

// 裁剪样本列表，最多保留最近 N 条且去重。
function appendSample(existing, line, maxLines = UNKNOWN_DEQUEUE_RULES.sampleMaxLines) {
  // 非字符串或空行不记录。
  if (typeof line !== "string" || !line.trim()) return existing;
  // 追加新样本并去掉重复行。
  const next = [...existing, line].filter((value, index, list) => list.indexOf(value) === index);
  // 只保留最近 N 条。
  return next.slice(-maxLines);
}

// 递增当前分钟桶的计数，用于滑动窗口判定。
function bumpWindow(windowCount, now) {
  // 当前时间的 ISO 字符串。
  const iso = nowIso(now);
  // 截取到分钟（YYYY-MM-DDTHH:mm）。
  const bucket = iso.slice(0, 16);
  // 复制原计数并递增当前桶。
  const next = { ...(windowCount || {}) };
  next[bucket] = (Number(next[bucket]) || 0) + 1;
  // 只保留窗口相关且最多 120 个桶，避免无限增长。
  const keys = Object.keys(next).sort().slice(-120);
  // 重新组装对象。
  return Object.fromEntries(keys.map((key) => [key, next[key]]));
}

// 上滑一条未知签名：存在则计数加一，不存在则新建。
export async function upsertUnknownSignature(entry = {}) {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 签名为空无法入队。
  if (!entry.signature) throw new Error("unknown signature requires signature");
  // 当前时间用于首次/最后出现与更新时间。
  const now = nowIso(entry.now);
  // 查询是否已存在同签名记录。
  const existing = db.get(`SELECT * FROM optimizerUnknownSignatures WHERE signature = ?`, [entry.signature]);
  // 已存在：更新计数、最后出现时间、样本与窗口。
  if (existing) {
    // 合并样本行。
    const sampleLines = appendSample(parseJson(existing.sampleLinesJson, []) || [], entry.rawLine);
    // 累加分钟窗口计数。
    const windowCount = bumpWindow(parseJson(existing.windowCountJson, {}) || {}, now);
    // 写回更新。
    db.run(
      `UPDATE optimizerUnknownSignatures SET count = count + 1, lastSeen = ?, sampleLinesJson = ?, windowCountJson = ?, updatedAt = ? WHERE signature = ?`,
      [now, stringifyJson(sampleLines), stringifyJson(windowCount), now, entry.signature],
    );
    // 返回更新后的记录。
    return getUnknownSignature(entry.signature);
  }
  // 不存在：创建新记录，初始状态 collecting。
  const sampleLines = appendSample([], entry.rawLine);
  const windowCount = bumpWindow({}, now);
  db.run(
    `INSERT INTO optimizerUnknownSignatures(signature, provider, statusCode, count, firstSeen, lastSeen, sampleLinesJson, windowCountJson, queueStatus, aiAttemptCount, createdAt, updatedAt)
     VALUES(?, ?, ?, 1, ?, ?, ?, ?, 'collecting', 0, ?, ?)`,
    [entry.signature, entry.provider || "unknown", Number(entry.statusCode) || 0, now, now, stringifyJson(sampleLines), stringifyJson(windowCount), now, now],
  );
  // 返回新记录。
  return getUnknownSignature(entry.signature);
}

// 按签名读取队列记录。
export async function getUnknownSignature(signature) {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 查询单行。
  const row = db.get(`SELECT * FROM optimizerUnknownSignatures WHERE signature = ?`, [signature]);
  // 转换并返回。
  return mapRow(row);
}

// 查询队列列表，可按状态过滤。
export async function listUnknownSignatures(options = {}) {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 限制返回数量。
  const limit = Math.min(500, Math.max(1, Number(options.limit) || 100));
  // 构造可选状态条件。
  const where = options.queueStatus ? `WHERE queueStatus = ?` : ``;
  // 组装查询参数。
  const params = options.queueStatus ? [options.queueStatus, limit] : [limit];
  // 按最后出现时间倒序返回。
  const rows = db.all(`SELECT * FROM optimizerUnknownSignatures ${where} ORDER BY lastSeen DESC LIMIT ?`, params);
  // 转换所有行。
  return rows.map(mapRow);
}

// 更新队列状态（collecting/ready_for_ai/rejected/resolved 等）。
export async function markUnknownSignatureStatus(signature, queueStatus, now) {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 记录更新时间。
  const updatedAt = nowIso(now);
  // 执行状态更新。
  db.run(`UPDATE optimizerUnknownSignatures SET queueStatus = ?, updatedAt = ? WHERE signature = ?`, [queueStatus, updatedAt, signature]);
  // 返回更新后的记录。
  return getUnknownSignature(signature);
}

// 记录一次 AI 归纳尝试：累计尝试次数与时间，可选更新队列状态。
export async function recordUnknownSignatureAttempt(signature, options = {}) {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 记录时间。
  const updatedAt = nowIso(options.now);
  // 可选状态：传入时覆盖队列状态。
  const nextStatus = options.queueStatus || null;
  // 更新尝试字段。
  db.run(
    `UPDATE optimizerUnknownSignatures SET aiAttemptCount = COALESCE(aiAttemptCount, 0) + 1, lastAiAttemptAt = ?, queueStatus = COALESCE(?, queueStatus), updatedAt = ? WHERE signature = ?`,
    [updatedAt, nextStatus, updatedAt, signature],
  );
  // 返回更新后的记录。
  return getUnknownSignature(signature);
}

// 计算记录在给定时间点是否满足任一稳定出队条件（纯函数便于单测）。
export function isDequeueReady(record, nowMs = Date.now(), rules = UNKNOWN_DEQUEUE_RULES) {
  // 非 collecting 状态不再参与出队判定。
  if (!record || record.queueStatus !== "collecting") return false;
  // 最后出现时间缺失无法判断。
  const lastSeenMs = Date.parse(record.lastSeen);
  if (!Number.isFinite(lastSeenMs)) return false;
  // 超过 7 天未出现视为过期噪声，不出队。
  if (nowMs - lastSeenMs > rules.maxAgeMs) return false;
  // 累计次数达到阈值即可出队（路径 2）。
  if ((Number(record.count) || 0) >= rules.minTotalCount) return true;
  // 统计滑动窗口内（10 分钟）的出现次数（路径 1）。
  const windowStart = nowMs - rules.windowMs;
  const windowTotal = Object.entries(record.windowCount || {}).reduce((sum, [bucket, count]) => {
    // 解析桶时间（分钟精度）。
    const bucketMs = Date.parse(`${bucket}:00Z`);
    // 时间非法或早于窗口起点则忽略。
    if (!Number.isFinite(bucketMs) || bucketMs < windowStart) return sum;
    // 累加窗口内计数。
    return sum + (Number(count) || 0);
  }, 0);
  // 窗口内次数达到阈值即可出队。
  if (windowTotal >= rules.minWindowCount) return true;
  // 慢性低频兜底（路径 3）：跨天且累计足够。
  const firstSeenMs = Date.parse(record.firstSeen);
  const span = Number.isFinite(firstSeenMs) ? lastSeenMs - firstSeenMs : 0;
  if (span >= rules.chronicMinSpanMs && (Number(record.count) || 0) >= rules.chronicMinCount) return true;
  // 其他情况继续收集。
  return false;
}

// 查询当前满足出队条件的 collecting 记录（三条路径任一命中）。
export async function listDequeueReadySignatures(options = {}) {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 当前时间毫秒。
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  // 合并阈值配置。
  const rules = options.rules || UNKNOWN_DEQUEUE_RULES;
  // 只读取 collecting 且未超过最大保留期的记录。
  const cutoff = new Date(nowMs - rules.maxAgeMs).toISOString();
  const rows = db.all(
    `SELECT * FROM optimizerUnknownSignatures WHERE queueStatus = 'collecting' AND lastSeen > ? ORDER BY lastSeen DESC`,
    [cutoff],
  );
  // 用纯函数筛选满足任一条件的记录。
  return rows.map(mapRow).filter((row) => isDequeueReady(row, nowMs, rules));
}
