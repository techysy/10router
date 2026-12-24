// 路由决策与结果账本：SQLite 持久化、查询聚合、裁剪与 trace 异步落库。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const originalDataDir = process.env.DATA_DIR;
let tempDir;

function makeDecision(overrides = {}) {
  return {
    id: `route-test-${Math.random().toString(36).slice(2)}`,
    atMs: Date.now(),
    at: new Date().toISOString(),
    requestId: "req-1",
    comboName: "autoModel",
    requestedModel: "autoModel",
    kind: "combo",
    status: 200,
    outcome: "router_degraded",
    durationMs: 1234,
    routerSource: "cache_miss",
    routerReason: "cache_miss",
    routerPicked: null,
    l2Applied: true,
    allCoolingFallback: false,
    attempts: [{ model: "p/a", status: 429 }, { model: "p/b", status: 200 }],
    routerCandidates: ["p/a", "p/b"],
    l2Before: [{ model: "p/a", tier: 3, score: 0.7 }],
    l2After: [{ model: "p/b", tier: 3, score: 0.8 }],
    settings: { enabled: true, swrrPersistentEnabled: false },
    policy: { busynessRole: "same_tier_tie_breaker", tierPrimary: true },
    ...overrides,
  };
}

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "10router-routing-ledger-"));
  process.env.DATA_DIR = tempDir;
  delete global._dbAdapter;
  vi.resetModules();
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  try { global._dbAdapter?.instance?.close?.(); } catch {}
  delete global._dbAdapter;
  fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

describe("routingDecisionsRepo", () => {
  it("写入后可查回，JSON 字段还原、布尔列还原", async () => {
    const repo = await import("@/lib/db/repos/routingDecisionsRepo.js");
    const decision = makeDecision({ id: "route-1" });
    const inserted = await repo.insertRoutingDecision(decision);
    expect(inserted.ok).toBe(true);
    const rows = await repo.listRoutingDecisions({ limit: 10 });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: "route-1",
      comboName: "autoModel",
      outcome: "router_degraded",
      status: 200,
      durationMs: 1234,
      routerSource: "cache_miss",
      l2Applied: true,
      allCoolingFallback: false,
      attemptsCount: 2,
    });
    expect(rows[0].attempts).toEqual([{ model: "p/a", status: 429 }, { model: "p/b", status: 200 }]);
    expect(rows[0].l2.after[0].model).toBe("p/b");
    expect(rows[0].routerCandidates).toEqual(["p/a", "p/b"]);
    expect(rows[0].settings.swrrPersistentEnabled).toBe(false);
  });

  it("重复写入同 id 会更新结果与尝试，不产生重复行", async () => {
    const repo = await import("@/lib/db/repos/routingDecisionsRepo.js");
    const decision = makeDecision({ id: "route-upsert", status: 200, outcome: "router_picked" });
    await repo.insertRoutingDecision(decision);
    await repo.insertRoutingDecision({ ...decision, status: 502, outcome: "router_degraded", attempts: [{ model: "p/a", status: 502 }] });
    const rows = await repo.listRoutingDecisions({ limit: 10 });
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe(502);
    expect(rows[0].outcome).toBe("router_degraded");
    expect(rows[0].attempts).toHaveLength(1);
  });

  it("影子对比结果（短窗劣化 / 额度节奏）可落库并读回", async () => {
    const repo = await import("@/lib/db/repos/routingDecisionsRepo.js");
    const shadow = {
      degradation: { changed: true, headBefore: "p/a", headAfter: "p/b", rows: [{ model: "p/a", penalty: 2 }] },
      quotaPace: null,
    };
    await repo.insertRoutingDecision(makeDecision({ id: "route-shadow", shadow }));
    const rows = await repo.listRoutingDecisions({ limit: 10 });
    expect(rows).toHaveLength(1);
    expect(rows[0].shadow).toEqual(shadow);
    // 聚合结果暴露影子对比命中数，供离线评估。
    const summary = await repo.summarizeRoutingDecisions({ limit: 10 });
    expect(summary.shadowChanged).toEqual({ degradation: 1, quotaPace: 0, any: 1 });
  });

  it("聚合统计成功、首试成功、L2 执行与全冷却兜底比例", async () => {
    const repo = await import("@/lib/db/repos/routingDecisionsRepo.js");
    const now = Date.now();
    // 2 条成功（首试成功 1 条），1 条 429；其中 1 条 L2 未执行且全冷却兜底。
    await repo.insertRoutingDecision(makeDecision({ id: "s1", atMs: now - 3000, status: 200, attempts: [{ model: "p/b", status: 200 }] }));
    await repo.insertRoutingDecision(makeDecision({ id: "s2", atMs: now - 2000, status: 200, attempts: [{ model: "p/a", status: 429 }, { model: "p/b", status: 200 }] }));
    await repo.insertRoutingDecision(makeDecision({
      id: "f1", atMs: now - 1000, status: 429, outcome: "router_degraded",
      attempts: [{ model: "p/a", status: 429 }], l2Before: [], l2After: [], l2Applied: false, allCoolingFallback: true,
    }));
    const summary = await repo.summarizeRoutingDecisions({ limit: 100 });
    expect(summary.total).toBe(3);
    expect(summary.success).toBe(2);
    expect(summary.successRate).toBeCloseTo(2 / 3, 5);
    expect(summary.firstAttemptSuccess).toBe(1);
    expect(summary.avgAttempts).toBeCloseTo(4 / 3, 5);
    expect(summary.l2AppliedCount).toBe(2);
    expect(summary.allCoolingFallbackCount).toBe(1);
    expect(summary.byOutcome.router_degraded).toBe(3);
    expect(summary.byRouterSource.cache_miss).toBe(3);
  });

  it("按时间/组合/结果过滤，并可裁剪旧记录", async () => {
    const repo = await import("@/lib/db/repos/routingDecisionsRepo.js");
    const now = Date.now();
    await repo.insertRoutingDecision(makeDecision({ id: "old", atMs: now - 8 * 24 * 3600_000, comboName: "c-old" }));
    await repo.insertRoutingDecision(makeDecision({ id: "new", atMs: now - 1000, comboName: "c-new" }));
    expect(await repo.listRoutingDecisions({ sinceMs: now - 3600_000 })).toHaveLength(1);
    expect((await repo.listRoutingDecisions({ comboName: "c-new" }))[0].id).toBe("new");
    expect(await repo.listRoutingDecisions({ outcome: "router_degraded" })).toHaveLength(2);
    // 默认保留期 7 天：8 天前的记录被裁剪。
    await repo.pruneRoutingDecisions({ maxRows: 1000 });
    const remaining = await repo.listRoutingDecisions({ limit: 10 });
    expect(remaining.map((r) => r.id)).toEqual(["new"]);
    expect(await repo.countRoutingDecisions()).toBe(1);
  });
});

describe("routingDecisionTrace 持久化", () => {
  it("显式开启 persistEnabled 时会写入 SQLite 账本（含来源/耗时/兜底标记）", async () => {
    const traceModule = await import("@/lib/optimizer/routingDecisionTrace.js");
    traceModule.clearRoutingDecisionTraces();
    const now = Date.now();
    const trace = traceModule.createRoutingDecisionTrace({
      requestId: "req-persist",
      comboName: "autoModel",
      requestedModel: "autoModel",
      kind: "combo",
      settings: { enabled: true, swrrPersistentEnabled: true },
      l2Before: [{ model: "p/a", tier: 3, score: 0.7 }],
      l2After: [{ model: "p/b", tier: 3, score: 0.8 }],
      routerCandidates: ["p/a", "p/b"],
      allCoolingFallback: false,
    }, { nowMs: now, logEnabled: false, persistEnabled: true, sampleRate: 1, random: () => 0 });
    trace.set("routerSource", "cache_miss");
    trace.set("routerReason", "cache_miss");
    trace.set("routerPicked", "p/b");
    trace.startAttempt("p/a").finish(429);
    trace.startAttempt("p/b").finish(200);
    const record = trace.finish({ status: 200, outcome: "router_degraded" });
    expect(record.routerSource).toBe("cache_miss");
    expect(record.routerReason).toBe("cache_miss");
    expect(record.l2Applied).toBe(true);
    expect(record.settings.swrrPersistentEnabled).toBe(true);
    expect(record.durationMs).toBeGreaterThanOrEqual(0);
    // 账本列读扁平字段：record 必须同时带 routerCandidates / routerPicked。
    expect(record.routerCandidates).toEqual(["p/a", "p/b"]);
    expect(record.routerPicked).toBe("p/b");

    const repo = await import("@/lib/db/repos/routingDecisionsRepo.js");
    // 异步写入：轮询等待一下（最多 2 秒）。
    let rows = [];
    for (let i = 0; i < 40; i += 1) {
      rows = await repo.listRoutingDecisions({ limit: 10 });
      if (rows.length) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(rows.length).toBe(1);
    expect(rows[0]).toMatchObject({
      id: record.id, routerSource: "cache_miss", routerReason: "cache_miss", outcome: "router_degraded", status: 200, l2Applied: true,
    });
    expect(rows[0].routerPicked).toBe("p/b");
    expect(rows[0].routerCandidates).toEqual(["p/a", "p/b"]);
    expect(rows[0].attempts.map((a) => a.status)).toEqual([429, 200]);
    expect(rows[0].settings.enabled).toBe(true);
  });

  it("recordRoutingDecision 按白名单清洗影子对比字段（不改实际顺序）", async () => {
    const traceModule = await import("@/lib/optimizer/routingDecisionTrace.js");
    traceModule.clearRoutingDecisionTraces();
    const trace = traceModule.createRoutingDecisionTrace({
      requestId: "req-shadow",
      comboName: "autoModel",
      kind: "combo",
      settings: { enabled: true },
      degradationShadow: {
        changed: true,
        headBefore: "p/a",
        headAfter: "p/b",
        secret: "should-not-survive",
        rows: [{ model: "p/a", penalty: 2, samples: 8, extra: "drop-me" }],
      },
      quotaPaceShadow: { changed: false, headBefore: "p/a", headAfter: "p/a", rows: [] },
    }, { nowMs: Date.now(), logEnabled: false, persistEnabled: false, sampleRate: 1, random: () => 0 });
    const record = trace.finish({ status: 200, outcome: "served" });
    expect(record.shadow.degradation.changed).toBe(true);
    expect(record.shadow.degradation.headAfter).toBe("p/b");
    expect(record.shadow.degradation.secret).toBeUndefined();
    expect(record.shadow.degradation.rows[0].penalty).toBe(2);
    expect(record.shadow.degradation.rows[0].extra).toBeUndefined();
    expect(record.shadow.quotaPace.changed).toBe(false);
  });
});
