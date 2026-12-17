// 限流冷却策略：category 分封顶 + provider/category 级参数覆盖 + 冷却时长计算（纯计算为主）。
import { getAdapter } from "@/lib/db/driver.js";

// 各错误类别的冷却默认参数；quota_exhausted 不被 900s 截断。
export const CATEGORY_COOLDOWN_DEFAULTS = Object.freeze({
  // 短时限流：基础 30s，Retry-After 与总冷却封顶 900s。
  short_rate_limit: Object.freeze({ baseSeconds: 30, retryAfterMaxSeconds: 900, maxSeconds: 900, backoffMultiplier: 2 }),
  // 配额耗尽：按上游 resetAt，封顶 24h，不套用 900s 限流封顶。
  quota_exhausted: Object.freeze({ baseSeconds: 60, retryAfterMaxSeconds: 86400, maxSeconds: 86400, backoffMultiplier: 2 }),
  // 排队限流：封顶 10 分钟。
  queue: Object.freeze({ baseSeconds: 30, retryAfterMaxSeconds: 600, maxSeconds: 600, backoffMultiplier: 2 }),
  // 授权/权限失败：封顶 1 小时。
  auth_or_forbidden: Object.freeze({ baseSeconds: 60, retryAfterMaxSeconds: 3600, maxSeconds: 3600, backoffMultiplier: 2 }),
  // 传输错误：封顶 5 分钟。
  transport: Object.freeze({ baseSeconds: 15, retryAfterMaxSeconds: 300, maxSeconds: 300, backoffMultiplier: 2 }),
  // 服务端错误：封顶 10 分钟。
  server_error: Object.freeze({ baseSeconds: 15, retryAfterMaxSeconds: 600, maxSeconds: 600, backoffMultiplier: 2 }),
  // 未知类别：保守 10 分钟封顶。
  unknown: Object.freeze({ baseSeconds: 30, retryAfterMaxSeconds: 600, maxSeconds: 600, backoffMultiplier: 2 }),
});

// 读取某类别默认冷却参数，未登记类别回退 unknown。
export function getDefaultCooldownConfig(category) {
  // 命中已登记类别。
  const config = CATEGORY_COOLDOWN_DEFAULTS[category];
  // 未登记时回退 unknown 默认值。
  return config || CATEGORY_COOLDOWN_DEFAULTS.unknown;
}

// 计算冷却时长（毫秒），返回时长与决策原因。
export function computeCooldownMs({ category, extracted = {}, config, attempt = 0, nowMs = Date.now() } = {}) {
  // 缺省配置按类别默认值补齐。
  const base = config || getDefaultCooldownConfig(category);
  // 各字段转数字，非法值归零。
  const maxMs = (Number(base.maxSeconds) || 0) * 1000;
  const retryCapMs = (Number(base.retryAfterMaxSeconds) || 0) * 1000;
  const baseMs = (Number(base.baseSeconds) || 0) * 1000;
  const multiplier = Number(base.backoffMultiplier) > 0 ? Number(base.backoffMultiplier) : 2;
  // 指数退避时长，受 maxMs 封顶。
  const backoffMs = Math.min(maxMs || baseMs, baseMs * multiplier ** Math.max(0, attempt));
  // 上游 Retry-After，按类别封顶（quota 使用 24h 封顶，不被 900s 截断）。
  const retryRaw = Number(extracted.retryAfterMs) || 0;
  const retryMs = retryRaw > 0 ? Math.min(retryRaw, retryCapMs || retryRaw) : 0;
  // 上游 resetAt 绝对时间与当前时间差，受 maxMs 封顶。
  const resetRaw = Number(extracted.resetAtMs) || 0;
  const resetDeltaMs = resetRaw > nowMs ? resetRaw - nowMs : 0;
  const resetMs = resetDeltaMs > 0 ? Math.min(resetDeltaMs, maxMs || resetDeltaMs) : 0;
  // 上游明确信号取较强者。
  const upstreamMs = Math.max(retryMs, resetMs);
  // 账号锁绝对时长，优先级最高且不被上游短信号覆盖。
  const accountLockMs = Number(extracted.accountLockMs) || 0;
  // 有账号锁时取账号锁与上游信号的较大值。
  if (accountLockMs > 0) {
    // 最终时长至少为账号锁。
    return { cooldownMs: Math.max(accountLockMs, upstreamMs), reason: upstreamMs > accountLockMs ? "account_lock+upstream" : "account_lock" };
  }
  // 有上游明确信号时直接采用。
  if (upstreamMs > 0) {
    // 区分来源便于日志排查。
    return { cooldownMs: upstreamMs, reason: retryMs >= resetMs ? "retry_after" : "reset_at" };
  }
  // 无明确信号走指数退避兜底。
  return { cooldownMs: backoffMs, reason: "exponential_backoff" };
}

// 读取 provider + category 级冷却参数覆盖，缺失时回退类别默认值。
export async function getCooldownConfig(provider, category) {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 读取覆盖配置行。
  const row = db.get(`SELECT * FROM optimizerCooldownConfig WHERE provider = ? AND category = ?`, [provider, category]);
  // 默认参数作为基线。
  const defaults = getDefaultCooldownConfig(category);
  // 无覆盖行直接返回默认值。
  if (!row) return { provider, category, ...defaults, source: "default" };
  // 覆盖字段优先，缺省字段回退默认值。
  return {
    provider,
    category,
    baseSeconds: Number(row.baseSeconds) || defaults.baseSeconds,
    retryAfterMaxSeconds: Number(row.retryAfterMaxSeconds) || defaults.retryAfterMaxSeconds,
    maxSeconds: Number(row.maxSeconds) || defaults.maxSeconds,
    backoffMultiplier: Number(row.backoffMultiplier) || defaults.backoffMultiplier,
    source: row.source || "override",
    updatedAt: row.updatedAt,
  };
}

// 写入或更新 provider + category 级冷却参数覆盖。
export async function setCooldownConfig({ provider, category, baseSeconds, retryAfterMaxSeconds, maxSeconds, backoffMultiplier, source = "manual", now } = {}) {
  // 必填键校验。
  if (!provider || !category) throw new Error("cooldown config requires provider and category");
  // 获取数据库适配器。
  const db = await getAdapter();
  // 默认参数作为缺省值。
  const defaults = getDefaultCooldownConfig(category);
  // 更新时间。
  const updatedAt = now || new Date().toISOString();
  // 执行 upsert（主键 provider+category）。
  db.run(
    `INSERT INTO optimizerCooldownConfig(provider, category, baseSeconds, retryAfterMaxSeconds, maxSeconds, backoffMultiplier, updatedAt, source)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(provider, category) DO UPDATE SET
       baseSeconds = excluded.baseSeconds,
       retryAfterMaxSeconds = excluded.retryAfterMaxSeconds,
       maxSeconds = excluded.maxSeconds,
       backoffMultiplier = excluded.backoffMultiplier,
       updatedAt = excluded.updatedAt,
       source = excluded.source`,
    [
      provider,
      category,
      Number(baseSeconds) || defaults.baseSeconds,
      Number(retryAfterMaxSeconds) || defaults.retryAfterMaxSeconds,
      Number(maxSeconds) || defaults.maxSeconds,
      Number(backoffMultiplier) || defaults.backoffMultiplier,
      updatedAt,
      source,
    ],
  );
  // 返回更新后的配置。
  return getCooldownConfig(provider, category);
}
