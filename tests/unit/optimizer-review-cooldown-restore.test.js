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
    await repo.setRuleCooldownUntil(withCooldown.rule.ruleId, new Date(untilMs).toISOString(), new Date(now).toISOString(), { scope: "provider" });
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
    await repo.setRuleCooldownUntil(expired.rule.ruleId, new Date(now - MINUTE).toISOString(), new Date(now).toISOString(), { scope: "provider" });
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

  it("连续 refresh 不延长窗口，运行中新增的 cooldownUntil 下次刷新可恢复", async () => {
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
    const firstUntil = now + 5 * MINUTE;
    await repo.setRuleCooldownUntil(rule.rule.ruleId, new Date(firstUntil).toISOString(), new Date(now).toISOString(), { scope: "provider" });
    // 第一次刷新恢复。
    await refreshOptimizerRuntime({ force: true });
    const first = listProviderRateLimits({ now: Date.now() }).find((record) => record.provider === "openai");
    expect(first?.expiresAt).toBe(firstUntil);
    // 连续刷新使用同一 cooldownUntil，不得把窗口往后推。
    await refreshOptimizerRuntime({ force: true });
    await refreshOptimizerRuntime({ force: true });
    const stable = listProviderRateLimits({ now: Date.now() }).find((record) => record.provider === "openai");
    expect(stable?.expiresAt).toBe(firstUntil);
    // 运行中规则记录被更新为更晚的截止时间，下次刷新应增量恢复。
    const secondUntil = now + 10 * MINUTE;
    await repo.setRuleCooldownUntil(rule.rule.ruleId, new Date(secondUntil).toISOString(), new Date(now).toISOString(), { scope: "provider" });
    await refreshOptimizerRuntime({ force: true });
    const extended = listProviderRateLimits({ now: Date.now() }).find((record) => record.provider === "openai");
    expect(extended?.expiresAt).toBe(secondUntil);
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
    const input = { traceId: "trace-p02", provider: "loomy", model: "loomy/a", status: 429, rawText: "busy loomy/a", nowMs: now };
    const result = router.evaluateRoutingError(input, { enabled: true, rules: [rule], cooldownConfigs: {}, onResult: () => {} });
    expect(result.cooldown?.cooldownMs).toBe(30000);
    await engine.handleRuleEngineOutcome({ input, result });
    const stored = await repo.getErrorRuleById(rule.ruleId);
    expect(stored.cooldownUntil).toBe(new Date(now + 30000).toISOString());
    // 作用域一并落库，重启恢复时不会把模型级冷却升级成供应商级。
    expect(stored.cooldownScope).toBe("model");
    expect(stored.cooldownModel).toBe("loomy/a");
    repo.resetHitCounters();
  }, 20000);
});
