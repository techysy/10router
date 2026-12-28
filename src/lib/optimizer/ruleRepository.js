// 规则仓储：optimizerActions 上 error_signature 语义的 upsert / 归档 / 退出冷却期 / 命中计数刷盘。
import { randomUUID } from "node:crypto";
import { getAdapter } from "@/lib/db/driver.js";
import { parseJson, stringifyJson } from "@/lib/db/helpers/jsonCol.js";
import { formatRuleEngineLine } from "./ruleEngineLog.js";
import { isBuiltinRuleId, isSupportedCategory } from "./builtinRules.js";

// 规则管理允许的动作：只开放用户可以安全理解的 cooldown/avoid。
export const RULE_ACTIONS = Object.freeze(["avoid", "cooldown"]);

// 规则管理允许的作用域。
export const RULE_SCOPES = Object.freeze(["provider", "model"]);

// 单条冷却覆盖的夹取范围：1 秒到 24 小时。
export const COOLDOWN_MIN_MS = 1000;
export const COOLDOWN_MAX_MS = 24 * 60 * 60 * 1000;

// 把用户输入的冷却时长夹取到安全范围；非法值返回 null。
export function clampCooldownMs(value) {
  // 空值与非法值都表示“不覆盖”。
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return null;
  // 取整并按 1s–24h 夹取。
  return Math.min(COOLDOWN_MAX_MS, Math.max(COOLDOWN_MIN_MS, Math.round(numeric)));
}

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
    // 启停开关缺省视为启用，兼容旧库新增列前的历史行。
    enabled: row.enabled == null ? true : Number(row.enabled) !== 0,
    // 单条冷却覆盖；为空表示按类别默认配置计算。
    cooldownMs: row.cooldownMs == null ? null : Number(row.cooldownMs),
    // 人工编辑前的管理字段快照（恢复默认用）。
    defaults: parseJson(row.defaultsJson, null),
    // 数据库中的规则均可编辑/删除；内置 auto:* 规则由虚拟目录提供，不会出现在这里。
    builtin: false,
    editable: true,
    deletable: true,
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
        ttlMs, maxTtlMs, cooldownMs, activatedAt, hitCount, falsePositiveCount, source, namespace, confidence, baselineWeight, baselineStatus, version, currentStep
      ) VALUES(?, ?, 'error_rule', 'provider', ?, ?, ?, ?, 'error_signature', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?, 1, 0)`,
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
        // 单条冷却覆盖只在显式提供时写入，否则按类别默认配置计算。
        input.cooldownMs != null ? Number(input.cooldownMs) : null,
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

// 规则管理字段快照：首次人工编辑前写入，供“恢复默认”回滚。
function pickManagementFields(rule) {
  return {
    action: rule.action || null,
    cooldownMs: rule.cooldownMs == null ? null : Number(rule.cooldownMs),
    category: rule.category || null,
    scope: String(rule.scope || "").toLowerCase() === "model" ? "model" : "provider",
    model: rule.model || null,
    provider: rule.provider || null,
    enabled: rule.enabled !== false,
    ttlMs: rule.ttlMs == null ? null : Number(rule.ttlMs),
    maxTtlMs: rule.maxTtlMs == null ? null : Number(rule.maxTtlMs),
  };
}

// 管理事件统一带操作者与时间，满足“谁、什么时候、改了什么”的审计要求。
function managementAuditPayload(actor, extra = {}) {
  return { actor: actor || "dashboard", at: new Date().toISOString(), ...extra };
}

// 单条规则停用/启用：停用后不进入请求快照；启用已归档规则时恢复为 active。
export async function setRuleEnabled(ruleId, enabled, options = {}) {
  // 内置 auto:* 模板不可停用/启用。
  if (isBuiltinRuleId(ruleId)) return { ok: false, reason: "builtin_protected" };
  // 获取数据库适配器。
  const db = await getAdapter();
  // 读取当前规则。
  const existing = await getErrorRuleById(ruleId);
  // 不存在返回。
  if (!existing) return { ok: false, reason: "not_found" };
  // 归一化布尔值。
  const nextEnabled = enabled === true || enabled === 1 || enabled === "1" || enabled === "true";
  // 已处于目标状态时幂等返回。
  if (existing.enabled === nextEnabled && !(nextEnabled && existing.status === "archived")) {
    return { ok: true, rule: existing, unchanged: true };
  }
  // 当前时间。
  const now = options.now || new Date().toISOString();
  // 启用已归档规则时恢复为 active，并清掉旧的冷却截止时间，避免恢复后立刻被旧窗口挡住。
  if (nextEnabled && existing.status === "archived") {
    db.run(
      `UPDATE optimizerActions SET enabled = 1, status = 'active', archivedAt = NULL, archiveReason = NULL, activatedAt = ?, cooldownUntil = NULL, cooldownScope = NULL, cooldownModel = NULL, updatedAt = ?, version = version + 1 WHERE id = ?`,
      [now, now, ruleId],
    );
  } else {
    db.run(`UPDATE optimizerActions SET enabled = ?, updatedAt = ?, version = version + 1 WHERE id = ?`, [nextEnabled ? 1 : 0, now, ruleId]);
  }
  // 记录启停审计。
  await recordRuleEvent(ruleId, nextEnabled ? "enabled" : "disabled", managementAuditPayload(options.actor, {
    previousEnabled: existing.enabled,
    enabled: nextEnabled,
    previousStatus: existing.status,
  }), now);
  // 返回最新规则。
  return { ok: true, rule: await getErrorRuleById(ruleId) };
}

// 安全编辑规则：动作/冷却/类别/作用域/provider/model；冷却按 1s–24h 夹取。
export async function updateErrorRule(ruleId, patch = {}, options = {}) {
  // 内置 auto:* 模板不可编辑。
  if (isBuiltinRuleId(ruleId)) return { ok: false, reason: "builtin_protected" };
  // 获取数据库适配器。
  const db = await getAdapter();
  // 读取当前规则。
  const existing = await getErrorRuleById(ruleId);
  // 不存在返回。
  if (!existing) return { ok: false, reason: "not_found" };
  // 目标动作只允许 cooldown/avoid。
  const action = patch.action !== undefined ? String(patch.action) : existing.action;
  if (!RULE_ACTIONS.includes(action)) return { ok: false, reason: "invalid_action" };
  // 目标作用域。
  const scope = patch.scope !== undefined ? String(patch.scope) : (String(existing.scope || "").toLowerCase() === "model" ? "model" : "provider");
  if (!RULE_SCOPES.includes(scope)) return { ok: false, reason: "invalid_scope" };
  // 目标 provider。
  const provider = patch.provider !== undefined ? String(patch.provider || "").trim() : existing.provider;
  if (!provider) return { ok: false, reason: "invalid_provider" };
  // 目标类别。
  const category = patch.category !== undefined ? String(patch.category) : existing.category;
  if (!isSupportedCategory(category)) return { ok: false, reason: "invalid_category" };
  // 模型级作用域必须指定模型；供应商级清空模型。
  const model = scope === "model"
    ? String(patch.model !== undefined ? patch.model : (existing.model || "")).trim()
    : null;
  if (scope === "model" && !model) return { ok: false, reason: "invalid_model" };
  // 冷却时长：显式空值表示清除覆盖，其余按范围夹取。
  let cooldownMs = existing.cooldownMs;
  if (Object.prototype.hasOwnProperty.call(patch, "cooldownMs")) {
    if (patch.cooldownMs == null || patch.cooldownMs === "") {
      cooldownMs = null;
    } else {
      cooldownMs = clampCooldownMs(patch.cooldownMs);
      if (cooldownMs == null) return { ok: false, reason: "invalid_cooldown" };
    }
  }
  // 计算新的幂等键；provider/category 变化时同步更新，避免同一槽位出现两条活跃规则。
  const namespace = existing.namespace || "auto";
  const ruleKey = buildRuleKey({ namespace, provider, category });
  if (ruleKey !== existing.ruleKey) {
    const conflict = db.get(
      `SELECT id FROM optimizerActions WHERE ruleKey = ? AND id <> ? AND status IN ('active','decaying','pending_review') LIMIT 1`,
      [ruleKey, ruleId],
    );
    if (conflict) return { ok: false, reason: "rule_key_conflict" };
  }
  // avoid 动作的阻断时长由 TTL 驱动，编辑冷却时同步 TTL。
  let ttlMs = existing.ttlMs;
  let maxTtlMs = existing.maxTtlMs;
  if (action === "avoid" && cooldownMs != null) {
    ttlMs = cooldownMs;
    maxTtlMs = cooldownMs;
  }
  // 首次编辑前保存默认值快照。
  const defaultsJson = existing.defaultsJson || stringifyJson(pickManagementFields(existing));
  // 当前时间。
  const now = options.now || new Date().toISOString();
  // 写回可管理字段。
  db.run(
    `UPDATE optimizerActions SET action = ?, category = ?, provider = ?, scope = ?, model = ?, cooldownMs = ?, ttlMs = ?, maxTtlMs = ?, ruleKey = ?, defaultsJson = ?, updatedAt = ?, version = version + 1 WHERE id = ?`,
    [action, category, provider, scope, model, cooldownMs, ttlMs, maxTtlMs, ruleKey, defaultsJson, now, ruleId],
  );
  // 记录编辑审计：保留修改前后字段。
  const before = pickManagementFields(existing);
  const updated = await getErrorRuleById(ruleId);
  const after = pickManagementFields(updated);
  const changes = {};
  for (const key of Object.keys(after)) {
    if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) changes[key] = { before: before[key], after: after[key] };
  }
  await recordRuleEvent(ruleId, "edited", managementAuditPayload(options.actor, { changes }), now);
  // 返回最新规则。
  return { ok: true, rule: updated };
}

// 恢复默认：把首次编辑前的管理字段快照写回，并重新启用规则。
export async function restoreRuleDefaults(ruleId, options = {}) {
  // 内置 auto:* 模板没有可恢复的用户编辑。
  if (isBuiltinRuleId(ruleId)) return { ok: false, reason: "builtin_protected" };
  // 获取数据库适配器。
  const db = await getAdapter();
  // 读取当前规则。
  const existing = await getErrorRuleById(ruleId);
  // 不存在返回。
  if (!existing) return { ok: false, reason: "not_found" };
  // 没有编辑快照时无默认值可恢复。
  const defaults = existing.defaults;
  if (!defaults) return { ok: false, reason: "no_customization", rule: existing };
  // 恢复后的幂等键。
  const provider = defaults.provider || existing.provider;
  const category = defaults.category || existing.category;
  const namespace = existing.namespace || "auto";
  const ruleKey = buildRuleKey({ namespace, provider, category });
  if (ruleKey !== existing.ruleKey) {
    const conflict = db.get(
      `SELECT id FROM optimizerActions WHERE ruleKey = ? AND id <> ? AND status IN ('active','decaying','pending_review') LIMIT 1`,
      [ruleKey, ruleId],
    );
    if (conflict) return { ok: false, reason: "rule_key_conflict" };
  }
  // 当前时间。
  const now = options.now || new Date().toISOString();
  // 恢复默认字段并清空快照；已归档规则同时恢复为 active。
  db.run(
    `UPDATE optimizerActions SET action = ?, category = ?, provider = ?, scope = ?, model = ?, cooldownMs = ?, ttlMs = ?, maxTtlMs = ?, ruleKey = ?, enabled = 1, defaultsJson = NULL, status = CASE WHEN status = 'archived' THEN 'active' ELSE status END, archivedAt = CASE WHEN status = 'archived' THEN NULL ELSE archivedAt END, archiveReason = CASE WHEN status = 'archived' THEN NULL ELSE archiveReason END, updatedAt = ?, version = version + 1 WHERE id = ?`,
    [
      defaults.action || existing.action,
      category,
      provider,
      defaults.scope || "provider",
      defaults.model || null,
      defaults.cooldownMs == null ? null : Number(defaults.cooldownMs),
      defaults.ttlMs == null ? null : Number(defaults.ttlMs),
      defaults.maxTtlMs == null ? null : Number(defaults.maxTtlMs),
      ruleKey,
      now,
      ruleId,
    ],
  );
  // 记录恢复默认审计。
  await recordRuleEvent(ruleId, "restored_defaults", managementAuditPayload(options.actor, { defaults }), now);
  // 返回最新规则。
  return { ok: true, rule: await getErrorRuleById(ruleId) };
}

// 单条删除：硬删除规则行，但先写审计事件保留被删快照。
export async function deleteErrorRule(ruleId, options = {}) {
  // 内置 auto:* 模板禁止删除。
  if (isBuiltinRuleId(ruleId)) return { ok: false, reason: "builtin_protected" };
  // 获取数据库适配器。
  const db = await getAdapter();
  // 读取当前规则。
  const existing = await getErrorRuleById(ruleId);
  // 不存在返回。
  if (!existing) return { ok: false, reason: "not_found" };
  // 当前时间。
  const now = options.now || new Date().toISOString();
  // 先写删除审计，再删行；审计里保留完整管理字段与命中统计。
  await recordRuleEvent(ruleId, "deleted", managementAuditPayload(options.actor, {
    rule: pickManagementFields(existing),
    source: existing.source || null,
    namespace: existing.namespace || null,
    status: existing.status || null,
    hitCount: existing.hitCount,
    lastHitAt: existing.lastHitAt || null,
    createdAt: existing.createdAt || null,
  }), now);
  // 执行删除。
  db.run(`DELETE FROM optimizerActions WHERE id = ?`, [ruleId]);
  // 返回被删除的规则快照。
  return { ok: true, rule: existing };
}

// 一键清空学习规则：删除模板/实时解析/AI 生成的错误规则，保留用户规则与内置 auto:* 模板。
export async function clearLearnedErrorRules(options = {}) {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 先读出待删除规则，逐条写审计；内置 id 前缀在 SQL 层再兜底排除。
  const rows = db.all(
    `SELECT * FROM optimizerActions WHERE matchType = 'error_signature' AND COALESCE(namespace, 'auto') <> 'user' AND id NOT LIKE 'auto:%'`,
  ).map(mapRule);
  // 当前时间。
  const now = options.now || new Date().toISOString();
  // 逐条记录清空审计。
  for (const rule of rows) {
    await recordRuleEvent(rule.ruleId, "cleared", managementAuditPayload(options.actor, {
      rule: pickManagementFields(rule),
      source: rule.source || null,
      namespace: rule.namespace || null,
      hitCount: rule.hitCount,
    }), now);
  }
  // 删除学习规则。
  db.run(`DELETE FROM optimizerActions WHERE matchType = 'error_signature' AND COALESCE(namespace, 'auto') <> 'user' AND id NOT LIKE 'auto:%'`);
  // 返回删除数量与 id，供运行时清理冷却状态。
  return { ok: true, deleted: rows.length, ruleIds: rows.map((rule) => rule.ruleId) };
}

// 查询最近的管理审计事件（编辑/启停/删除/清空/恢复默认）。
export async function listManagementEvents(limit = 100) {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 限制返回数量。
  const safeLimit = Math.min(500, Math.max(1, Number(limit) || 100));
  // 按时间倒序查询管理事件。
  const rows = db.all(
    `SELECT * FROM optimizerRuleEvents WHERE eventType IN ('edited','enabled','disabled','deleted','cleared','restored_defaults') ORDER BY createdAt DESC, id DESC LIMIT ?`,
    [safeLimit],
  );
  // 解析 payload 后返回。
  return rows.map((row) => ({ ...row, payload: parseJson(row.payloadJson, null) }));
}

// 按 matchedRuleId 聚合内置 auto:* 规则的命中次数与最后命中时间。
export async function getBuiltinRuleEventStats() {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 聚合错误事件表中的内置规则命中。
  const rows = db.all(
    `SELECT matchedRuleId AS ruleId, COUNT(*) AS hits, MAX(createdAt) AS lastHitAt FROM optimizerErrorEvents WHERE matchedRuleId LIKE 'auto:%' GROUP BY matchedRuleId`,
  );
  // 转换为映射表。
  const stats = {};
  for (const row of rows) stats[row.ruleId] = { hits: Number(row.hits) || 0, lastHitAt: row.lastHitAt || null };
  // 返回统计。
  return stats;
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

// 读取实时匹配所需的活跃错误规则快照（active + decaying 且未被用户停用）。
export async function listActiveErrorRules() {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 查询活跃/衰减中的错误签名规则；enabled=0 的规则不得进入请求路径。
  const rows = db.all(`SELECT * FROM optimizerActions WHERE matchType = 'error_signature' AND status IN ('active','decaying') AND COALESCE(enabled, 1) = 1 ORDER BY updatedAt DESC`);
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
