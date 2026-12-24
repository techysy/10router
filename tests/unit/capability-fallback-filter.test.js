// 能力兜底池必须与主候选共用冷却/凭据/额度过滤与预测排序。
import { beforeEach, describe, expect, it } from "vitest";
import { prepareCapabilityFallbacks } from "../../src/sse/services/optimizerRuntime.js";
import { clearProviderRateLimit, recordRuleCooldown } from "../../open-sse/services/modelRateLimitCooldown.js";
import { noteRateLimitOutcome, resetRateLimitPredictionState } from "../../src/lib/optimizer/rateLimitPrediction.js";

// 固定时间，避免真实时钟影响断言。
const NOW = Date.parse("2026-12-20T12:00:00.000Z");

// 构造测试用优化器设置。
function settings(overrides = {}) {
  return {
    enabled: true,
    applyToCombos: true,
    applyToAdapters: true,
    rateLimitCooldownEnabled: true,
    rateLimitAllowAllCoolingFallback: true,
    l2RankingEnabled: false,
    rateLimitPrediction: { enabled: true },
    ...overrides,
  };
}

beforeEach(() => {
  // 清理冷却与预测状态，避免用例互相影响。
  clearProviderRateLimit("all");
  resetRateLimitPredictionState();
});

describe("prepareCapabilityFallbacks — 能力兜底池过滤与排序", () => {
  it("剔除已冷却、无凭据与已移除供应商，保留健康连接与 noAuth 模型", async () => {
    // 复现 p5jn5w 场景：cbcn 已被渠道风控冷却，quwork/teleagent 无可用凭据。
    recordRuleCooldown("cbcn/vision", { cooldownMs: 600000, category: "channel_risk", scope: "provider", source: "rule_engine", now: NOW });
    const result = await prepareCapabilityFallbacks(
      ["cbcn/vision", "q/vision", "quwork/vision", "teleagent/vision", "mimo-free/vision"],
      {
        settings: settings(),
        nowMs: NOW + 1000,
        connections: [{ provider: "q", isActive: true }],
      }
    );
    // 仅保留有连接的健康供应商与 noAuth 免费供应商。
    expect(result).toEqual(["q/vision", "mimo-free/vision"]);
  });

  it("剔除 L0 额度耗尽供应商，全部耗尽时兜底保留", async () => {
    // p 供应商额度耗尽。
    const quotaSignals = new Map([["p", { quotaExhausted: true }]]);
    const partial = await prepareCapabilityFallbacks(["p/vision", "q/vision"], {
      settings: settings(),
      nowMs: NOW,
      connections: [{ provider: "p" }, { provider: "q" }],
      quotaSignals,
    });
    expect(partial).toEqual(["q/vision"]);
    // 全部耗尽时保留原候选，避免返回空列表。
    const all = await prepareCapabilityFallbacks(["p/vision"], {
      settings: settings(),
      nowMs: NOW,
      connections: [{ provider: "p" }],
      quotaSignals,
    });
    expect(all).toEqual(["p/vision"]);
  });

  it("应用限流预测后置：与主候选共享 AIMD", async () => {
    // p/a 在采样窗口内刚出现 429。
    noteRateLimitOutcome({ provider: "p", model: "a", status: 429, now: NOW - 1000, sampleSeconds: 300 });
    const result = await prepareCapabilityFallbacks(["p/a", "q/a"], {
      settings: settings({ rateLimitCooldownEnabled: false }),
      nowMs: NOW,
      connections: [{ provider: "p" }, { provider: "q" }],
    });
    // 预测命中的 p/a 被后置，不剔除。
    expect(result).toEqual(["q/a", "p/a"]);
  });
});
