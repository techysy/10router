// 启动时只恢复一次规则冷却，并按规则记录的 cooldownUntil（而非 TTL）重建内存窗口。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const MINUTE = 60 * 1000;
let tempDir;
let originalDataDir;

beforeEach(async () => {
  originalDataDir = process.env.DATA_DIR;
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "10router-review-restore-"));
  process.env.DATA_DIR = tempDir;
  delete global._dbAdapter;
  delete global._optimizerRuntimeState;
  // 每个用例清空进程内冷却表，避免跨用例共享窗口。
  const { clearProviderRateLimit } = await import("open-sse/services/modelRateLimitCooldown.js");
  clearProviderRateLimit("all");
  vi.resetModules();
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(async () => {
  vi.restoreAllMocks();
  try { await global._dbAdapter?.instance?.close?.(); } catch {}
  delete global._dbAdapter;
  delete global._optimizerRuntimeState;
  fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

describe("启动时恢复规则驱动的供应商冷却", () => {
  it("只按 cooldownUntil 恢复，缺失字段或已到期时跳过，不拿 TTL 兜底", async () => {
    const repo = await import("@/lib/optimizer/ruleRepository.js");
    const { refreshOptimizerRuntime } = await import("@/sse/services/optimizerRuntime.js");
    const { listProviderRateLimits, clearProviderRateLimit } = await import("open-sse/services/modelRateLimitCooldown.js");
    const now = Date.now();
    // 有真实冷却截止时间的规则：5 分钟后到期。
    const withCooldown = await repo.upsertRule({
      provider: "openai", category: "server_error", action: "avoid",
      signature: "openai|500|alive", matchJson: { status: [500], bodyContains: ["alive"] },
      ttlMs: 24 * 60 * MINUTE, maxTtlMs: 7 * 24 * 60 * MINUTE, source: "auto", namespace: "auto",
      now: new Date(now).toISOString(),
    });
    const untilMs = now + 5 * MINUTE;
    await repo.setRuleCooldownUntil(withCooldown.rule.ruleId, new Date(untilMs).toISOString(), new Date(now).toISOString());
    // 没有 cooldownUntil 的历史规则：即使 TTL 还有 24h 也不能恢复。
    await repo.upsertRule({
      provider: "anthropic", category: "server_error", action: "avoid",
      signature: "anthropic|500|legacy", matchJson: { status: [500], bodyContains: ["legacy"] },
      ttlMs: 24 * 60 * MINUTE, maxTtlMs: 7 * 24 * 60 * MINUTE, source: "auto", namespace: "auto",
      now: new Date(now).toISOString(),
    });
    // 冷却截止时间已过的规则不恢复。
    const expired = await repo.upsertRule({
      provider: "google", category: "server_error", action: "avoid",
      signature: "google|500|old", matchJson: { status: [500], bodyContains: ["old"] },
      ttlMs: 24 * 60 * MINUTE, maxTtlMs: 7 * 24 * 60 * MINUTE, source: "auto", namespace: "auto",
      now: new Date(now).toISOString(),
    });
    await repo.setRuleCooldownUntil(expired.rule.ruleId, new Date(now - MINUTE).toISOString(), new Date(now).toISOString());
    // 首次刷新等价于进程启动。
    await refreshOptimizerRuntime({ force: true });
    const cooling = listProviderRateLimits({ now: Date.now() });
    const openai = cooling.find((record) => record.provider === "openai");
    expect(openai?.active).toBe(true);
    expect(openai.expiresAt).toBe(untilMs);
    expect(cooling.some((record) => record.provider === "anthropic")).toBe(false);
    expect(cooling.some((record) => record.provider === "google" && record.active)).toBe(false);
    clearProviderRateLimit("all");
  }, 20000);

  it("周期刷新不重复恢复，避免 expiresAt 被反复延后", async () => {
    const repo = await import("@/lib/optimizer/ruleRepository.js");
    const { refreshOptimizerRuntime } = await import("@/sse/services/optimizerRuntime.js");
    const { listProviderRateLimits, clearProviderRateLimit } = await import("open-sse/services/modelRateLimitCooldown.js");
    const now = Date.now();
    const rule = await repo.upsertRule({
      provider: "openai", category: "server_error", action: "avoid",
      signature: "openai|500|alive", matchJson: { status: [500], bodyContains: ["alive"] },
      ttlMs: 24 * 60 * MINUTE, maxTtlMs: 7 * 24 * 60 * MINUTE, source: "auto", namespace: "auto",
      now: new Date(now).toISOString(),
    });
    await repo.setRuleCooldownUntil(rule.rule.ruleId, new Date(now + 5 * MINUTE).toISOString(), new Date(now).toISOString());
    // 第一次刷新属于启动恢复。
    await refreshOptimizerRuntime({ force: true });
    expect(listProviderRateLimits({ now: Date.now() }).some((record) => record.provider === "openai" && record.active)).toBe(true);
    // 清空内存冷却表并延长规则记录；周期刷新不能再把旧规则恢复回来。
    clearProviderRateLimit("all");
    await repo.setRuleCooldownUntil(rule.rule.ruleId, new Date(now + 10 * MINUTE).toISOString(), new Date(now).toISOString());
    await refreshOptimizerRuntime({ force: true });
    expect(listProviderRateLimits({ now: Date.now() }).some((record) => record.provider === "openai" && record.active)).toBe(false);
    clearProviderRateLimit("all");
  }, 20000);

  it("规则命中产生冷却后回写 cooldownUntil，供下次启动恢复", async () => {
    const repo = await import("@/lib/optimizer/ruleRepository.js");
    const engine = await import("@/lib/optimizer/ruleEngine.js");
    const router = await import("open-sse/services/errorRouter.js");
    const now = 3_000_000;
    const created = await repo.upsertRule({
      provider: "loomy", category: "short_rate_limit", action: "cooldown", namespace: "auto", source: "template", status: "active",
      matchJson: { status: [429], bodyContains: ["busy"] }, now: new Date(now).toISOString(),
    });
    const rule = created.rule;
    const input = { traceId: "trace-p02", provider: "loomy", model: "loomy/a", status: 429, rawText: "busy", nowMs: now };
    const result = router.evaluateRoutingError(input, { enabled: true, rules: [rule], cooldownConfigs: {}, onResult: () => {} });
    expect(result.cooldown?.cooldownMs).toBe(30000);
    await engine.handleRuleEngineOutcome({ input, result });
    const stored = await repo.getErrorRuleById(rule.ruleId);
    expect(stored.cooldownUntil).toBe(new Date(now + 30000).toISOString());
    repo.resetHitCounters();
  }, 20000);
});
