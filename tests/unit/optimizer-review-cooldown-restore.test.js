// 启动/刷新运行时：把仍在生效的 cooldown/avoid/exclude 规则重建进内存冷却表。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const HOUR = 60 * 60 * 1000;
let tempDir;
let originalDataDir;

beforeEach(() => {
  originalDataDir = process.env.DATA_DIR;
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "10router-review-restore-"));
  process.env.DATA_DIR = tempDir;
  delete global._dbAdapter;
  delete global._optimizerRuntimeState;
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
  it("active avoid 规则在内存冷却表为空时按剩余 TTL 重建；已过期规则不恢复", async () => {
    const repo = await import("@/lib/optimizer/ruleRepository.js");
    const { refreshOptimizerRuntime } = await import("@/sse/services/optimizerRuntime.js");
    const { listProviderRateLimits, clearProviderRateLimit } = await import("open-sse/services/modelRateLimitCooldown.js");
    // 模拟进程重启：先清空内存冷却表。
    clearProviderRateLimit("all");
    // 仍在生效的 avoid 规则。
    const active = await repo.upsertRule({
      provider: "openai", category: "server_error", action: "avoid",
      signature: "openai|500|alive", matchJson: { status: [500], bodyContains: ["alive"] },
      ttlMs: HOUR, maxTtlMs: HOUR, source: "auto", namespace: "auto", now: new Date().toISOString(),
    });
    expect(active.ok).toBe(true);
    // 已过期的 avoid 规则。
    const expired = await repo.upsertRule({
      provider: "anthropic", category: "server_error", action: "avoid",
      signature: "anthropic|500|expired", matchJson: { status: [500], bodyContains: ["expired"] },
      ttlMs: HOUR, maxTtlMs: HOUR, source: "auto", namespace: "auto",
      now: new Date(Date.now() - 2 * HOUR).toISOString(),
    });
    expect(expired.ok).toBe(true);
    // 启动与定时任务共用该刷新入口。
    await refreshOptimizerRuntime({ force: true });
    const cooling = listProviderRateLimits({ now: Date.now() });
    expect(cooling.some((record) => record.provider === "openai" && record.active)).toBe(true);
    expect(cooling.some((record) => record.provider === "anthropic" && record.active)).toBe(false);
    clearProviderRateLimit("all");
  });
});
