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

  it("超过单次模型上限的条目只记录跳过", async () => {
    const request = vi.fn(async () => text("OPTIMIZER_OK"));
    const result = await runModelProbes({ models: ["p/a", "p/b"], capabilities: ["text"], settings: { probeMaxModelsPerRun: 1 }, request });
    expect(request).toHaveBeenCalledTimes(1);
    expect(result.skipped[0].model).toBe("p/b");
  });
});
