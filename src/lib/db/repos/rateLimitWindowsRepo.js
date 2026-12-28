// 限流窗口持久化仓储：只存归一化后的窗口字段，不保存任何原始响应体。
// 容量与保留期由调用方传入，仓储本身不做策略判断。
import { getAdapter } from "../driver.js";

// 数据库行转换为内存窗口对象。
function mapRow(row) {
  // 空行返回 null。
  if (!row) return null;
  // 数值字段统一成数字，缺失保持 null。
  const numeric = (value) => (value === null || value === undefined ? null : Number(value));
  return {
    provider: row.provider,
    accountId: row.accountId || "",
    model: row.model || "",
    dimension: row.dimension,
    limit: numeric(row.limitValue),
    remaining: numeric(row.remaining),
    resetAtMs: numeric(row.resetAt),
    retryAfterMs: numeric(row.retryAfterMs),
    observedAt: numeric(row.observedAt) || 0,
    source: row.source || "",
    status: numeric(row.statusCode) || 0,
  };
}

/**
 * 批量写入窗口；同一 (provider, accountId, model, dimension) 只保留更新的观测。
 * @param {Array<object>} rows 归一化窗口
 */
export async function upsertRateLimitWindows(rows = []) {
  // 空批次直接返回。
  if (!Array.isArray(rows) || rows.length === 0) return 0;
  const db = await getAdapter();
  let written = 0;
  const updatedAt = new Date().toISOString();
  db.transaction(function () {
    for (const row of rows) {
      // 缺少供应商或维度无法定位窗口。
      if (!row?.provider || !row?.dimension) continue;
      db.run(
        `INSERT INTO rateLimitWindows(provider, accountId, model, dimension, limitValue, remaining, resetAt, retryAfterMs, observedAt, source, statusCode, updatedAt)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(provider, accountId, model, dimension) DO UPDATE SET
           limitValue = excluded.limitValue,
           remaining = excluded.remaining,
           resetAt = excluded.resetAt,
           retryAfterMs = excluded.retryAfterMs,
           observedAt = excluded.observedAt,
           source = excluded.source,
           statusCode = excluded.statusCode,
           updatedAt = excluded.updatedAt
         WHERE excluded.observedAt >= rateLimitWindows.observedAt`,
        [
          row.provider,
          row.accountId || "",
          row.model || "",
          row.dimension,
          row.limit === null || row.limit === undefined ? null : Math.floor(row.limit),
          row.remaining === null || row.remaining === undefined ? null : Math.floor(row.remaining),
          row.resetAtMs === null || row.resetAtMs === undefined ? null : Math.round(row.resetAtMs),
          row.retryAfterMs === null || row.retryAfterMs === undefined ? null : Math.round(row.retryAfterMs),
          Number(row.observedAt) || Date.now(),
          row.source || "",
          Number(row.status) || 0,
          updatedAt,
        ],
      );
      written += 1;
    }
  });
  return written;
}

/**
 * 读取全部窗口（启动恢复用）；调用方负责按容量裁剪。
 * @returns {Promise<Array<object>>}
 */
export async function listRateLimitWindows() {
  const db = await getAdapter();
  const rows = db.all(`SELECT * FROM rateLimitWindows ORDER BY observedAt DESC`);
  return rows.map(mapRow).filter(Boolean);
}

/**
 * 按保留期与容量上限裁剪窗口。
 * @param {{ now?: number, retentionMs?: number, maxRows?: number }} options
 */
export async function pruneRateLimitWindows(options = {}) {
  const db = await getAdapter();
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
  const retentionMs = Number(options.retentionMs);
  // 保留期有效时删除过期行。
  if (Number.isFinite(retentionMs) && retentionMs > 0) {
    db.run(`DELETE FROM rateLimitWindows WHERE observedAt < ?`, [Math.floor(now - retentionMs)]);
  }
  // 容量上限有效时删除最旧的超额行。
  const maxRows = Number(options.maxRows);
  if (Number.isFinite(maxRows) && maxRows > 0) {
    db.run(
      `DELETE FROM rateLimitWindows WHERE rowid NOT IN (
         SELECT rowid FROM rateLimitWindows ORDER BY observedAt DESC LIMIT ?
       )`,
      [Math.floor(maxRows)],
    );
  }
}

// 清空窗口表（手动重置/测试用）。
export async function clearRateLimitWindows() {
  const db = await getAdapter();
  db.run(`DELETE FROM rateLimitWindows`);
}
