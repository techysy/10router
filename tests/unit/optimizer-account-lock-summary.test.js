// 账号锁只读标注：全锁供应商出现在 [PREFILTER] 摘要里，但不改变候选数量与跳过逻辑。
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  formatAccountLockSegment,
  optimizeCandidates,
  readAccountLocks,
} from "@/sse/services/optimizerRuntime.js";

const NOW = Date.parse("2026-12-17T12:00:00.000Z");
const at = (ms) => new Date(ms).toISOString();

// 构造一条 providerConnections 记录，字段与 auth.js 写入的锁字段一致。
function connection(id, provider, locks = {}, status = null, lastErrorAt = null) {
  return {
    id,
    provider,
    isActive: true,
    errorCode: status,
    lastErrorAt: lastErrorAt || at(NOW - 5_000),
    ...locks,
  };
}

const MODELS = ["quwork/m1", "quwork/m2", "autoclaw/m3"];

// 优化器运行时设置：只保留冷却相关字段，避免依赖数据库快照。
const SETTINGS = {
  enabled: true,
  comboNames: [],
  applyToCombos: true,
  rateLimitCooldownEnabled: true,
};

const FULL_LOCK_CONNECTIONS = [
  connection("c1", "quwork", { modelLock_m1: at(NOW + 96_000), modelLock_m2: at(NOW + 96_000) }, 403),
  connection("c2", "quwork", { modelLock_m1: at(NOW + 120_000), modelLock_m2: at(NOW + 120_000) }, 403),
];

afterEach(() => {
  vi.restoreAllMocks();
});

describe("account lock aggregation", () => {
  it("全部账号都锁时按供应商聚合出锁定数、最早恢复和最近错误类型", async () => {
    const entries = await readAccountLocks(["quwork/m1", "quwork/m2"], {
      connections: FULL_LOCK_CONNECTIONS,
      now: NOW,
    });
    expect(entries).toEqual([
      {
        provider: "quwork",
        locked: 2,
        total: 2,
        earliestRecoveryAt: NOW + 96_000,
        lastStatus: 403,
      },
    ]);
  });

  it("只有部分账号被锁时不输出账号锁段", async () => {
    const entries = await readAccountLocks(["quwork/m1", "quwork/m2"], {
      connections: [
        connection("c1", "quwork", { modelLock_m1: at(NOW + 96_000), modelLock_m2: at(NOW + 96_000) }, 429),
        connection("c2", "quwork"),
      ],
      now: NOW,
    });
    expect(entries).toEqual([]);
    expect(formatAccountLockSegment(entries, NOW)).toBe("");
  });

  it("账号只锁了部分候选模型时不算全锁", async () => {
    const entries = await readAccountLocks(["quwork/m1", "quwork/m2"], {
      connections: [
        connection("c1", "quwork", { modelLock_m1: at(NOW + 96_000) }, 429),
        connection("c2", "quwork", { modelLock_m1: at(NOW + 96_000) }, 429),
      ],
      now: NOW,
    });
    expect(entries).toEqual([]);
  });

  it("没有任何锁时不产生账号锁段，摘要格式保持原样", async () => {
    const entries = await readAccountLocks(MODELS, {
      connections: [connection("c1", "quwork"), connection("c2", "autoclaw")],
      now: NOW,
    });
    expect(entries).toEqual([]);
    expect(formatAccountLockSegment(entries, NOW)).toBe("");
  });

  it("把 429 标成繁忙、403 标成余额不足，并保留剩余秒数", async () => {
    const entries = await readAccountLocks(MODELS, {
      connections: [
        ...FULL_LOCK_CONNECTIONS,
        connection("c3", "autoclaw", { modelLock_m3: at(NOW + 66_000) }, 429),
      ],
      now: NOW,
    });
    expect(formatAccountLockSegment(entries, NOW)).toBe(
      "账号锁：quwork（2/2，余额不足，96s 后恢复）、autoclaw（1/1，繁忙，66s 后恢复）",
    );
  });
});

describe("account lock exclusion", () => {
  it("全锁供应商从候选与首选剔除，同时保留账号锁标注", async () => {
    const lines = [];
    vi.spyOn(console, "log").mockImplementation((line) => lines.push(String(line)));
    const accountLocks = await readAccountLocks(MODELS, { connections: FULL_LOCK_CONNECTIONS, now: NOW });
    const result = optimizeCandidates(MODELS, {
      settings: SETTINGS,
      comboName: "main",
      kind: "combo",
      accountLocks,
      nowMs: NOW,
    });
    // 全锁供应商不再进入候选与首选，未锁的 autoclaw 保留。
    expect(result.models).toEqual(["autoclaw/m3"]);
    expect(result.primary).toEqual(["autoclaw/m3"]);
    expect(result.rateLimitAllCooling).toBe(false);
    const summary = lines.find((line) => line.includes("[PREFILTER]") && line.includes("账号锁："));
    expect(summary).toContain("账号锁：quwork（2/2，余额不足，96s 后恢复）");
  });

  it("全部候选都被账号锁时 fail-open 保留原列表，避免误报无可用模型", async () => {
    const accountLocks = await readAccountLocks(["quwork/m1", "quwork/m2"], {
      connections: FULL_LOCK_CONNECTIONS,
      now: NOW,
    });
    const result = optimizeCandidates(["quwork/m1", "quwork/m2"], {
      settings: SETTINGS,
      comboName: "main",
      kind: "combo",
      accountLocks,
      nowMs: NOW,
    });
    expect(result.models).toEqual(["quwork/m1", "quwork/m2"]);
    expect(result.primary).toEqual(["quwork/m1", "quwork/m2"]);
    expect(result.rateLimitAllCooling).toBe(false);
  });

  it("没有全锁供应商时不额外输出 PREFILTER 行", () => {
    const lines = [];
    vi.spyOn(console, "log").mockImplementation((line) => lines.push(String(line)));
    optimizeCandidates(MODELS, {
      settings: SETTINGS,
      comboName: "main",
      kind: "combo",
      accountLocks: [],
      nowMs: NOW,
    });
    expect(lines.some((line) => line.includes("[PREFILTER]"))).toBe(false);
  });

  it("非组合路径不输出账号锁标注（该路径没有摘要行）", async () => {
    const lines = [];
    vi.spyOn(console, "log").mockImplementation((line) => lines.push(String(line)));
    const accountLocks = await readAccountLocks(MODELS, { connections: FULL_LOCK_CONNECTIONS, now: NOW });
    optimizeCandidates(MODELS, {
      settings: SETTINGS,
      kind: "adapter",
      accountLocks,
      nowMs: NOW,
    });
    expect(lines.some((line) => line.includes("账号锁："))).toBe(false);
  });
});
