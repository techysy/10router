// 验证未知签名定时轮询 worker：模板命中生成候选、限流类跳过、AI 归纳触发与配额/重试门控。
import { describe, expect, it, vi } from "vitest";
import { runUnknownSignaturePoll } from "@/lib/optimizer/unknownSignatureWorker.js";

// 构造可注入依赖集合。
function makeDeps(records, modelResult) {
  // 记录候选保存与状态变更调用。
  return {
    listReady: vi.fn(async () => records),
    markStatus: vi.fn(async (signature, status) => ({ signature, queueStatus: status })),
    recordAttempt: vi.fn(async (signature, options) => ({ signature, ...options })),
    saveCandidate: vi.fn(async (candidate) => candidate),
    callModel: vi.fn(async () => modelResult || { ok: false, error: "not_configured" }),
  };
}

describe("unknownSignatureWorker.runUnknownSignaturePoll", () => {
  it("模板命中：限流类只标记 resolved 不生成候选；服务端错误生成 pending 候选", async () => {
    // 准备两条记录：限流类与普通服务端错误。
    const records = [
      { signature: "loomy|429|rate limit", provider: "loomy", statusCode: 429, sampleLines: ["Too Many Requests rate limit"], count: 5 },
      { signature: "loomy|500|internal server error", provider: "loomy", statusCode: 500, sampleLines: ["Internal Server Error occurred"], count: 10 },
    ];
    // 注入依赖。
    const deps = makeDeps(records);
    // 执行一轮轮询。
    const result = await runUnknownSignaturePoll({ nowMs: Date.parse("2026-12-17T00:00:00.000Z"), deps });
    // 限流类跳过，服务端错误生成候选。
    expect(result.checked).toBe(2);
    expect(result.skippedRateLimit).toBe(1);
    expect(result.templateCandidates).toBe(1);
    expect(result.aiCandidates).toBe(0);
    // 只为服务端错误保存候选。
    expect(deps.saveCandidate).toHaveBeenCalledTimes(1);
    expect(deps.saveCandidate).toHaveBeenCalledWith(expect.objectContaining({ provider: "loomy", category: "server_error", action: "cooldown", source: "template", status: "pending" }));
    // 两条记录都标记 resolved。
    expect(deps.markStatus).toHaveBeenCalledWith("loomy|429|rate limit", "resolved", expect.any(String));
    expect(deps.markStatus).toHaveBeenCalledWith("loomy|500|internal server error", "resolved", expect.any(String));
    // 未调用 AI 模型。
    expect(deps.callModel).not.toHaveBeenCalled();
  });

  it("模板未命中且 AI 返回合法结构化规则时生成 auto 候选并记录尝试", async () => {
    // 自定义错误文案不会命中任何模板。
    const records = [{ signature: "loomy|500|upstream mystery failure", provider: "loomy", statusCode: 500, sampleLines: ["upstream mystery failure occurred"], count: 12, aiAttemptCount: 0 }];
    // 模型返回合法 JSON。
    const modelResult = {
      ok: true,
      model: "test/router",
      content: JSON.stringify({
        category: "server_error",
        action: "avoid",
        match: { status: [500], bodyContains: ["mystery failure"], bodyNotContains: [], headerContains: [] },
        extract: { retryAfterFrom: "auto" },
        confidence: 0.8,
        reason: "upstream failure pattern",
      }),
    };
    // 注入依赖。
    const deps = makeDeps(records, modelResult);
    // 执行轮询（注入独立配额存储避免跨用例污染）。
    const result = await runUnknownSignaturePoll({ nowMs: Date.parse("2026-12-17T00:00:00.000Z"), deps, quotaStore: new Map(), analysisModelConfig: { model: "test/router" } });
    expect(result.aiCandidates).toBe(1);
    expect(deps.callModel).toHaveBeenCalledTimes(1);
    expect(deps.recordAttempt).toHaveBeenCalledWith("loomy|500|upstream mystery failure", expect.objectContaining({ queueStatus: "ready_for_ai" }));
    expect(deps.saveCandidate).toHaveBeenCalledWith(expect.objectContaining({ provider: "loomy", category: "server_error", action: "avoid", source: "auto", status: "pending" }));
    expect(deps.markStatus).toHaveBeenCalledWith("loomy|500|upstream mystery failure", "resolved", expect.any(String));
  });

  it("模板未命中且 AI 被禁用或超过重试门槛时延后处理", async () => {
    // 一条未命中模板记录。
    const records = [{ signature: "loomy|500|mystery", provider: "loomy", statusCode: 500, sampleLines: ["mystery body"], count: 10 }];
    // AI 禁用：延后且不调用模型。
    const disabledDeps = makeDeps(records);
    const disabled = await runUnknownSignaturePoll({ nowMs: 1000000, deps: disabledDeps, enableAi: false });
    expect(disabled.deferredAi).toBe(1);
    expect(disabledDeps.callModel).not.toHaveBeenCalled();
    // 尝试次数达到上限 3：延后。
    const cappedDeps = makeDeps([{ ...records[0], aiAttemptCount: 3 }]);
    const capped = await runUnknownSignaturePoll({ nowMs: 1000000, deps: cappedDeps, quotaStore: new Map() });
    expect(capped.deferredAi).toBe(1);
    expect(cappedDeps.callModel).not.toHaveBeenCalled();
    // 距上次尝试不足 1 小时：延后。
    const nowMs = Date.parse("2026-12-17T10:00:00.000Z");
    const recentDeps = makeDeps([{ ...records[0], lastAiAttemptAt: "2026-12-17T09:30:00.000Z" }]);
    const recent = await runUnknownSignaturePoll({ nowMs, deps: recentDeps, quotaStore: new Map() });
    expect(recent.deferredAi).toBe(1);
    expect(recentDeps.callModel).not.toHaveBeenCalled();
  });
});
