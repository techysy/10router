// 规则引擎运行时：规则快照缓存 + 错误事件评估（纯宿主层，失败 fail-open 不阻塞路由）。
import { normalizeErrorSignature } from "./errorSignature.js";
import { resolveBestRule } from "./ruleMatcher.js";
import { computeCooldownMs, getCooldownConfig } from "./cooldownPolicy.js";
import { listActiveErrorRules, recordRuleHit } from "./ruleRepository.js";
import { upsertUnknownSignature } from "@/lib/db/repos/unknownSignaturesRepo.js";
import { formatRuleEngineLine, shouldSampleRuleHit, shouldSampleRuleMiss, shouldSampleErrorEvent } from "./ruleEngineLog.js";

// 规则快照缓存，避免请求路径频繁读 DB。
let snapshot = { rules: [], loadedAt: 0 };

// 默认快照最大年龄（毫秒）。
const SNAPSHOT_MAX_AGE_MS = 30 * 1000;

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
  const decision = { action, category, ruleId: rule.ruleId, reason: "rule_matched", confidence: Number(rule.confidence) || 0 };
  // 只有 cooldown 动作计算冷却时长。
  if (action === "cooldown") {
    // 读取供应商+类别级冷却配置。
    const config = options.cooldownConfig || (await getCooldownConfig(rule.provider, category));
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
    // 匹配并按冲突优先级取最强规则。
    const { rule, conflicts } = resolveBestRule(rules, { ...normalized, headers: input.headers });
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
      return { matched: false, rule: null, decision: null, signature: normalized.signature, normalized, conflicts: [] };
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
    return { matched: true, rule, decision, signature: normalized.signature, normalized, conflicts };
  } catch (error) {
    // fail-open：规则引擎任何异常都不阻塞主路由。
    return { matched: false, rule: null, decision: null, failedOpen: true, error: error?.message || String(error) };
  }
}

// 清空规则快照缓存（测试或规则变更后调用）。
export function resetRuleSnapshot() {
  // 重置缓存。
  snapshot = { rules: [], loadedAt: 0 };
}
