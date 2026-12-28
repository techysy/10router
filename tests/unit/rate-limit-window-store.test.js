// 限流窗口持久化：写入、重启恢复、保留期、容量上限，以及路由关闭开关。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const originalDataDir = process.env.DATA_DIR;
let tempDir;
let db;
let store;
let repo;
let optimizeCandidates;
let clearProviderRateLimit;
let resetPrediction;

// 使用当前时间而非固定日期，避免 hydrate 的保留期裁剪把测试样本当成过期数据。
const NOW = Date.now();

// 构造一条归一化观测。
function observationOf(overrides = {}) {
  return {
    provider: "p",
    accountId: "c1",
    model: "a",
    dimension: "requests",
    limit: 100,
    remaining: 0,
    resetAtMs: NOW + 30000,
    retryAfterMs: 30000,
    status: 200,
    observedAt: NOW,
    source: "header:x-ratelimit-remaining",
    ...overrides,
  };
}

// 与运行时一致的自动优化器设置；只覆盖本用例关心的字段。
function settings(overrides = {}) {
  return {
    enabled: true,
    rules: [],
    comboNames: [],
    applyToCombos: true,
    applyToAdapters: true,
    rateLimitCooldownEnabled: true,
    rateLimitRespectRetryAfter: true,
    rateLimitBaseSeconds: 60,
    rateLimitMaxSeconds: 3600,
    rateLimitBackoffMultiplier: 2,
    rateLimitAllowAllCoolingFallback: true,
    l2RankingEnabled: true,
    ...overrides,
  };
}

beforeAll(async () => {
  // 独立数据目录，避免污染真实数据库。
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "10router-ratelimit-prediction-"));
  process.env.DATA_DIR = tempDir;
  vi.resetModules();
  db = await import("@/lib/db/index.js");
  await db.initDb();
  store = await import("@/lib/optimizer/rateLimitWindowStore.js");
  repo = await import("@/lib/db/repos/rateLimitWindowsRepo.js");
  ({ optimizeCandidates } = await import("@/sse/services/optimizerRuntime.js"));
  ({ clearProviderRateLimit } = await import("open-sse/services/modelRateLimitCooldown.js"));
  ({ resetRateLimitPredictionState: resetPrediction } = await import("@/lib/optimizer/rateLimitPrediction.js"));
});

afterAll(async () => {
  // 先关 SQLite 句柄再删目录，否则 Windows 上文件被占用会让 rmSync 报 EPERM。
  try { await global._dbAdapter?.instance?.close?.(); } catch {}
  delete global._dbAdapter;
  if (tempDir) {
    try { fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  }
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

beforeEach(async () => {
  // 每个用例从空表与空冷却账本开始。
  await store.clearAllRateLimitWindows();
  store.resetRateLimitWindowsMemory();
  resetPrediction();
  clearProviderRateLimit();
});

describe("rate-limit-window-store — 持久化", () => {
  it("写入后可从 SQLite 恢复（模拟进程重启）", async () => {
    await store.recordRateLimitObservations([observationOf()], { now: NOW });
    expect(store.getRateLimitWindowSnapshot()).toHaveLength(1);
    // 读库确认只落了归一化字段。
    const rows = await repo.listRateLimitWindows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ provider: "p", accountId: "c1", model: "a", dimension: "requests", remaining: 0 });
    expect(rows[0]).not.toHaveProperty("headers");
    // 模拟重启：清内存后 hydration 恢复。
    store.resetRateLimitWindowsMemory();
    await store.hydrateRateLimitWindows();
    const snapshot = store.getRateLimitWindowSnapshot();
    expect(snapshot).toHaveLength(1);
    expect(snapshot[0].remaining).toBe(0);
  });

  it("旧观测不会覆盖更新的窗口", async () => {
    await store.recordRateLimitObservations([observationOf({ remaining: 5, observedAt: NOW })], { now: NOW });
    await store.recordRateLimitObservations([observationOf({ remaining: 9, observedAt: NOW - 1000 })], { now: NOW });
    const snapshot = store.getRateLimitWindowSnapshot();
    expect(snapshot).toHaveLength(1);
    expect(snapshot[0].remaining).toBe(5);
  });

  it("超过保留期的窗口在内存与数据库都被清理", async () => {
    // retentionHours=1，观测时间早于保留期。
    const old = observationOf({ model: "old", observedAt: NOW - 2 * 60 * 60 * 1000 });
    await store.recordRateLimitObservations([old], {
      now: NOW,
      policy: { retentionHours: 1 },
    });
    expect(store.getRateLimitWindowSnapshot()).toHaveLength(0);
    const rows = await repo.listRateLimitWindows();
    expect(rows).toHaveLength(0);
  });

  it("容量上限同时约束内存与数据库", async () => {
    const observations = Array.from({ length: 15 }, (_, index) => observationOf({
      model: `m${index}`,
      observedAt: NOW + index,
    }));
    await store.recordRateLimitObservations(observations, {
      now: NOW + 1000,
      policy: { maxWindows: 10 },
    });
    expect(store.getRateLimitWindowSnapshot()).toHaveLength(10);
    const rows = await repo.listRateLimitWindows();
    expect(rows).toHaveLength(10);
  });

  it("observeRateLimitResponse 对无头 429 也会更新 AIMD（不落窗口）", async () => {
    await store.observeRateLimitResponse({
      provider: "p",
      model: "a",
      status: 429,
      now: NOW,
    });
    expect(store.getRateLimitWindowSnapshot()).toHaveLength(0);
    // 无头 429 通过 AIMD 让下一次决策后置该模型。
    const result = optimizeCandidates(["p/a", "q/b"], {
      settings: settings({ rateLimitPrediction: { enabled: true } }),
      kind: "combo",
      comboName: "daily",
      nowMs: NOW,
    });
    expect(result.models).toEqual(["q/b", "p/a"]);
    expect(result.reason).toBe("predicted_rate_limit");
  });
});

describe("rate-limit-window-store — 路由开关", () => {
  it("预测开启时把接近耗尽的候选后置", async () => {
    await store.recordRateLimitObservations([observationOf()], { now: NOW });
    const result = optimizeCandidates(["p/a", "q/b"], {
      settings: settings({ rateLimitPrediction: { enabled: true } }),
      kind: "combo",
      comboName: "daily",
      nowMs: NOW,
    });
    expect(result.models).toEqual(["q/b", "p/a"]);
    expect(result.reason).toBe("predicted_rate_limit");
    // 只后置不剔除。
    expect(result.rateLimitAllCooling).toBe(false);
  });

  it("关闭预测后候选顺序与原有逻辑一致", async () => {
    await store.recordRateLimitObservations([observationOf()], { now: NOW });
    const result = optimizeCandidates(["p/a", "q/b"], {
      settings: settings({ rateLimitPrediction: { enabled: false } }),
      kind: "combo",
      comboName: "daily",
      nowMs: NOW,
    });
    expect(result.models).toEqual(["p/a", "q/b"]);
    expect(result.reason).toBe("no_actions");
  });
});
