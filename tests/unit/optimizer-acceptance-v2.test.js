// OPT-001 v2 验收用例（OPT-RE10～OPT-RE14）：按 docs/验收清单.md §8 逐条验证。
// 断言写的是 v2 要求的行为；失败即表示实现与该条验收口径不一致。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const repoRoot = path.resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
const originalDataDir = process.env.DATA_DIR;
let tempDir;

// 递归列出目录下的 .js 文件。
function listJsFiles(dir) {
  const result = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === ".next") continue;
      result.push(...listJsFiles(full));
    } else if (entry.name.endsWith(".js")) {
      result.push(full);
    }
  }
  return result;
}

// 在 src 与 open-sse 中查找包含指定文本的文件。
function findText(needle) {
  const hits = [];
  for (const dir of ["src", "open-sse"]) {
    for (const file of listJsFiles(path.join(repoRoot, dir))) {
      if (fs.readFileSync(file, "utf8").includes(needle)) hits.push(path.relative(repoRoot, file));
    }
  }
  return hits;
}

// 每个用例独立的临时数据库目录。
beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "10router-accept-v2-"));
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
  // Windows 上文件仍被占用时重试几次，避免 rmSync 报 EPERM 假失败。
  try { fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

describe("OPT-RE10 旧版清零与单一权威", () => {
  it("默认设置与规范化结果不再包含旧定时分析字段", async () => {
    const { DEFAULT_AUTO_OPTIMIZER, normalizeAutoOptimizer } = await import("@/lib/db/repos/settingsRepo.js");
    const legacyKeys = ["analysisScheduleEnabled", "analysisIntervalMinutes", "minAnalysisIntervalSeconds", "logWindowLines"];
    for (const key of legacyKeys) {
      expect(DEFAULT_AUTO_OPTIMIZER, `默认设置仍包含旧字段 ${key}`).not.toHaveProperty(key);
      const normalized = normalizeAutoOptimizer({ [key]: 123 });
      expect(normalized, `规范化结果仍保留旧字段 ${key}`).not.toHaveProperty(key);
    }
  });

  it("保存设置后返回的 JSON 不再回填旧字段", async () => {
    const { updateSettings, getSettings } = await import("@/lib/db/repos/settingsRepo.js");
    await updateSettings({ autoOptimizer: { enabled: true } });
    const settings = await getSettings();
    for (const key of ["analysisScheduleEnabled", "analysisIntervalMinutes", "minAnalysisIntervalSeconds", "logWindowLines"]) {
      expect(settings.autoOptimizer, `设置读取仍回填旧字段 ${key}`).not.toHaveProperty(key);
    }
  });

  it("运行时代码不再保留旧字段、5/10/20 出队阈值与旧轮询 worker", () => {
    const legacyNames = [
      "analysisScheduleEnabled",
      "analysisIntervalMinutes",
      "minAnalysisIntervalSeconds",
      "logWindowLines",
      "runUnknownSignaturePoll",
      "minWindowCount",
      "minTotalCount",
      "chronicMinCount",
    ];
    const hits = legacyNames.flatMap((name) => findText(name).map((file) => `${name} -> ${file}`));
    expect(hits).toEqual([]);
    // 全量扫描 src 文本，并发满载下可能超过默认 5s，放宽超时避免假失败。
  }, 30000);

  it("候选确认/驳回不再作为生产入口", () => {
    const candidateRoute = path.join(repoRoot, "src/app/api/optimizer/rules/candidates/route.js");
    expect(fs.existsSync(candidateRoute), "候选审核 API 仍存在").toBe(false);
    const ruleEngineClient = fs.readFileSync(
      path.join(repoRoot, "src/app/(dashboard)/dashboard/optimizer/rules/RuleEngineClient.js"),
      "utf8",
    );
    expect(ruleEngineClient).not.toContain("Approve selected");
    expect(ruleEngineClient).not.toContain("/api/optimizer/rules/candidates");
  });
});

describe("OPT-RE12 解析后立即生效（含限流类）", () => {
  it("未命中时立刻异步触发解析，不阻塞当前错误处理", async () => {
    // 用可手动完成的解析 Promise 证明调用方没有被 AI 阻塞。
    let resolveParse;
    const parsePromise = new Promise((resolve) => {
      resolveParse = resolve;
    });
    const trigger = vi.fn(() => parsePromise);
    const parserPath = path.join(repoRoot, "src/lib/optimizer/realtimeRuleParser.js");
    vi.doMock(parserPath, () => ({ triggerRealtimeParse: trigger }));
    try {
      const { handleRuleEngineOutcome } = await import("@/lib/optimizer/ruleEngine.js");
      const input = { provider: "openai", status: 500, rawText: "alpha immediate async case", traceId: "t-1" };
      const result = { matched: false, rule: null, decision: null, normalized: { providerCanonical: "openai", status: 500, signature: "openai|500|alpha", extracted: {} } };
      // handle 本身必须立即返回，而不是等待 AI。
      await handleRuleEngineOutcome({ input, result });
      // 动态 import 是异步的，等待解析入口被调度；此时 parsePromise 仍未完成。
      await vi.waitFor(() => expect(trigger).toHaveBeenCalledTimes(1), { timeout: 2000 });
      resolveParse({ ok: true });
      await parsePromise;
    } finally {
      vi.doUnmock(parserPath);
    }
  });

  it("命中现有规则时按规则处理，不再触发 AI 解析", async () => {
    const trigger = vi.fn();
    const parserPath = path.join(repoRoot, "src/lib/optimizer/realtimeRuleParser.js");
    vi.doMock(parserPath, () => ({ triggerRealtimeParse: trigger }));
    try {
      const { handleRuleEngineOutcome } = await import("@/lib/optimizer/ruleEngine.js");
      const input = { provider: "openai", status: 500, rawText: "matched rule case", traceId: "t-hit" };
      const result = {
        matched: true,
        rule: { ruleId: "rule-hit", category: "server_error", action: "avoid", confidence: 0.9 },
        decision: { category: "server_error", action: "avoid", confidence: 0.9 },
        normalized: { providerCanonical: "openai", status: 500, signature: "openai|500|matched rule case", extracted: {} },
      };
      await handleRuleEngineOutcome({ input, result });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(trigger).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock(parserPath);
    }
  });

  it("非限流类：AI 写规则后不推进调度时间，下一次同签名请求直接命中", async () => {
    const { updateSettings } = await import("@/lib/db/repos/settingsRepo.js");
    await updateSettings({ autoOptimizer: { enabled: true, analysisModel: { model: "test/analysis" } } });
    const { triggerRealtimeParse, resetRealtimeParserState } = await import("@/lib/optimizer/realtimeRuleParser.js");
    resetRealtimeParserState();
    const callModel = vi.fn(async () => ({
      ok: true,
      model: "test/analysis",
      content: JSON.stringify({
        category: "server_error",
        action: "avoid",
        match: { status: [500], bodyContains: ["zeta immediate failure"], bodyNotContains: [], headerContains: [] },
        extract: { retryAfterFrom: "auto" },
        confidence: 0.9,
        reason: "验收用例",
      }),
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    }));
    const first = await triggerRealtimeParse(
      { provider: "openai", status: 500, rawText: "zeta immediate failure", traceId: "t-2" },
      {
        settings: { enabled: true, analysisModel: { model: "test/analysis" }, aiDailyLimit: 100 },
        callModel,
        quotaStore: new Map(),
        recordAnalysis: async () => ({}),
      },
    );
    expect(first.result).toBe("rule_created");
    expect(callModel).toHaveBeenCalledTimes(1);

    // 不启动调度器、不推进任何时间，直接模拟下一次请求的规则快照与匹配。
    const runtime = await import("@/sse/services/optimizerRuntime.js");
    const settings = { enabled: true, rules: [], comboNames: [], applyToCombos: true, applyToAdapters: true };
    const optimized = runtime.optimizeCandidates(["openai/gpt-4o"], { kind: "adapter", settings });
    expect(Array.isArray(optimized.ruleEngine?.rules)).toBe(true);
    expect(optimized.ruleEngine.rules.some((rule) => rule.category === "server_error")).toBe(true);

    const { evaluateRoutingError } = await import("open-sse/services/errorRouter.js");
    const second = evaluateRoutingError(
      { provider: "openai", status: 500, rawText: "zeta immediate failure", model: "openai/gpt-4o", nowMs: Date.now() },
      optimized.ruleEngine,
    );
    expect(second.matched).toBe(true);
    expect(second.rule.category).toBe("server_error");
  });

  it("限流类：解析后同样必须进入请求路径，下一次同签名 429 直接命中", async () => {
    const { updateSettings } = await import("@/lib/db/repos/settingsRepo.js");
    await updateSettings({ autoOptimizer: { enabled: true, analysisModel: { model: "test/analysis" } } });
    const { triggerRealtimeParse, resetRealtimeParserState } = await import("@/lib/optimizer/realtimeRuleParser.js");
    resetRealtimeParserState();
    const callModel = vi.fn(async () => {
      throw new Error("限流模板命中时不应调用 AI");
    });
    const first = await triggerRealtimeParse(
      { provider: "openai", status: 429, rawText: "Too Many Requests rate limit", traceId: "t-3" },
      {
        settings: { enabled: true, analysisModel: { model: "test/analysis" }, aiDailyLimit: 100 },
        callModel,
        quotaStore: new Map(),
        recordAnalysis: async () => ({}),
      },
    );
    // 限流类允许只写冷却，但冷却状态必须立即进入请求路径。
    expect(first.ok).toBe(true);

    const runtime = await import("@/sse/services/optimizerRuntime.js");
    const settings = { enabled: true, rules: [], comboNames: [], applyToCombos: true, applyToAdapters: true };
    const optimized = runtime.optimizeCandidates(["openai/gpt-4o"], { kind: "adapter", settings });
    const { evaluateRoutingError } = await import("open-sse/services/errorRouter.js");
    const second = evaluateRoutingError(
      { provider: "openai", status: 429, rawText: "Too Many Requests rate limit", model: "openai/gpt-4o", nowMs: Date.now() },
      optimized.ruleEngine,
    );
    expect(second.matched, "限流类解析结果没有进入请求路径").toBe(true);
  });

  it("运行时快照刷新失败不得静默返回成功", async () => {
    const { persistAutoRule } = await import("@/lib/optimizer/autoRuleWriter.js");
    const result = await persistAutoRule(
      {
        provider: "openai",
        category: "server_error",
        action: "avoid",
        signature: "openai|500|refresh fail",
        match: { status: [500], bodyContains: ["refresh fail"] },
        confidence: 0.9,
      },
      {
        upsertRule: vi.fn(async () => ({ ok: true, action: "created", rule: { ruleId: "r-refresh" } })),
        refreshRuntime: vi.fn(async () => {
          throw new Error("snapshot refresh failed");
        }),
      },
    );
    expect(result.ok).toBe(false);
    expect(String(result.reason || "")).toContain("refresh");
  });
});

describe("OPT-RE13 覆盖一致性与并发", () => {
  it("同一 (provider, category) 不同 action 只能有一条生效规则", async () => {
    const repo = await import("@/lib/optimizer/ruleRepository.js");
    const first = await repo.upsertRule({
      provider: "openai",
      category: "server_error",
      action: "avoid",
      matchJson: { status: [500], bodyContains: ["action avoid"] },
      source: "auto",
      namespace: "auto",
      now: "2026-12-18T00:00:00.000Z",
    });
    expect(first.ok).toBe(true);
    const second = await repo.upsertRule({
      provider: "openai",
      category: "server_error",
      action: "cooldown",
      matchJson: { status: [500], bodyContains: ["action cooldown"] },
      source: "auto",
      namespace: "auto",
      now: "2026-12-18T00:01:00.000Z",
    });
    expect(second.ok).toBe(true);
    const active = (await repo.listActiveErrorRules()).filter((rule) => rule.provider === "openai" && rule.category === "server_error");
    expect(active, "同一 provider/category 出现了多条 active 规则").toHaveLength(1);
  });

  it("连续 3 个不同签名：version 递增，旧签名条件仍可命中或有替换审计", async () => {
    const repo = await import("@/lib/optimizer/ruleRepository.js");
    const { resolveBestRule } = await import("open-sse/services/ruleMatcher.js");
    let ruleId = null;
    for (const [index, token] of ["token-one", "token-two", "token-three"].entries()) {
      const saved = await repo.upsertRule({
        provider: "openai",
        category: "server_error",
        action: "avoid",
        signature: `openai|500|${token}`,
        matchJson: { status: [500], bodyContains: [token] },
        source: "auto",
        namespace: "auto",
        now: `2026-12-18T00:0${index}:00.000Z`,
      });
      expect(saved.ok).toBe(true);
      ruleId = saved.rule.ruleId;
      expect(saved.rule.version).toBe(index + 1);
    }
    const active = (await repo.listActiveErrorRules()).filter((rule) => rule.provider === "openai" && rule.category === "server_error");
    expect(active).toHaveLength(1);
    // 旧签名 token-one 仍应命中（条件合并），否则必须有“旧条件被替换”的明确审计。
    const oldHit = resolveBestRule(active, { providerCanonical: "openai", status: 500, normalizedText: "token-one" });
    const events = await repo.listRuleEvents(ruleId);
    const hasReplacementAudit = events.some((event) => JSON.stringify(event.payload || {}).includes("token-one"));
    expect(Boolean(oldHit.rule) || hasReplacementAudit, "旧签名既不命中，也没有替换审计").toBe(true);
  });

  it("并发解析同一 ruleKey 不产生两条 active", async () => {
    const repo = await import("@/lib/optimizer/ruleRepository.js");
    const writes = await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        repo
          .upsertRule({
            provider: "openai",
            category: "server_error",
            action: "avoid",
            matchJson: { status: [500], bodyContains: [`concurrent-${index}`] },
            source: "auto",
            namespace: "auto",
            now: "2026-12-18T00:00:00.000Z",
          })
          .catch((error) => ({ ok: false, reason: error?.message || String(error) })),
      ),
    );
    const active = (await repo.listActiveErrorRules()).filter((rule) => rule.provider === "openai" && rule.category === "server_error");
    expect(active.length, "并发写入产生了重复 active").toBe(1);
    // 并发写入失败也应给出明确原因，而不是静默丢失。
    expect(writes.every((write) => write.ok || write.reason)).toBe(true);
  });
});

describe("OPT-RE14 avoid/降权 TTL 上限与自动恢复", () => {
  it("创建时保存写入前基线（baselineWeight/baselineStatus）", async () => {
    const repo = await import("@/lib/optimizer/ruleRepository.js");
    const { buildAutoRuleInput } = await import("@/lib/optimizer/autoRuleWriter.js");
    const input = buildAutoRuleInput({
      provider: "openai",
      category: "server_error",
      action: "avoid",
      weight: 55,
      signature: "openai|500|baseline case",
      match: { status: [500], bodyContains: ["baseline case"] },
    });
    // 等价基线字段：写入前权重/状态。
    expect(input.baselineWeight, "没有保存写入前权重基线").toBe(55);
    expect(input.baselineStatus, "没有保存写入前状态基线").toBe("active");
    const saved = await repo.upsertRule(input);
    expect(saved.ok).toBe(true);
    expect(saved.rule.baselineWeight).toBe(55);
    expect(saved.rule.baselineStatus).toBe("active");
  });

  it("1 小时 TTL：59 分钟仍生效，61 分钟恢复原权重并退出匹配", async () => {
    const repo = await import("@/lib/optimizer/ruleRepository.js");
    const { buildAutoRuleInput } = await import("@/lib/optimizer/autoRuleWriter.js");
    const t0 = Date.now() - 2 * 60 * 60 * 1000;
    const iso = (ms) => new Date(ms).toISOString();
    const saved = await repo.upsertRule(buildAutoRuleInput({
      provider: "openai",
      category: "server_error",
      action: "avoid",
      weight: 40,
      baselineWeight: 55,
      baselineStatus: "active",
      ttlMs: 60 * 60 * 1000,
      signature: "openai|500|ttl restore case",
      match: { status: [500], bodyContains: ["ttl restore case"] },
    }, { now: iso(t0) }));
    expect(saved.ok).toBe(true);
    const ruleId = saved.rule.ruleId;

    const at59 = await repo.archiveExpiredErrorRules(iso(t0 + 59 * 60 * 1000));
    expect(at59.expired).toBe(0);
    expect((await repo.getErrorRuleById(ruleId)).status).toBe("active");

    const at61 = await repo.archiveExpiredErrorRules(iso(t0 + 61 * 60 * 1000));
    expect(at61.expired).toBe(1);
    const restored = await repo.getErrorRuleById(ruleId);
    // 规则退出匹配，同时按写入前基线记录恢复结果。
    expect(restored.status, "到期后规则仍参与匹配").toBe("archived");
    expect(restored.restoredWeight, "到期没有恢复写入前权重").toBe(55);
    expect(restored.restoredAt, "到期没有记录恢复时间").toBeTruthy();

    const runtime = await import("@/sse/services/optimizerRuntime.js");
    await runtime.refreshOptimizerRuntime({ force: true });
    const settings = { enabled: true, rules: [], comboNames: [], applyToCombos: true, applyToAdapters: true };
    const optimized = runtime.optimizeCandidates(["openai/gpt-4o"], { kind: "adapter", settings });
    const { evaluateRoutingError } = await import("open-sse/services/errorRouter.js");
    const afterExpiry = evaluateRoutingError(
      { provider: "openai", status: 500, rawText: "ttl restore case", model: "openai/gpt-4o", nowMs: Date.now() },
      optimized.ruleEngine,
    );
    expect(afterExpiry.matched, "到期后请求仍被阻断").toBe(false);
  });

  it("30 天 TTL 必须被夹到 7 天硬上限", async () => {
    const { buildAutoRuleInput } = await import("@/lib/optimizer/autoRuleWriter.js");
    const input = buildAutoRuleInput({
      provider: "openai",
      category: "server_error",
      action: "avoid",
      ttlMs: 30 * 24 * 60 * 60 * 1000,
      maxTtlMs: 30 * 24 * 60 * 60 * 1000,
      match: { status: [500], bodyContains: ["ttl clamp case"] },
    });
    expect(input.ttlMs, "TTL 超过 7 天未被夹取").toBeLessThanOrEqual(7 * 24 * 60 * 60 * 1000);
    expect(input.maxTtlMs, "maxTtlMs 超过 7 天未被夹取").toBeLessThanOrEqual(7 * 24 * 60 * 60 * 1000);
  });

  it("进程重启后已过期规则在首个请求前不再生效", async () => {
    const repo = await import("@/lib/optimizer/ruleRepository.js");
    const { buildAutoRuleInput } = await import("@/lib/optimizer/autoRuleWriter.js");
    // 规则在 2 小时前创建、TTL 1 小时，模拟停机期间已经到期。
    const t0 = Date.now() - 2 * 60 * 60 * 1000;
    const saved = await repo.upsertRule(buildAutoRuleInput({
      provider: "openai",
      category: "server_error",
      action: "avoid",
      ttlMs: 60 * 60 * 1000,
      signature: "openai|500|restart expired case",
      match: { status: [500], bodyContains: ["restart expired case"] },
    }, { now: new Date(t0).toISOString() }));
    expect(saved.ok).toBe(true);
    // 模拟进程重启：关闭数据库、清空所有进程内状态并重新加载模块。
    try {
      await global._dbAdapter?.instance?.close?.();
    } catch {}
    delete global._dbAdapter;
    delete global._optimizerRuntimeState;
    vi.resetModules();

    // 重启后的启动动作只有一次运行时快照刷新，这正是首请求前的状态。
    const runtime = await import("@/sse/services/optimizerRuntime.js");
    await runtime.refreshOptimizerRuntime({ force: true });
    const settings = { enabled: true, rules: [], comboNames: [], applyToCombos: true, applyToAdapters: true };
    const optimized = runtime.optimizeCandidates(["openai/gpt-4o"], { kind: "adapter", settings });
    const { evaluateRoutingError } = await import("open-sse/services/errorRouter.js");
    const firstRequest = evaluateRoutingError(
      { provider: "openai", status: 500, rawText: "restart expired case", model: "openai/gpt-4o", nowMs: Date.now() },
      optimized.ruleEngine,
    );
    expect(firstRequest.matched, "重启后已过期规则仍参与首个请求匹配").toBe(false);
  });

  it("TTL 默认值与 7 天上限必须集中在 open-sse/config", async () => {
    const autoRuleWriter = fs.readFileSync(path.join(repoRoot, "src/lib/optimizer/autoRuleWriter.js"), "utf8");
    const errorRouter = fs.readFileSync(path.join(repoRoot, "open-sse/services/errorRouter.js"), "utf8");
    // 常量应来自 open-sse/config，而不是宿主/引擎文件里的字面量。
    expect(autoRuleWriter, "autoRuleWriter 仍硬编码 TTL 常量").not.toMatch(/7\s*\*\s*DAY_MS|DAY_MS\s*=\s*24|HOUR_MS\s*=\s*60/);
    expect(errorRouter, "errorRouter 仍硬编码 24h 默认 TTL").not.toMatch(/24\s*\*\s*60\s*\*\s*60\s*\*\s*1000/);
  });

  it("恢复/到期写生命周期事件并记录前后权重", async () => {
    const repo = await import("@/lib/optimizer/ruleRepository.js");
    const { buildAutoRuleInput } = await import("@/lib/optimizer/autoRuleWriter.js");
    const t0 = Date.now() - 2 * 60 * 60 * 1000;
    const iso = (ms) => new Date(ms).toISOString();
    const saved = await repo.upsertRule(buildAutoRuleInput({
      provider: "openai",
      category: "server_error",
      action: "avoid",
      weight: 40,
      baselineWeight: 55,
      baselineStatus: "active",
      ttlMs: 60 * 60 * 1000,
      signature: "openai|500|event case",
      match: { status: [500], bodyContains: ["event case"] },
    }, { now: iso(t0) }));
    expect(saved.ok).toBe(true);
    await repo.archiveExpiredErrorRules(iso(t0 + 90 * 60 * 1000));
    const events = await repo.listRuleEvents(saved.rule.ruleId);
    const lifecycle = events.find((event) => ["expired", "restored"].includes(event.eventType));
    expect(lifecycle, "没有 expired/restored 生命周期事件").toBeTruthy();
    const payload = lifecycle?.payload || {};
    // 恢复事件必须能追溯恢复后的权重与写入前基线。
    expect(Number(payload.restoredWeight)).toBe(55);
    expect(Number(payload.baselineWeight)).toBe(55);
    expect(payload.previousStatus).toBe("active");
  });
});

describe("分析记录可按单条日志追溯", () => {
  it("历史 job：非错误、重复、命中规则、AI 失败都有记录，且重复/命中签名不调 AI", async () => {
    const repo = await import("@/lib/optimizer/ruleRepository.js");
    await repo.upsertRule({
      provider: "openai",
      category: "server_error",
      action: "avoid",
      matchJson: { status: [500], bodyContains: ["beta matched rule"] },
      source: "auto",
      namespace: "auto",
      now: "2026-12-18T00:00:00.000Z",
    });
    const callModel = vi.fn(async () => ({ ok: false, error: "model_timeout" }));
    const events = [
      { entryId: "e1", entryFingerprint: "fp-1", provider: "openai", status: 200, messageSignature: "ok response", timestamp: "2026-12-18T00:00:01.000Z" },
      { entryId: "e2", entryFingerprint: "fp-2", provider: "openai", status: 500, messageSignature: "alpha broken pipe", timestamp: "2026-12-18T00:00:02.000Z" },
      { entryId: "e3", entryFingerprint: "fp-3", provider: "openai", status: 500, messageSignature: "alpha broken pipe", timestamp: "2026-12-18T00:00:03.000Z" },
      { entryId: "e4", entryFingerprint: "fp-4", provider: "openai", status: 500, messageSignature: "beta matched rule", timestamp: "2026-12-18T00:00:04.000Z" },
      { entryId: "e5", entryFingerprint: "fp-5", provider: "openai", status: 500, messageSignature: "gamma unknown case", timestamp: "2026-12-18T00:00:05.000Z" },
    ];
    const { runColdStartJob } = await import("@/lib/optimizer/coldStartJob.js");
    const run = await runColdStartJob({
      events,
      enableAi: true,
      now: "2026-12-18T00:10:00.000Z",
      dailyAiLimit: 100,
      settings: { enabled: true, analysisModel: { model: "test/analysis" } },
      deps: {
        persistRule: vi.fn(async () => ({ ok: true, action: "created", rule: { ruleId: "rule-x" } })),
        callAnalysisModel: callModel,
        refreshRuntime: vi.fn(async () => ({})),
      },
    });
    expect(run.ok).toBe(true);

    const { listAnalysisRecords } = await import("@/lib/optimizer/analysisRecordRepository.js");
    // 当前实现不透传 jobId，这里按逐条日志指纹核对记录内容。
    const records = await listAnalysisRecords({ limit: 100 });
    const results = records.map((record) => record.result);
    expect(results).toContain("skipped_not_error");
    expect(results).toContain("skipped_duplicate");
    expect(results).toContain("skipped_existing_rule");
    expect(results).toContain("ai_failed");
    // 每条日志都能按 entryFingerprint 查到结果与原因。
    const single = await listAnalysisRecords({ entryFingerprint: "fp-3" });
    expect(single).toHaveLength(1);
    expect(single[0].result).toBe("skipped_duplicate");
    expect(single[0].reason).toBeTruthy();
    // 重复签名与已命中规则的签名不得调用 AI。
    const promptTexts = callModel.mock.calls.map((call) => (call[0]?.messages?.[1]?.content || "").toLowerCase());
    expect(promptTexts.filter((text) => text.includes("alpha broken pipe"))).toHaveLength(1);
    expect(promptTexts.some((text) => text.includes("beta matched rule"))).toBe(false);
  });

  it("历史 job：配额超限不调用 AI，但记录 skipped_quota 与原因", async () => {
    const callModel = vi.fn(async () => ({ ok: true, content: "{}" }));
    const { runColdStartJob } = await import("@/lib/optimizer/coldStartJob.js");
    const run = await runColdStartJob({
      events: [{ entryId: "q1", entryFingerprint: "fp-q1", provider: "openai", status: 500, messageSignature: "delta quota case", timestamp: "2026-12-18T00:00:01.000Z" }],
      enableAi: true,
      now: "2026-12-18T00:10:00.000Z",
      dailyAiLimit: 0,
      settings: { enabled: true, analysisModel: { model: "test/analysis" } },
      deps: {
        persistRule: vi.fn(async () => ({ ok: true, action: "created", rule: { ruleId: "rule-y" } })),
        callAnalysisModel: callModel,
        refreshRuntime: vi.fn(async () => ({})),
      },
    });
    expect(run.ok).toBe(true);
    expect(callModel).not.toHaveBeenCalled();
    const { listAnalysisRecords } = await import("@/lib/optimizer/analysisRecordRepository.js");
    const [record] = await listAnalysisRecords({ entryFingerprint: "fp-q1" });
    expect(record?.result).toBe("skipped_quota");
    expect(record?.reason).toBe("daily_ai_quota_exhausted");
  });

  it("实时解析：同签名重复报错也要留下可查记录", async () => {
    const { resetRealtimeParserState, triggerRealtimeParse } = await import("@/lib/optimizer/realtimeRuleParser.js");
    resetRealtimeParserState();
    const records = [];
    const deps = {
      settings: { enabled: true, analysisModel: { model: "test/analysis" }, aiDailyLimit: 100 },
      callModel: vi.fn(async () => ({ ok: false, error: "model_timeout" })),
      recordAnalysis: vi.fn(async (record) => {
        records.push(record);
        return record;
      }),
      quotaStore: new Map(),
    };
    const input = { provider: "openai", status: 500, rawText: "epsilon realtime failure", traceId: "t-dup" };
    await triggerRealtimeParse(input, deps);
    await triggerRealtimeParse(input, deps);
    expect(records.length, "同签名第二次报错没有分析记录").toBe(2);
    expect(deps.callModel).toHaveBeenCalledTimes(1);
  });

  it("实时解析：AI 失败与配额超限都写入原因", async () => {
    const { resetRealtimeParserState, triggerRealtimeParse } = await import("@/lib/optimizer/realtimeRuleParser.js");
    resetRealtimeParserState();
    const records = [];
    const deps = {
      settings: { enabled: true, analysisModel: { model: "test/analysis" }, aiDailyLimit: 100 },
      callModel: vi.fn(async () => ({ ok: false, error: "model_timeout" })),
      recordAnalysis: vi.fn(async (record) => {
        records.push(record);
        return record;
      }),
      quotaStore: new Map(),
    };
    await triggerRealtimeParse({ provider: "openai", status: 500, rawText: "theta ai failure", traceId: "t-ai" }, deps);
    expect(records[0]?.result).toBe("ai_failed");
    expect(records[0]?.reason).toContain("model_timeout");

    resetRealtimeParserState();
    const quotaDeps = {
      ...deps,
      settings: { enabled: true, analysisModel: { model: "test/analysis" }, aiDailyLimit: 0 },
      callModel: vi.fn(),
      recordAnalysis: vi.fn(async (record) => {
        records.push(record);
        return record;
      }),
      quotaStore: new Map(),
    };
    await triggerRealtimeParse({ provider: "openai", status: 500, rawText: "iota quota case", traceId: "t-quota" }, quotaDeps);
    expect(quotaDeps.callModel).not.toHaveBeenCalled();
    expect(records[1]?.result).toBe("skipped_quota");
    expect(records[1]?.reason).toBe("daily_ai_quota_exhausted");
  });
});
