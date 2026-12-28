// 模型级冷却（P1-2）验收测试：准入判定、provider 优先、聚合统计与优化器过滤。
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearProviderRateLimit,
  inspectModelRateLimits,
  listProviderRateLimits,
  recordModelRateLimit,
  recordRuleCooldown,
} from "../../open-sse/services/modelRateLimitCooldown.js";
import { extractModelFromError } from "../../open-sse/services/errorSignature.js";
import { optimizeCandidates, setOptimizerRuntimeSettings } from "@/sse/services/optimizerRuntime.js";

// 运行时设置：实时冷却开启、默认授权所有组合并允许全冷却兜底关闭。
function settings(overrides = {}) {
  return {
    enabled: true,
    rules: [],
    comboNames: [],
    applyToCombos: true,
    applyToAdapters: true,
    rateLimitCooldownEnabled: true,
    rateLimitRespectRetryAfter: true,
    rateLimitBaseSeconds: 60,
    rateLimitMaxSeconds: 3600,
    rateLimitBackoffMultiplier: 2,
    rateLimitAllowAllCoolingFallback: false,
    ...overrides,
  };
}

// 固定时间轴，避免真实时钟影响过期判断。
const NOW = 1_800_000_000_000;

// 每个用例前清空全局冷却表。
beforeEach(() => {
  clearProviderRateLimit();
});

describe("extractModelFromError（候选集反查）", () => {
  it("错误文本含 qmodel_latest 时锁定 qdc/qmodel_latest 而不是 latest", () => {
    // 两个候选都含 model 前缀，必须按最长模型段锁定。
    const candidates = ["qd/qmodel_38max", "qdc/qmodel_latest"];
    // 上游文案点名 qmodel_latest。
    const picked = extractModelFromError("qmodel_latest is still queued", null, candidates);
    // 返回完整候选 ID。
    expect(picked).toBe("qdc/qmodel_latest");
  });

  it("模型段两侧要求边界，单字母模型不得命中 rate 中的 a", () => {
    // 单字母模型段用于验证边界匹配。
    const candidates = ["p/a", "p/b"];
    // rate limited 不含独立模型名 a。
    expect(extractModelFromError("rate limited", null, candidates)).toBeNull();
  });

  it("响应体 model 字段精确匹配优先", () => {
    // 候选集包含同名模型与不同前缀。
    const candidates = ["p/m1", "q/m2"];
    // body 中 model_id 指向 m1 的模型段。
    expect(extractModelFromError("", { error: { message: "busy" }, model_id: "m1" }, candidates)).toBe("p/m1");
  });

  it("多命中长度相同时取文本中最先出现的候选", () => {
    // 两个长度相同的模型段。
    const candidates = ["p/alpha", "p/gamma"];
    // gamma 先出现则选 gamma。
    expect(extractModelFromError("gamma then alpha", null, candidates)).toBe("p/gamma");
  });

  it("未点名任何候选时返回 null（回退 provider scope）", () => {
    // 错误文本未包含候选模型段。
    expect(extractModelFromError("too many requests", null, ["qdc/qmodel_latest"])).toBeNull();
  });
});

describe("模型级冷却记录与匹配顺序", () => {
  it("A 模型点名 429 只剔除 A，同供应商 B 仍在候选", () => {
    // 以 model scope 只冷却 p/a。
    const record = recordModelRateLimit("p/a", {
      enabled: true,
      scope: "model",
      model: "a",
      baseSeconds: 60,
      maxSeconds: 3600,
      now: NOW,
      headers: new Headers({ "retry-after": "60" }),
    });
    // provider 级 expiresAt 不被改写。
    expect(record.expiresAt).toBe(0);
    // modelUntil 写入 p/a 的模型级键。
    expect(record.modelUntil["p/a"]).toBeGreaterThan(NOW);
    // 检查候选集：p/a 被剔除，p/b 与 q/x 保留。
    const inspection = inspectModelRateLimits(["p/a", "p/b", "q/x"], { now: NOW, enabled: true });
    expect(inspection.available).toEqual(["p/b", "q/x"]);
    // 模型级冷却记录标记 scope=model 且只包含 p/a。
    const modelEntry = inspection.cooling.find((entry) => entry.scope === "model");
    expect(modelEntry.models).toEqual(["p/a"]);
  });

  it("错误文本未点名模型时回退 provider 整组剔除", () => {
    // 未传 scope 时默认 provider。
    recordModelRateLimit("p/a", {
      enabled: true,
      baseSeconds: 60,
      maxSeconds: 3600,
      now: NOW,
      headers: new Headers({ "retry-after": "60" }),
    });
    // 同供应商所有模型都被剔除。
    const inspection = inspectModelRateLimits(["p/a", "p/b", "q/x"], { now: NOW, enabled: true });
    expect(inspection.available).toEqual(["q/x"]);
    expect(inspection.cooling[0].scope).toBe("provider");
    expect(inspection.cooling[0].models).toEqual(["p/a", "p/b"]);
  });

  it("provider 级窗口优先于 model 级：同时存在时整组剔除", () => {
    // 先写一个较长的 provider 级窗口。
    recordModelRateLimit("p/a", {
      enabled: true,
      baseSeconds: 120,
      maxSeconds: 3600,
      now: NOW,
    });
    // 再写一个更长的模型级窗口。
    recordRuleCooldown("p/b", {
      cooldownMs: 180_000,
      scope: "model",
      model: "b",
      now: NOW + 1000,
    });
    // provider 级仍在窗口内，整组剔除 p/a 与 p/b。
    const inspection = inspectModelRateLimits(["p/a", "p/b", "q/x"], { now: NOW + 2000, enabled: true });
    expect(inspection.available).toEqual(["q/x"]);
    expect(inspection.cooling.every((entry) => entry.scope === "provider")).toBe(true);
  });

  it("model scope 下 consecutive/total 仍聚合到 provider 记录", () => {
    // 连续三次点名同一模型，仍累计在供应商记录上。
    recordModelRateLimit("p/a", { enabled: true, scope: "model", model: "a", baseSeconds: 10, now: NOW });
    recordModelRateLimit("p/a", { enabled: true, scope: "model", model: "a", baseSeconds: 10, now: NOW + 20_000 });
    recordModelRateLimit("p/a", { enabled: true, scope: "model", model: "a", baseSeconds: 10, now: NOW + 40_000 });
    // 只存在一条供应商记录。
    const rows = listProviderRateLimits({ now: NOW + 41_000 });
    expect(rows).toHaveLength(1);
    expect(rows[0].provider).toBe("p");
    expect(rows[0].total).toBe(3);
    expect(rows[0].consecutive).toBe(3);
    expect(rows[0].lastScope).toBe("model");
  });

  it("优化器对模型级冷却只剔除被点名模型", () => {
    // 开启运行时并写入 model scope 记录。
    setOptimizerRuntimeSettings(settings());
    recordModelRateLimit("p/a", {
      enabled: true,
      scope: "model",
      model: "a",
      baseSeconds: 60,
      maxSeconds: 3600,
      headers: new Headers({ "retry-after": "60" }),
    });
    // p/a 被剔除，同供应商 p/b 保留。
    const optimized = optimizeCandidates(["p/a", "p/b", "q/x"], { kind: "combo", comboName: "daily" });
    expect(optimized.models).toEqual(["p/b", "q/x"]);
    expect(optimized.rateLimitAllCooling).toBe(false);
  });
});
