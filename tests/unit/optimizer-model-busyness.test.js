// 繁忙度慢变量验收：记录/衰减、L2 边界、能力保护、组合生成惩罚与探针调度后置。
import { beforeEach, describe, expect, it } from "vitest";
import {
  BUSYNESS_HALF_LIFE_MS,
  BUSYNESS_TUNING,
  clearModelBusyness,
  getModelBusyness,
  recordModelBusy,
  recordModelSuccess,
} from "@/lib/optimizer/modelBusyness.js";
import { rankCandidatesByL2 } from "@/lib/optimizer/l2Ranking.js";
import { selectRouterCandidates } from "@/lib/optimizer/routerBusynessPolicy.js";
import { clearRoutingDecisionTraces, createRoutingDecisionTrace, listRoutingDecisionTraces, recordRoutingDecision } from "@/lib/optimizer/routingDecisionTrace.js";
import { recordModelRateLimitSuccess, clearProviderRateLimit, listProviderRateLimits } from "open-sse/services/modelRateLimitCooldown.js";
import { generateComboPreview } from "@/lib/optimizer/comboGenerator.js";
import { buildProbeSchedule } from "@/lib/optimizer/probes.js";

// 固定时间轴。
const NOW = 1_800_000_000_000;

beforeEach(() => {
  // 每个用例前清空繁忙度状态。
  clearModelBusyness("all");
  // 清空供应商冷却记录，避免用例间互相影响。
  clearProviderRateLimit("all");
  // 清空路由埋点缓冲。
  clearRoutingDecisionTraces();
});

// 追加：L2 缓存亲和因子应覆盖从未限流过的正常模型。
describe("L2 缓存亲和因子", () => {
  it("未限流过的模型成功一次后也能获得缓存亲和", () => {
    // 记录一次成功（此前没有任何冷却记录）。
    recordModelRateLimitSuccess("fresh/model-a", { now: NOW });
    // 执行 L2 排序并查看解释明细。
    const ranked = rankCandidatesByL2(["fresh/model-a", "other/model-b"], {
      settings: { modelScores: { "fresh/model-a": { composite: 80 }, "other/model-b": { composite: 80 } } },
      nowMs: NOW + 1000,
      records: listProviderRateLimits({ now: NOW + 1000, includeSuccessOnly: true }),
    });
    // 命中缓存的模型应排在前面。
    expect(ranked.models[0]).toBe("fresh/model-a");
    // 诊断明细中的 cacheAffinity 应大于 0。
    const row = ranked.diagnostics.find((item) => item.model === "fresh/model-a");
    expect(row.terms.cacheAffinity).toBeGreaterThan(0);
  });
});

describe("modelBusyness 记录与衰减", () => {
  it("多次限流累计到高档繁忙，近 1 小时计数生效", () => {
    // 连续记录三次带冷却的限流信号。
    recordModelBusy("p/a", { nowMs: NOW - 120000, cooldownMs: 60000, category: "short_rate_limit", status: 429 });
    recordModelBusy("p/a", { nowMs: NOW - 60000, cooldownMs: 60000, category: "short_rate_limit", status: 429 });
    recordModelBusy("p/a", { nowMs: NOW, cooldownMs: 60000, category: "short_rate_limit", status: 429 });
    // 读取当前视图。
    const view = getModelBusyness("p/a", { nowMs: NOW });
    // 三次信号应达到高档繁忙。
    expect(view.level).toBe("high");
    // 近 1 小时计数为 3。
    expect(view.count1h).toBe(3);
    // 近 24 小时计数为 3。
    expect(view.count24h).toBe(3);
    // 冷却占比大于 0。
    expect(view.cooldownRatio1h).toBeGreaterThan(0);
  });

  it("超过半衰期后分数减半，成功响应进一步衰减", () => {
    // 记录一次持久化错误冷却。
    recordModelBusy("p/a", { nowMs: NOW, cooldownMs: 3600000, category: "account_disabled", status: 200 });
    // 初始分数。
    const initial = getModelBusyness("p/a", { nowMs: NOW }).score;
    // 经过一个半衰期。
    const decayed = getModelBusyness("p/a", { nowMs: NOW + BUSYNESS_HALF_LIFE_MS }).score;
    // 分数应约为一半。
    expect(decayed).toBeCloseTo(initial * 0.5, 3);
    // 记录成功响应。
    recordModelSuccess("p/a", { nowMs: NOW + BUSYNESS_HALF_LIFE_MS });
    // 成功后再衰减一半。
    const afterSuccess = getModelBusyness("p/a", { nowMs: NOW + BUSYNESS_HALF_LIFE_MS }).score;
    // 验证衰减系数生效。
    expect(afterSuccess).toBeCloseTo(decayed * BUSYNESS_TUNING.successDecayFactor, 3);
  });
});

describe("L2 排序繁忙度边界", () => {
  it("高繁忙不再跨能力档压制：高档模型仍排在低档稳定模型之前", () => {
    // 预置 p/a 为高档繁忙：冷却 1 小时。
    recordModelBusy("p/a", { nowMs: NOW, cooldownMs: 3600000, category: "account_disabled", status: 200 });
    // 手动评分：p/a 90 分（tier 4），q/b 75 分（tier 2）。
    const modelScores = { "p/a": { composite: 90 }, "q/b": { composite: 75 } };
    // 执行 L2 排序。
    const ranked = rankCandidatesByL2(["p/a", "q/b"], {
      settings: { modelScores },
      nowMs: NOW,
    });
    // 繁忙度只允许同档微调，能力档更高的 p/a 必须保持第一。
    expect(ranked.models[0]).toBe("p/a");
    // 诊断里保留繁忙级别。
    const busy = ranked.diagnostics.find((row) => row.model === "p/a");
    expect(busy.busyLevel).toBe("high");
    // tier 仍是纯能力档位（90 分 → 4）。
    expect(busy.tier).toBe(4);
    // 繁忙度仍以明细项形式进入评分解释。
    expect(busy.terms.busyness).toBeGreaterThan(0);
    // 埋点口径包含 health/busyness。
    expect(busy.health).toBeGreaterThanOrEqual(0);
    expect(busy.busyness).toBeGreaterThan(0);
  });

  it("同档同分时高繁忙模型作为 tie-breaker 后置", () => {
    // p/a 高繁忙，q/b 稳定。
    recordModelBusy("p/a", { nowMs: NOW, cooldownMs: 3600000, category: "account_disabled", status: 200 });
    // 两个模型同为 85 分，属于同一能力档。
    const modelScores = { "p/a": { composite: 85 }, "q/b": { composite: 85 } };
    // 执行 L2 排序，p/a 在前。
    const ranked = rankCandidatesByL2(["p/a", "q/b"], {
      settings: { modelScores },
      nowMs: NOW,
    });
    // 同档同分时繁忙桶生效，稳定模型排前。
    expect(ranked.models[0]).toBe("q/b");
    // L2 前后候选都保留在结果里，供埋点对比。
    expect(ranked.before.map((row) => row.model)).toEqual(["p/a", "q/b"]);
    expect(ranked.after.map((row) => row.model)).toEqual(["q/b", "p/a"]);
  });

  it("同档分数差距明显时繁忙度不改变排序", () => {
    // p/a 高繁忙但能力分 89，q/b 稳定 80。
    recordModelBusy("p/a", { nowMs: NOW, cooldownMs: 3600000, category: "account_disabled", status: 200 });
    // 同档（tier 3）但分差超过微调阈值。
    const modelScores = { "p/a": { composite: 89 }, "q/b": { composite: 80 } };
    // 执行 L2 排序。
    const ranked = rankCandidatesByL2(["q/b", "p/a"], {
      settings: { modelScores },
      nowMs: NOW,
    });
    // 分差明显时按分数排序，高繁忙的 p/a 仍在前面。
    expect(ranked.models[0]).toBe("p/a");
  });
});

describe("按分数生成组合繁忙度惩罚", () => {
  it("高繁忙模型排序值被惩罚并写入风险标签", () => {
    // 两个候选：p/high 90 分但繁忙，p/mid 80 分稳定。
    const models = [{ id: "p/high", routable: true }, { id: "p/mid", routable: true }];
    // 手动评分。
    const scoreOverrides = { "p/high": { composite: 90 }, "p/mid": { composite: 80 } };
    // 繁忙度索引：p/high 高档繁忙。
    const busyness = new Map([["p/high", { score: 0.8, level: "high", count1h: 4, count24h: 6, cooldownRatio1h: 0.5 }]]);
    // 生成预览。
    const preview = generateComboPreview({
      targetCapability: "text",
      scoreDimension: "composite",
      scoreOverrides,
      models,
      busyness,
      extraMembers: "all",
    });
    // 排序按 sortValue 升序（小=靠前）：繁忙惩罚加在排序值上（BUSYNESS_TUNING 的“高档繁忙加 20”），
    // 所以 p/high 90 + 20 = 110 排在 p/mid(80) 之后——惩罚才有“降权后置”的效果。
    expect(preview.models).toEqual(["p/mid", "p/high"]);
    // 风险标签包含高繁忙标记。
    expect(preview.riskTags).toContain("high_busy:p/high");
    // 证据摘要暴露高繁忙模型列表。
    expect(preview.evidenceSummary.busyModels).toEqual(["p/high"]);
    // 理由对象携带繁忙度信息。
    const reason = preview.reasons.find((item) => item.model === "p/high");
    expect(reason.busyLevel).toBe("high");
    expect(reason.score).toBe(90);
    expect(reason.sortValue).toBe(110);
    const stableReason = preview.reasons.find((item) => item.model === "p/mid");
    expect(stableReason.sortValue).toBe(80);
    expect(reason.sortValue).toBeGreaterThan(stableReason.sortValue);
  });
});

describe("探针调度繁忙度后置", () => {
  it("高繁忙模型后置，并按供应商交叉轮转", () => {
    // 标记 p/a 为高繁忙。
    recordModelBusy("p/a", { nowMs: NOW, cooldownMs: 3600000, category: "account_disabled", status: 200 });
    // 构造调度顺序。
    const schedule = buildProbeSchedule(["p/a", "p/b", "q/c", "q/d"], { nowMs: NOW });
    // p/a 应排在同供应商稳定模型之后且不排在首个。
    expect(schedule[0]).toBe("p/b");
    // 高繁忙的 p/a 被后移到同供应商稳定模型之后。
    expect(schedule.indexOf("p/a")).toBeGreaterThan(schedule.indexOf("p/b"));
    // 前两个来自不同供应商，实现交叉调度。
    expect(new Set([schedule[0].split("/")[0], schedule[1].split("/")[0]]).size).toBe(2);
    // 所有模型都保留在调度中。
    expect(new Set(schedule)).toEqual(new Set(["p/a", "p/b", "q/c", "q/d"]));
  });
});

describe("高繁忙剔除的能力边界", () => {
  // 固定能力表：高繁忙模型同时支持 vision + tools，稳定纯文本模型只支持 tools。
  const capabilities = {
    "p/vision-busy": ["vision", "tools"],
    "p/text-stable": ["tools"],
    "p/vision-stable": ["vision", "tools"],
    "p/vision-only": ["vision"],
    "q/audio-busy": ["audioInput", "tools"],
  };
  // 测试用能力判断。
  const supportsCapability = (model, caps) => caps.every((cap) => (capabilities[model] || []).includes(cap));

  it("稳定候选没有同等能力时保留唯一高繁忙模型", () => {
    // p/vision-busy 是唯一支持 vision 的候选。
    const result = selectRouterCandidates({
      candidates: ["p/vision-busy", "p/text-stable"],
      highBusyModels: new Set(["p/vision-busy"]),
      requiredCapabilities: ["vision"],
      supportsCapability,
    });
    // 不能把唯一视觉模型剔掉。
    expect(result.candidates).toEqual(["p/vision-busy", "p/text-stable"]);
    // 记录保留原因。
    expect(result.keptBusy).toEqual(["p/vision-busy"]);
    expect(result.reason).toBe("capability_preserved");
  });

  it("存在等价能力稳定候选时仍可剔除高繁忙模型", () => {
    // p/vision-stable 覆盖同样的 vision 能力。
    const result = selectRouterCandidates({
      candidates: ["p/vision-busy", "p/vision-stable"],
      highBusyModels: new Set(["p/vision-busy"]),
      requiredCapabilities: ["vision"],
      supportsCapability,
    });
    // 高繁忙模型被剔除。
    expect(result.candidates).toEqual(["p/vision-stable"]);
    expect(result.keptBusy).toEqual([]);
    expect(result.reason).toBe("stable_only");
  });

  it("工具能力同样受保护", () => {
    // 请求带 tools，唯一支持工具的高繁忙模型必须保留。
    const result = selectRouterCandidates({
      candidates: ["p/vision-busy", "p/text-stable"],
      highBusyModels: new Set(["p/vision-busy"]),
      requiredCapabilities: [],
      hasTools: true,
      supportsCapability,
    });
    // 两个模型都支持 tools，稳定候选已覆盖，剔除高繁忙。
    expect(result.candidates).toEqual(["p/text-stable"]);
    // 若稳定候选不支持 tools，则保留高繁忙模型。
    const protectedResult = selectRouterCandidates({
      candidates: ["q/audio-busy", "p/text-stable"],
      highBusyModels: new Set(["q/audio-busy"]),
      requiredCapabilities: [],
      hasTools: true,
      supportsCapability: (model, caps) => caps.every((cap) => (model === "q/audio-busy" ? ["audioInput", "tools"] : []).includes(cap)),
    });
    expect(protectedResult.candidates).toEqual(["q/audio-busy", "p/text-stable"]);
    expect(protectedResult.keptBusy).toEqual(["q/audio-busy"]);
  });

  it("稳定候选只能分别覆盖能力时，保留唯一完整覆盖的高繁忙模型", () => {
    // 稳定候选一个只会 vision，一个只会 tools；只有高繁忙模型同时支持两者。
    const result = selectRouterCandidates({
      candidates: ["p/vision-busy", "p/vision-only", "p/text-stable"],
      highBusyModels: new Set(["p/vision-busy"]),
      requiredCapabilities: ["vision"],
      hasTools: true,
      supportsCapability,
    });
    // 高繁忙模型是唯一能独立服务整个请求的候选，必须保留。
    expect(result.candidates).toEqual(["p/vision-busy", "p/vision-only", "p/text-stable"]);
    expect(result.keptBusy).toEqual(["p/vision-busy"]);
  });

  it("全部候选都繁忙时保持原集合", () => {
    // 没有稳定候选可替换。
    const result = selectRouterCandidates({
      candidates: ["p/vision-busy", "q/audio-busy"],
      highBusyModels: new Set(["p/vision-busy", "q/audio-busy"]),
      requiredCapabilities: ["vision"],
      supportsCapability,
    });
    // 原集合不变。
    expect(result.candidates).toEqual(["p/vision-busy", "q/audio-busy"]);
    expect(result.reason).toBe("all_busy");
  });
});

describe("路由决策埋点", () => {
  it("写入 L2 前后、router、尝试序列与设置快照，不含密钥字段", () => {
    // 构造包含密钥诱饵的输入，验证输出只保留允许字段。
    const record = recordRoutingDecision({
      requestId: "req-1",
      comboName: "daily",
      requestedModel: "daily",
      settings: {
        l2RankingEnabled: true,
        l2Stage: "2a",
        l2Weights: { capability: 0.55, secret: "not-a-number" },
        apiKey: "sk-should-not-appear",
      },
      l2Before: [{ model: "p/a", tier: 4, score: 0.8, health: 0.9, busyness: 0.7, busyLevel: "high" }],
      l2After: [{ model: "q/b", tier: 3, score: 0.7, health: 0.8, busyness: 0, busyLevel: "low" }],
      routerCandidates: ["p/a", "q/b"],
      routerPicked: "q/b",
      attempts: [{ model: "q/b", status: 429 }, { model: "p/a", status: 200 }],
    }, { nowMs: NOW, logEnabled: false, sampleRate: 1, random: () => 0 });
    // 记录已落库。
    expect(record).not.toBeNull();
    // L2 前后字段保留。
    expect(record.l2.before[0]).toMatchObject({ model: "p/a", tier: 4, score: 0.8, health: 0.9, busyness: 0.7 });
    expect(record.l2.after[0].model).toBe("q/b");
    // 尝试序列标记 429。
    expect(record.attempts[0]).toMatchObject({ model: "q/b", status: 429, is429: true, ok: false });
    expect(record.attempts[1].is429).toBe(false);
    // router 候选与选中模型保留。
    expect(record.router.candidates).toEqual(["p/a", "q/b"]);
    expect(record.router.picked).toBe("q/b");
    // 策略标记明确繁忙度只做同档 tie-breaker。
    expect(record.policy.busynessRole).toBe("same_tier_tie_breaker");
    // 密钥和非法权重不进入记录。
    expect(JSON.stringify(record)).not.toContain("sk-should-not-appear");
    expect(record.settings.l2Weights).toEqual({ capability: 0.55 });
    // 可从缓冲读取。
    expect(listRoutingDecisionTraces({ nowMs: NOW })).toHaveLength(1);
  });

  it("收集器按尝试顺序记录 429 与成功", () => {
    // 创建收集器并模拟两次尝试。
    const trace = createRoutingDecisionTrace({
      requestId: "req-2",
      comboName: "daily",
      l2Before: [{ model: "p/a", tier: 4, score: 0.8, health: 1, busyness: 0.6, busyLevel: "high" }],
      l2After: [{ model: "p/a", tier: 4, score: 0.8, health: 1, busyness: 0.6, busyLevel: "high" }],
      routerCandidates: ["p/a"],
    }, { nowMs: NOW, logEnabled: false });
    // 第一次尝试 429。
    trace.startAttempt("p/a").finish(429);
    // 第二次尝试成功。
    trace.startAttempt("q/b").finish(200);
    // 收尾。
    const record = trace.finish({ status: 200, outcome: "combo" });
    // 序列完整。
    expect(record.attempts.map((row) => [row.model, row.status, row.is429])).toEqual([
      ["p/a", 429, true],
      ["q/b", 200, false],
    ]);
  });

  it("容量上限裁剪最旧记录", () => {
    // 容量设为 2。
    const options = { logEnabled: false, maxEntries: 2, retentionMs: 60_000 };
    // 连续写入 3 条。
    for (let index = 0; index < 3; index += 1) {
      recordRoutingDecision({ requestId: `req-${index}` }, { ...options, nowMs: NOW + index * 1000 });
    }
    // 只保留最近两条。
    const rows = listRoutingDecisionTraces({ ...options, nowMs: NOW + 3000 });
    expect(rows.map((row) => row.requestId)).toEqual(["req-2", "req-1"]);
  });

  it("保留期裁剪过期记录", () => {
    // 保留期 1 秒。
    const options = { logEnabled: false, retentionMs: 1000, maxEntries: 10 };
    // 先写一条。
    recordRoutingDecision({ requestId: "old" }, { ...options, nowMs: NOW });
    // 5 秒后写第二条，旧记录应被裁剪。
    recordRoutingDecision({ requestId: "new" }, { ...options, nowMs: NOW + 5000 });
    // 只剩新记录。
    expect(listRoutingDecisionTraces({ ...options, nowMs: NOW + 5000 }).map((row) => row.requestId)).toEqual(["new"]);
  });

  it("关闭或采样率为 0 时不落库", () => {
    // 显式关闭。
    expect(recordRoutingDecision({ requestId: "off" }, { enabled: false, nowMs: NOW })).toBeNull();
    // 采样率为 0。
    expect(recordRoutingDecision({ requestId: "sampled-out" }, { sampleRate: 0, nowMs: NOW })).toBeNull();
    // 采样率 0.5 且随机值落在区间外。
    expect(recordRoutingDecision({ requestId: "outside" }, { sampleRate: 0.5, random: () => 0.9, nowMs: NOW })).toBeNull();
    // 缓冲仍为空。
    expect(listRoutingDecisionTraces({ nowMs: NOW })).toHaveLength(0);
  });
});
