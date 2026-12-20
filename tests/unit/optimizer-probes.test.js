// 验证探针协议断言、串行限量和连续限流停止。
import { describe, expect, it, vi } from "vitest";
import { classifyProbeResponse, runModelProbes } from "@/lib/optimizer/probes.js";

// 构造成功的文本响应。
function text(content) {
  return { status: 200, ok: true, data: { choices: [{ message: { content } }] } };
}

describe("optimizer probes", () => {
  it("普通 OK 不能通过工具或视觉探针", () => {
    expect(classifyProbeResponse("tool", text("OK"), 10).status).toBe("fail");
    expect(classifyProbeResponse("vision", text("OK"), 10).status).toBe("fail");
    expect(classifyProbeResponse("text", text("OPTIMIZER_OK"), 10).status).toBe("pass");
  });

  it("合法工具调用和红色视觉回答通过", () => {
    const tool = { status: 200, ok: true, data: { choices: [{ message: { tool_calls: [{ function: { name: "get_weather", arguments: "{}" } }] } }] } };
    expect(classifyProbeResponse("tool", tool, 10).status).toBe("pass");
    expect(classifyProbeResponse("vision", text("red"), 10).status).toBe("pass");
  });

  it("严格串行并在连续限流后停止后续模型", async () => {
    let active = 0;
    let maxActive = 0;
    const request = vi.fn(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 1));
      active -= 1;
      return { status: 429, ok: false, data: { error: "rate limit" } };
    });
    const result = await runModelProbes({
      models: ["p/a", "p/b", "p/c"],
      capabilities: ["text"],
      settings: { probeStopAfterRateLimits: 2, probeMaxModelsPerRun: 12, probeBatchSize: 1 },
      request,
    });
    expect(maxActive).toBe(1);
    expect(result.results).toHaveLength(2);
    expect(result.stoppedReason).toBe("rate_limit_circuit_open");
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("暂停回调返回 true 时不再领取后续模型并标记暂停", async () => {
    // 第一次请求完成后暂停。
    const request = vi.fn(async () => text("OPTIMIZER_OK"));
    // 执行两个模型，首个完成后 shouldPause 变真。
    const result = await runModelProbes({
      models: ["p/a", "p/b"],
      capabilities: ["text"],
      settings: { probeMaxModelsPerRun: 12 },
      request,
      shouldPause: () => request.mock.calls.length >= 1,
    });
    // 只请求了第一个模型。
    expect(request).toHaveBeenCalledTimes(1);
    // 停止原因标记 paused。
    expect(result.stoppedReason).toBe("paused");
  });

  it("超过单次模型上限的条目只记录跳过", async () => {
    const request = vi.fn(async () => text("OPTIMIZER_OK"));
    const result = await runModelProbes({ models: ["p/a", "p/b"], capabilities: ["text"], settings: { probeMaxModelsPerRun: 1 }, request });
    expect(request).toHaveBeenCalledTimes(1);
    expect(result.skipped[0].model).toBe("p/b");
  });

  it("全部探测按并发度执行，结果仍按模型输入顺序返回", async () => {
    // 记录同时在执行的请求数。
    let active = 0;
    let maxActive = 0;
    const request = vi.fn(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      return text("OPTIMIZER_OK");
    });
    const progress = [];
    const result = await runModelProbes({
      models: ["p/a", "p/b", "p/c", "p/d"],
      capabilities: ["text"],
      concurrency: 2,
      settings: { probeMaxModelsPerRun: 12 },
      request,
      onProgress: (item) => progress.push(item),
    });
    // 并发度生效但没有超过配置。
    expect(maxActive).toBe(2);
    // 结果顺序稳定，进度回调覆盖全部模型。
    expect(result.results.map((item) => item.model)).toEqual(["p/a", "p/b", "p/c", "p/d"]);
    expect(progress).toHaveLength(4);
    expect(progress.at(-1)).toEqual({ completed: 4, total: 4 });
  });

  it("瞬时传输错误重试一次后成功，协议失败不重试", async () => {
    // 第一次抛传输错误，第二次返回成功。
    let attempts = 0;
    const request = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) throw Object.assign(new Error("socket hang up"), { name: "FetchError" });
      return text("OPTIMIZER_OK");
    });
    const retried = await runModelProbes({ models: ["p/a"], capabilities: ["text"], retries: 1, settings: {}, request });
    expect(request).toHaveBeenCalledTimes(2);
    expect(retried.results[0].status).toBe("pass");
    // 协议失败（非瞬时）不重试。
    const rejected = vi.fn(async () => ({ status: 400, ok: false, data: { error: "bad request" } }));
    const noRetry = await runModelProbes({ models: ["p/a"], capabilities: ["text"], retries: 1, settings: {}, request: rejected });
    expect(rejected).toHaveBeenCalledTimes(1);
    expect(noRetry.results[0].status).toBe("fail");
  });

  it("单模型请求永不返回时按超时收尾，并继续后面的模型", async () => {
    vi.useFakeTimers();
    try {
      // 第一个模型的请求永远不返回，模拟上游/网关卡死。
      const request = vi.fn(({ model }) => (model === "p/hang" ? new Promise(() => {}) : Promise.resolve(text("OPTIMIZER_OK"))));
      const pending = runModelProbes({
        models: ["p/hang", "q/ok"],
        capabilities: ["text"],
        concurrency: 1,
        settings: { probeMaxModelsPerRun: 12, probeTimeoutMs: 5000, probeRunBudgetMs: 600000 },
        request,
        seed: 3,
      });
      // 推进到单模型超时。
      await vi.advanceTimersByTimeAsync(5000);
      const result = await pending;
      // 卡死模型落为 timeout，后面的模型仍被探测。
      expect(result.results.map((item) => item.model)).toEqual(["p/hang", "q/ok"]);
      expect(result.results[0]).toMatchObject({ status: "timeout", errorCategory: "timeout" });
      expect(result.results[1].status).toBe("pass");
      expect(result.stoppedReason).toBeNull();
      expect(request).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("整体预算耗尽后停止领取新模型，并保留未测项", async () => {
    vi.useFakeTimers();
    try {
      // 所有请求都卡死，只有整体预算能终止整批任务。
      const request = vi.fn(() => new Promise(() => {}));
      const pending = runModelProbes({
        models: ["a/1", "a/2", "a/3"],
        capabilities: ["text"],
        concurrency: 1,
        settings: { probeMaxModelsPerRun: 12, probeTimeoutMs: 90000, probeRunBudgetMs: 10000 },
        request,
        seed: 9,
      });
      // 预算 10 秒先于 90 秒的单模型超时生效。
      await vi.advanceTimersByTimeAsync(10000);
      const result = await pending;
      expect(result.stoppedReason).toBe("run_budget_exceeded");
      // 只发出了一个请求，其余模型以预算原因记录跳过。
      expect(request).toHaveBeenCalledTimes(1);
      expect(result.results).toHaveLength(1);
      expect(result.skipped).toHaveLength(2);
      expect(new Set([...result.results.map((item) => item.model), ...result.skipped.map((item) => item.model)]))
        .toEqual(new Set(["a/1", "a/2", "a/3"]));
      expect(result.skipped.every((item) => item.reason === "run_budget_exceeded")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("取消后未返回的请求立即中断，不会继续等满超时", async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const request = vi.fn(() => new Promise(() => {}));
      const pending = runModelProbes({
        models: ["p/a", "p/b"],
        capabilities: ["text"],
        concurrency: 1,
        settings: { probeMaxModelsPerRun: 12, probeTimeoutMs: 90000 },
        request,
        signal: controller.signal,
      });
      // 请求发出后立刻取消。
      await vi.advanceTimersByTimeAsync(0);
      controller.abort();
      const result = await pending;
      expect(result.stoppedReason).toBe("aborted");
      // 已领取的模型落为 timeout 结果（取消语义），未领取的记为跳过。
      expect(request).toHaveBeenCalledTimes(1);
      expect(result.skipped).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
