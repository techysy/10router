// 繁忙度慢变量验收：记录/衰减、L2 降权降档、组合生成惩罚与探针调度后置。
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

describe("L2 排序繁忙度降权", () => {
  it("高档繁忙模型跨档降级，让位给稳定模型", () => {
    // 预置 p/a 为高档繁忙：冷却 1 小时。
    recordModelBusy("p/a", { nowMs: NOW, cooldownMs: 3600000, category: "account_disabled", status: 200 });
    // 手动评分：p/a 90 分，q/b 75 分。
    const modelScores = { "p/a": { composite: 90 }, "q/b": { composite: 75 } };
    // 执行 L2 排序。
    const ranked = rankCandidatesByL2(["p/a", "q/b"], {
      settings: { modelScores },
      nowMs: NOW,
    });
    // 稳定模型 q/b 应排在经常繁忙的 p/a 之前。
    expect(ranked.models[0]).toBe("q/b");
    // 诊断里保留繁忙级别。
    const busy = ranked.diagnostics.find((row) => row.model === "p/a");
    expect(busy.busyLevel).toBe("high");
    // 能力档位本身保持记录，但被繁忙桶后置。
    // a6aaa76 起诊断不再给合成字段 effectiveTier，档位与繁忙桶分开记录：
    // tier 仍是纯能力档位（90 分 → 4），繁忙桶只看 busyLevel。
    expect(busy.tier).toBe(4);
    // 繁忙度仍以明细项形式进入评分解释。
    expect(busy.terms.busyness).toBeGreaterThan(0);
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
    // 高繁忙模型排到稳定模型之后。
    expect(preview.models[0]).toBe("p/mid");
    // 风险标签包含高繁忙标记。
    expect(preview.riskTags).toContain("high_busy:p/high");
    // 证据摘要暴露高繁忙模型列表。
    expect(preview.evidenceSummary.busyModels).toEqual(["p/high"]);
    // 理由对象携带繁忙度信息。
    const reason = preview.reasons.find((item) => item.model === "p/high");
    expect(reason.busyLevel).toBe("high");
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
