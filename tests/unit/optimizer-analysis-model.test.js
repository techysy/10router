// 验证分析模型客户端候选解析与 fallback 顺序调用（Phase 2.8）。
import { describe, expect, it, vi } from "vitest";
import { callAnalysisModel, resolveAnalysisCandidates, resolveAnalysisModelConfig } from "@/lib/optimizer/analysisModelClient.js";

// 构造一个假 fetch 响应。
function mockResponse(status, body) {
  // 返回最小 Response 形状。
  return { ok: status >= 200 && status < 300, status, text: async () => (typeof body === "string" ? body : JSON.stringify(body)) };
}

// 构造聊天补全成功响应。
function chatOk(content) {
  // choices[0].message.content 结构。
  return { choices: [{ message: { content } }], usage: { prompt_tokens: 10, completion_tokens: 20 } };
}

describe("analysisModelClient", () => {
  it("候选顺序：主模型优先，fallbackOrder 去重；兼容旧 routerModel", () => {
    // 新配置带主模型与 fallback。
    expect(resolveAnalysisCandidates({ model: "a/b", fallbackOrder: ["c/d", "a/b", "e/f", ""] })).toEqual(["a/b", "c/d", "e/f"]);
    // source.type=model 是单模型目标：即使残留 fallbackOrder，也只试主模型。
    expect(resolveAnalysisCandidates({ model: "a/b", fallbackOrder: ["c/d", "e/f"], source: { type: "model" } })).toEqual(["a/b"]);
    // 组合目标仍按展开后的候选链降级。
    expect(resolveAnalysisCandidates({ model: "a/b", fallbackOrder: ["c/d"], source: { type: "combo", comboName: "combo" } })).toEqual(["a/b", "c/d"]);
    // 仅旧 routerModel。
    expect(resolveAnalysisCandidates({}, "old/model")).toEqual(["old/model"]);
    // 新配置解析（预算字段有默认值）。
    expect(resolveAnalysisModelConfig({ analysisModel: { model: "m1", fallbackOrder: ["m2"] }, routerModel: "legacy" })).toMatchObject({
      model: "m1",
      fallbackOrder: ["m2"],
      timeoutMs: 0,
      totalTimeoutMs: 45000,
      maxAttempts: 3,
      maxOutputTokens: 1200,
      source: { type: "model" },
    });
    // 旧配置回退。
    expect(resolveAnalysisModelConfig({ routerModel: "legacy" })).toMatchObject({ model: "legacy", fallbackOrder: [], timeoutMs: 0 });
  });

  it("主模型成功时直接返回并带 usage；失败时按 fallbackOrder 降级", async () => {
    // 记录请求体用于断言候选顺序。
    const requests = [];
    // 假 fetch：第一个模型返回 500，第二个成功。
    const fetchImpl = vi.fn(async (_url, init) => {
      const body = JSON.parse(init.body);
      requests.push(body.model);
      if (body.model === "m/fail") return mockResponse(500, "boom");
      return mockResponse(200, chatOk('{"ok":true}'));
    });
    // 构造依赖注入。
    const deps = { buildHeaders: async () => ({ "Content-Type": "application/json" }), baseUrl: "http://127.0.0.1:20128" };
    // 调用分析模型。
    const result = await callAnalysisModel({ config: { model: "m/fail", fallbackOrder: ["m/ok"] }, messages: [{ role: "user", content: "hi" }], fetchImpl, deps });
    // 命中第二个候选。
    expect(result.ok).toBe(true);
    expect(result.model).toBe("m/ok");
    expect(result.content).toBe('{"ok":true}');
    expect(result.usage).toEqual({ prompt_tokens: 10, completion_tokens: 20 });
    // 按顺序请求了两次。
    expect(requests).toEqual(["m/fail", "m/ok"]);
    // 记录失败尝试。
    expect(result.attempts[0]).toMatchObject({ model: "m/fail", ok: false, status: 500, error: "http_500" });
    // 汇总只累加已知 usage。
    expect(result.totalPromptTokens).toBe(10);
    expect(result.totalCompletionTokens).toBe(20);
    expect(result.usageComplete).toBe(false);
  });

  it("最多尝试次数限制请求数，不会把候选链跑满", async () => {
    // 记录实际请求的模型。
    const requests = [];
    // 所有候选都返回 429。
    const fetchImpl = vi.fn(async (_url, init) => {
      requests.push(JSON.parse(init.body).model);
      return mockResponse(429, "rate limited");
    });
    // 5 个候选、最多 3 次尝试。
    const result = await callAnalysisModel({
      config: { model: "m/1", fallbackOrder: ["m/2", "m/3", "m/4", "m/5"], maxAttempts: 3, totalTimeoutMs: 45000 },
      messages: [],
      fetchImpl,
      deps: { buildHeaders: async () => ({}), baseUrl: "http://x" },
    });
    // 只请求前 3 个具体模型。
    expect(requests).toEqual(["m/1", "m/2", "m/3"]);
    expect(result.ok).toBe(false);
    // 全不可达原因与尝试明细。
    expect(result.skipped).toBe("all_candidates_unreachable");
    expect(result.attempts).toHaveLength(3);
    expect(result.attempts.every((attempt) => attempt.durationMs >= 0)).toBe(true);
    // 目标归因是链首具体模型。
    expect(result.aiTarget).toBe("m/1");
  });

  it("总预算耗尽时返回 budget_exhausted 并停止尝试", async () => {
    // 注入时钟：每次读取跳 30 秒，模拟预算耗尽。
    let tick = 0;
    const now = () => {
      tick += 30000;
      return tick;
    };
    // 每个候选都会失败。
    const fetchImpl = vi.fn(async () => mockResponse(500, "boom"));
    const result = await callAnalysisModel({
      config: { model: "m/1", fallbackOrder: ["m/2", "m/3"], maxAttempts: 3, totalTimeoutMs: 45000 },
      messages: [],
      fetchImpl,
      deps: { buildHeaders: async () => ({}), baseUrl: "http://x", now },
    });
    expect(result.ok).toBe(false);
    expect(result.skipped).toBe("budget_exhausted");
    // 预算不足后不再发起新的尝试。
    expect(result.attempts).toHaveLength(1);
  });

  it("全部失败或未配置模型时返回 ok:false", async () => {
    // 未配置模型直接失败。
    const none = await callAnalysisModel({ config: {}, messages: [], fetchImpl: vi.fn(), deps: { buildHeaders: async () => ({}), baseUrl: "http://x" } });
    expect(none.ok).toBe(false);
    expect(none.error).toBe("no_analysis_model");
    // 全部返回空内容。
    const emptyFetch = vi.fn(async () => mockResponse(200, chatOk("   ")));
    const empty = await callAnalysisModel({ config: { model: "m1", fallbackOrder: ["m2"] }, messages: [], fetchImpl: emptyFetch, deps: { buildHeaders: async () => ({}), baseUrl: "http://x" } });
    expect(empty.ok).toBe(false);
    expect(empty.error).toBe("empty_content");
    expect(empty.attempts).toHaveLength(2);
    // 网络异常归为对应错误。
    const throwingFetch = vi.fn(async () => { throw new Error("econnrefused"); });
    const network = await callAnalysisModel({ config: { model: "m1" }, messages: [], fetchImpl: throwingFetch, deps: { buildHeaders: async () => ({}), baseUrl: "http://x" } });
    expect(network.ok).toBe(false);
    expect(network.error).toBe("econnrefused");
  });
});
