// CodeBuddy 429 频率限流锁被 usage 定时刷新每 10 分钟误解锁：
// 真实 NAS 日志：46 次 `locked modelLock_deepseek-v4.1-flash for 1800s [429]`
// 与 34 次 `usage shows quota available, released 1 429 lock(s)` 交替——锁明明
// 该按上游重置时间（如 23:36:08）一直呆着，却被「usage 有余额」提前解掉，
// 下一轮请求立刻再撞 429。
//
// 根因：releaseRateLimitFromUsage → isLockReleasedByUsage 对非 codex/claude 的
// 渠道只看 hasQuotaCapacity(usage.quotas)；而 CodeBuddy 的 usage.quotas 是
// 月包/积分资源包余额（不是频率限流桶）。本文件钉住修复后的口径：
//   · codebuddy-cn / codebuddy-intl：有余额 ≠ 可放行，活跃锁不被 usage 解锁；
//   · 上游自述的重置时钟已过期时（lastError 里 "will reset at …"）才提前解；
//   · 其他渠道（例如 gemini）「有余额」旧口径保持不动；
//   · 402/403/401（非 429 errorCode）不进这段，不受影响。
import { beforeEach, describe, expect, it, vi } from "vitest";

const dbMocks = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  updateProviderConnection: vi.fn(),
  getProviderConnectionById: vi.fn(),
  validateApiKey: vi.fn(),
  getSettings: vi.fn(async () => ({})),
  getProxyPools: vi.fn(async () => []),
}));

vi.mock("@/lib/localDb", () => dbMocks);
vi.mock("@/lib/network/connectionProxy", () => ({
  pickProxyPoolId: vi.fn(),
  resolveConnectionProxyConfig: vi.fn(async () => ({})),
}));
vi.mock("@/shared/constants/providers.js", () => ({
  FREE_PROVIDERS: {},
  resolveProviderId: (p) => p,
}));
vi.mock("@sse/utils/logger.js", () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }));

const { releaseRateLimitFromUsage } = await import("../../src/sse/services/auth.js");

const NOW = Date.now();
const iso = (deltaMs) => new Date(NOW + deltaMs).toISOString();
// 有余额的月包（CodeBuddy usage 的真实形状）：总积分 + 月包都 > 0。
const USAGE_WITH_BALANCE = {
  quotas: {
    "Total Points": { used: 12, total: 500, resetAt: null, unlimited: false, recurring: false },
    Monthly: { used: 12, total: 500, resetAt: iso(5 * 86400000), unlimited: false, recurring: true, giftPack: true },
  },
};

const baseConn = (overrides = {}) => ({
  id: "cb-1",
  provider: "codebuddy-intl",
  errorCode: 429,
  lastErrorAt: iso(-10 * 60 * 1000), // 10 分钟前锁的
  lastError: "[429]: usage exceeds frequency limit, but don't worry, your usage will reset at 2099-01-01 00:00:00 UTC+8, alternatively, you can switch to the other models to continue using it.",
  testStatus: "unavailable",
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  dbMocks.updateProviderConnection.mockResolvedValue(undefined);
});

describe("releaseRateLimitFromUsage — CodeBuddy 有余额不等于频率桶放行", () => {
  it("codebuddy-intl：活跃 429 锁 + 月包有余额 + 重置时间未到 → 不释放", async () => {
    const conn = baseConn({ modelLock_deepseek_v41_flash: iso(20 * 60 * 1000) });
    dbMocks.getProviderConnectionById.mockResolvedValue(conn);

    const released = await releaseRateLimitFromUsage("cb-1", USAGE_WITH_BALANCE, NOW - 5000);
    expect(released).toBe(false);
    expect(dbMocks.updateProviderConnection).not.toHaveBeenCalled();
  });

  it("codebuddy-cn：同一口径（同样误配频率限制）", async () => {
    const conn = baseConn({ provider: "codebuddy-cn", modelLock_glm_53_flash: iso(20 * 60 * 1000) });
    dbMocks.getProviderConnectionById.mockResolvedValue(conn);

    const released = await releaseRateLimitFromUsage("cb-1", USAGE_WITH_BALANCE, NOW - 5000);
    expect(released).toBe(false);
    expect(dbMocks.updateProviderConnection).not.toHaveBeenCalled();
  });

  it("CodeBuddy 无时钟文案（6004 中文）也不被余额误解锁", async () => {
    const conn = baseConn({
      lastError: '[429]: {"code":6004,"msg":"您的使用量已超出频率限制"}',
      modelLock_glm_53_flash: iso(20 * 60 * 1000),
    });
    dbMocks.getProviderConnectionById.mockResolvedValue(conn);

    expect(await releaseRateLimitFromUsage("cb-1", USAGE_WITH_BALANCE, NOW - 5000)).toBe(false);
    expect(dbMocks.updateProviderConnection).not.toHaveBeenCalled();
  });

  it("上游重置时间已过（lastError 的墙钟 < now）→ 允许提前释放", async () => {
    const conn = baseConn({
      lastError: "[429]: usage exceeds frequency limit, your usage will reset at 2020-01-01 00:00:00 UTC+8",
      modelLock_deepseek_v41_flash: iso(20 * 60 * 1000),
    });
    dbMocks.getProviderConnectionById.mockResolvedValue(conn);

    expect(await releaseRateLimitFromUsage("cb-1", USAGE_WITH_BALANCE, NOW - 5000)).toBe(true);
    const write = dbMocks.updateProviderConnection.mock.calls.at(-1)[1];
    expect(write).toEqual({
      modelLock_deepseek_v41_flash: null,
      testStatus: "active",
      lastError: null,
      errorCode: null,
      lastErrorAt: null,
      backoffLevel: 0,
    });
  });

  it("锁已过期（stale）+ 重置时间已过 → stale 清理照常", async () => {
    const conn = baseConn({
      lastErrorAt: iso(-40 * 60 * 1000),
      lastError: "[429]: usage exceeds frequency limit, your usage will reset at 2020-01-01 00:00:00 UTC+8",
      modelLock_deepseek_v41_flash: iso(-60 * 1000), // 已过期
    });
    dbMocks.getProviderConnectionById.mockResolvedValue(conn);

    expect(await releaseRateLimitFromUsage("cb-1", USAGE_WITH_BALANCE, NOW - 5000)).toBe(true);
  });

  it("锁已过期但重置时间未到 → 不清 429 状态（避免下一轮立刻再撞）", async () => {
    const conn = baseConn({
      lastErrorAt: iso(-40 * 60 * 1000),
      modelLock_deepseek_v41_flash: iso(-60 * 1000),
    });
    dbMocks.getProviderConnectionById.mockResolvedValue(conn);

    expect(await releaseRateLimitFromUsage("cb-1", USAGE_WITH_BALANCE, NOW - 5000)).toBe(false);
  });

  it("其他渠道的旧口径不变：有余额 → 释放 429 锁", async () => {
    const conn = baseConn({
      provider: "gemini-cli",
      lastError: "[429]: Individual quota reached. Resets in 1h.",
      modelLock_gemini_3_8_flash: iso(20 * 60 * 1000),
    });
    dbMocks.getProviderConnectionById.mockResolvedValue(conn);

    expect(await releaseRateLimitFromUsage("cb-1", USAGE_WITH_BALANCE, NOW - 5000)).toBe(true);
  });

  it("402 欠费/403 风控（errorCode 非 429）不进这段，不受影响", async () => {
    const conn = baseConn({ errorCode: 402, modelLock_x: iso(20 * 60 * 1000) });
    dbMocks.getProviderConnectionById.mockResolvedValue(conn);

    expect(await releaseRateLimitFromUsage("cb-1", USAGE_WITH_BALANCE, NOW - 5000)).toBe(false);
    expect(dbMocks.updateProviderConnection).not.toHaveBeenCalled();
  });

  it("新鲜的 429 在 usage 读取期间落地（lastErrorAt > readStartedAt）→ 不释放", async () => {
    const conn = baseConn({
      lastErrorAt: iso(1000),
      lastError: "[429]: usage exceeds frequency limit, your usage will reset at 2020-01-01 00:00:00 UTC+8",
      modelLock_x: iso(20 * 60 * 1000),
    });
    dbMocks.getProviderConnectionById.mockResolvedValue(conn);

    expect(await releaseRateLimitFromUsage("cb-1", USAGE_WITH_BALANCE, NOW - 5000)).toBe(false);
  });
});
