// P2a/P2b 验收测试：L2 保守三因子、2b 额度加权、L0 额度边界、L3 margin 门控。
import { beforeEach, describe, expect, it } from "vitest";
import { rankCandidatesByL2, DEFAULT_L2_WEIGHTS_2B } from "@/lib/optimizer/l2Ranking.js";
import { evaluateL3Gate } from "@/lib/optimizer/l3Gate.js";
import {
  summarizeProviderQuota,
  isAccountQuotaExhausted,
  QUOTA_FRESH_MS,
} from "@/lib/optimizer/providerQuotaSignals.js";
import { extractAccountQuotaSignals } from "@/lib/optimizer/accountQuotaSignals.js";
import { clearProviderRateLimit } from "../../open-sse/services/modelRateLimitCooldown.js";
import { optimizeCandidates, setOptimizerRuntimeSettings } from "@/sse/services/optimizerRuntime.js";

// 固定时间轴。
const NOW = 1_800_000_000_000;

// 构造带完整三字段且新鲜的连接行。
function conn(overrides = {}) {
  // 默认连接：有分母包 80%，无周期窗口，无储值，10 分钟内检查过。
  return {
    id: "c1",
    provider: "p",
    isActive: true,
    aggregateRemainingRatio: 0.8,
    hasRecurringWindow: true,
    creditBalance: null,
    earliestPackageRemaining: 80,
    earliestPackageExpiry: new Date(NOW + 6 * 3600 * 1000).toISOString(),
    quotaCheckedAt: new Date(NOW - 60 * 1000).toISOString(),
    ...overrides,
  };
}

// 最小运行时设置。
function runtimeSettings(overrides = {}) {
  return {
    enabled: true,
    rules: [],
    comboNames: [],
    applyToCombos: true,
    applyToAdapters: true,
    rateLimitCooldownEnabled: true,
    rateLimitAllowAllCoolingFallback: false,
    ...overrides,
  };
}

beforeEach(() => {
  clearProviderRateLimit();
});

describe("L0 账号额度耗尽边界", () => {
  it("周期窗口耗尽 + 周桶 50% → 不判耗尽", () => {
    // 聚合余量 > 0 且 hasRecurringWindow=true。
    const result = summarizeProviderQuota([conn({
      aggregateRemainingRatio: 0.25,
      hasRecurringWindow: true,
      creditBalance: null,
      earliestPackageRemaining: 0,
    })], { nowMs: NOW });
    // 不剔除。
    expect(result.quotaExhausted).toBe(false);
    // 余量项仍可用。
    expect(result.quotaRemaining).toBe(0.25);
  });

  it("所有一次性包耗尽且无周期窗口 → 判耗尽", () => {
    // 聚合余量 0 且无周期窗口。
    const result = summarizeProviderQuota([conn({
      aggregateRemainingRatio: 0,
      hasRecurringWindow: false,
      creditBalance: null,
      earliestPackageRemaining: null,
    })], { nowMs: NOW });
    // 判为耗尽。
    expect(result.quotaExhausted).toBe(true);
  });

  it("只有储值余额且余额 > 0 → 不判耗尽，且余量项按阈值折算", () => {
    // 储值余额 500，阈值 1000。
    const result = summarizeProviderQuota([conn({
      aggregateRemainingRatio: null,
      hasRecurringWindow: false,
      creditBalance: 500,
      earliestPackageRemaining: null,
      earliestPackageExpiry: null,
    })], { nowMs: NOW, creditBalanceThreshold: 1000 });
    // 不剔除。
    expect(result.quotaExhausted).toBe(false);
    // 余量项为 0.5。
    expect(result.quotaRemaining).toBe(0.5);
    // 无 expiry → 过期项缺失。
    expect(result.expiryUrgency).toBeNull();
  });

  it("储值余额 <= 0 且无其他存活包 → 判耗尽", () => {
    // 余额 0。
    const result = summarizeProviderQuota([conn({
      aggregateRemainingRatio: null,
      hasRecurringWindow: false,
      creditBalance: 0,
      earliestPackageRemaining: null,
    })], { nowMs: NOW });
    // 判为耗尽。
    expect(result.quotaExhausted).toBe(true);
  });

  it("三字段任一缺失 → L0 走兜底不判耗尽", () => {
    // 缺少 hasRecurringWindow 字段。
    const result = summarizeProviderQuota([conn({
      aggregateRemainingRatio: null,
      hasRecurringWindow: undefined,
      creditBalance: 0,
    })], { nowMs: NOW });
    // 不剔除。
    expect(result.quotaExhausted).toBe(false);
    // 标记字段不完整。
    expect(result.hasCompleteFields).toBe(false);
  });

  it("isAccountQuotaExhausted 不读取 earliestPackageRemaining", () => {
    // 只有 earliestPackageRemaining 有值但三字段都显示正常 → 不耗尽。
    expect(isAccountQuotaExhausted(conn({ earliestPackageRemaining: 0 }))).toBe(false);
    // 三字段显示无存活额度 → 耗尽，即使 earliestPackageRemaining 非空。
    expect(isAccountQuotaExhausted({
      aggregateRemainingRatio: null,
      hasRecurringWindow: false,
      creditBalance: null,
      earliestPackageRemaining: 99,
    })).toBe(true);
  });
});

describe("账号级额度信号提取", () => {
  it("有分母包按 sum(remaining)/sum(total) 聚合，排除储值余额", () => {
    // 两个有分母包 + 一个储值余额行。
    const signals = extractAccountQuotaSignals({
      quotas: {
        plan: { total: 100, used: 20 },
        pack: { packs: [{ total: 100, remaining: 50 }] },
        credits: { isCreditBalance: true, remaining: 1330 },
        total: { total: 999, used: 0 },
      },
    });
    // 剩余 80 + 50 = 130 / 总量 200 = 0.65；储值不参与聚合。
    expect(signals.aggregateRemainingRatio).toBeCloseTo(0.65, 6);
    // 存在储值余额。
    expect(signals.creditBalance).toBe(1330);
    // 无递归窗口标记。
    expect(signals.hasRecurringWindow).toBe(false);
  });

  it("周期窗口存在时标记 hasRecurringWindow", () => {
    // 一个 recurring 窗口。
    const signals = extractAccountQuotaSignals({
      quotas: {
        weekly: { recurring: true, total: 100, remaining: 50 },
      },
    });
    // 标记存在周期窗口。
    expect(signals.hasRecurringWindow).toBe(true);
    // 聚合余量 0.5。
    expect(signals.aggregateRemainingRatio).toBe(0.5);
  });
});

describe("L2 2b 额度加权与同档边界", () => {
  // 2b 权重表固定。
  const settings = { l2QuotaWeightingEnabled: true };

  it("A 额度 6 小时后过期、B 30 天后过期且同档同能力 → A 排前", () => {
    // 两模型手动评分同为 85（同档）。
    const modelScores = { "p/a": { composite: 85 }, "p/b": { composite: 85 } };
    // 供应商额度信号：A 6 小时后到期更紧迫，B 30 天后不紧迫。
    const quotaSignals = new Map([
      ["p", {
        quotaRemaining: 0.5,
        expiryUrgency: Math.min(1, Math.max(0, 1 - 6 / 72)),
        quotaCheckedAt: new Date(NOW).toISOString(),
      }],
    ]);
    // A/B 同供应商时无法区分模型级额度；改用两个供应商各自信号。
    const signals = new Map([
      ["p", { quotaRemaining: 0.5, expiryUrgency: 1 - 6 / 72, quotaCheckedAt: new Date(NOW).toISOString() }],
      ["q", { quotaRemaining: 0.5, expiryUrgency: 1 - (30 * 24) / 72, quotaCheckedAt: new Date(NOW).toISOString() }],
    ]);
    // 重排候选。
    const ranked = rankCandidatesByL2(["q/b", "p/a"], {
      settings: { ...settings, modelScores },
      nowMs: NOW,
      quotaSignals: signals,
    });
    // A 的过期更紧迫，排前。
    expect(ranked.models[0]).toBe("p/a");
    // 使用 2b 默认权重。
    expect(DEFAULT_L2_WEIGHTS_2B.expiryUrgency).toBe(0.20);
    // 保留未使用变量提示用途。
    expect(quotaSignals instanceof Map).toBe(true);
  });

  it("低一档模型即使 2 小时后过期，也不能越过高档模型", () => {
    // A 低档 65 分且极紧迫，B 高档 85 分但不紧迫。
    const modelScores = { "p/a": { composite: 65 }, "q/b": { composite: 85 } };
    // 各自供应商额度信号。
    const signals = new Map([
      ["p", { quotaRemaining: 1, expiryUrgency: 1, quotaCheckedAt: new Date(NOW).toISOString() }],
      ["q", { quotaRemaining: 0.1, expiryUrgency: 0, quotaCheckedAt: new Date(NOW).toISOString() }],
    ]);
    // 排序结果仍应高档在前。
    const ranked = rankCandidatesByL2(["p/a", "q/b"], {
      settings: { ...settings, modelScores },
      nowMs: NOW,
      quotaSignals: signals,
    });
    // B 保持第一。
    expect(ranked.models[0]).toBe("q/b");
  });

  it("quotaCheckedAt 30 分钟前 → 排序退化，仅用能力/缓存/健康", () => {
    // 两个同能力模型，额度/过期项一高一低。
    const modelScores = { "p/a": { composite: 80 }, "q/b": { composite: 80 } };
    // 检查时间陈旧。
    const staleAt = new Date(NOW - 30 * 60 * 1000).toISOString();
    // 额度信号已经过期。
    const signals = new Map([
      ["p", { quotaRemaining: 1, expiryUrgency: 1, quotaCheckedAt: staleAt }],
      ["q", { quotaRemaining: 0, expiryUrgency: 0, quotaCheckedAt: staleAt }],
    ]);
    // 执行排序。
    const ranked = rankCandidatesByL2(["p/a", "q/b"], {
      settings: { ...settings, modelScores },
      nowMs: NOW,
      quotaSignals: signals,
    });
    // 两项额度权重被剔除，分数相等且保持原顺序。
    expect(ranked.changed).toBe(false);
    // 明细中不应出现额度/过期项。
    expect(ranked.diagnostics[0].terms.quotaRemaining).toBeUndefined();
    // 过期项同样缺失。
    expect(ranked.diagnostics[0].terms.expiryUrgency).toBeUndefined();
    // 分数仅为 0.5*1（能力 0.4/0.6? 实际 0.4*0.8 + 0.05*0.5 + cache0 = 0.345 / .6?）
    // 这里只断言两项分数相等，体现重归一化。
    expect(ranked.diagnostics[0].score).toBeCloseTo(ranked.diagnostics[1].score, 6);
  });

  it("混合账号重归一化：只缺余量分母 0.80；余量+过期都缺分母 0.60", () => {
    // 三模型同能力 50（手动设 50）、无缓存、健康中性 0.5。
    const modelScores = { "a/x": { composite: 50 }, "b/y": { composite: 50 }, "c/z": { composite: 50 } };
    // A 五项齐全，B 缺过期，C 两项都缺。
    const signals = new Map([
      ["a", { quotaRemaining: 0.8, expiryUrgency: 0.5, quotaCheckedAt: new Date(NOW).toISOString() }],
      ["b", { quotaRemaining: 0.5, expiryUrgency: null, quotaCheckedAt: new Date(NOW).toISOString() }],
    ]);
    // 排序。
    const ranked = rankCandidatesByL2(["a/x", "b/y", "c/z"], {
      settings: { ...settings, modelScores },
      nowMs: NOW,
      quotaSignals: signals,
    });
    // 读取诊断。
    const byModel = new Map(ranked.diagnostics.map((row) => [row.model, row]));
    // A 分数 = .4*.5 + .2*.8 + .2*.5 + .15*0 + .05*.5 = 0.485。
    expect(byModel.get("a/x").score).toBeCloseTo(0.485, 4);
    // B 缺过期 → 分母 0.80：(.4*.5 + .2*.5 + .15*0 + .05*.5)/0.8 = 0.40625。
    expect(byModel.get("b/y").score).toBeCloseTo(0.40625, 4);
    // C 缺余量+过期 → 分母 0.60：(.4*.5 + .15*0 + .05*.5)/0.6 = 0.375。
    expect(byModel.get("c/z").score).toBeCloseTo(0.375, 4);
  });

  it("quotaCheckedAt 新鲜度阈值是 10 分钟", () => {
    // 常量核对。
    expect(QUOTA_FRESH_MS).toBe(10 * 60 * 1000);
  });
});

describe("L3 margin 门控", () => {
  it("分差 >= margin 且无歧义 → 跳过决策调用", () => {
    // 两个候选分差 0.2。
    const gate = evaluateL3Gate({
      candidates: ["p/a", "q/b"],
      diagnostics: [{ model: "p/a", score: 0.9 }, { model: "q/b", score: 0.7 }],
      settings: { l3Margin: 0.08 },
      ambiguity: false,
    });
    // 应跳过决策调用。
    expect(gate.skip).toBe(true);
    // 选中 top1。
    expect(gate.pick).toBe("p/a");
    // 原因标记为 margin。
    expect(gate.reason).toBe("margin");
  });

  it("分差不足 margin → 调用决策模型，且只喂 top-K", () => {
    // 10 个候选。
    const candidates = Array.from({ length: 10 }, (_, index) => `p/m${index}`);
    // 分数接近。
    const diagnostics = candidates.map((model, index) => ({ model, score: 0.8 - index * 0.01 }));
    // 门控判断。
    const gate = evaluateL3Gate({ candidates, diagnostics, settings: { l3Margin: 0.08, l3TopK: 6 } });
    // 不跳过。
    expect(gate.skip).toBe(false);
    // 只喂 6 个候选。
    expect(gate.candidates).toHaveLength(6);
    // 保持原顺序。
    expect(gate.candidates[0]).toBe("p/m0");
  });

  it("存在能力歧义（工具/视觉）→ 即使分差大也调用决策模型", () => {
    // 分差极大但歧义为 true。
    const gate = evaluateL3Gate({
      candidates: ["p/a", "q/b"],
      diagnostics: [{ model: "p/a", score: 0.9 }, { model: "q/b", score: 0.1 }],
      settings: { l3Margin: 0.08 },
      ambiguity: true,
    });
    // 不跳过。
    expect(gate.skip).toBe(false);
    // 原因标记歧义。
    expect(gate.reason).toBe("ambiguity");
  });

  it("只有单个候选 → 直接选中不调决策模型", () => {
    // 单候选。
    const gate = evaluateL3Gate({ candidates: ["p/a"], diagnostics: [{ model: "p/a", score: 0.5 }] });
    // 跳过调用。
    expect(gate.skip).toBe(true);
    // 选中唯一候选。
    expect(gate.pick).toBe("p/a");
    // 原因标记 single。
    expect(gate.reason).toBe("single");
  });
});

describe("optimizeCandidates 内部 L0/L2 集成", () => {
  it("额度耗尽的供应商被 L0 剔除，其他供应商保留", () => {
    // 启用运行时。
    setOptimizerRuntimeSettings(runtimeSettings());
    // p 供应商额度耗尽，q 供应商正常。
    const quotaSignals = new Map([
      ["p", { quotaExhausted: true, quotaRemaining: 0, expiryUrgency: null, quotaCheckedAt: new Date().toISOString() }],
      ["q", { quotaExhausted: false, quotaRemaining: 0.8, expiryUrgency: 0.1, quotaCheckedAt: new Date().toISOString() }],
    ]);
    // 一次只取 p 模型验证剔除（禁用兜底时的剔除）。
    const optimized = optimizeCandidates(["p/a", "q/b"], { kind: "combo", comboName: "daily", quotaSignals });
    // p/a 被剔除，q/b 保留。
    expect(optimized.models).toEqual(["q/b"]);
    // 未触发全冷却快速失败。
    expect(optimized.rateLimitAllCooling).toBe(false);
  });

  it("全部供应商额度耗尽时兜底不空转，保留候选", () => {
    // 启用运行时。
    setOptimizerRuntimeSettings(runtimeSettings());
    // 所有供应商都标记耗尽。
    const quotaSignals = new Map([
      ["p", { quotaExhausted: true, quotaRemaining: 0, expiryUrgency: null, quotaCheckedAt: new Date().toISOString() }],
      ["q", { quotaExhausted: true, quotaRemaining: 0, expiryUrgency: null, quotaCheckedAt: new Date().toISOString() }],
    ]);
    // 候选不应为空。
    const optimized = optimizeCandidates(["p/a", "q/b"], { kind: "combo", comboName: "daily", quotaSignals });
    // 回落到冷却过滤后的原顺序。
    expect(optimized.models).toEqual(["p/a", "q/b"]);
  });
});

describe("L2 免费模型优先", () => {
  // 高能力付费模型与低能力免费模型的对照评分。
  const modelScores = { "p/free": { composite: 50 }, "q/paid": { composite: 95 } };

  it("勾选免费后低分模型排到高档付费模型之前", () => {
    // 传入 freeModels，低分免费模型应排前。
    const ranked = rankCandidatesByL2(["q/paid", "p/free"], {
      settings: { modelScores, freeModels: ["p/free"] },
      nowMs: NOW,
    });
    // 免费模型排第一。
    expect(ranked.models[0]).toBe("p/free");
    // 诊断首项标记为免费。
    expect(ranked.diagnostics[0].free).toBe(true);
    // 免费模型有效档位高于最高能力档 4。
    expect(ranked.diagnostics[0].effectiveTier).toBe(5);
    // 原始能力档仍为 0。
    expect(ranked.diagnostics[0].tier).toBe(0);
  });

  it("免费模型高繁忙时仍整体后置到正常模型之后", () => {
    // 注入免费模型高繁忙。
    const busyness = new Map([["p/free", { level: "high", score: 1 }]]);
    // 执行排序。
    const ranked = rankCandidatesByL2(["p/free", "q/paid"], {
      settings: { modelScores, freeModels: ["p/free"] },
      nowMs: NOW,
      busyness,
    });
    // 付费正常模型排前。
    expect(ranked.models[0]).toBe("q/paid");
    // 免费模型在后。
    expect(ranked.models[1]).toBe("p/free");
  });

  it("未配置 freeModels 时排序保持原样", () => {
    // 不传免费列表。
    const ranked = rankCandidatesByL2(["p/free", "q/paid"], {
      settings: { modelScores },
      nowMs: NOW,
    });
    // 高档付费模型仍排前。
    expect(ranked.models[0]).toBe("q/paid");
    // 无免费标记。
    expect(ranked.diagnostics.every((item) => item.free === false)).toBe(true);
  });

  it("freeModels 支持模型段匹配，空或无关列表不影响排序", () => {
    // 仅写模型段 "free"。
    const byPart = rankCandidatesByL2(["q/paid", "p/free"], {
      settings: { modelScores, freeModels: ["free"] },
      nowMs: NOW,
    });
    // 模型段命中。
    expect(byPart.models[0]).toBe("p/free");
    // 无关模型 ID 不影响。
    const unrelated = rankCandidatesByL2(["p/free", "q/paid"], {
      settings: { modelScores, freeModels: ["p/other"] },
      nowMs: NOW,
    });
    // 保持高档付费在前。
    expect(unrelated.models[0]).toBe("q/paid");
    // 空列表不影响。
    const empty = rankCandidatesByL2(["p/free", "q/paid"], {
      settings: { modelScores, freeModels: [] },
      nowMs: NOW,
    });
    // 保持高档付费在前。
    expect(empty.models[0]).toBe("q/paid");
  });
});
