// 分析 job 与规则候选仓储：手动冷启动/分析 job 防重入、候选规则审计与确认。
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

// 数据库行转候选规则对象。
function mapCandidate(row) {
  // 空行返回 null。
  if (!row) return null;
  // 解析匹配条件/提取配置/回放结果。
  return {
    ...row,
    match: parseJson(row.matchJson, null),
    extract: parseJson(row.extractJson, null),
    replay: parseJson(row.replayJson, null),
    confidence: Number(row.confidence) || 0,
  };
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

// 保存一条候选规则（默认 pending，等待用户确认）。
export async function saveRuleCandidate(candidate = {}) {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 生成主键与创建时间。
  const candidateId = candidate.candidateId || randomUUID();
  const createdAt = candidate.createdAt || new Date().toISOString();
  // 写入候选行。
  db.run(
    `INSERT INTO optimizerRuleCandidates(candidateId, jobId, provider, category, action, matchJson, extractJson, source, confidence, replayJson, status, createdAt)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      candidateId,
      candidate.jobId || null,
      candidate.provider || null,
      candidate.category || null,
      candidate.action || null,
      stringifyJson(candidate.match || {}),
      stringifyJson(candidate.extract || {}),
      candidate.source || null,
      candidate.confidence != null ? Number(candidate.confidence) : null,
      stringifyJson(candidate.replay || null),
      candidate.status || "pending",
      createdAt,
    ],
  );
  // 返回保存后的候选。
  return getRuleCandidate(candidateId);
}

// 按 candidateId 查询候选。
export async function getRuleCandidate(candidateId) {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 查询单行。
  const row = db.get(`SELECT * FROM optimizerRuleCandidates WHERE candidateId = ?`, [candidateId]);
  // 转换返回。
  return mapCandidate(row);
}

// 按 job/状态查询候选列表。
export async function listRuleCandidates({ jobId, status, limit = 200 } = {}) {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 构造可选过滤条件。
  const clauses = [];
  const params = [];
  // jobId 过滤。
  if (jobId) {
    clauses.push(`jobId = ?`);
    params.push(jobId);
  }
  // status 过滤。
  if (status) {
    clauses.push(`status = ?`);
    params.push(status);
  }
  // 限制数量。
  const safeLimit = Math.min(1000, Math.max(1, Number(limit) || 200));
  // 拼接 WHERE。
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  // 查询并转换。
  const rows = db.all(`SELECT * FROM optimizerRuleCandidates ${where} ORDER BY createdAt DESC LIMIT ?`, [...params, safeLimit]);
  // 返回候选列表。
  return rows.map(mapCandidate);
}

// 更新候选状态（pending/approved/rejected/cooldown_only）。
export async function updateRuleCandidateStatus(candidateId, status) {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 更新状态。
  db.run(`UPDATE optimizerRuleCandidates SET status = ? WHERE candidateId = ?`, [status, candidateId]);
  // 返回更新后的候选。
  return getRuleCandidate(candidateId);
}
