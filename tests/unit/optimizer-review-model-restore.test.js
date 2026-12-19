// 第三轮确认 1：重启恢复必须按规则记录的冷却作用域写回，模型级不得升级为供应商级。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const MINUTE = 60 * 1000;
const runtime = await import("@/sse/services/optimizerRuntime.js");
let tempDir;
let originalDataDir;

beforeEach(async () => {
  originalDataDir = process.env.DATA_DIR;
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "10router-model-restore-"));
  process.env.DATA_DIR = tempDir;
  delete global._dbAdapter;
  const { clearProviderRateLimit } = await import("open-sse/services/modelRateLimitCooldown.js");
  clearProviderRateLimit("all");
  global._optimizerRuntimeState.snapshot = { actions: [], assessments: [], errorRules: [], traffic: {}, loadedAt: 0 };
  global._optimizerRuntimeState.startupRestoreDone = false;
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(async () => {
  vi.restoreAllMocks();
  try { await global._dbAdapter?.instance?.close?.(); } catch {}
  delete global._dbAdapter;
  fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

// 新建一条 avoid 规则并写入指定作用域的冷却截止时间。
async function seedRule(repo, { provider, signature, until, details }) {
  const created = await repo.upsertRule({
    provider, category: "server_error", action: "avoid",
    signature, matchJson: { status: [500] },
    ttlMs: 24 * 60 * MINUTE, maxTtlMs: 7 * 24 * 60 * MINUTE,
    source: "auto", namespace: "auto", now: new Date(Date.now()).toISOString(),
  });
  await repo.setRuleCooldownUntil(created.rule.ruleId, new Date(until).toISOString(), new Date().toISOString(), details);
  return created.rule;
}

describe("重启恢复按冷却作用域分流", () => {
  it("模型级只写模型表且不剔除供应商，供应商级仍整组恢复", async () => {
    const repo = await import("@/lib/optimizer/ruleRepository.js");
    const { refreshOptimizerRuntime } = await import("@/sse/services/optimizerRuntime.js");
    const { inspectModelRateLimits, listProviderRateLimits } = await import("open-sse/services/modelRateLimitCooldown.js");
    const now = Date.now();
    const until = now + 5 * MINUTE;
    await seedRule(repo, {
      provider: "openai", signature: "openai|500|model", until,
      details: { scope: "model", model: "openai/gpt-4" },
    });
    // 历史规则没有 cooldownScope：跳过，不退回供应商级。
    await seedRule(repo, { provider: "google", signature: "google|500|legacy", until, details: {} });
    await seedRule(repo, {
      provider: "anthropic", signature: "anthropic|500|provider", until,
      details: { scope: "provider" },
    });

    await refreshOptimizerRuntime({ force: true });

    // provider 表没有 openai 窗口，模型级恢复没有升级作用域。
    const providerRecord = listProviderRateLimits({ now: Date.now() }).find((record) => record.provider === "openai");
    expect(providerRecord?.expiresAt || 0).toBe(0);
    // 只有被点名的模型进入冷却，同供应商其他模型仍可用。
    const modelInspection = inspectModelRateLimits(["openai/gpt-4", "openai/gpt-4o"], { now: Date.now() });
    expect(modelInspection.available).toEqual(["openai/gpt-4o"]);
    expect(modelInspection.cooling).toHaveLength(1);
    expect(modelInspection.cooling[0]).toMatchObject({ provider: "openai", scope: "model", models: ["openai/gpt-4"] });
    // 无作用域字段的历史规则不被恢复。
    expect(listProviderRateLimits({ now: Date.now() }).some((record) => record.provider === "google" && record.expiresAt > 0)).toBe(false);
    // 供应商级规则行为不变：整组恢复并覆盖全部模型。
    const restored = listProviderRateLimits({ now: Date.now() }).find((record) => record.provider === "anthropic");
    expect(restored?.expiresAt).toBe(until);
    const providerInspection = inspectModelRateLimits(["anthropic/claude-4", "anthropic/claude-4o"], { now: Date.now() });
    expect(providerInspection.available).toEqual([]);
    expect(providerInspection.cooling[0]).toMatchObject({ provider: "anthropic", scope: "provider" });
  }, 20000);
});
