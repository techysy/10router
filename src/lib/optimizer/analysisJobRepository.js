// 分析 job 仓储：手动历史分析任务的防重入、状态与统计。
import { randomUUID } from "node:crypto";
import { getAdapter } from "@/lib/db/driver.js";
import { parseJson, stringifyJson } from "@/lib/db/helpers/jsonCol.js";

// 数据库行转 job 对象。
function mapJob(row) {
  // 空行返回 null。
  if (!row) return null;
  // 解析 params/stats JSON。
  return { ...row, params: parseJson(row.paramsJson, {}) || {}, stats: parseJson(row.statsJson, null) };
}

// 查询当前运行中的分析 job（用于防重入）。
export async function getRunningAnalysisJob() {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 查询最近一条 running 任务。
  const row = db.get(`SELECT * FROM optimizerAnalysisJobs WHERE status = 'running' ORDER BY startedAt DESC LIMIT 1`);
  // 返回 job 对象。
  return mapJob(row);
}

// 创建分析 job；已有运行中任务时默认拒绝（force 可绕过，仅供测试/清理）。
export async function createAnalysisJob({ jobId, params = {}, createdBy = "manual", now, force = false } = {}) {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 读取运行中 job。
  const running = await getRunningAnalysisJob();
  // 存在运行中任务且未强制时返回冲突。
  if (running && !force) return { ok: false, reason: "job_running", job: running };
  // 生成主键与启动时间。
  const id = jobId || randomUUID();
  const startedAt = now || new Date().toISOString();
  // 插入 running 记录。
  db.run(
    `INSERT INTO optimizerAnalysisJobs(jobId, paramsJson, status, startedAt, createdBy) VALUES(?, ?, 'running', ?, ?)`,
    [id, stringifyJson(params), startedAt, createdBy],
  );
  // 读取并返回新 job。
  return { ok: true, job: await getAnalysisJob(id) };
}

// 按 jobId 查询任务。
export async function getAnalysisJob(jobId) {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 查询单行。
  const row = db.get(`SELECT * FROM optimizerAnalysisJobs WHERE jobId = ?`, [jobId]);
  // 转换返回。
  return mapJob(row);
}

// 查询最近的分析任务列表。
export async function listAnalysisJobs({ limit = 20 } = {}) {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 限制数量。
  const safeLimit = Math.min(100, Math.max(1, Number(limit) || 20));
  // 按启动时间倒序。
  const rows = db.all(`SELECT * FROM optimizerAnalysisJobs ORDER BY startedAt DESC LIMIT ?`, [safeLimit]);
  // 转换返回。
  return rows.map(mapJob);
}

// 更新分析任务状态与统计。
export async function updateAnalysisJob(jobId, { status, stats, finishedAt, error } = {}) {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 读取现有任务。
  const existing = await getAnalysisJob(jobId);
  // 不存在返回失败。
  if (!existing) return { ok: false, reason: "not_found" };
  // 未提供字段沿用原值。
  const nextStatus = status || existing.status;
  // stats 合并 error 字段便于失败排查。
  const nextStats = stats !== undefined || error !== undefined ? { ...(stats || existing.stats || {}), ...(error ? { error } : {}) } : existing.stats;
  // 写回更新。
  db.run(
    `UPDATE optimizerAnalysisJobs SET status = ?, statsJson = ?, finishedAt = ? WHERE jobId = ?`,
    [nextStatus, nextStats != null ? stringifyJson(nextStats) : null, finishedAt !== undefined ? finishedAt : existing.finishedAt, jobId],
  );
  // 返回更新后的任务。
  return { ok: true, job: await getAnalysisJob(jobId) };
}
