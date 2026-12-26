// 路由决策与结果账本：把请求级路由轨迹持久化到 SQLite，供离线评估使用。
// 写入走 fail-open（任何异常都不影响请求）；读取供 API 与审计脚本聚合。
import { getAdapter } from "../driver.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";
import { TABLES, buildCreateTableSql } from "../schema.js";

// 默认保留 7 天；超过 maxRows 时只保留最近的 N 条（两者先到先裁）。
export const DEFAULT_DECISION_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_DECISION_MAX_ROWS = 50000;

// 已确认建表的适配器实例。dev 热重载时 DB 初始化早于本次 schema 变更，
// 新表可能还不存在；首次使用时补一次 CREATE TABLE IF NOT EXISTS 即可，
// 正式启动仍由 migrate.js 的 schema auto-sync 负责。
const ensuredDbs = new WeakSet();

function ensureRoutingDecisionTable(db) {
  if (!db || ensuredDbs.has(db)) return;
  try {
    const def = TABLES.optimizerRoutingDecisions;
    db.exec(buildCreateTableSql("optimizerRoutingDecisions", def));
    // CREATE TABLE IF NOT EXISTS 不会给已有表补新列（如 shadowJson）；这里按 schema 声明补齐。
    try {
      const existing = db.all(`PRAGMA table_info(optimizerRoutingDecisions)`);
      const existingNames = new Set(existing.map((row) => row.name));
      for (const [column, columnDef] of Object.entries(def.columns)) {
        if (existingNames.has(column)) continue;
        try { db.exec(`ALTER TABLE optimizerRoutingDecisions ADD COLUMN ${column} ${columnDef}`); } catch { /* 补列失败不阻断主流程 */ }
      }
    } catch { /* PRAGMA 失败忽略 */ }
    for (const indexSql of def.indexes || []) {
      try { db.exec(indexSql); } catch { /* index already exists */ }
    }
    ensuredDbs.add(db);
  } catch {
    // 建表失败不抛出：写入侧 fail-open，读取侧返回空。
  }
}

// 写入计数：每 100 次写入顺手裁剪一次，避免账本无限增长。
let insertSincePrune = 0;

function maybePruneDecisions(db) {
  insertSincePrune += 1;
  if (insertSincePrune % 100 !== 0) return;
  try {
    db.run(`DELETE FROM optimizerRoutingDecisions WHERE atMs < ?`, [Date.now() - DEFAULT_DECISION_RETENTION_MS]);
    db.run(
      `DELETE FROM optimizerRoutingDecisions WHERE id IN (
        SELECT id FROM optimizerRoutingDecisions ORDER BY atMs DESC LIMIT -1 OFFSET ?
      )`,
      [DEFAULT_DECISION_MAX_ROWS],
    );
  } catch { /* prune is best-effort */ }
}

// 把数据库行还原为账本对象。
function mapDecisionRow(row) {
  if (!row) return null;
  const result = { ...row };
  // 布尔列在 SQLite 里是 0/1，还原成布尔便于调用方判断。
  result.l2Applied = row.l2Applied === 1;
  result.allCoolingFallback = row.allCoolingFallback === 1;
  result.attempts = parseJson(row.attemptsJson, []) || [];
  result.routerCandidates = parseJson(row.routerCandidatesJson, []) || [];
  result.l2 = {
    before: parseJson(row.l2BeforeJson, []) || [],
    after: parseJson(row.l2AfterJson, []) || [],
  };
  result.settings = parseJson(row.settingsJson, null);
  result.policy = parseJson(row.policyJson, null);
  // 影子对比结果（短窗劣化 / 额度节奏），只读出用于离线比较。
  result.shadow = parseJson(row.shadowJson, null);
  // 删除仅用于落库的原始 JSON 列，避免返回值重复占空间。
  delete result.attemptsJson;
  delete result.routerCandidatesJson;
  delete result.l2BeforeJson;
  delete result.l2AfterJson;
  delete result.settingsJson;
  delete result.policyJson;
  delete result.shadowJson;
  return result;
}

// 把一条路由决策写入账本。幂等（同 id 覆盖），返回是否写入成功。
export async function insertRoutingDecision(decision = {}) {
  if (!decision || !decision.id) return { ok: false, reason: "missing_id" };
  try {
    const db = await getAdapter();
    ensureRoutingDecisionTable(db);
    // 只存脱敏后的结构化字段；不存请求正文。
    const attempts = Array.isArray(decision.attempts) ? decision.attempts.slice(0, 100) : [];
    const routerCandidates = Array.isArray(decision.routerCandidates) ? decision.routerCandidates.slice(0, 100) : [];
    // trace 记录用嵌套的 l2.before/after；也兼容扁平的 l2Before/l2After 入参。
    const l2BeforeRaw = Array.isArray(decision.l2?.before) ? decision.l2.before : decision.l2Before;
    const l2AfterRaw = Array.isArray(decision.l2?.after) ? decision.l2.after : decision.l2After;
    const l2Before = Array.isArray(l2BeforeRaw) ? l2BeforeRaw.slice(0, 100) : [];
    const l2After = Array.isArray(l2AfterRaw) ? l2AfterRaw.slice(0, 100) : [];
    const createdAt = new Date().toISOString();
    db.run(
      `INSERT INTO optimizerRoutingDecisions(
        id, atMs, at, requestId, comboName, requestedModel, kind, status, outcome, durationMs,
        routerSource, routerReason, routerPicked, l2Applied, allCoolingFallback, attemptsCount,
        attemptsJson, routerCandidatesJson, l2BeforeJson, l2AfterJson, settingsJson, policyJson, shadowJson, createdAt
      ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        status = excluded.status, outcome = excluded.outcome, durationMs = excluded.durationMs,
        attemptsCount = excluded.attemptsCount, attemptsJson = excluded.attemptsJson,
        routerSource = excluded.routerSource, routerReason = excluded.routerReason,
        routerPicked = excluded.routerPicked, l2Applied = excluded.l2Applied,
        allCoolingFallback = excluded.allCoolingFallback, shadowJson = excluded.shadowJson`,
      [
        String(decision.id),
        Number.isFinite(Number(decision.atMs)) ? Number(decision.atMs) : Date.now(),
        decision.at || new Date().toISOString(),
        decision.requestId || null,
        decision.comboName || null,
        decision.requestedModel || null,
        decision.kind || null,
        Number.isFinite(Number(decision.status)) ? Number(decision.status) : null,
        decision.outcome || null,
        Number.isFinite(Number(decision.durationMs)) ? Number(decision.durationMs) : null,
        decision.routerSource || null,
        decision.routerReason || null,
        decision.routerPicked || null,
        decision.l2Applied === true ? 1 : 0,
        decision.allCoolingFallback === true ? 1 : 0,
        attempts.length,
        stringifyJson(attempts),
        stringifyJson(routerCandidates),
        stringifyJson(l2Before),
        stringifyJson(l2After),
        decision.settings == null ? null : stringifyJson(decision.settings),
        decision.policy == null ? null : stringifyJson(decision.policy),
        // 影子对比：只存脱敏后的模型名、分数与惩罚值。
        decision.shadow == null ? null : stringifyJson(decision.shadow),
        createdAt,
      ],
    );
    // 顺手裁剪旧记录（每 100 次写入一次，失败不影响写入结果）。
    maybePruneDecisions(db);
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: error?.message || "insert_failed" };
  }
}

// 查询账本记录（按 atMs 倒序），可按组合、结果、起始时间过滤。
export async function listRoutingDecisions(options = {}) {
  try {
    const db = await getAdapter();
    ensureRoutingDecisionTable(db);
    const limit = Math.min(5000, Math.max(1, Number(options.limit) || 200));
    const conds = [];
    const params = [];
    if (Number.isFinite(Number(options.sinceMs))) {
      conds.push("atMs >= ?");
      params.push(Number(options.sinceMs));
    }
    if (options.comboName) {
      conds.push("comboName = ?");
      params.push(String(options.comboName));
    }
    if (options.outcome) {
      conds.push("outcome = ?");
      params.push(String(options.outcome));
    }
    if (options.kind) {
      conds.push("kind = ?");
      params.push(String(options.kind));
    }
    const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
    const rows = db.all(
      `SELECT * FROM optimizerRoutingDecisions ${where} ORDER BY atMs DESC LIMIT ?`,
      [...params, limit],
    );
    return rows.map(mapDecisionRow).filter(Boolean);
  } catch {
    return [];
  }
}

// 取窗口内的记录做 JS 聚合（账本规模有限，直接聚合即可）。
export async function summarizeRoutingDecisions(options = {}) {
  const rows = await listRoutingDecisions({ ...options, limit: options.limit || 5000 });
  const byOutcome = {};
  const byRouterSource = {};
  let success = 0;
  let firstAttemptSuccess = 0;
  let attemptsTotal = 0;
  let durationTotal = 0;
  let durationCount = 0;
  let l2AppliedCount = 0;
  let allCoolingFallbackCount = 0;
  // 影子对比命中数：只统计「若启用会改谁先发」的记录，供离线评估信号是否有用。
  let shadowDegradationChanged = 0;
  let shadowQuotaPaceChanged = 0;
  for (const row of rows) {
    const outcome = row.outcome || "unknown";
    byOutcome[outcome] = (byOutcome[outcome] || 0) + 1;
    const source = row.routerSource || "(none)";
    byRouterSource[source] = (byRouterSource[source] || 0) + 1;
    const attempts = Array.isArray(row.attempts) ? row.attempts : [];
    attemptsTotal += attempts.length;
    // 2xx-3xx 视为成功（与 trace 的 ok 字段同口径）。
    const isOk = (s) => Number.isFinite(Number(s)) && Number(s) >= 200 && Number(s) < 400;
    if (isOk(row.status)) success += 1;
    if (attempts.length > 0 && isOk(attempts[0].status)) firstAttemptSuccess += 1;
    if (Number.isFinite(Number(row.durationMs))) { durationTotal += Number(row.durationMs); durationCount += 1; }
    if (row.l2Applied) l2AppliedCount += 1;
    if (row.allCoolingFallback) allCoolingFallbackCount += 1;
    if (row.shadow?.degradation?.changed === true) shadowDegradationChanged += 1;
    if (row.shadow?.quotaPace?.changed === true) shadowQuotaPaceChanged += 1;
  }
  const total = rows.length;
  return {
    total,
    success,
    successRate: total ? success / total : 0,
    firstAttemptSuccess,
    firstAttemptSuccessRate: total ? firstAttemptSuccess / total : 0,
    avgAttempts: total ? attemptsTotal / total : 0,
    avgDurationMs: durationCount ? durationTotal / durationCount : 0,
    l2AppliedCount,
    l2AppliedRate: total ? l2AppliedCount / total : 0,
    allCoolingFallbackCount,
    allCoolingFallbackRate: total ? allCoolingFallbackCount / total : 0,
    // 影子对比：短窗劣化 / 额度节奏各有多少条记录会改变首选（仅统计，不改排序）。
    shadowChanged: {
      degradation: shadowDegradationChanged,
      quotaPace: shadowQuotaPaceChanged,
      any: rows.filter((row) => row.shadow?.degradation?.changed === true || row.shadow?.quotaPace?.changed === true).length,
    },
    byOutcome,
    byRouterSource,
  };
}

// 裁剪旧记录：按保留期删除，再按 maxRows 只留最近 N 条。
export async function pruneRoutingDecisions(options = {}) {
  try {
    const db = await getAdapter();
    ensureRoutingDecisionTable(db);
    const keepMs = Number.isFinite(Number(options.keepMs)) ? Number(options.keepMs) : DEFAULT_DECISION_RETENTION_MS;
    const maxRows = Number.isFinite(Number(options.maxRows)) ? Number(options.maxRows) : DEFAULT_DECISION_MAX_ROWS;
    const cutoff = Date.now() - keepMs;
    let removed = 0;
    try {
      const before = db.get(`SELECT COUNT(*) AS c FROM optimizerRoutingDecisions`)?.c || 0;
      db.run(`DELETE FROM optimizerRoutingDecisions WHERE atMs < ?`, [cutoff]);
      // 超过上限时，删除最旧的超出部分。
      db.run(
        `DELETE FROM optimizerRoutingDecisions WHERE id IN (
          SELECT id FROM optimizerRoutingDecisions ORDER BY atMs DESC LIMIT -1 OFFSET ?
        )`,
        [maxRows],
      );
      const after = db.get(`SELECT COUNT(*) AS c FROM optimizerRoutingDecisions`)?.c || 0;
      removed = Math.max(0, before - after);
    } catch {
      // ignore prune errors
    }
    return { ok: true, removed };
  } catch {
    return { ok: false, removed: 0 };
  }
}

// 统计行数（审计脚本/接口使用）。
export async function countRoutingDecisions() {
  try {
    const db = await getAdapter();
    ensureRoutingDecisionTable(db);
    return Number(db.get(`SELECT COUNT(*) AS c FROM optimizerRoutingDecisions`)?.c || 0);
  } catch {
    return 0;
  }
}
