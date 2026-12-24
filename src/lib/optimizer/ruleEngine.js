// 规则引擎运行时：规则快照缓存 + 错误事件评估（纯宿主层，失败 fail-open 不阻塞路由）。
import { normalizeErrorSignature } from "./errorSignature.js";
import { resolveBestRule } from "./ruleMatcher.js";
import { computeCooldownMs, getCooldownConfig } from "./cooldownPolicy.js";
import { listActiveErrorRules, recordRuleHit, insertErrorEvent, setRuleCooldownUntil } from "./ruleRepository.js";
import { upsertUnknownSignature, getUnknownSignature, bumpUnknownSignatureAttempt } from "@/lib/db/repos/unknownSignaturesRepo.js";
import { formatRuleEngineLine, shouldSampleRuleHit, shouldSampleRuleMiss, shouldSampleErrorEvent } from "./ruleEngineLog.js";

// 规则快照缓存，避免请求路径频繁读 DB。
let snapshot = { rules: [], loadedAt: 0 };

// 默认快照最大年龄（毫秒）。
const SNAPSHOT_MAX_AGE_MS = 30 * 1000;

// 计算 COOLDOWN_SET 日志里的实际到期时间。
// 模型级冷却只写 modelUntil，顶层 expiresAt 会保留旧值（通常是 0），直接 new Date(0)
// 会打印 1970-01-01T00:00:00.000Z；此时用 观测时间 + 本次冷却时长 得到真实到期时间。
export function resolveCooldownExpiresAt(cooldown = {}, fallbackCooldownMs = 0) {
  // 模型级冷却优先用 观察时间 + 本次模型窗口时长，避免读到旧的 provider 级 expiresAt。
  const observedAt = Number(cooldown?.lastRateLimitAt);
  const durationMs = Number(cooldown?.cooldownMs) || Number(fallbackCooldownMs) || 0;
  const computed = Number.isFinite(observedAt) && observedAt > 0 && durationMs > 0 ? observedAt + durationMs : 0;
  // 模型级冷却即使保留了旧的 provider expiresAt，也必须按本次模型窗口计算。
  if (String(cooldown?.lastScope || "") === "model" && computed > 0) return computed;
  // 供应商级冷却直接取顶层字段。
  const direct = Number(cooldown?.expiresAt);
  if (Number.isFinite(direct) && direct > 0) return direct;
  // 顶部 expiresAt 缺失时用同一计算公式兜底。
  if (computed > 0) return computed;
  // 无法计算时返回 0，由调用方省略该字段而不是打印 1970。
  return 0;
}

// 构造 COOLDOWN_SET 的统一日志字段，避免两处调用点再次写错到期时间。
export function buildCooldownLogFields({ cooldown = null, decision = null } = {}) {
  // 实际到期时间优先取记录，其次用决策时长兜底。
  const expiresAtMs = resolveCooldownExpiresAt(cooldown, decision?.cooldownMs);
  // 返回日志字段；无法计算时省略 expiresAt。
  return {
    cooldownMs: cooldown?.cooldownMs || decision?.cooldownMs,
    source: cooldown?.source || decision?.reason,
    expiresAt: expiresAtMs > 0 ? new Date(expiresAtMs).toISOString() : undefined,
  };
}

// 强制刷新规则快照并写回缓存。
export async function refreshRuleSnapshot(nowMs = Date.now()) {
  // 加载活跃错误规则。
  const rules = await listActiveErrorRules();
  // 写回缓存。
  snapshot = { rules, loadedAt: nowMs };
  // 返回快照。
  return snapshot;
}

// 读取当前缓存的规则快照（只读）。
export function getCachedRuleSnapshot() {
  // 返回当前快照引用。
  return snapshot;
}

// 读取规则快照：超龄时刷新，刷新失败时保留旧快照。
export async function getRuleSnapshot(options = {}) {
  // 快照最大年龄可由调用方覆盖。
  const maxAgeMs = Number(options.maxAgeMs) || SNAPSHOT_MAX_AGE_MS;
  // 当前时间。
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  // 缓存新鲜时直接返回。
  if (snapshot.loadedAt && nowMs - snapshot.loadedAt <= maxAgeMs) return snapshot;
  // 尝试刷新；失败时保留旧快照（fail-open）。
  return refreshRuleSnapshot(nowMs).catch(() => snapshot);
}

// 计算命中规则的决策（cooldown 走 category 分封顶参数；其余动作原样返回）。
export async function buildRuleDecision(rule, normalized, options = {}) {
  // 规则动作与类别。
  const action = rule.action || rule.type || "observe";
  const category = rule.category || "unknown";
  // 基础决策。
  const decision = { action, category, ruleId: rule.ruleId, reason: "rule_matched", confidence: Number(rule.confidence) || 0, source: "rule" };
  // 只有 cooldown 动作计算冷却时长。
  if (action === "cooldown") {
    // 单条规则的用户冷却覆盖优先于 provider+category 配置。
    const overrideMs = Number(rule.cooldownMs) || 0;
    const config = overrideMs > 0
      ? { provider: rule.provider, category, baseSeconds: overrideMs / 1000, retryAfterMaxSeconds: overrideMs / 1000, maxSeconds: overrideMs / 1000, backoffMultiplier: 1, source: "rule_override" }
      : (options.cooldownConfig || (await getCooldownConfig(rule.provider, category)));
    // 计算冷却时长。
    const computed = computeCooldownMs({
      category,
      extracted: normalized.extracted,
      config,
      attempt: Number(options.attempt) || 0,
      nowMs: options.nowMs,
    });
    // 写入决策。
    decision.cooldownMs = computed.cooldownMs;
    decision.reason = computed.reason;
  }
  // 返回决策。
  return decision;
}

// 评估一次错误事件：归一化 → 规则匹配 → 决策/未知队列 → 日志采样，全程 fail-open。
export async function evaluateErrorEvent(input = {}) {
  try {
    // 归一化错误签名与提取参数。
    const normalized = normalizeErrorSignature(input);
    // 事件时间（毫秒，可注入）。
    const nowMs = Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
    // 日志时间 ISO。
    const nowIso = input.now || new Date(nowMs).toISOString();
    // 取得规则快照（可注入规则跳过 DB）。
    const rules = Array.isArray(input.rules) ? input.rules : (await getRuleSnapshot({ nowMs })).rules;
    // 匹配并按冲突优先级取最强规则；模型级规则需要事件模型参与匹配。
    const { rule, conflicts } = resolveBestRule(rules, { ...normalized, headers: input.headers, model: input.model });
    // 公共日志字段。
    const baseLog = {
      traceId: input.traceId,
      requestId: input.requestId,
      provider: normalized.providerCanonical,
      model: input.model,
      status: normalized.status,
      sig: normalized.signature,
      retryAfterMs: normalized.extracted.retryAfterMs || undefined,
      resetAtMs: normalized.extracted.resetAtMs || undefined,
    };
    // 未命中：入未知队列并采样记录日志。
    if (!rule) {
      // 入队失败不影响主流程。
      await upsertUnknownSignature({
        signature: normalized.signature,
        provider: normalized.providerCanonical,
        statusCode: normalized.status,
        rawLine: input.rawLine,
        now: nowIso,
      }).catch(() => null);
      // 采样输出 RULE_MISS 日志。
      if (shouldSampleRuleMiss(normalized.signature, nowMs)) console.log(formatRuleEngineLine("RULE_MISS", { ...baseLog, category: "unknown" }));
      // 采样输出 ERROR_EVENT 日志。
      if (shouldSampleErrorEvent(normalized.signature, nowMs)) console.log(formatRuleEngineLine("ERROR_EVENT", baseLog));
      // 返回未命中结果。
      return { matched: false, rule: null, decision: null, signature: normalized.signature, normalized, conflicts: [], source: "none" };
    }
    // 命中：计算动作决策。
    const decision = await buildRuleDecision(rule, normalized, { nowMs, attempt: input.attempt, cooldownConfig: input.cooldownConfig });
    // 内存累计命中计数（30s 批量刷盘由调度器负责）。
    recordRuleHit(rule.ruleId, nowIso);
    // 采样输出 RULE_HIT 日志。
    if (shouldSampleRuleHit(rule.ruleId, nowMs)) {
      console.log(formatRuleEngineLine("RULE_HIT", { ...baseLog, ruleId: rule.ruleId, category: decision.category, action: decision.action, cooldownMs: decision.cooldownMs }));
    }
    // 采样输出 ERROR_EVENT 日志。
    if (shouldSampleErrorEvent(normalized.signature, nowMs)) {
      console.log(formatRuleEngineLine("ERROR_EVENT", { ...baseLog, ruleId: rule.ruleId, category: decision.category, confidence: decision.confidence }));
    }
    // 返回命中结果。
    return { matched: true, rule, decision, signature: normalized.signature, normalized, conflicts, source: "rule" };
  } catch (error) {
    // fail-open：规则引擎任何异常都不阻塞主路由。
    return { matched: false, rule: null, decision: null, failedOpen: true, source: "failed_open", error: error?.message || String(error) };
  }
}

// 处理请求路径引擎层回传的规则评估结果：持久化命中/未知签名/错误事件并输出采样日志。
export async function handleRuleEngineOutcome(payload = {}) {
  try {
    // 解构输入与评估结果。
    const { input = {}, result } = payload || {};
    // 缺少结果直接返回。
    if (!result) return;
    // 事件时间（毫秒，可注入）。
    const nowMs = Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
    // 事件时间 ISO。
    const nowIso = input.now || new Date(nowMs).toISOString();
    // 归一化结果优先复用引擎返回值。
    const normalized = result.normalized || normalizeErrorSignature(input);
    // 公共日志字段。
    const baseLog = {
      traceId: input.traceId,
      requestId: input.requestId,
      provider: normalized.providerCanonical,
      model: input.model,
      status: normalized.status,
      sig: normalized.signature,
      retryAfterMs: normalized.extracted.retryAfterMs || undefined,
      resetAtMs: normalized.extracted.resetAtMs || undefined,
    };
    // 自动分类器兜底：引擎没有命中规则对象，但已产出 source=auto 的冷却决策。
    const autoDecision = !result.matched && result.decision?.source === "auto" ? result.decision : null;
    // 自动分类命中：按命中语义记录日志与冷却，避免再入未知队列/AI 解析。
    if (autoDecision) {
      // 用 auto:<category> 作为虚拟 ruleId，便于日志与采样区分。
      const ruleId = `auto:${autoDecision.category || "unknown"}`;
      // 采样输出 RULE_HIT 日志。
      if (shouldSampleRuleHit(ruleId, nowMs)) {
        console.log(formatRuleEngineLine("RULE_HIT", { ...baseLog, ruleId, category: autoDecision.category, action: autoDecision.action, cooldownMs: autoDecision.cooldownMs }));
      }
      // 采样输出 ERROR_EVENT 日志。
      if (shouldSampleErrorEvent(normalized.signature, nowMs)) {
        console.log(formatRuleEngineLine("ERROR_EVENT", { ...baseLog, ruleId, category: autoDecision.category, confidence: autoDecision.confidence }));
      }
      // 冷却已写入供应商状态时输出 COOLDOWN_SET 日志。
      if (result.cooldown && Number(autoDecision.cooldownMs) > 0) {
        console.log(formatRuleEngineLine("COOLDOWN_SET", {
          ...baseLog,
          ruleId,
          category: autoDecision.category,
          action: autoDecision.action,
          ...buildCooldownLogFields({ cooldown: result.cooldown, decision: autoDecision }),
        }));
      }
    } else if (!result.failedOpen && (!result.matched || !result.rule)) {
      // 未知签名入队失败不影响主流程。
      await upsertUnknownSignature({
        signature: normalized.signature,
        provider: normalized.providerCanonical,
        statusCode: normalized.status,
        rawLine: input.rawText || input.rawLine,
        now: nowIso,
      }).catch(() => null);
      // 采样输出 RULE_MISS 日志。
      if (shouldSampleRuleMiss(normalized.signature, nowMs)) console.log(formatRuleEngineLine("RULE_MISS", { ...baseLog, category: "unknown" }));
      // 采样输出 ERROR_EVENT 日志。
      if (shouldSampleErrorEvent(normalized.signature, nowMs)) console.log(formatRuleEngineLine("ERROR_EVENT", baseLog));
      // 未命中立即异步触发实时解析：不 await，不阻塞当前请求；同签名单飞由解析器负责。
      import("./realtimeRuleParser.js")
        .then((mod) => mod.triggerRealtimeParse({
          normalized,
          signature: normalized.signature,
          provider: normalized.providerCanonical,
          status: normalized.status,
          rawText: input.rawText || input.rawLine || "",
          samples: [input.rawText || input.rawLine].filter(Boolean),
          traceId: input.traceId,
          requestId: input.requestId,
          model: input.model,
          nowMs,
        }, {
          // 从未知签名表读回尝试次数，跨重启继续累计。
          loadAttemptRecord: (signature) => getUnknownSignature(signature).then((row) => (row ? {
            aiAttemptCount: row.aiAttemptCount,
            lastAiAttemptAt: row.lastAiAttemptAt,
            queueStatus: row.queueStatus,
          } : null)).catch(() => null),
          // 每次尝试后写回次数、时间与队列状态（到上限标记 exhausted）。
          saveAttempt: (signature, details) => bumpUnknownSignatureAttempt(signature, details).catch(() => null),
        }))
        .catch(() => null);
    } else {
      // 命中规则：内存累计命中计数（30s 批量刷盘）。
      const rule = result.rule;
      const decision = result.decision || {};
      const ruleId = rule.ruleId || rule.id;
      if (ruleId) recordRuleHit(ruleId, nowIso);
      // 采样输出 RULE_HIT 日志。
      if (ruleId && shouldSampleRuleHit(ruleId, nowMs)) {
        console.log(formatRuleEngineLine("RULE_HIT", { ...baseLog, ruleId, category: decision.category, action: decision.action, cooldownMs: decision.cooldownMs }));
      }
      // 采样输出 ERROR_EVENT 日志。
      if (shouldSampleErrorEvent(normalized.signature, nowMs)) {
        console.log(formatRuleEngineLine("ERROR_EVENT", { ...baseLog, ruleId, category: decision.category, confidence: decision.confidence }));
      }
      // 冷却已写入供应商状态时输出 COOLDOWN_SET 日志。
      if (result.cooldown && Number(decision.cooldownMs) > 0) {
        console.log(formatRuleEngineLine("COOLDOWN_SET", {
          ...baseLog,
          ruleId,
          category: decision.category,
          action: decision.action,
          ...buildCooldownLogFields({ cooldown: result.cooldown, decision }),
        }));
        // 记录规则最近一次实际冷却截止时间与作用域，供进程重启后按真实窗口恢复；
        // 不能用规则 TTL 代替冷却时长（P0-2），也不能把模型级冷却升级为供应商级（第三轮确认 1）。
        const cooldownUntilMs = Number(result.cooldown.lastRateLimitAt || 0) + Number(result.cooldown.cooldownMs || decision.cooldownMs || 0);
        if (ruleId && cooldownUntilMs > 0) {
          await setRuleCooldownUntil(ruleId, new Date(cooldownUntilMs).toISOString(), new Date().toISOString(), {
            scope: decision.scope || result.cooldown.lastScope || "provider",
            model: decision.model || null,
          }).catch(() => null);
        }
      }
    }
    // 写入错误事件表供 traceId 时间线查询。
    await insertErrorEvent({
      traceId: input.traceId,
      requestId: input.requestId,
      provider: normalized.providerCanonical,
      model: input.model,
      statusCode: normalized.status,
      rawLine: input.rawText || input.rawLine || null,
      signature: normalized.signature,
      matchedRuleId: result.rule?.ruleId || result.rule?.id || (result.decision?.source === "auto" ? `auto:${result.decision.category || "unknown"}` : null),
      category: result.decision?.category || null,
      confidence: result.decision?.confidence,
      extracted: normalized.extracted,
      decision: result.decision || null,
      createdAt: nowIso,
    }).catch(() => null);
  } catch {
    // fail-open：审计持久化失败不影响请求主流程。
  }
}

// 清空规则快照缓存（测试或规则变更后调用）。
export function resetRuleSnapshot() {
  // 重置缓存。
  snapshot = { rules: [], loadedAt: 0 };
}
