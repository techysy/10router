// 验证错误路由引擎与 combo.js 请求路径接线：规则命中写供应商冷却、同供应商后续候选跳过、无运行时 fail-open。
import { describe, expect, it, vi } from "vitest";
import { evaluateRoutingError as engineEvaluate } from "open-sse/services/errorRouter.js";
import { inspectModelRateLimits, listProviderRateLimits, clearProviderRateLimit } from "open-sse/services/modelRateLimitCooldown.js";
import { handleComboChat } from "open-sse/services/combo.js";

// 构造测试日志对象。
function makeLog() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
}

describe("open-sse errorRouter.evaluateRoutingError", () => {
  it("未配置运行时或禁用时返回 null（fail-open）", () => {
    // 无运行时。
    expect(engineEvaluate({ provider: "loomy", model: "loomy/a", status: 500, rawText: "boom" }, null)).toBeNull();
    // 运行时禁用。
    expect(engineEvaluate({ provider: "loomy", model: "loomy/a", status: 500, rawText: "boom" }, { enabled: false })).toBeNull();
  });

  it("命中 cooldown 规则时按类别计算冷却并写入供应商冷却状态", () => {
    // 清理历史冷却状态。
    clearProviderRateLimit("loomy");
    // 构造规则运行时。
    const onResult = vi.fn();
    const runtime = {
      enabled: true,
      rules: [{ ruleId: "r-cooldown", provider: "loomy", category: "server_error", action: "cooldown", namespace: "auto", source: "template", match: { status: [500], bodyContains: ["overloaded"] } }],
      cooldownConfigs: {},
      onResult,
    };
    // 传入匹配的错误事件。
    const result = engineEvaluate({ provider: "loomy", model: "loomy/a", status: 500, rawText: "upstream overloaded now", nowMs: 1000000 }, runtime);
    // 命中并计算默认 server_error 15s 冷却。
    expect(result.matched).toBe(true);
    expect(result.decision).toMatchObject({ action: "cooldown", category: "server_error", ruleId: "r-cooldown", cooldownMs: 15000 });
    expect(result.cooldown?.provider).toBe("loomy");
    expect(onResult).toHaveBeenCalledTimes(1);
    // 冷却状态可被后续请求检查到。
    const inspection = inspectModelRateLimits(["loomy/a"], { enabled: true, now: 1000000 + 1000 });
    expect(inspection.available).toEqual([]);
    expect(listProviderRateLimits().some((item) => item.provider === "loomy")).toBe(true);
    // 清理状态避免影响其他用例。
    clearProviderRateLimit("loomy");
  });

  it("未命中规则且自动分类不识别时仅回调宿主，不写冷却", () => {
    // 清理历史冷却状态。
    clearProviderRateLimit("loomy");
    // 规则与错误不匹配。
    const onResult = vi.fn();
    const runtime = {
      enabled: true,
      rules: [{ ruleId: "r-other", provider: "loomy", category: "server_error", action: "cooldown", match: { status: [500], bodyContains: ["different"] } }],
      cooldownConfigs: {},
      onResult,
    };
    // 400 且文案无已知类别：自动分类返回 null，不写冷却（5xx 已由 auto:server_error 接管）。
    const result = engineEvaluate({ provider: "loomy", model: "loomy/a", status: 400, rawText: "new unknown error", nowMs: 2000000 }, runtime);
    expect(result.matched).toBe(false);
    expect(onResult).toHaveBeenCalledWith(expect.objectContaining({ result: expect.objectContaining({ matched: false }) }));
    expect(listProviderRateLimits().some((item) => item.provider === "loomy")).toBe(false);
  });

  it("突发保护文本命中 burst_rate_limit 并写入短冷却", () => {
    // 清理历史冷却状态。
    clearProviderRateLimit("loomy");
    // 空规则运行时走自动分类。
    const onResult = vi.fn();
    const runtime = { enabled: true, rules: [], cooldownConfigs: {}, onResult };
    // 上游斜率限流文案（Trae 侧 4028 的原始来源）。
    const result = engineEvaluate({ provider: "loomy", model: "loomy/a", status: 429, rawText: "RequestBurstTooFast: System protection triggered", nowMs: 2000000 }, runtime);
    // 自动分类识别为突发保护。
    expect(result.decision).toMatchObject({ category: "burst_rate_limit", autoClassified: true });
    // 短冷却：8s 起，封顶 30s，远小于 429 的指数退避。
    expect(result.decision.cooldownMs).toBeGreaterThanOrEqual(8000);
    expect(result.decision.cooldownMs).toBeLessThanOrEqual(30000);
    // 写入供应商冷却记录。
    const record = listProviderRateLimits().find((item) => item.provider === "loomy");
    expect(record).toBeTruthy();
    // 清理本次写入。
    clearProviderRateLimit("loomy");
  });

  it("avoid 规则按剩余 TTL 写冷却且封顶 24h", () => {
    // 清理历史冷却状态。
    clearProviderRateLimit("loomy");
    // 激活时间在 1 小时前，TTL 24 小时。
    const nowMs = Date.parse("2026-12-17T10:00:00.000Z");
    const runtime = {
      enabled: true,
      rules: [{ ruleId: "r-avoid", provider: "loomy", category: "auth_or_forbidden", action: "avoid", namespace: "user", source: "user", activatedAt: "2026-12-17T09:00:00.000Z", ttlMs: 24 * 60 * 60 * 1000, match: { status: [401] } }],
      cooldownConfigs: {},
      onResult: vi.fn(),
    };
    // 匹配 401 错误。
    const result = engineEvaluate({ provider: "loomy", model: "loomy/a", status: 401, rawText: "unauthorized", nowMs }, runtime);
    expect(result.matched).toBe(true);
    expect(result.decision.action).toBe("avoid");
    // 剩余 23 小时。
    expect(result.decision.cooldownMs).toBe(23 * 60 * 60 * 1000);
    // 清理状态。
    clearProviderRateLimit("loomy");
  });
});

describe("combo.js 请求路径规则引擎接线", () => {
  it("首个成员命中冷却规则后回退下一供应商，并跳过同供应商后续成员", async () => {
    // 清理历史冷却状态。
    clearProviderRateLimit("loomy");
    // 记录尝试的模型顺序。
    const tried = [];
    // 假请求处理：loomy 始终返回 500 overloaded，other 返回 200。
    const handleSingleModel = vi.fn(async (_body, model) => {
      tried.push(model);
      if (model.startsWith("loomy/")) {
        return new Response(JSON.stringify({ error: { message: "upstream overloaded" } }), { status: 500, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), { status: 200, headers: { "Content-Type": "application/json" } });
    });
    // 规则运行时与结果回调。
    const onResult = vi.fn();
    const ruleEngine = {
      enabled: true,
      rules: [{ ruleId: "r-500", provider: "loomy", category: "server_error", action: "cooldown", namespace: "auto", source: "template", match: { status: [500], bodyContains: ["overloaded"] } }],
      cooldownConfigs: {},
      onResult,
    };
    // 执行组合请求。
    const response = await handleComboChat({
      body: { messages: [{ role: "user", content: "hi" }] },
      models: ["loomy/a", "loomy/b", "other/c"],
      handleSingleModel,
      log: makeLog(),
      comboName: "test-combo",
      autoSwitch: false,
      ruleEngine,
    });
    expect(response.status).toBe(200);
    // 同供应商第二个成员被规则跳过，只尝试 loomy/a 与 other/c。
    expect(tried).toEqual(["loomy/a", "other/c"]);
    // 宿主回调收到命中结果。
    expect(onResult).toHaveBeenCalledWith(expect.objectContaining({ result: expect.objectContaining({ matched: true, decision: expect.objectContaining({ ruleId: "r-500", action: "cooldown" }) }) }));
    // 清理状态。
    clearProviderRateLimit("loomy");
  });
});
