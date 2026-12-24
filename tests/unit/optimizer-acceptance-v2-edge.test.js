// OPT-001 v2 独立边角验收：只依据 requirements-v2.md 与 docs/验收清单.md §8 的条文设计断言。
// 本文件刻意不复用 optimizer-acceptance-v2.test.js 的用例，专门覆盖上一批 25 条没有覆盖的边界。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
let tempDir;
let originalDataDir;

// 每个用例独立数据库，避免边角场景互相污染。
beforeEach(() => {
  originalDataDir = process.env.DATA_DIR;
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "10router-accept-edge-"));
  process.env.DATA_DIR = tempDir;
  delete global._dbAdapter;
  delete global._optimizerRuntimeState;
  vi.resetModules();
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(async () => {
  vi.restoreAllMocks();
  try {
    await global._dbAdapter?.instance?.close?.();
  } catch {}
  delete global._dbAdapter;
  delete global._optimizerRuntimeState;
  try { fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

// 合法 AI 归纳输出；签名/条件由调用方指定。
function aiRule(text, overrides = {}) {
  return {
    ok: true,
    model: "test/analysis",
    content: JSON.stringify({
      category: "server_error",
      action: "avoid",
      match: { status: [500], bodyContains: [text], bodyNotContains: [], headerContains: [] },
      extract: { retryAfterFrom: "auto" },
      confidence: 0.85,
      reason: "边角验收",
      ...overrides,
    }),
    usage: { prompt_tokens: 12, completion_tokens: 6 },
  };
}

// 递归收集 recordAnalysis 可能收到的单条或批量记录。
function flattenRecords(payload) {
  if (Array.isArray(payload)) return payload.flatMap(flattenRecords);
  return payload && typeof payload === "object" ? [payload] : [];
}

describe("OPT-RE13 边角：同槽位 3 个不同签名", () => {
  it("active 始终 1 条，version 递增；旧条件仍命中或每条覆盖都有旧条件审计", async () => {
    const repo = await import("@/lib/optimizer/ruleRepository.js");
    const { resolveBestRule } = await import("open-sse/services/ruleMatcher.js");
    const cases = [
      { token: "edge-alpha", status: 500, at: "2026-12-18T00:00:00.000Z" },
      { token: "edge-beta", status: 502, at: "2026-12-18T00:01:00.000Z" },
      { token: "edge-gamma", status: 503, at: "2026-12-18T00:02:00.000Z" },
    ];

    let ruleId;
    for (const [index, item] of cases.entries()) {
      const saved = await repo.upsertRule({
        provider: "openai",
        category: "server_error",
        action: "avoid",
        signature: `openai|${item.status}|${item.token}`,
        matchJson: { status: [item.status], bodyContains: [item.token] },
        source: "auto",
        namespace: "auto",
        now: item.at,
      });
      expect(saved.ok, `第 ${index + 1} 个签名写入失败`).toBe(true);
      expect(saved.rule.version, "version 没有按写入次数递增").toBe(index + 1);
      ruleId = saved.rule.ruleId;
    }

    const active = (await repo.listActiveErrorRules()).filter(
      (rule) => rule.provider === "openai" && rule.category === "server_error",
    );
    expect(active, "同一 (provider, category) 出现多条 active").toHaveLength(1);
    expect(active[0].ruleId).toBe(ruleId);

    // 旧签名仍应命中（条件合并）；否则必须能查到每条旧条件被替换的审计。
    const oldHits = cases.slice(0, 2).map((item) =>
      resolveBestRule(active, {
        providerCanonical: "openai",
        status: item.status,
        normalizedText: item.token,
      }),
    );
    const merged = oldHits.every((hit) => Boolean(hit.rule));
    const eventText = JSON.stringify(await repo.listRuleEvents(ruleId));
    const audited = cases.slice(0, 2).every((item) => eventText.includes(item.token));
    expect(
      merged || audited,
      `旧签名条件被静默顶掉：merged=${merged}, audited=${audited}, events=${eventText}`,
    ).toBe(true);
    // 该用例要新建临时库并多次冷启动 ruleRepository，并发满载下会超过默认 5s。
  }, 30000);
});

describe("OPT-RE12/RE13 边角：同签名 10 并发", () => {
  it("只调 1 次 AI，其余 9 次都落 skipped_duplicate_live 记录", async () => {
    const { resetRealtimeParserState, triggerRealtimeParse } = await import("@/lib/optimizer/realtimeRuleParser.js");
    resetRealtimeParserState();
    const observed = [];
    const deps = {
      settings: { enabled: true, analysisModel: { model: "test/analysis" }, aiDailyLimit: 100 },
      callModel: vi.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
        return aiRule("edge concurrent ten");
      }),
      persistRule: vi.fn(async () => ({ ok: true, action: "created", rule: { ruleId: "edge-concurrent" } })),
      recordAnalysis: vi.fn(async (payload) => {
        observed.push(...flattenRecords(payload));
        return {};
      }),
      quotaStore: new Map(),
    };
    const input = {
      provider: "openai",
      status: 500,
      rawText: "edge concurrent ten",
      signature: "openai|500|edge concurrent ten",
    };

    const results = await Promise.all(Array.from({ length: 10 }, () => triggerRealtimeParse(input, deps)));

    expect(deps.callModel, "并发同签名调用了多次 AI").toHaveBeenCalledTimes(1);
    expect(deps.persistRule, "并发同签名写了多条规则").toHaveBeenCalledTimes(1);
    const duplicates = observed.filter((record) => record.result === "skipped_duplicate_live");
    expect(
      duplicates,
      `应记录 9 条 skipped_duplicate_live；实际结果=${JSON.stringify(results)}，记录=${JSON.stringify(observed)}`,
    ).toHaveLength(9);
    expect(
      results.filter((item) => item.result === "rule_created" || item.result === "skipped_duplicate_live"),
      "返回结果没有区分首个解析与重复命中",
    ).toHaveLength(10);
  });
});

describe("OPT-RE14 边角：默认 24h 与 7 天夹取", () => {
  it("23h59m 仍生效；24h 整点到期并按基线恢复；24h01m 保持归档", async () => {
    const repo = await import("@/lib/optimizer/ruleRepository.js");
    const { buildAutoRuleInput } = await import("@/lib/optimizer/autoRuleWriter.js");
    const { resolveBestRule } = await import("open-sse/services/ruleMatcher.js");
    const t0 = Date.now() - HOUR;
    const iso = (ms) => new Date(ms).toISOString();

    const input = buildAutoRuleInput(
      {
        provider: "openai",
        category: "server_error",
        action: "avoid",
        weight: 30,
        baselineWeight: 55,
        baselineStatus: "active",
        signature: "openai|500|edge ttl default",
        match: { status: [500], bodyContains: ["edge ttl default"] },
      },
      { now: iso(t0) },
    );
    // 需求：默认 24 小时，硬上限 7 天。
    expect(input.ttlMs, "avoid 默认 TTL 不是 24 小时").toBe(DAY);
    expect(input.maxTtlMs, "avoid 默认 maxTtlMs 不是 7 天").toBe(7 * DAY);

    const saved = await repo.upsertRule(input);
    expect(saved.ok).toBe(true);
    const ruleId = saved.rule.ruleId;

    const at2359 = await repo.archiveExpiredErrorRules(iso(t0 + DAY - 60 * 1000));
    expect(at2359.expired, "23h59m 被提前归档").toBe(0);
    const stillActive = await repo.getErrorRuleById(ruleId);
    expect(stillActive.status, "23h59m 已退出生效状态").toBe("active");
    const beforeExpiry = resolveBestRule([stillActive], {
      providerCanonical: "openai",
      status: 500,
      normalizedText: "edge ttl default",
    });
    expect(beforeExpiry.rule, "23h59m 请求已无法命中").toBeTruthy();

    const at24h = await repo.archiveExpiredErrorRules(iso(t0 + DAY));
    expect(at24h.expired, "24h 整点没有到期").toBe(1);
    const expired = await repo.getErrorRuleById(ruleId);
    expect(expired.status, "到期后仍参与匹配").toBe("archived");
    expect(expired.restoredWeight, "到期没有恢复写入前权重").toBe(55);
    expect(expired.baselineStatus, "到期没有保留写入前状态").toBe("active");
    // 请求路径只加载 active 规则；归档规则即使仍能被 matcher 解析，也不得进入快照。
    const activeAfterExpiry = (await repo.listActiveErrorRules()).filter(
      (rule) => rule.provider === "openai" && rule.category === "server_error",
    );
    expect(activeAfterExpiry, "到期规则仍留在 active 列表").toHaveLength(0);
    const afterExpiry = resolveBestRule(activeAfterExpiry, {
      providerCanonical: "openai",
      status: 500,
      normalizedText: "edge ttl default",
    });
    expect(afterExpiry.rule, "到期后请求仍被规则命中").toBeFalsy();

    const at2401 = await repo.archiveExpiredErrorRules(iso(t0 + DAY + 60 * 1000));
    expect(at2401.expired, "24h01m 重复执行了恢复").toBe(0);
    expect((await repo.getErrorRuleById(ruleId)).status, "24h01m 规则又变回 active").toBe("archived");
  });

  it("30 天 TTL 与 maxTtlMs 都被夹到 7 天", async () => {
    const { buildAutoRuleInput } = await import("@/lib/optimizer/autoRuleWriter.js");
    const input = buildAutoRuleInput({
      provider: "openai",
      category: "server_error",
      action: "avoid",
      ttlMs: 30 * DAY,
      maxTtlMs: 30 * DAY,
      match: { status: [500], bodyContains: ["edge ttl clamp"] },
    });
    expect(input.ttlMs).toBe(7 * DAY);
    expect(input.maxTtlMs).toBe(7 * DAY);
  });
});

describe("OPT-RE12 边角：配额耗尽", () => {
  it("当天配额用尽后不再调 AI，但 429 确定性规则仍立即生效", async () => {
    const { updateSettings } = await import("@/lib/db/repos/settingsRepo.js");
    await updateSettings({
      autoOptimizer: { enabled: true, analysisModel: { model: "test/analysis" } },
    });
    const { resetRealtimeParserState, triggerRealtimeParse } = await import("@/lib/optimizer/realtimeRuleParser.js");
    resetRealtimeParserState();
    const quotaStore = new Map();
    const callModel = vi.fn(async () => aiRule("edge quota first unknown"));
    const deps = {
      settings: { enabled: true, analysisModel: { model: "test/analysis" }, aiDailyLimit: 1 },
      callModel,
      quotaStore,
    };

    const first = await triggerRealtimeParse(
      { provider: "openai", status: 500, rawText: "edge quota first unknown", traceId: "edge-q1" },
      deps,
    );
    expect(first.result, "首次未知错误没有调用 AI 生成规则").toBe("rule_created");
    expect(callModel).toHaveBeenCalledTimes(1);

    const second = await triggerRealtimeParse(
      { provider: "openai", status: 500, rawText: "edge quota second unknown", traceId: "edge-q2" },
      deps,
    );
    expect(callModel, "配额耗尽当天仍调用了 AI").toHaveBeenCalledTimes(1);
    expect(
      second.result === "skipped_quota" || second.skipped === "quota",
      `配额耗尽没有返回 skipped_quota：${JSON.stringify(second)}`,
    ).toBe(true);

    // 确定性限流模板不依赖 AI 配额，仍应写入并立即进入请求路径。
    const cooldown = await triggerRealtimeParse(
      { provider: "openai", status: 429, rawText: "Too Many Requests rate limit", traceId: "edge-q3" },
      deps,
    );
    expect(callModel, "确定性模板错误调用了 AI").toHaveBeenCalledTimes(1);
    expect(cooldown.ok, "配额耗尽导致确定性规则也没有写入").toBe(true);
    expect(cooldown.result).toBe("rule_created");

    const runtime = await import("@/sse/services/optimizerRuntime.js");
    await runtime.refreshOptimizerRuntime({ force: true });
    const settings = { enabled: true, rules: [], comboNames: [], applyToCombos: true, applyToAdapters: true };
    const optimized = runtime.optimizeCandidates(["openai/gpt-4o"], { kind: "adapter", settings });
    const { evaluateRoutingError } = await import("open-sse/services/errorRouter.js");
    const hit = evaluateRoutingError(
      { provider: "openai", status: 429, rawText: "Too Many Requests rate limit", model: "openai/gpt-4o", nowMs: Date.now() },
      optimized.ruleEngine,
    );
    expect(hit.matched, "配额耗尽时确定性 429 规则没有生效").toBe(true);
  });
});

describe("分析记录边角：非错误/重复/已命中规则", () => {
  it("三类日志都有正确的 result、reason 与 jobId，重复和已命中不调 AI", async () => {
    const repo = await import("@/lib/optimizer/ruleRepository.js");
    await repo.upsertRule({
      provider: "openai",
      category: "server_error",
      action: "avoid",
      matchJson: { status: [500], bodyContains: ["edge hist matched"] },
      source: "auto",
      namespace: "auto",
      now: "2026-12-18T00:00:00.000Z",
    });

    const callModel = vi.fn(async () => aiRule("edge hist unknown"));
    const events = [
      { entryId: "h1", entryFingerprint: "edge-fp-1", provider: "openai", status: 200, messageSignature: "ok", timestamp: "2026-12-18T00:00:01.000Z" },
      { entryId: "h2", entryFingerprint: "edge-fp-2", provider: "openai", status: 500, messageSignature: "edge hist unknown", timestamp: "2026-12-18T00:00:02.000Z" },
      { entryId: "h3", entryFingerprint: "edge-fp-3", provider: "openai", status: 500, messageSignature: "edge hist unknown", timestamp: "2026-12-18T00:00:03.000Z" },
      { entryId: "h4", entryFingerprint: "edge-fp-4", provider: "openai", status: 500, messageSignature: "edge hist matched", timestamp: "2026-12-18T00:00:04.000Z" },
    ];
    const { runColdStartJob } = await import("@/lib/optimizer/coldStartJob.js");
    const run = await runColdStartJob({
      events,
      enableAi: true,
      now: "2026-12-18T00:10:00.000Z",
      dailyAiLimit: 100,
      settings: { enabled: true, analysisModel: { model: "test/analysis" } },
      deps: {
        persistRule: vi.fn(async () => ({ ok: true, action: "created", rule: { ruleId: "edge-hist" } })),
        callAnalysisModel: callModel,
        refreshRuntime: vi.fn(async () => ({})),
      },
    });
    expect(run.ok).toBe(true);
    expect(run.jobId, "历史 job 没有返回 jobId").toBeTruthy();

    const { listAnalysisRecords } = await import("@/lib/optimizer/analysisRecordRepository.js");
    const records = await listAnalysisRecords({ limit: 100 });
    const byFp = (fp) => records.find((record) => record.entryFingerprint === fp);
    expect(byFp("edge-fp-1")?.result, "非错误日志结果不正确").toBe("skipped_not_error");
    expect(byFp("edge-fp-1")?.reason, "非错误日志缺少原因").toBeTruthy();
    expect(byFp("edge-fp-3")?.result, "重复日志结果不正确").toBe("skipped_duplicate");
    expect(byFp("edge-fp-3")?.reason, "重复日志缺少原因").toBeTruthy();
    expect(byFp("edge-fp-4")?.result, "已命中规则日志结果不正确").toBe("skipped_existing_rule");
    expect(byFp("edge-fp-4")?.reason, "已命中规则日志缺少原因").toBeTruthy();
    for (const fp of ["edge-fp-1", "edge-fp-2", "edge-fp-3", "edge-fp-4"]) {
      expect(byFp(fp)?.jobId, `${fp} 的记录没有关联 jobId`).toBe(run.jobId);
    }

    const prompts = callModel.mock.calls.map((call) => (call[0]?.messages?.[1]?.content || "").toLowerCase());
    expect(prompts.filter((text) => text.includes("edge hist unknown"))).toHaveLength(1);
    expect(prompts.some((text) => text.includes("edge hist matched"))).toBe(false);
  });
});

describe("OPT-RE14 边角：进程重启后按基线恢复", () => {
  it("停机期间过期的 avoid 在首请求前归档并恢复写入前权重与状态", async () => {
    const repo = await import("@/lib/optimizer/ruleRepository.js");
    const { buildAutoRuleInput } = await import("@/lib/optimizer/autoRuleWriter.js");
    const t0 = Date.now() - 25 * HOUR;
    const saved = await repo.upsertRule(
      buildAutoRuleInput(
        {
          provider: "openai",
          category: "server_error",
          action: "avoid",
          weight: 30,
          baselineWeight: 55,
          baselineStatus: "active",
          signature: "openai|500|edge restart restore",
          match: { status: [500], bodyContains: ["edge restart restore"] },
        },
        { now: new Date(t0).toISOString() },
      ),
    );
    expect(saved.ok).toBe(true);
    const ruleId = saved.rule.ruleId;

    // 模拟进程重启：关闭数据库、清空进程内状态并重新加载模块。
    try {
      await global._dbAdapter?.instance?.close?.();
    } catch {}
    delete global._dbAdapter;
    delete global._optimizerRuntimeState;
    delete global._optimizerSchedulerState;
    vi.resetModules();

    // 走真实启动入口：startOptimizerScheduler 在启动时只刷新快照，首次 tick 才做生命周期到期。
    process.env.AUTO_OPTIMIZER_DISABLE_SCHEDULER = "1";
    const scheduler = await import("@/sse/services/optimizerScheduler.js");
    const runtime = await import("@/sse/services/optimizerRuntime.js");
    scheduler.startOptimizerScheduler();
    await new Promise((resolve) => setTimeout(resolve, 100));
    scheduler.stopOptimizerScheduler();
    delete process.env.AUTO_OPTIMIZER_DISABLE_SCHEDULER;

    const repoAfter = await import("@/lib/optimizer/ruleRepository.js");
    const atStartup = await repoAfter.getErrorRuleById(ruleId);
    const settings = { enabled: true, rules: [], comboNames: [], applyToCombos: true, applyToAdapters: true };
    const optimized = runtime.optimizeCandidates(["openai/gpt-4o"], { kind: "adapter", settings });
    const { evaluateRoutingError } = await import("open-sse/services/errorRouter.js");
    const firstRequest = evaluateRoutingError(
      { provider: "openai", status: 500, rawText: "edge restart restore", model: "openai/gpt-4o", nowMs: Date.now() },
      optimized.ruleEngine,
    );
    expect(firstRequest.matched, "重启后过期规则仍参与首请求匹配").toBe(false);

    // 首次生命周期 tick 应完成归档与基线恢复，作为“启动窗口”问题的对照。
    const { processExpiredOptimizerActions } = await import("@/lib/optimizer/expiryService.js");
    await processExpiredOptimizerActions();
    await runtime.refreshOptimizerRuntime({ force: true });
    const afterTick = await repoAfter.getErrorRuleById(ruleId);
    expect(afterTick.status, "首次 tick 后过期规则仍未归档").toBe("archived");
    expect(afterTick.restoredWeight, "首次 tick 后没有恢复写入前权重").toBe(55);
    expect(afterTick.baselineStatus, "首次 tick 后丢失写入前状态").toBe("active");
    const eventText = JSON.stringify(await repoAfter.listRuleEvents(ruleId));
    expect(eventText, "恢复没有写 restored 生命周期事件").toContain("restored");
    expect(eventText, "restored 事件没有记录恢复权重").toContain("55");

    expect(
      atStartup.status === "archived" && atStartup.restoredWeight === 55,
      `启动刷新没有在首请求前按基线恢复：status=${atStartup.status}, restoredWeight=${atStartup.restoredWeight}`,
    ).toBe(true);
  });
});

describe("OPT-RE10 边角：旧设置手工回写数据库", () => {
  it("读取路径会丢弃手工写入的旧定时分析字段，但保留合法 v2 字段", async () => {
    const { getSettings } = await import("@/lib/db/repos/settingsRepo.js");
    // 先初始化数据库与 settings 表。
    await getSettings();
    const { getAdapter } = await import("@/lib/db/driver.js");
    const db = await getAdapter();
    const raw = {
      autoOptimizer: {
        enabled: true,
        analysisScheduleEnabled: true,
        analysisIntervalMinutes: 5,
        minAnalysisIntervalSeconds: 600,
        logWindowLines: 5000,
      },
    };
    db.run(
      `INSERT INTO settings(id, data) VALUES(1, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data`,
      [JSON.stringify(raw)],
    );

    // 确认旧字段确实已经写进数据库，而不是默认值不存在。
    const stored = JSON.parse(db.get(`SELECT data FROM settings WHERE id = 1`).data);
    expect(stored.autoOptimizer.minAnalysisIntervalSeconds, "测试前置：旧字段没有写入数据库").toBe(600);

    const settings = await getSettings();
    for (const key of ["analysisScheduleEnabled", "analysisIntervalMinutes", "minAnalysisIntervalSeconds", "logWindowLines"]) {
      expect(settings.autoOptimizer, `读取路径采纳了旧字段 ${key}`).not.toHaveProperty(key);
    }
    expect(settings.autoOptimizer.enabled, "清洗旧字段时误删了合法 v2 字段").toBe(true);
  });
});
