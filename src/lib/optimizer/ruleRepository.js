// 规则仓储：optimizerActions 上 error_signature 语义的 upsert / 归档 / 退出冷却期 / 命中计数刷盘。
import { randomUUID } from "node:crypto";
import { getAdapter } from "@/lib/db/driver.js";
import { parseJson, stringifyJson } from "@/lib/db/helpers/jsonCol.js";
import { formatRuleEngineLine } from "./ruleEngineLog.js";

// 归档后不允许同 ruleKey 重新生成的冷却期（7 天）。
export const ARCHIVE_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;

// 正常生命周期归档不进 7 天冷却：TTL 到期本就是规则自然结束，
// 若继续冷却会让 15 分钟的限流规则在 7 天内无法重新建立。
export const ARCHIVE_COOLDOWN_EXEMPT_REASONS = Object.freeze(["ttl", "max_ttl", "cooldown_expired"]);

// 规则命名空间。
export const RULE_NAMESPACES = Object.freeze({ user: "user", auto: "auto", migrated: "migrated" });

// 规则状态。
export const RULE_STATUSES = Object.freeze({
  active: "active",
  decaying: "decaying",
  archived: "archived",
  pendingReview: "pending_review",
});

// 构建规则幂等键：namespace|provider|category。
// action 不参与槽位：同一供应商同一错误类别只能有一条生效规则，动作变化时覆盖旧规则。
export function buildRuleKey({ namespace = "auto", provider, category }) {
  // 拼接三段键，空值按 unknown 占位。
  return `${namespace || "auto"}|${provider || "unknown"}|${category || "unknown"}`;
}

// 数据库行转换为规则对象（JSON 字段解析 + ruleId 别名）。
function mapRule(row) {
  // 空行返回 null。
  if (!row) return null;
  // 复制基础字段并解析 JSON 列。
  return {
    ...row,
    ruleId: row.id,
    match: parseJson(row.matchJson, null),
    compiled: parseJson(row.compiledJson, null),
    extract: parseJson(row.extractJson, null),
    decay: parseJson(row.decayJson, null),
    evidence: parseJson(row.evidenceJson, parseJson(row.evidence, null)),
    hitCount: Number(row.hitCount) || 0,
    falsePositiveCount: Number(row.falsePositiveCount) || 0,
    version: Number(row.version) || 1,
  };
}

// 记录一条规则生命周期事件到 optimizerRuleEvents。
export async function recordRuleEvent(ruleId, eventType, payload = {}, now) {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 写入审计事件行。
  db.run(
    `INSERT INTO optimizerRuleEvents(ruleId, eventType, payloadJson, createdAt) VALUES(?, ?, ?, ?)`,
    [ruleId, eventType, stringifyJson(payload), now || new Date().toISOString()],
  );
  // 同时输出结构化日志便于日志查看器按前缀过滤。
  console.log(formatRuleEngineLine("RULE_LIFECYCLE", { ruleId, action: eventType, ...payload }));
}

// 按 ruleKey 查询当前活跃（或待审）规则。
export async function getRuleByKey(ruleKey) {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 活跃状态集合。
  const row = db.get(
    `SELECT * FROM optimizerActions WHERE ruleKey = ? AND status IN ('active','decaying','pending_review') ORDER BY updatedAt DESC LIMIT 1`,
    [ruleKey],
  );
  // 返回规则对象。
  return mapRule(row);
}

// 查询最近归档的同 ruleKey 规则，用于 7 天冷却期判断。
export async function getRecentArchivedRule(ruleKey, nowMs = Date.now(), cooldownMs = ARCHIVE_COOLDOWN_MS) {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 冷却期起点。
  const cutoff = new Date(nowMs - cooldownMs).toISOString();
  // 生命周期到期归档（ttl/max_ttl/cooldown_expired）是规则自然结束，不计入 7 天冷却。
  const exemptPlaceholders = ARCHIVE_COOLDOWN_EXEMPT_REASONS.map(() => "?").join(", ");
  // 查询冷却期内、且非生命周期归档的同键规则。
  const row = db.get(
    `SELECT * FROM optimizerActions WHERE ruleKey = ? AND status = 'archived' AND archivedAt IS NOT NULL AND archivedAt > ? AND (archiveReason IS NULL OR archiveReason NOT IN (${exemptPlaceholders})) ORDER BY archivedAt DESC LIMIT 1`,
    [ruleKey, cutoff, ...ARCHIVE_COOLDOWN_EXEMPT_REASONS],
  );
  // 返回规则对象。
  return mapRule(row);
}

// 判断同 ruleKey 是否处于退出后冷却期，true 表示禁止重新生成。
export async function isRuleInArchiveCooldown(ruleKey, nowMs = Date.now()) {
  // 存在冷却期内归档记录即禁止。
  const archived = await getRecentArchivedRule(ruleKey, nowMs);
  // 返回布尔结果。
  return Boolean(archived);
}

// 幂等 upsert 规则：命中同 ruleKey 则更新，否则新建；用户规则不被自动规则覆盖。
export async function upsertRule(input = {}) {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 当前时间。
  const now = input.now || new Date().toISOString();
  // 缺省命名空间与来源。
  const namespace = input.namespace || "auto";
  const source = input.source || "auto";
  // 必填字段校验。
  if (!input.provider || !input.category || !input.action) return { ok: false, reason: "invalid_rule" };
  // 计算幂等键，显式传入优先。
  const ruleKey = input.ruleKey || buildRuleKey({ namespace, provider: input.provider, category: input.category });
  // 查找活跃同键规则。
  const existing = await getRuleByKey(ruleKey);
  // 命中已有规则：走更新分支。
  if (existing) {
    // 自动规则不得覆盖用户规则。
    if (existing.namespace === "user" && namespace !== "user") return { ok: false, reason: "user_namespace_protected", existing };
    // 乐观锁：调用方传版本且不匹配时拒绝，避免并发覆盖。
    if (input.version != null && Number(input.version) !== existing.version) return { ok: false, reason: "version_conflict", existing };
    // 更新字段：空值保持原值，version 自增。
    const next = {
      matchJson: input.matchJson !== undefined ? stringifyJson(input.matchJson) : existing.matchJson,
      extractJson: input.extractJson !== undefined ? stringifyJson(input.extractJson) : existing.extractJson,
      decayJson: input.decayJson !== undefined ? stringifyJson(input.decayJson) : existing.decayJson,
      evidenceJson: input.evidenceJson !== undefined ? stringifyJson(input.evidenceJson) : existing.evidenceJson,
      // 同一槽位动作变化时随之覆盖，避免旧动作继续生效。
      action: input.action || existing.action,
      // 签名跟随最新一次错误，便于追溯当前槽位由哪个签名驱动。
      signature: input.signature !== undefined ? input.signature : existing.signature,
      weight: input.weight !== undefined ? Number(input.weight) : existing.weight,
      ttlMs: input.ttlMs !== undefined ? Number(input.ttlMs) : existing.ttlMs,
      maxTtlMs: input.maxTtlMs !== undefined ? Number(input.maxTtlMs) : existing.maxTtlMs,
      confidence: input.confidence !== undefined ? Number(input.confidence) : existing.confidence,
      status: input.status || existing.status,
      source: input.source || existing.source,
      // 新信号覆盖时重新起算 TTL；未提供时保留原激活时间。
      activatedAt: input.activatedAt || existing.activatedAt || now,
      now,
      id: existing.id,
    };
    // 写回更新。
    db.run(
      `UPDATE optimizerActions SET action = ?, signature = ?, matchJson = ?, extractJson = ?, decayJson = ?, evidenceJson = ?, weight = ?, ttlMs = ?, maxTtlMs = ?, confidence = ?, status = ?, source = ?, activatedAt = ?, version = version + 1, updatedAt = ? WHERE id = ?`,
      [next.action, next.signature, next.matchJson, next.extractJson, next.decayJson, next.evidenceJson, next.weight, next.ttlMs, next.maxTtlMs, next.confidence, next.status, next.source, next.activatedAt, next.now, next.id],
    );
    // 读取更新后的规则。
    const updated = mapRule(db.get(`SELECT * FROM optimizerActions WHERE id = ?`, [existing.id]));
    // 记录更新生命周期事件：保留被替换的旧条件/签名/动作快照，避免静默覆盖。
    await recordRuleEvent(existing.id, "updated", {
      ruleKey,
      version: updated.version,
      previousAction: existing.action,
      nextAction: updated.action,
      previousSignature: existing.signature || null,
      nextSignature: updated.signature || null,
      previousMatch: existing.match || null,
      nextMatch: updated.match || null,
    }, now);
    // 返回更新结果。
    return { ok: true, action: "updated", rule: updated };
  }
  // 新建前检查 7 天归档冷却期，避免同键抖动重生。
  if (await isRuleInArchiveCooldown(ruleKey, Date.parse(now) || Date.now())) {
    return { ok: false, reason: "archive_cooldown" };
  }
  // 新规则主键。
  const id = input.ruleId || randomUUID();
  // 初始状态：exclude/excludeAll 必须人工审核；其余按入参或 active。
  const defaultStatus = input.action === "exclude" || input.action === "excludeAll" ? RULE_STATUSES.pendingReview : RULE_STATUSES.active;
  // 实际状态。
  const status = input.status || defaultStatus;
  // 插入新行（补齐旧表 NOT NULL 列，idempotencyKey 由 ruleKey 派生）。
  try {
    db.run(
      `INSERT INTO optimizerActions(
        id, idempotencyKey, type, scope, status, startsAt, createdAt, updatedAt,
        matchType, ruleKey, provider, category, action, weight, signature,
        matchJson, compiledJson, extractJson, decayJson, evidenceJson,
        ttlMs, maxTtlMs, activatedAt, hitCount, falsePositiveCount, source, namespace, confidence, baselineWeight, baselineStatus, version, currentStep
      ) VALUES(?, ?, 'error_rule', 'provider', ?, ?, ?, ?, 'error_signature', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?, 1, 0)`,
      [
        id,
        `${ruleKey}#${id}`,
        status,
        now,
        now,
        now,
        ruleKey,
        input.provider,
        input.category,
        input.action,
        input.weight != null ? Number(input.weight) : null,
        input.signature || null,
        stringifyJson(input.matchJson || {}),
        input.compiledJson !== undefined ? stringifyJson(input.compiledJson) : null,
        input.extractJson !== undefined ? stringifyJson(input.extractJson) : null,
        input.decayJson !== undefined ? stringifyJson(input.decayJson) : null,
        input.evidenceJson !== undefined ? stringifyJson(input.evidenceJson) : null,
        input.ttlMs != null ? Number(input.ttlMs) : null,
        input.maxTtlMs != null ? Number(input.maxTtlMs) : null,
        now,
        source,
        namespace,
        input.confidence != null ? Number(input.confidence) : 1.0,
        // 降权基线只在创建时写入，更新分支不覆盖。
        input.baselineWeight != null ? Number(input.baselineWeight) : null,
        input.baselineStatus || null,
      ],
    );
  } catch (error) {
    // 并发下两个不同签名同槽位可能同时走新建分支；唯一索引只允许一条 active。
    // 后到者改为更新已存在规则，避免把唯一索引异常抛给请求链路。
    const raced = await getRuleByKey(ruleKey);
    if (raced) return upsertRule({ ...input, ruleKey });
    throw error;
  }
  // 读取新规则。
  const created = mapRule(db.get(`SELECT * FROM optimizerActions WHERE id = ?`, [id]));
  // 记录创建生命周期事件。
  await recordRuleEvent(id, "created", { ruleKey, action: input.action, category: input.category, source }, now);
  // 返回创建结果。
  return { ok: true, action: "created", rule: created };
}

// 归档规则（TTL/衰减/手动），不硬删除；同时按基线恢复权重并记录恢复审计。
export async function archiveRule(ruleId, reason = "manual", now = new Date().toISOString()) {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 读取当前规则。
  const existing = mapRule(db.get(`SELECT * FROM optimizerActions WHERE id = ?`, [ruleId]));
  // 不存在直接返回。
  if (!existing) return { ok: false, reason: "not_found" };
  // 已归档时幂等返回。
  if (existing.status === "archived") return { ok: true, rule: existing, alreadyArchived: true };
  // 恢复目标：优先写入前基线，其次规则自身权重，最后回退 100。
  const restoredWeight = existing.baselineWeight != null
    ? Number(existing.baselineWeight)
    : (existing.weight != null ? Number(existing.weight) : 100);
  // 更新为归档状态并记录恢复结果。
  db.run(
    `UPDATE optimizerActions SET status = 'archived', archiveReason = ?, archivedAt = ?, updatedAt = ?, restoredAt = ?, restoredWeight = ?, version = version + 1 WHERE id = ?`,
    [reason, now, now, now, restoredWeight, ruleId],
  );
  // 读取更新后的规则。
  const updated = mapRule(db.get(`SELECT * FROM optimizerActions WHERE id = ?`, [ruleId]));
  // 记录恢复事件：恢复前后的权重/状态必须可追溯。
  await recordRuleEvent(ruleId, "restored", {
    reason,
    previousWeight: existing.weight != null ? Number(existing.weight) : null,
    restoredWeight,
    previousStatus: existing.status,
    baselineWeight: existing.baselineWeight != null ? Number(existing.baselineWeight) : null,
    baselineStatus: existing.baselineStatus || null,
  }, now);
  // 记录归档生命周期事件（含命中统计便于审计）。
  await recordRuleEvent(ruleId, "archived", { reason, hitCount: updated.hitCount, falsePositiveCount: updated.falsePositiveCount }, now);
  // 返回结果。
  return { ok: true, rule: updated };
}

// 审核通过 pending_review 规则（exclude 等高风险动作人工确认后转 active）。
export async function approvePendingRule(ruleId, reason = "manual_approve", now = new Date().toISOString()) {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 读取当前规则。
  const existing = mapRule(db.get(`SELECT * FROM optimizerActions WHERE id = ?`, [ruleId]));
  // 不存在直接返回。
  if (!existing) return { ok: false, reason: "not_found" };
  // 非待审状态不可通过审核。
  if (existing.status !== "pending_review") return { ok: false, reason: "not_pending_review", rule: existing };
  // 更新为 active 并递增版本。
  db.run(`UPDATE optimizerActions SET status = 'active', updatedAt = ?, version = version + 1 WHERE id = ?`, [now, ruleId]);
  // 读取更新后的规则。
  const updated = mapRule(db.get(`SELECT * FROM optimizerActions WHERE id = ?`, [ruleId]));
  // 记录审核生命周期事件。
  await recordRuleEvent(ruleId, "approved", { reason }, now);
  // 返回结果。
  return { ok: true, rule: updated };
}

// 归档 TTL/maxTtl 到期的错误签名规则，返回归档数量。
export async function archiveExpiredErrorRules(now = new Date().toISOString()) {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 当前时间毫秒。
  const nowMs = Date.parse(now) || Date.now();
  // 读取活跃/衰减中的错误签名规则。
  const rows = db.all(`SELECT * FROM optimizerActions WHERE matchType = 'error_signature' AND status IN ('active','decaying')`).map(mapRule);
  // 归档计数。
  let expired = 0;
  // 逐条检查 TTL。
  for (const rule of rows) {
    // 激活时间（缺省退回创建时间）。
    const activatedMs = Date.parse(rule.activatedAt || rule.createdAt) || 0;
    // 创建时间。
    const createdMs = Date.parse(rule.createdAt) || 0;
    // TTL 到期判断。
    const ttlExpired = Number(rule.ttlMs) > 0 && activatedMs > 0 && nowMs >= activatedMs + Number(rule.ttlMs);
    // 最大 TTL 到期判断。
    const maxExpired = Number(rule.maxTtlMs) > 0 && createdMs > 0 && nowMs >= createdMs + Number(rule.maxTtlMs);
    // 未到期跳过。
    if (!ttlExpired && !maxExpired) continue;
    // 归档并记录原因。
    await archiveRule(rule.id, maxExpired ? "max_ttl" : "ttl", now);
    // 计数加一。
    expired += 1;
  }
  // 返回归档数量。
  return { expired };
}

// 分段衰减错误规则：每 intervalMs 权重乘 factor，达到 maxSteps 或权重归零后归档。
export async function decayErrorRules(now = new Date().toISOString()) {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 当前时间毫秒。
  const nowMs = Date.parse(now) || Date.now();
  // 读取带衰减配置的活跃/衰减中错误规则。
  const rows = db.all(`SELECT * FROM optimizerActions WHERE matchType = 'error_signature' AND status IN ('active','decaying')`).map(mapRule);
  // 统计结果。
  let decayed = 0;
  let archived = 0;
  // 逐条检查衰减周期。
  for (const rule of rows) {
    // 读取衰减配置。
    const decay = rule.decay || {};
    // 缺少必要配置时跳过。
    const intervalMs = Number(decay.intervalMs) || 0;
    const factor = Number(decay.factor) || 0;
    const maxSteps = Number(decay.maxSteps) || 0;
    if (intervalMs <= 0 || factor <= 0 || factor >= 1 || maxSteps <= 0) continue;
    // 上次衰减时间（缺省用激活/创建时间）。
    const lastAt = Date.parse(rule.lastDecayAt || rule.activatedAt || rule.createdAt) || 0;
    // 未到下一个衰减周期时跳过。
    if (lastAt <= 0 || nowMs < lastAt + intervalMs) continue;
    // 当前步进与权重（权重缺省 100）。
    const nextStep = (Number(rule.currentStep) || 0) + 1;
    const nextWeight = (Number(rule.weight) || 100) * factor;
    // 达到最大步进或权重趋近于零时归档退出。
    if (nextStep >= maxSteps || nextWeight < 1) {
      await archiveRule(rule.id, "decay", now);
      archived += 1;
      continue;
    }
    // 写回衰减后的权重与步进。
    db.run(
      `UPDATE optimizerActions SET weight = ?, currentStep = ?, lastDecayAt = ?, status = 'decaying', updatedAt = ?, version = version + 1 WHERE id = ?`,
      [nextWeight, nextStep, now, now, rule.id],
    );
    // 记录衰减事件。
    await recordRuleEvent(rule.id, "decayed", { step: nextStep, weight: nextWeight }, now);
    // decayed 计数加一。
    decayed += 1;
  }
  // 返回统计结果。
  return { decayed, archived };
}

// 按条件查询错误签名规则列表（供规则可视化/审计）。
export async function listErrorRules(options = {}) {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 过滤条件与参数。
  const clauses = [`matchType = 'error_signature'`];
  const params = [];
  // 状态过滤（支持单个或数组）。
  if (options.status) {
    // 数组用 IN 查询。
    if (Array.isArray(options.status)) {
      clauses.push(`status IN (${options.status.map(() => "?").join(",")})`);
      params.push(...options.status);
    } else {
      clauses.push(`status = ?`);
      params.push(options.status);
    }
  }
  // 供应商过滤。
  if (options.provider) {
    clauses.push(`provider = ?`);
    params.push(options.provider);
  }
  // 类别过滤。
  if (options.category) {
    clauses.push(`category = ?`);
    params.push(options.category);
  }
  // 限制数量。
  const limit = Math.min(500, Math.max(1, Number(options.limit) || 200));
  // 按更新时间倒序查询。
  const rows = db.all(`SELECT * FROM optimizerActions WHERE ${clauses.join(" AND ")} ORDER BY updatedAt DESC LIMIT ?`, [...params, limit]);
  // 返回规则列表。
  return rows.map(mapRule);
}

// 查询某条规则的生命周期事件列表（供详情页/审计）。
export async function listRuleEvents(ruleId, limit = 50) {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 限制返回数量。
  const safeLimit = Math.min(200, Math.max(1, Number(limit) || 50));
  // 按时间倒序查询。
  const rows = db.all(`SELECT * FROM optimizerRuleEvents WHERE ruleId = ? ORDER BY createdAt DESC, id DESC LIMIT ?`, [ruleId, safeLimit]);
  // 解析 payload 并返回。
  return rows.map((row) => ({ ...row, payload: parseJson(row.payloadJson, null) }));
}

// 按 ruleId 查询错误规则详情。
export async function getErrorRuleById(ruleId) {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 查询单条错误规则。
  const row = db.get(`SELECT * FROM optimizerActions WHERE id = ? AND matchType = 'error_signature'`, [ruleId]);
  // 返回规则对象。
  return mapRule(row);
}

// 写入一条错误事件记录（供 traceId 时间线审计；失败由调用方 fail-open）。
export async function insertErrorEvent(input = {}) {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 生成事件唯一 ID。
  const eventId = input.eventId || `evt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  // 写入事件行。
  db.run(
    `INSERT OR REPLACE INTO optimizerErrorEvents(eventId, traceId, requestId, provider, model, statusCode, rawLine, signature, matchedRuleId, category, confidence, extractedJson, decisionJson, createdAt)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      eventId,
      input.traceId || null,
      input.requestId || null,
      input.provider || null,
      input.model || null,
      Number(input.statusCode) || 0,
      input.rawLine || null,
      input.signature || null,
      input.matchedRuleId || null,
      input.category || null,
      Number.isFinite(Number(input.confidence)) ? Number(input.confidence) : null,
      stringifyJson(input.extracted),
      stringifyJson(input.decision),
      input.createdAt || new Date().toISOString(),
    ],
  );
  // 返回事件 ID。
  return eventId;
}

// 按 traceId 查询错误事件（供 traceId 时间线视图）。
export async function listErrorEventsByTraceId(traceId, limit = 200) {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 限制返回条数。
  const safeLimit = Math.min(500, Math.max(1, Number(limit) || 200));
  // 按时间正序查询并解析 JSON 列。
  const rows = db.all(`SELECT * FROM optimizerErrorEvents WHERE traceId = ? ORDER BY createdAt ASC LIMIT ?`, [traceId, safeLimit]);
  // 转换 JSON 字段后返回。
  return rows.map((row) => ({ ...row, extracted: parseJson(row.extractedJson, null), decision: parseJson(row.decisionJson, null) }));
}

// 读取实时匹配所需的活跃错误规则快照（active + decaying，按优先级排序交给匹配器）。
export async function listActiveErrorRules() {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 查询活跃/衰减中的错误签名规则。
  const rows = db.all(`SELECT * FROM optimizerActions WHERE matchType = 'error_signature' AND status IN ('active','decaying') ORDER BY updatedAt DESC`);
  // 转换并返回。
  return rows.map(mapRule);
}

// 记录规则最近一次实际冷却的截止时间与作用域，供进程重启后按真实冷却窗口恢复。
// 注意：这是「冷却截止时间」，不是规则生命周期 TTL。
export async function setRuleCooldownUntil(ruleId, cooldownUntil, now = new Date().toISOString(), details = {}) {
  // 缺少规则 ID 时无法定位行。
  if (!ruleId) return null;
  // 只接受明确作用域；未知作用域恢复时跳过，绝不升级成供应商级。
  const scope = details?.scope === "model" || details?.scope === "provider" ? details.scope : null;
  // 模型级冷却必须记录目标模型，否则无法重建 modelUntil 键。
  const model = scope === "model" && details?.model ? String(details.model) : null;
  // 获取数据库适配器。
  const db = await getAdapter();
  // 写入冷却截止时间、作用域与目标模型，并推进版本更新时间。
  db.run(
    `UPDATE optimizerActions SET cooldownUntil = ?, cooldownScope = ?, cooldownModel = ?, updatedAt = ? WHERE id = ?`,
    [cooldownUntil || null, scope, model, now, ruleId],
  );
  // 返回写入结果，调用方通常不需要等待细节。
  return { ok: true, ruleId, cooldownUntil: cooldownUntil || null, scope, model };
}

// 进程内命中计数缓存：ruleId → { hits, falsePositives, lastHitAt }，避免请求路径写 DB。
const hitCounters = new Map();

// 记录一次规则命中（仅内存累计，由 flushHitCounters 批量落库）。
export function recordRuleHit(ruleId, now = new Date().toISOString()) {
  // 无规则 id 直接忽略。
  if (!ruleId) return;
  // 读取或初始化计数。
  const item = hitCounters.get(ruleId) || { hits: 0, falsePositives: 0, lastHitAt: null };
  // 命中数加一。
  item.hits += 1;
  // 记录最近命中时间。
  item.lastHitAt = now;
  // 写回 Map。
  hitCounters.set(ruleId, item);
}

// 记录一次误伤（仅内存累计）。
export function recordRuleFalsePositive(ruleId, now = new Date().toISOString()) {
  // 无规则 id 直接忽略。
  if (!ruleId) return;
  // 读取或初始化计数。
  const item = hitCounters.get(ruleId) || { hits: 0, falsePositives: 0, lastHitAt: null };
  // 误伤数加一。
  item.falsePositives += 1;
  // 记录时间。
  item.lastHitAt = now;
  // 写回 Map。
  hitCounters.set(ruleId, item);
}

// 将内存命中计数批量刷入数据库并清空缓存。
export async function flushHitCounters() {
  // 快照当前计数后清空，避免并发写入丢增量。
  const entries = [...hitCounters.entries()];
  hitCounters.clear();
  // 无待刷数据直接返回。
  if (!entries.length) return { flushed: 0 };
  // 获取数据库适配器。
  const db = await getAdapter();
  // 逐条累加写回。
  for (const [ruleId, item] of entries) {
    db.run(
      `UPDATE optimizerActions SET hitCount = hitCount + ?, falsePositiveCount = falsePositiveCount + ?, lastHitAt = ? WHERE id = ?`,
      [item.hits, item.falsePositives, item.lastHitAt, ruleId],
    );
  }
  // 返回刷新条数。
  return { flushed: entries.length };
}

// 清空内存计数（测试用）。
export function resetHitCounters() {
  // 清空 Map。
  hitCounters.clear();
}
