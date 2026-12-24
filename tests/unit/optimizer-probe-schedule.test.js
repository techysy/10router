// 探针调度验收：按供应商轮转、组内固定种子随机、结果顺序稳定。
import { beforeEach, describe, expect, it } from "vitest";
import { buildProbeSchedule, runModelProbes } from "@/lib/optimizer/probes.js";
import { clearModelBusyness, recordModelBusy } from "@/lib/optimizer/modelBusyness.js";

// 固定时间轴，避免繁忙度衰减影响用例。
const NOW = 1_800_000_000_000;

beforeEach(() => {
  clearModelBusyness("all");
});

// 统计相邻同供应商的次数。
function adjacentSameProvider(schedule) {
  let count = 0;
  for (let index = 1; index < schedule.length; index += 1) {
    if (schedule[index].split("/")[0] === schedule[index - 1].split("/")[0]) count += 1;
  }
  return count;
}

describe("探针调度：供应商轮转 + 组内随机", () => {
  it("数量均衡时相邻模型来自不同供应商", () => {
    const models = [
      "a/1", "a/2", "a/3",
      "b/1", "b/2", "b/3",
      "c/1", "c/2", "c/3",
    ];
    const schedule = buildProbeSchedule(models, { nowMs: NOW, seed: 7 });
    // 所有模型都保留且不重复。
    expect([...schedule].sort()).toEqual([...models].sort());
    // 三组数量相同，轮转后不应出现相邻同供应商。
    expect(adjacentSameProvider(schedule)).toBe(0);
  });

  it("数量不均衡时只在尾部无法避免地相邻", () => {
    const models = ["a/1", "a/2", "a/3", "a/4", "b/1"];
    const schedule = buildProbeSchedule(models, { nowMs: NOW, seed: 7 });
    // 只有一个少量供应商时，最多出现两次相邻（a,b,a,a,a 中的 a,a）。
    expect(adjacentSameProvider(schedule)).toBeLessThanOrEqual(2);
    // 第一个模型来自首个供应商，第二个来自另一家；组内顺序随机，不假定具体模型。
    expect(schedule[0].startsWith("a/")).toBe(true);
    expect(schedule[1].startsWith("b/")).toBe(true);
  });

  it("同一供应商组内顺序由固定种子决定并可复现", () => {
    const models = ["p/a", "p/b", "p/c", "p/d", "p/e", "p/f"];
    const first = buildProbeSchedule(models, { nowMs: NOW, seed: 1 });
    const second = buildProbeSchedule(models, { nowMs: NOW, seed: 1 });
    // 相同种子结果完全一致。
    expect(second).toEqual(first);
    // 不同种子会打乱组内顺序（固定种子下结果确定，不会抖动）。
    const other = buildProbeSchedule(models, { nowMs: NOW, seed: 2 });
    expect(other).not.toEqual(first);
    // 但集合保持不变。
    expect([...other].sort()).toEqual([...models].sort());
  });

  it("高繁忙模型仍然后置，同档内才随机", () => {
    // p/a 记为高繁忙，其余同供应商模型保持空闲。
    recordModelBusy("p/a", { nowMs: NOW, cooldownMs: 3_600_000, category: "account_disabled", status: 200 });
    const schedule = buildProbeSchedule(["p/a", "p/b", "q/c", "q/d"], { nowMs: NOW, seed: 5 });
    // 高繁忙模型排在空闲模型之后。
    expect(schedule.indexOf("p/a")).toBeGreaterThan(schedule.indexOf("p/b"));
    // 前两个模型来自不同供应商。
    expect(new Set(schedule.slice(0, 2).map((model) => model.split("/")[0])).size).toBe(2);
  });

  it("调度交叉后结果仍按输入顺序返回", async () => {
    const models = ["a/1", "a/2", "a/3", "b/1", "b/2"];
    const requested = [];
    const result = await runModelProbes({
      models,
      capabilities: ["text"],
      concurrency: 1,
      settings: { probeMaxModelsPerRun: 12 },
      request: async ({ model }) => {
        requested.push(model);
        return { status: 200, ok: true, data: { choices: [{ message: { content: "OPTIMIZER_OK" } }] } };
      },
      // 显式固定种子，确保本用例只验证“调度交叉但结果顺序稳定”。
      seed: 11,
    });
    // 实际请求顺序被供应商交叉打乱。
    expect(requested).not.toEqual(models);
    // 返回结果仍按输入顺序，界面展示稳定。
    expect(result.results.map((item) => item.model)).toEqual(models);
  });
});
