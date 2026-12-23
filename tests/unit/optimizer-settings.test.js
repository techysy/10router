// 验证自动优化器默认值和嵌套配置规范化。
import { describe, expect, it } from "vitest";
import { ALL_COOLING_FALLBACK_DEFAULT, DEFAULT_AUTO_OPTIMIZER, mergeWithDefaults, normalizeAutoOptimizer } from "@/lib/db/repos/settingsRepo.js";

describe("optimizer settings", () => {
  it("旧设置缺少 autoOptimizer 时保持关闭和空授权", () => {
    // 合并一份没有优化器字段的旧设置。
    const settings = mergeWithDefaults({ autoCompactEnabled: true });
    // 总开关必须默认关闭。
    expect(settings.autoOptimizer.enabled).toBe(false);
    // 授权组合必须默认为空。
    expect(settings.autoOptimizer.comboNames).toEqual([]);
    // 自动暂停默认开启，但只有总开关开启且存在活动动作时才生效。
    expect(settings.autoOptimizer.autoDisable).toBe(true);
    // 其他既有设置不受影响。
    expect(settings.autoCompactEnabled).toBe(true);
  });

  it("部分配置与默认值逐字段合并", () => {
    // 只提供一个布尔字段和一个组合。
    const normalized = normalizeAutoOptimizer({ enabled: true, comboNames: [" main ", "main", ""] });
    // 明确开启的字段应保留。
    expect(normalized.enabled).toBe(true);
    // 组合名称应去空白、去重并移除空项。
    expect(normalized.comboNames).toEqual(["main"]);
    // 未提供的探针上限使用默认值。
    expect(normalized.probeMaxModelsPerRun).toBe(DEFAULT_AUTO_OPTIMIZER.probeMaxModelsPerRun);
    // 未提供的摘要保留数使用默认值。
    expect(normalized.summaryRetention).toBe(DEFAULT_AUTO_OPTIMIZER.summaryRetention);
  });

  it("免费模型白名单与供应商排序值被规范化保留", () => {
    // 输入包含重复、空白与非法排序值。
    const normalized = normalizeAutoOptimizer({
      freeModels: ["p/a", " p/a ", "", "q/b"],
      providerOrder: { p: 5, q: "abc", R: "12.6" },
    });
    // 免费模型去重去空保留。
    expect(normalized.freeModels).toEqual(["p/a", "q/b"]);
    // 供应商排序值只保留有限数字并夹为整数，键转小写。
    expect(normalized.providerOrder).toEqual({ p: 5, r: 13 });
    // 未提供时免费列表默认为空数组。
    expect(normalizeAutoOptimizer({}).freeModels).toEqual([]);
  });

  it("组合生成标准与全部探测参数有默认值并被夹取", () => {
    // 新配置未提供时使用安全默认值；最低分配置已删除，生成只按档位过滤。
    const defaults = normalizeAutoOptimizer({});
    expect(defaults).toMatchObject({
      comboMaxModelsPerProvider: 3,
      comboMaxTotalModels: 20,
      probeConcurrency: 2,
      probeRetries: 1,
    });
    expect(defaults.comboMinScore).toBeUndefined();
    // 越界输入不能放大成无限批量或无限并发。
    const bounded = normalizeAutoOptimizer({
      comboMinScore: 999,
      comboMaxModelsPerProvider: 0,
      comboMaxTotalModels: 9999,
      probeConcurrency: 9,
      probeRetries: 9,
    });
    expect(bounded).toMatchObject({
      comboMaxModelsPerProvider: 1,
      comboMaxTotalModels: 100,
      probeConcurrency: 4,
      probeRetries: 3,
    });
    // 旧设置里的 comboMinScore 不再写回配置。
    expect(bounded.comboMinScore).toBeUndefined();
  });

  it("限流冷却默认启用，旧配置缺失时兼容，非法时长被限制", () => {
    // 旧配置没有新字段时使用 fail-open 默认：全冷却仍照常请求（D1 定案）。
    const legacy = normalizeAutoOptimizer({ enabled: true });
    expect(legacy.rateLimitCooldownEnabled).toBe(true);
    expect(legacy.rateLimitRespectRetryAfter).toBe(true);
    expect(legacy.rateLimitBaseSeconds).toBe(60);
    expect(legacy.rateLimitMaxSeconds).toBe(86400);
    expect(legacy.rateLimitAllowAllCoolingFallback).toBe(true);
    // 用户显式关闭或改为 fail-closed 必须保留。
    const customized = normalizeAutoOptimizer({
      rateLimitCooldownEnabled: false,
      rateLimitRespectRetryAfter: false,
      rateLimitAllowAllCoolingFallback: false,
      rateLimitBaseSeconds: 10,
      rateLimitMaxSeconds: 5,
      rateLimitBackoffMultiplier: 3,
    });
    expect(customized.rateLimitCooldownEnabled).toBe(false);
    expect(customized.rateLimitRespectRetryAfter).toBe(false);
    expect(customized.rateLimitAllowAllCoolingFallback).toBe(false);
    // 最大冷却不能小于基础冷却。
    expect(customized.rateLimitBaseSeconds).toBe(10);
    expect(customized.rateLimitMaxSeconds).toBe(10);
    expect(customized.rateLimitBackoffMultiplier).toBe(3);
    // 极端输入被夹取，避免长期跳过。
    const bounded = normalizeAutoOptimizer({ rateLimitBaseSeconds: -100, rateLimitMaxSeconds: 999999999, rateLimitBackoffMultiplier: 99 });
    expect(bounded.rateLimitBaseSeconds).toBe(1);
    expect(bounded.rateLimitMaxSeconds).toBe(2592000);
    expect(bounded.rateLimitBackoffMultiplier).toBe(4);
  });

  it("三个冷却开关经真实合并产物保持布尔语义，默认口径为 fail-open", () => {
    // 面板新增的三个开关都走同一条布尔归一化：字符串 "false" 不能把它误开。
    const fromStrings = mergeWithDefaults({
      autoOptimizer: {
        rateLimitCooldownEnabled: "false",
        rateLimitRespectRetryAfter: "false",
        rateLimitAllowAllCoolingFallback: "false",
      },
    }).autoOptimizer;
    expect(fromStrings.rateLimitCooldownEnabled).toBe(true);
    expect(fromStrings.rateLimitRespectRetryAfter).toBe(true);
    expect(fromStrings.rateLimitAllowAllCoolingFallback).toBe(ALL_COOLING_FALLBACK_DEFAULT);
    // 用户显式关闭必须原样保留，运行时据此激活快速失败分支。
    const explicit = mergeWithDefaults({
      autoOptimizer: {
        rateLimitCooldownEnabled: false,
        rateLimitRespectRetryAfter: false,
        rateLimitAllowAllCoolingFallback: false,
      },
    }).autoOptimizer;
    expect(explicit.rateLimitCooldownEnabled).toBe(false);
    expect(explicit.rateLimitRespectRetryAfter).toBe(false);
    expect(explicit.rateLimitAllowAllCoolingFallback).toBe(false);
    // 默认值口径与运行时一致：fail-open（true）。
    expect(DEFAULT_AUTO_OPTIMIZER.rateLimitAllowAllCoolingFallback).toBe(true);
    expect(ALL_COOLING_FALLBACK_DEFAULT).toBe(true);
  });

  it("手动规则规范化并限制声明式字段、权重和能力别名", () => {
    // 提供两条合法规则和一条非法对象。
    const normalized = normalizeAutoOptimizer({
      rules: [
        { id: "rule-1", name: "视觉优先", enabled: false, action: "prefer", provider: "p", capabilities: ["vision", "audioInput"], scope: "combo", comboNames: ["main", " main "], weight: 999, priority: -5, source: "ai", reason: "证据" },
        null,
      ],
    });
    // 非法项被过滤，provider 原样保留，能力别名归一化，权重和优先级被夹取。
    expect(normalized.rules).toHaveLength(1);
    expect(normalized.rules[0]).toMatchObject({ id: "rule-1", name: "视觉优先", enabled: false, action: "prefer", provider: "p", capabilities: ["vision", "audioinput"], weight: 100, priority: 0, source: "ai" });
    // 空数组是明确的整体删除语义，不能回退默认规则。
    expect(normalizeAutoOptimizer({ rules: [] }).rules).toEqual([]);
    // observe 是“只记录命中、不改变排序”的合法动作，保存时不能被改写成 avoid。
    const observed = normalizeAutoOptimizer({
      rules: [{ id: "observe-1", name: "观察供应商", action: "observe", provider: "p", enabled: true }],
    });
    expect(observed.rules[0].action).toBe("observe");
    // 同一供应商的重复历史规则保存时必须合并为一条供应商级策略。
    const merged = normalizeAutoOptimizer({
      rules: [
        { id: "p-1", name: "降权 · p", action: "avoid", provider: "p", capabilities: [], weight: 30, priority: 100, source: "history" },
        { id: "p-2", name: "降权 · p", action: "avoid", provider: "p", capabilities: [], weight: 70, priority: 120, source: "history" },
        { id: "q-1", name: "观察 · q", action: "observe", provider: "q", capabilities: [] },
      ],
    });
    expect(merged.rules).toHaveLength(2);
    const providerRule = merged.rules.find((rule) => rule.provider === "p");
    expect(providerRule).toMatchObject({ action: "avoid", weight: 70, priority: 120 });
    // 合并后不再保留任何模型级字段。
    expect(providerRule.models).toBeUndefined();
    // 没有 provider 的手动草稿保持原样，等待用户填写目标供应商。
    const drafts = normalizeAutoOptimizer({ rules: [{ id: "draft-1", name: "草稿", provider: "" }] });
    expect(drafts.rules).toHaveLength(1);
    expect(drafts.rules[0].provider).toBe("");
    // 旧的具体模型数组不能再反推出 provider，必须显式按供应商配置。
    const legacyModelsOnly = normalizeAutoOptimizer({
      rules: [{ id: "legacy-1", action: "prefer", models: ["p/a"], weight: 30 }],
    });
    expect(legacyModelsOnly.rules[0].provider).toBe("");
  });

  it("限流动作保存窗口时长；旧版无时长的 rateLimit 迁移为完全排除", () => {
    // 手动时长：0 表示跟随实时信号，正数表示固定窗口。
    const manual = normalizeAutoOptimizer({
      rules: [
        { id: "limit-auto", name: "限流 p", action: "rateLimit", provider: "p", cooldownSeconds: 0 },
        { id: "limit-fixed", name: "限流 q", action: "rateLimit", provider: "q", cooldownSeconds: 600 },
      ],
    });
    const auto = manual.rules.find((rule) => rule.id === "limit-auto");
    const fixed = manual.rules.find((rule) => rule.id === "limit-fixed");
    expect(auto).toMatchObject({ action: "rateLimit", cooldownSeconds: 0 });
    // 自动模式也有窗口起点，运行时只负责注入实时信号的截止时间。
    expect(typeof auto.cooldownStartedAt).toBe("string");
    expect(fixed).toMatchObject({ action: "rateLimit", cooldownSeconds: 600 });
    // 非法时长被夹取到 30 天。
    const bounded = normalizeAutoOptimizer({ rules: [{ id: "limit-max", action: "rateLimit", provider: "p", cooldownSeconds: 99999999 }] });
    expect(bounded.rules[0].cooldownSeconds).toBe(2592000);
    // 旧数据：rateLimit 没有时长字段时表示旧的“完全排除”，迁移为独立动作。
    const legacy = normalizeAutoOptimizer({ rules: [{ id: "old-limit", action: "rateLimit", provider: "p" }] });
    expect(legacy.rules[0]).toMatchObject({ action: "excludeAll", cooldownSeconds: 0, cooldownStartedAt: null });
    // 非限流动作用不保存窗口字段。
    const prefer = normalizeAutoOptimizer({ rules: [{ id: "prefer-1", action: "prefer", provider: "p", cooldownSeconds: 600 }] });
    expect(prefer.rules[0]).toMatchObject({ action: "prefer", cooldownSeconds: 0, cooldownStartedAt: null });
  });

  it("历史规则保留结构化依据并过滤原始日志等非白名单字段", () => {
    const normalized = normalizeAutoOptimizer({
      rules: [{
        id: "history-1",
        name: "降权 p/a",
        action: "avoid",
        source: "history",
        evidence: {
          summary: "近期 20 次限流",
          method: "只统计明确错误",
          metrics: { rateLimits: 20, unknownEvents: 500, rawLine: "secret" },
          recent: { totalSignals: 6 },
          combos: ["main"],
          from: "2026-12-11",
          to: "2026-12-13",
          rawLogs: ["must-not-persist"],
          apiKey: "must-not-persist",
        },
      }],
    });
    const evidence = normalized.rules[0].evidence;
    expect(evidence).toMatchObject({ summary: "近期 20 次限流", metrics: { rateLimits: 20, unknownEvents: 500 }, recent: { totalSignals: 6 } });
    expect(evidence.rawLogs).toBeUndefined();
    expect(evidence.apiKey).toBeUndefined();
    expect(Object.keys(evidence.metrics)).not.toContain("rawLine");
  });

  it("非法类型和越界数值被安全收敛", () => {
    // 传入字符串布尔值、负数、超大批量和颠倒的暂停区间。
    const normalized = normalizeAutoOptimizer({
      enabled: "false",
      autoPauseSeconds: 1,
      minPauseSeconds: 1000,
      maxPauseSeconds: 10,
      probeBatchSize: 999,
      probeMaxModelsPerRun: -10,
      routerModel: 123,
      comboNames: "main",
    });
    // 非严格布尔值不能开启优化器。
    expect(normalized.enabled).toBe(false);
    // 最小暂停和最大暂停关系必须合法。
    expect(normalized.maxPauseSeconds).toBeGreaterThanOrEqual(normalized.minPauseSeconds);
    // 默认暂停必须落在允许区间。
    expect(normalized.autoPauseSeconds).toBeGreaterThanOrEqual(normalized.minPauseSeconds);
    expect(normalized.autoPauseSeconds).toBeLessThanOrEqual(normalized.maxPauseSeconds);
    // 每批探针不能超过上限。
    expect(normalized.probeBatchSize).toBeLessThanOrEqual(5);
    // 单次评估数量不能为负。
    expect(normalized.probeMaxModelsPerRun).toBeGreaterThanOrEqual(1);
    // 非字符串模型名回退为空。
    expect(normalized.routerModel).toBe("");
    // 非数组授权范围回退为空。
    expect(normalized.comboNames).toEqual([]);
  });

  it("分析模型配置规范化：主模型/fallback 去重去主模型并限制数量，超时夹取 1s-120s", () => {
    // 传入带重复、空白与超长列表的分析模型配置。
    const normalized = normalizeAutoOptimizer({
      analysisModel: {
        model: " p/main ",
        fallbackOrder: [" p/a ", "p/a", "p/main", "", "p/b", "p/c", "p/d", "p/e", "p/f"],
        timeoutMs: 999999,
      },
    });
    expect(normalized.analysisModel.model).toBe("p/main");
    expect(normalized.analysisModel.fallbackOrder).toEqual(["p/a", "p/b", "p/c", "p/d", "p/e"]);
    expect(normalized.analysisModel.timeoutMs).toBe(120000);
    // 未提供时使用默认空配置与预算默认值。
    const defaults = normalizeAutoOptimizer({});
    expect(defaults.analysisModel).toEqual({
      model: "",
      fallbackOrder: [],
      timeoutMs: 0,
      totalTimeoutMs: 45000,
      maxAttempts: 3,
      maxOutputTokens: 1200,
      source: { type: "model" },
    });
    // 预算越界会被夹取到安全区间。
    const bounded = normalizeAutoOptimizer({ analysisModel: { model: "x", totalTimeoutMs: 1, maxAttempts: 9, maxOutputTokens: 99999 } }).analysisModel;
    expect(bounded.totalTimeoutMs).toBe(5000);
    expect(bounded.maxAttempts).toBe(5);
    expect(bounded.maxOutputTokens).toBe(2000);
    // 过小的非零超时下限 1000ms，0 保持默认语义。
    expect(normalizeAutoOptimizer({ analysisModel: { model: "x", timeoutMs: 10 } }).analysisModel.timeoutMs).toBe(1000);
    expect(normalizeAutoOptimizer({ analysisModel: { model: "x", timeoutMs: 0 } }).analysisModel.timeoutMs).toBe(0);
  });
});
