// P0-2 × P0-6：规则查询失败时不得置 startupRestoreDone，也不得恢复冷却。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const MINUTE = 60 * 1000;
const mocks = vi.hoisted(() => ({ listRules: vi.fn() }));

// 只替换 listActiveErrorRules，其余仓储函数保持真实实现。
vi.mock("@/lib/optimizer/ruleRepository.js", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, listActiveErrorRules: (...args) => mocks.listRules(...args) };
});

const runtime = await import("@/sse/services/optimizerRuntime.js");

let tempDir;
let originalDataDir;

beforeEach(async () => {
  originalDataDir = process.env.DATA_DIR;
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "10router-restore-gate-"));
  process.env.DATA_DIR = tempDir;
  delete global._dbAdapter;
  const { clearProviderRateLimit } = await import("open-sse/services/modelRateLimitCooldown.js");
  clearProviderRateLimit("all");
  global._optimizerRuntimeState.snapshot = { actions: [], assessments: [], errorRules: [], traffic: {}, loadedAt: 0 };
  global._optimizerRuntimeState.startupRestoreDone = false;
  global._optimizerRuntimeState.lastError = null;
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

describe("规则查询成功才允许启动恢复", () => {
  it("首次查询失败不置 done 不恢复，第二次成功后才恢复", async () => {
    const actualRepo = await vi.importActual("@/lib/optimizer/ruleRepository.js");
    const { listProviderRateLimits } = await import("open-sse/services/modelRateLimitCooldown.js");
    const now = Date.now();
    const rule = await actualRepo.upsertRule({
      provider: "openai", category: "server_error", action: "avoid",
      matchJson: { status: [500] }, ttlMs: 24 * 60 * MINUTE, maxTtlMs: 7 * 24 * 60 * MINUTE,
      source: "auto", namespace: "auto", now: new Date(now).toISOString(),
    });
    await actualRepo.setRuleCooldownUntil(rule.rule.ruleId, new Date(now + 5 * MINUTE).toISOString(), new Date(now).toISOString(), { scope: "provider" });
    // 第一次查询抛错：保留旧快照，但不恢复、不置 done。
    mocks.listRules.mockRejectedValueOnce(new Error("db locked"));
    await runtime.refreshOptimizerRuntime({ force: true });
    expect(global._optimizerRuntimeState.startupRestoreDone).toBe(false);
    expect(listProviderRateLimits({ now: Date.now() }).some((record) => record.provider === "openai")).toBe(false);
    // 第二次查询成功：恢复并置 done。
    mocks.listRules.mockImplementation(() => actualRepo.listActiveErrorRules());
    await runtime.refreshOptimizerRuntime({ force: true });
    expect(global._optimizerRuntimeState.startupRestoreDone).toBe(true);
    const restored = listProviderRateLimits({ now: Date.now() }).find((record) => record.provider === "openai");
    expect(restored?.expiresAt).toBe(now + 5 * MINUTE);
  }, 20000);
});
