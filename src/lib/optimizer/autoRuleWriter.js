// 自动规则写入：把模板/AI 归纳结果统一转成规则表入参，写入后立即刷新运行时快照。
import { upsertRule } from "./ruleRepository.js";
import { refreshOptimizerRuntime } from "@/sse/services/optimizerRuntime.js";

// 时间常量（毫秒）。
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

// avoid 类默认衰减：每 6 小时权重减半，3 步归零归档。
export const AVOID_DECAY = Object.freeze({ intervalMs: 6 * HOUR_MS, factor: 0.5, maxSteps: 3 });

// 各错误类别的默认生命周期；限流类也生成带 TTL 的 cooldown 规则，到期自动退出。
const RULE_LIFETIME = Object.freeze({
  auth_or_forbidden: { ttlMs: DAY_MS, maxTtlMs: 7 * DAY_MS },
  server_error: { ttlMs: DAY_MS, maxTtlMs: 7 * DAY_MS },
  transport: { ttlMs: HOUR_MS, maxTtlMs: DAY_MS },
  unknown: { ttlMs: DAY_MS, maxTtlMs: 7 * DAY_MS },
  // 短时限流：15 分钟内恢复，避免长期挂起。
  short_rate_limit: { ttlMs: 15 * 60 * 1000, maxTtlMs: 15 * 60 * 1000 },
  // 排队/并发限制：10 分钟。
  queue: { ttlMs: 10 * 60 * 1000, maxTtlMs: 10 * 60 * 1000 },
  // 配额耗尽：按上游恢复周期，最多 24 小时。
  quota_exhausted: { ttlMs: DAY_MS, maxTtlMs: DAY_MS },
});

// 把 TTL 夹取到类别上限内，至少 1 秒。
function clampTtl(value, maxTtlMs) {
  // 非法值返回 0，由调用方回退类别默认。
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return 0;
  return Math.min(Number(maxTtlMs) || numeric, Math.max(1000, Math.round(numeric)));
}

// 构造 upsertRule 入参：同 ruleKey 覆盖，高风险动作保持待审。
export function buildAutoRuleInput(candidate = {}, options = {}) {
  // 类别与动作统一小写，未知类别回退 unknown。
  const category = String(candidate.category || "unknown").toLowerCase();
  const action = String(candidate.action || "observe").toLowerCase();
  // 读取生命周期配置。
  const lifetime = RULE_LIFETIME[category] || RULE_LIFETIME.unknown;
  // 降权类统一按 24h 默认、7 天硬上限；其他动作沿用类别生命周期。
  const isAvoid = action === "avoid";
  const maxTtlMs = isAvoid ? 7 * DAY_MS : lifetime.maxTtlMs;
  // 上游 Retry-After/resetAt 换算出的窗口优先，但不得超过上限；降权类至少 24h。
  const ttlMs = clampTtl(candidate.ttlMs, maxTtlMs) || (isAvoid ? DAY_MS : lifetime.ttlMs);
  // avoid 类附加分段衰减；其他动作为空。
  const decayJson = isAvoid ? { ...AVOID_DECAY } : null;
  // 返回规则入参。
  return {
    provider: candidate.provider,
    category,
    action,
    signature: candidate.signature || null,
    matchJson: candidate.match || {},
    extractJson: candidate.extract || {},
    decayJson,
    ttlMs,
    maxTtlMs,
    // 降权规则保存写入前基线，到期按基线恢复而不是硬编码 100/active。
    baselineWeight: isAvoid ? (candidate.baselineWeight ?? candidate.weight ?? 100) : undefined,
    baselineStatus: isAvoid ? (candidate.baselineStatus || "active") : undefined,
    // 每次写入都重新起算冷却窗口，保证新信号立即生效。
    activatedAt: options.now || candidate.activatedAt || undefined,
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
    try {
      // 刷新失败必须如实返回，不能把“规则已落库但运行时未更新”伪装成成功。
      await refresh({ force: true });
    } catch (error) {
      // 返回明确失败原因，调用方据此记录 AI_PARSE/RULE_MISS 终态并重试。
      return { ok: false, reason: `refresh_failed: ${error?.message || "runtime refresh failed"}`, rule: result.rule || null, action: result.action || null };
    }
  }
  // 返回写入结果。
  return result;
}
