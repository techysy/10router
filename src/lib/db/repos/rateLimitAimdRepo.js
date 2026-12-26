// AIMD 拥塞估计持久化仓储：只存 provider|model 的 cwnd、采样事件与时间戳。
// 不保存任何原始响应头/响应体；容量与保留期由调用方裁剪。
// 与 rateLimitWindowsRepo 分离，避免无头 429 的退化估计干扰窗口表语义。
import { getAdapter } from "../driver.js";

// 单条 AIMD 事件的最大持久化条数，与 rateLimitPrediction 保持一致。
const AIMD_MAX_EVENTS = 64;

// 数据库行转换为内存 AIMD 条目。
function mapRow(row) {
  if (!row) return null;
  let events = [];
  try {
    const parsed = JSON.parse(row.eventsJson || "[]");
    if (Array.isArray(parsed)) events = parsed;
  } catch {
    events = [];
  }
  return {
    provider: row.provider,
    model: row.model || "",
    cwnd: Number(row.cwnd) || 4,
    events,
    lastRateLimitAt: Number(row.lastRateLimitAt) || 0,
    lastGrowthAt: Number(row.lastGrowthAt) || 0,
    lastRetryAfterMs: row.lastRetryAfterMs === null || row.lastRetryAfterMs === undefined
      ? null
      : Number(row.lastRetryAfterMs),
    lastSaturatedAt: Number(row.lastSaturatedAt) || 0,
    updatedAt: row.updatedAt || "",
  };
}

/**
 * 批量写入 AIMD 条目；同一 (provider, model) 覆盖。
 * @param {Array<object>} rows 序列化 AIMD 条目
 * @returns {Promise<number>} 写入条数
 */
export async function upsertRateLimitAimd(rows = []) {
  if (!Array.isArray(rows) || rows.length === 0) return 0;
  const db = await getAdapter();
  let written = 0;
  const updatedAt = new Date().toISOString();
  db.transaction(function () {
    for (const row of rows) {
      // 缺少供应商无法定位条目。
      if (!row?.provider) continue;
      const events = Array.isArray(row.events)
        ? row.events.filter((event) => event && Number.isFinite(Number(event.at))).slice(-AIMD_MAX_EVENTS)
        : [];
      db.run(
        `INSERT INTO rateLimitAimd(provider, model, cwnd, eventsJson, lastRateLimitAt, lastGrowthAt, lastRetryAfterMs, lastSaturatedAt, updatedAt)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(provider, model) DO UPDATE SET
           cwnd = excluded.cwnd,
           eventsJson = excluded.eventsJson,
           lastRateLimitAt = excluded.lastRateLimitAt,
           lastGrowthAt = excluded.lastGrowthAt,
           lastRetryAfterMs = excluded.lastRetryAfterMs,
           lastSaturatedAt = excluded.lastSaturatedAt,
           updatedAt = excluded.updatedAt`,
        [
          row.provider,
          row.model || "",
          Math.round(Number(row.cwnd) || 4),
          JSON.stringify(events),
          Math.round(Number(row.lastRateLimitAt) || 0),
          Math.round(Number(row.lastGrowthAt) || 0),
          row.lastRetryAfterMs === null || row.lastRetryAfterMs === undefined
            ? null
            : Math.round(Number(row.lastRetryAfterMs) || 0),
          Math.round(Number(row.lastSaturatedAt) || 0),
          updatedAt,
        ],
      );
      written += 1;
    }
  });
  return written;
}

/**
 * 读取全部 AIMD 条目（启动恢复用）；调用方负责按容量裁剪。
 * @returns {Promise<Array<object>>}
 */
export async function listRateLimitAimd() {
  const db = await getAdapter();
  const rows = db.all(`SELECT * FROM rateLimitAimd ORDER BY updatedAt DESC`);
  return rows.map(mapRow).filter(Boolean);
}

/**
 * 按保留期与容量上限裁剪 AIMD 条目。
 * @param {{ now?: number, retentionMs?: number, maxRows?: number }} options
 */
export async function pruneRateLimitAimd(options = {}) {
  const db = await getAdapter();
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
  const retentionMs = Number(options.retentionMs);
  // 保留期有效时删除过期行（updatedAt 为 ISO 字符串，可字典序比较）。
  if (Number.isFinite(retentionMs) && retentionMs > 0) {
    db.run(`DELETE FROM rateLimitAimd WHERE updatedAt < ?`, [new Date(now - retentionMs).toISOString()]);
  }
  // 容量上限有效时删除最旧的超额行。
  const maxRows = Number(options.maxRows);
  if (Number.isFinite(maxRows) && maxRows > 0) {
    db.run(
      `DELETE FROM rateLimitAimd WHERE rowid NOT IN (
         SELECT rowid FROM rateLimitAimd ORDER BY updatedAt DESC LIMIT ?
       )`,
      [Math.floor(maxRows)],
    );
  }
}

// 清空 AIMD 表（手动重置/测试用）。
export async function clearRateLimitAimd() {
  const db = await getAdapter();
  db.run(`DELETE FROM rateLimitAimd`);
}
