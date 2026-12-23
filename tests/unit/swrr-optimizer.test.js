// SWRR（Smooth Weighted Round Robin）测试：同档位内平滑分配权重。
// 覆盖：权重计算、档位边界守护、tier 0 兜底档保持原序、等权重回退、
// 同档位内加权重排、刷新间隔、fail-open 边界。
import { describe, it, beforeEach, afterEach, expect, vi } from "vitest";
import { applySwrr, computeModelWeight, snapshotWeights, reset as resetSwrr } from "@/lib/optimizer/swrrWeights.js";

// 速率余量快照函数的测试替身。
function makeHeadroomFn(map) {
  // 返回 (model) => snapshot 的函数。
  return (model) => map.get(model) || { rpm: { used: 0, cap: 0 }, concurrency: { used: 0, cap: 0 }, headroomRatio: null };
}

// 额度信号的测试替身（Map 形式）。
function makeQuotaMap(entries) {
  // 构造 Map。
  const map = new Map();
  // 逐个条目写入，providerId -> { quotaRemaining }。
  for (const [providerId, ratio] of entries) {
    map.set(providerId, { quotaRemaining: ratio });
  }
  // 返回 Map。
  return map;
}

describe("swrrWeights", () => {
  // 每个测试前清理状态。
  beforeEach(() => resetSwrr());
  // 每个测试后清理状态。
  afterEach(() => resetSwrr());

  describe("computeModelWeight", () => {
    it("双维度齐全时取最小值", () => {
      // 额度 0.8，余量 0.4 → min = 0.4。
      const weight = computeModelWeight(
        "test-provider/model-v1",
        {
          quotaSignals: makeQuotaMap([["test-provider", 0.8]]),
          headroomSnapshot: { headroomRatio: 0.4 },
        }
      );
      // 验证取最小值。
      expect(weight).toBeCloseTo(0.4, 3);
    });

    it("只有额度维度时直接使用", () => {
      // 只有额度，没有速率余量。
      const weight = computeModelWeight(
        "test-provider/model-v1",
        {
          quotaSignals: makeQuotaMap([["test-provider", 0.6]]),
          headroomSnapshot: { headroomRatio: null },
        }
      );
      // 直接使用额度比例。
      expect(weight).toBeCloseTo(0.6, 3);
    });

    it("只有速率余量维度时直接使用", () => {
      // 没有额度信号，只有速率余量。
      const weight = computeModelWeight(
        "test-provider/model-v1",
        {
          quotaSignals: null,
          headroomSnapshot: { headroomRatio: 0.7 },
        }
      );
      // 直接使用速率余量比例。
      expect(weight).toBeCloseTo(0.7, 3);
    });

    it("全部缺失时视为等权 1", () => {
      // 没有任何维度。
      const weight = computeModelWeight(
        "test-provider/model-v1",
        { quotaSignals: null, headroomSnapshot: { headroomRatio: null } }
      );
      // 等权 1。
      expect(weight).toBe(1);
    });

    it("权重下限 MIN_WEIGHT 防止饿死", () => {
      // 极度不健康：额度 0.01，余量 0.02。
      const weight = computeModelWeight(
        "test-provider/model-v1",
        {
          quotaSignals: makeQuotaMap([["test-provider", 0.01]]),
          headroomSnapshot: { headroomRatio: 0.02 },
        }
      );
      // 不会低于 MIN_WEIGHT = 0.1。
      expect(weight).toBe(0.1);
    });

    it("免费模型跳过 quota 维度，只看速率余量", () => {
      // 免费模型额度信号极低也不会拉低权重。
      const weight = computeModelWeight(
        "test-provider/model-v1",
        {
          quotaSignals: makeQuotaMap([["test-provider", 0.01]]),
          headroomSnapshot: { headroomRatio: 0.8 },
          freeModels: ["test-provider/model-v1"],
        }
      );
      // 只按速率余量 0.8 计算。
      expect(weight).toBeCloseTo(0.8, 3);
    });

    it("权重上限 MAX_WEIGHT 防止集中", () => {
      // 双维度都极高（超过 1 会被夹取，等于 1 时 min 也是 1）。
      const weight = computeModelWeight(
        "test-provider/model-v1",
        {
          quotaSignals: makeQuotaMap([["test-provider", 1]]),
          headroomSnapshot: { headroomRatio: 1 },
        }
      );
      // MAX_WEIGHT 夹取到 1。
      expect(weight).toBe(1);
    });
  });

  describe("applySwrr 档位边界守护", () => {
    it("tier 0 兜底档保持原序", () => {
      // 三个 tier 0 候选。
      const models = ["p-a/c-m1", "p-b/c-m2", "p-c/c-m3"];
      // 全部 tier 0。
      const diagnostics = models.map((m) => ({ model: m, tier: 0 }));
      // 即使不同权重，也保持原序。
      const headroomMap = new Map([
        ["p-a/c-m1", { rpm: { used: 0, cap: 0 }, concurrency: { used: 0, cap: 0 }, headroomRatio: 1 }],
        ["p-b/c-m2", { rpm: { used: 0, cap: 0 }, concurrency: { used: 0, cap: 0 }, headroomRatio: 0.1 }],
        ["p-c/c-m3", { rpm: { used: 0, cap: 0 }, concurrency: { used: 0, cap: 0 }, headroomRatio: 0.5 }],
      ]);
      // 执行 SWRR。
      const result = applySwrr(models, diagnostics, { comboName: "test", headroomFn: makeHeadroomFn(headroomMap) });
      // tier 0 必须保持原序。
      expect(result).toEqual(models);
    });

    it("不同 tier 档位之间保持高档位在前", () => {
      // 高档位在前：tier 3, tier 2, tier 1。
      const models = ["p-a/high", "p-b/mid", "p-c/low"];
      // 显式 tier。
      const diagnostics = [
        { model: "p-a/high", tier: 3 },
        { model: "p-b/mid", tier: 2 },
        { model: "p-c/low", tier: 1 },
      ];
      // 即使高档位的 headroom 很低，也不能越过档位边界。
      const headroomMap = new Map([
        ["p-a/high", { rpm: { used: 0, cap: 0 }, concurrency: { used: 0, cap: 0 }, headroomRatio: 0.1 }],
        ["p-b/mid", { rpm: { used: 0, cap: 0 }, concurrency: { used: 0, cap: 0 }, headroomRatio: 1 }],
        ["p-c/low", { rpm: { used: 0, cap: 0 }, concurrency: { used: 0, cap: 0 }, headroomRatio: 1 }],
      ]);
      // 执行 SWRR。
      const result = applySwrr(models, diagnostics, { comboName: "test", headroomFn: makeHeadroomFn(headroomMap) });
      // 档位边界不越界：高档位仍在前。
      expect(result[0]).toBe("p-a/high");
      expect(result[1]).toBe("p-b/mid");
      expect(result[2]).toBe("p-c/low");
    });
  });

  describe("applySwrr 同档位内加权", () => {
    it("等权重时保持原序", () => {
      // 同档位两个候选，权重相同。
      const models = ["p-a/m1", "p-b/m2"];
      // 同 tier 2。
      const diagnostics = [
        { model: "p-a/m1", tier: 2 },
        { model: "p-b/m2", tier: 2 },
      ];
      // 双维度都齐全且完全相同。
      const quotaMap = makeQuotaMap([["p-a", 0.7], ["p-b", 0.7]]);
      const headroomMap = new Map([
        ["p-a/m1", { rpm: { used: 0, cap: 0 }, concurrency: { used: 0, cap: 0 }, headroomRatio: 0.5 }],
        ["p-b/m2", { rpm: { used: 0, cap: 0 }, concurrency: { used: 0, cap: 0 }, headroomRatio: 0.5 }],
      ]);
      // 执行 SWRR。
      const result = applySwrr(models, diagnostics, { comboName: "test", quotaSignals: quotaMap, headroomFn: makeHeadroomFn(headroomMap) });
      // 等权保持原序。
      expect(result).toEqual(models);
    });

    it("同档位权重差异时重排健康候选在前", () => {
      // 同档位三个候选。
      const models = ["p-a/unhealthy", "p-b/healthy", "p-c/medium"];
      // 同 tier 3。
      const diagnostics = [
        { model: "p-a/unhealthy", tier: 3 },
        { model: "p-b/healthy", tier: 3 },
        { model: "p-c/medium", tier: 3 },
      ];
      // 健康程度不同：p-b 最健康（0.9），p-c 次之（0.6），p-a 最不健康（0.2 → MIN_WEIGHT = 0.1）。
      const headroomMap = new Map([
        ["p-a/unhealthy", { rpm: { used: 0, cap: 0 }, concurrency: { used: 0, cap: 0 }, headroomRatio: 0.2 }],
        ["p-b/healthy", { rpm: { used: 0, cap: 0 }, concurrency: { used: 0, cap: 0 }, headroomRatio: 0.9 }],
        ["p-c/medium", { rpm: { used: 0, cap: 0 }, concurrency: { used: 0, cap: 0 }, headroomRatio: 0.6 }],
      ]);
      // 执行 SWRR。
      const result = applySwrr(models, diagnostics, { comboName: "test", headroomFn: makeHeadroomFn(headroomMap) });
      // SWRR 会让健康候选（p-b）排到最前。
      expect(result[0]).toBe("p-b/healthy");
      // p-c 在中间。
      expect(result[1]).toBe("p-c/medium");
      // p-a 最不健康在最后。
      expect(result[2]).toBe("p-a/unhealthy");
    });

    it("混合档位：同 tier 内重排，跨 tier 保持边界", () => {
      // 四个候选：两个 tier 3，两个 tier 2。
      const models = ["p-a/t3-unhealthy", "p-b/t3-healthy", "p-c/t2-healthy", "p-d/t2-unhealthy"];
      // tier 信息。
      const diagnostics = [
        { model: "p-a/t3-unhealthy", tier: 3 },
        { model: "p-b/t3-healthy", tier: 3 },
        { model: "p-c/t2-healthy", tier: 2 },
        { model: "p-d/t2-unhealthy", tier: 2 },
      ];
      // 健康程度。
      const headroomMap = new Map([
        ["p-a/t3-unhealthy", { rpm: { used: 0, cap: 0 }, concurrency: { used: 0, cap: 0 }, headroomRatio: 0.1 }],
        ["p-b/t3-healthy", { rpm: { used: 0, cap: 0 }, concurrency: { used: 0, cap: 0 }, headroomRatio: 0.9 }],
        ["p-c/t2-healthy", { rpm: { used: 0, cap: 0 }, concurrency: { used: 0, cap: 0 }, headroomRatio: 0.8 }],
        ["p-d/t2-unhealthy", { rpm: { used: 0, cap: 0 }, concurrency: { used: 0, cap: 0 }, headroomRatio: 0.2 }],
      ]);
      // 执行 SWRR。
      const result = applySwrr(models, diagnostics, { comboName: "test", headroomFn: makeHeadroomFn(headroomMap) });
      // 前两个必须都是 tier 3 的候选。
      const topTiers = result.slice(0, 2).map((m) => diagnostics.find((d) => d.model === m)?.tier);
      expect(topTiers).toEqual([3, 3]);
      // 后两个必须都是 tier 2 的候选。
      const bottomTiers = result.slice(2, 4).map((m) => diagnostics.find((d) => d.model === m)?.tier);
      expect(bottomTiers).toEqual([2, 2]);
      // tier 3 内部：健康的 p-b 在前。
      expect(result[0]).toBe("p-b/t3-healthy");
      // tier 2 内部：健康的 p-c 在前。
      expect(result[2]).toBe("p-c/t2-healthy");
    });
  });

  describe("边界与 fail-open", () => {
    it("单候选直接返回", () => {
      // 单个候选无需 SWRR。
      const result = applySwrr(["p-a/m1"], [{ model: "p-a/m1", tier: 2 }], { comboName: "test" });
      // 原样返回。
      expect(result).toEqual(["p-a/m1"]);
    });

    it("空列表直接返回空", () => {
      // 空输入。
      const result = applySwrr([], [], { comboName: "test" });
      // 空输出。
      expect(result).toEqual([]);
    });

    it("diagnostics 长度不匹配时回退原序", () => {
      // 三个模型但只有两条 diagnostics。
      const models = ["p-a/m1", "p-b/m2", "p-c/m3"];
      // 不匹配的 diagnostics。
      const diagnostics = [{ model: "p-a/m1", tier: 2 }, { model: "p-b/m2", tier: 2 }];
      // 执行 SWRR。
      const result = applySwrr(models, diagnostics, { comboName: "test" });
      // fail-open 回退原序。
      expect(result).toEqual(models);
    });

    it("无任何维度时全部候选权重为 1（等权回退原序）", () => {
      // 只有速率余量，但 headroomFn 返回全部 null。
      const models = ["p-a/m1", "p-b/m2", "p-c/m3"];
      // 同档位。
      const diagnostics = models.map((m) => ({ model: m, tier: 2 }));
      // headroomFn 返回全 null，quotaSignals 也 null。
      const result = applySwrr(models, diagnostics, { comboName: "test", headroomFn: () => ({ headroomRatio: null }) });
      // 全部候选权重为 1，等权回退原序。
      expect(result).toEqual(models);
    });
  });

  describe("snapshotWeights", () => {
    it("返回只读权重快照（需通过 applySwrr 触发缓存）", () => {
      // 先调用 applySwrr 触发 getOrRefreshWeight 写入缓存。
      const models = ["p-a/m1", "p-b/m2"];
      const diagnostics = [
        { model: "p-a/m1", tier: 2 },
        { model: "p-b/m2", tier: 2 },
      ];
      // 只有 p-a 有 quota 信号，p-b 没有。
      const headroomMap = new Map([
        ["p-a/m1", { rpm: { used: 0, cap: 0 }, concurrency: { used: 0, cap: 0 }, headroomRatio: 0.5 }],
        ["p-b/m2", { rpm: { used: 0, cap: 0 }, concurrency: { used: 0, cap: 0 }, headroomRatio: 0.8 }],
      ]);
      // 触发缓存写入。
      applySwrr(models, diagnostics, {
        comboName: "my-combo",
        quotaSignals: makeQuotaMap([["p-a", 0.8]]),
        headroomFn: makeHeadroomFn(headroomMap),
      });
      // 读取快照。
      const snap = snapshotWeights("my-combo");
      // 能看到缓存条目。
      expect(snap).toHaveProperty("p-a/m1");
      expect(snap).toHaveProperty("p-b/m2");
      // p-a 权重：min(quotaRemaining=0.8, headroomRatio=0.5) = 0.5。
      expect(snap["p-a/m1"].weight).toBeCloseTo(0.5, 3);
      // p-b 权重：quota 缺失，只有 headroom=0.8。
      expect(snap["p-b/m2"].weight).toBeCloseTo(0.8, 3);
    });
  });

  describe("跨请求持久化平滑轮询（persistent）", () => {
    // 构造同档位候选的固定测试数据。
    const models = ["p-a/m1", "p-b/m2"];
    const diagnostics = [
      { model: "p-a/m1", tier: 2 },
      { model: "p-b/m2", tier: 2 },
    ];
    // m1 权重 0.9，m2 权重 0.3，长期首选比例应为 3:1。
    const makeHeadroomFn = () => (model) => ({
      headroomRatio: model === "p-a/m1" ? 0.9 : 0.3,
    });

    it("默认非 persistent 模式每次请求顺序相同，不跨请求分摊", () => {
      const first = applySwrr(models, diagnostics, { comboName: "reorder", headroomFn: makeHeadroomFn() });
      const second = applySwrr(models, diagnostics, { comboName: "reorder", headroomFn: makeHeadroomFn() });
      expect(second).toEqual(first);
      // 非 persistent 下权重只决定当次排序，不推进/消耗累积状态。
      expect(first[0]).toBe("p-a/m1");
    });

    it("persistent 模式跨请求按权重轮换首位（3:1）", () => {
      const heads = [];
      for (let i = 0; i < 8; i += 1) {
        const result = applySwrr(models, diagnostics, { comboName: "smooth", headroomFn: makeHeadroomFn(), persistent: true });
        heads.push(result[0]);
        // 每次都必须仍是完整候选集。
        expect(result.length).toBe(2);
      }
      // 权重 0.9 : 0.3 → 8 次请求中首位 m1 6 次、m2 2 次。
      expect(heads.filter((m) => m === "p-a/m1")).toHaveLength(6);
      expect(heads.filter((m) => m === "p-b/m2")).toHaveLength(2);
    });

    it("persistent 模式在候选集合变化后重置累积，不会卡在旧成员", () => {
      // 先用旧集合推进状态。
      applySwrr(models, diagnostics, { comboName: "varying", headroomFn: makeHeadroomFn(), persistent: true });
      // 新集合多出一个候选：不应抛错，且仍返回完整候选集。
      const nextModels = ["p-a/m1", "p-b/m2", "p-c/m3"];
      const nextDiagnostics = [
        { model: "p-a/m1", tier: 2 },
        { model: "p-b/m2", tier: 2 },
        { model: "p-c/m3", tier: 2 },
      ];
      const result = applySwrr(nextModels, nextDiagnostics, {
        comboName: "varying",
        persistent: true,
        headroomFn: (model) => ({ headroomRatio: model === "p-c/m3" ? 0.95 : 0.4 }),
      });
      expect(result).toHaveLength(3);
      expect(result[0]).toBe("p-c/m3");
    });

    it("persistent 模式只决定首位，其余保持 L2 原始顺序", () => {
      // 首次请求：0.9 权重的 m1 排首位，其余保持传入顺序。
      const first = applySwrr(["p-b/m2", "p-c/m9", "p-a/m1"], [
        { model: "p-b/m2", tier: 2 },
        { model: "p-c/m9", tier: 2 },
        { model: "p-a/m1", tier: 2 },
      ], {
        comboName: "head-only",
        persistent: true,
        headroomFn: (model) => ({ headroomRatio: model === "p-a/m1" ? 0.9 : 0.2 }),
      });
      expect(first[0]).toBe("p-a/m1");
      // 剩余候选保持传入顺序（m2 在 m9 前）。
      expect(first.slice(1)).toEqual(["p-b/m2", "p-c/m9"]);
    });

    it("peek 预览只读：不推进跨请求累积权重", () => {
      const base = { comboName: "peek-preview", headroomFn: makeHeadroomFn(), persistent: true };
      // 多次 peek 结果一致，说明没有推进累积状态。
      const peek1 = applySwrr(models, diagnostics, { ...base, peek: true });
      const peek2 = applySwrr(models, diagnostics, { ...base, peek: true });
      expect(peek2).toEqual(peek1);
      // peek 之后第一次真实请求仍与 peek 的顺序一致（状态未被消耗）。
      const firstReal = applySwrr(models, diagnostics, base);
      expect(firstReal).toEqual(peek1);
      // 真实请求正常推进：后续出现不同首位（3:1 轮换）。
      const heads = [firstReal[0]];
      for (let i = 0; i < 5; i += 1) heads.push(applySwrr(models, diagnostics, base)[0]);
      expect(heads).toContain("p-b/m2");
    });
  });
});
