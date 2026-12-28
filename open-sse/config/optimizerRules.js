// 自动规则 TTL/衰减的唯一常量来源：宿主写入层与引擎错误路由共用，避免两处硬编码漂移。
// 2026-12-18 用户明确授权新增本文件（REQ-04 / OPT-RE14 常量集中）。
// 账号级错误类别：这些错误换账号可能恢复，供应商级冷却可保留兄弟账号候选。
// transport / server_error / unknown / model_missing 等属于供应商整体故障，必须整组剔除。
export const ACCOUNT_SCOPED_ERROR_CATEGORIES = Object.freeze([
  "short_rate_limit",
  "quota_exhausted",
  "account_disabled",
  "auth_or_forbidden",
  "no_credentials",
]);

export const OPTIMIZER_RULE_TTL = Object.freeze({
  // 基础时间单位（毫秒）。
  hourMs: 60 * 60 * 1000,
  dayMs: 24 * 60 * 60 * 1000,
  // 降权/avoid 默认 TTL：24 小时。
  avoidDefaultMs: 24 * 60 * 60 * 1000,
  // 降权/avoid 硬上限：7 天。
  avoidMaxMs: 7 * 24 * 60 * 60 * 1000,
  // 各错误类别的默认生命周期（ttlMs 为生效窗口，maxTtlMs 为命中续期的绝对上限）。
  lifetime: Object.freeze({
    auth_or_forbidden: Object.freeze({ ttlMs: 24 * 60 * 60 * 1000, maxTtlMs: 7 * 24 * 60 * 60 * 1000 }),
    // 渠道级风控：与账号无关的访问拦截，按供应商整组冷却，生命周期与鉴权类一致。
    channel_risk: Object.freeze({ ttlMs: 24 * 60 * 60 * 1000, maxTtlMs: 7 * 24 * 60 * 60 * 1000 }),
    server_error: Object.freeze({ ttlMs: 24 * 60 * 60 * 1000, maxTtlMs: 7 * 24 * 60 * 60 * 1000 }),
    transport: Object.freeze({ ttlMs: 60 * 60 * 1000, maxTtlMs: 24 * 60 * 60 * 1000 }),
    unknown: Object.freeze({ ttlMs: 24 * 60 * 60 * 1000, maxTtlMs: 7 * 24 * 60 * 60 * 1000 }),
    // 短时限流：15 分钟内恢复。
    short_rate_limit: Object.freeze({ ttlMs: 15 * 60 * 1000, maxTtlMs: 15 * 60 * 1000 }),
    // 排队/并发限制：10 分钟。
    queue: Object.freeze({ ttlMs: 10 * 60 * 1000, maxTtlMs: 10 * 60 * 1000 }),
    // 配额耗尽：按上游恢复周期，最多 24 小时。
    quota_exhausted: Object.freeze({ ttlMs: 24 * 60 * 60 * 1000, maxTtlMs: 24 * 60 * 60 * 1000 }),
  }),
});

// 上游家族：不同 provider（qoder / qoder-cn）共用同一条排队上游时，请求级预算按家族合并计算。
// 只用于“一个请求内最多花几次首字节超时预算”，不改变 provider 身份、冷却键与路由顺序。
export const UPSTREAM_FAMILY_ALIASES = Object.freeze({
  "qoder-cn": "qoder",
});

// 同一上游家族在一个请求内允许消耗的首字节超时次数（2 × 12s = 24s 上限）。
export const MAX_FAMILY_FIRST_BYTE_ATTEMPTS = 2;
