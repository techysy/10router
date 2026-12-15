// 验证自动优化器默认值和嵌套配置规范化。
import { describe, expect, it } from "vitest";
import { DEFAULT_AUTO_OPTIMIZER, mergeWithDefaults, normalizeAutoOptimizer } from "@/lib/db/repos/settingsRepo.js";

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

  it("手动规则规范化并限制声明式字段、权重和能力别名", () => {
    // 提供两条合法规则和一条非法对象。
    const normalized = normalizeAutoOptimizer({
      rules: [
        { id: "rule-1", name: "视觉优先", enabled: false, action: "prefer", models: ["p/vision", "p/vision", 123], capabilities: ["vision", "audioInput"], scope: "combo", comboNames: ["main", " main "], weight: 999, priority: -5, source: "ai", reason: "证据" },
        null,
      ],
    });
    // 非法项被过滤，模型去重且非字符串被移除。
    expect(normalized.rules).toHaveLength(1);
    expect(normalized.rules[0]).toMatchObject({ id: "rule-1", name: "视觉优先", enabled: false, action: "prefer", models: ["p/vision"], capabilities: ["vision", "audioinput"], scope: "combo", comboNames: ["main"], weight: 100, priority: 0, source: "ai" });
    // 空数组是明确的整体删除语义，不能回退默认规则。
    expect(normalizeAutoOptimizer({ rules: [] }).rules).toEqual([]);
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
    expect(evidence).toMatchObject({ summary: "近期 20 次限流", metrics: { rateLimits: 20, unknownEvents: 500 }, recent: { totalSignals: 6 }, combos: ["main"] });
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
});
