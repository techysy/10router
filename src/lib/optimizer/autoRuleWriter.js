// 自动规则写入：把模板/AI 归纳结果统一转成规则表入参，写入后立即刷新运行时快照。
import { upsertRule } from "./ruleRepository.js";
import { refreshOptimizerRuntime } from "@/sse/services/optimizerRuntime.js";

// 时间常量（毫秒）。
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

// avoid 类默认衰减：每 6 小时权重减半，3 步归零归档。
export const AVOID_DECAY = Object.freeze({ intervalMs: 6 * HOUR_MS, factor: 0.5, maxSteps: 3 });

// 各错误类别的默认生命周期；限流类不落持久规则，这里给 0 仅作兜底。
const RULE_LIFETIME = Object.freeze({
  auth_or_forbidden: { ttlMs: DAY_MS, maxTtlMs: 7 * DAY_MS },
  server_error: { ttlMs: DAY_MS, maxTtlMs: 7 * DAY_MS },
  transport: { ttlMs: HOUR_MS, maxTtlMs: DAY_MS },
  unknown: { ttlMs: DAY_MS, maxTtlMs: 7 * DAY_MS },
  short_rate_limit: { ttlMs: 0, maxTtlMs: 0 },
  queue: { ttlMs: 0, maxTtlMs: 0 },
  quota_exhausted: { ttlMs: 0, maxTtlMs: 0 },
});

// 构造 upsertRule 入参：同 ruleKey 覆盖，高风险动作保持待审。
export function buildAutoRuleInput(candidate = {}, options = {}) {
  // 类别与动作统一小写，未知类别回退 unknown。
  const category = String(candidate.category || "unknown").toLowerCase();
  const action = String(candidate.action || "observe").toLowerCase();
  // 读取生命周期配置。
  const lifetime = RULE_LIFETIME[category] || RULE_LIFETIME.unknown;
  // avoid 类附加分段衰减；其他动作为空。
  const decayJson = action === "avoid" ? { ...AVOID_DECAY } : null;
  // 返回规则入参。
  return {
    provider: candidate.provider,
    category,
    action,
    signature: candidate.signature || null,
    matchJson: candidate.match || {},
    extractJson: candidate.extract || {},
    decayJson,
    ttlMs: lifetime.ttlMs,
    maxTtlMs: lifetime.maxTtlMs,
    source: options.source || candidate.source || "auto",
    namespace: "auto",
    confidence: candidate.confidence,
    status: action === "exclude" || action === "excludeall" ? "pending_review" : "active",
    evidenceJson: {
      signature: candidate.signature || null,
      source: options.source || candidate.source || "auto",
      reason: candidate.reason ? String(candidate.reason).slice(0, 500) : null,
    },
    now: options.now,
  };
}

// 写入自动规则；成功时立即刷新请求路径快照，失败返回原因。
export async function persistAutoRule(candidate = {}, options = {}) {
  // 允许测试注入仓储与刷新函数。
  const upsert = options.upsertRule || upsertRule;
  const refresh = options.refreshRuntime || refreshOptimizerRuntime;
  // 写入规则（同 ruleKey 覆盖，version+1）。
  const result = await upsert(buildAutoRuleInput(candidate, options));
  // 只有写入成功才刷新快照，避免无效刷新。
  if (result?.ok) {
    await Promise.resolve(refresh({ force: true })).catch(() => null);
  }
  // 返回写入结果。
  return result;
}
