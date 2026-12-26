// 验证 200 业务错误归类、400/404/排队冷却口径与日志摘要收紧。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { autoClassifyError } from "open-sse/services/errorSignature.js";
import { evaluateRoutingError } from "open-sse/services/errorRouter.js";
import { clearProviderRateLimit, listProviderRateLimits } from "open-sse/services/modelRateLimitCooldown.js";
import { handleComboChat } from "open-sse/services/combo.js";
import { beginTrace, record, finishTrace, formatTrace, formatCandidateList, updateLastAttempt, clearTraces } from "open-sse/services/prefilterTrace.js";
import { clearModelBusyness } from "@/lib/optimizer/modelBusyness.js";

// 构造测试日志对象。
function makeLog() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
}

beforeEach(() => {
  // 清理冷却、繁忙度与 trace 状态。
  clearProviderRateLimit("all");
  clearModelBusyness("all");
  clearTraces();
});

describe("autoClassifyError 新增分类", () => {
  it("排队限流归类为 queue", () => {
    // qoder 风格排队限流。
    const result = autoClassifyError({ status: 429, errorText: '{"isqueued":true,"message":"busy"}' });
    expect(result?.category).toBe("queue");
  });

  it("404 模型不存在归为 model_missing，其余 404 归为瞬时", () => {
    // 模型不存在文案。
    const missing = autoClassifyError({ status: 404, errorText: "model not found: xyz" });
    expect(missing?.category).toBe("model_missing");
    // 普通 404 文案。
    const transient = autoClassifyError({ status: 404, errorText: "not found" });
    expect(transient?.category).toBe("transient_not_found");
  });
});

describe("errorRouter 冷却口径", () => {
  it("400 请求级错误即使规则要求冷却也只观察不冷却", () => {
    // 通用 400 冷却规则。
    const runtime = {
      enabled: true,
      rules: [{ ruleId: "r-400", provider: "codebuddy-cn", category: "auth_or_forbidden", action: "cooldown", namespace: "auto", source: "template", match: { status: [400] } }],
      cooldownConfigs: {},
      onResult: vi.fn(),
    };
    // 执行评估。
    const result = evaluateRoutingError({ provider: "codebuddy-cn", model: "codebuddy-cn/deepseek-v4-pro", status: 400, rawText: "invalid parameter" }, runtime);
    // 观察动作且不写冷却。
    expect(result.decision.action).toBe("observe");
    expect(listProviderRateLimits().some((row) => row.provider === "codebuddy-cn")).toBe(false);
  });

  it("404 模型不存在升级为长冷却（>=1 小时）", () => {
    // 观察类 404 规则。
    const runtime = {
      enabled: true,
      rules: [{ ruleId: "r-404", provider: "quwork", category: "unknown", action: "observe", namespace: "auto", source: "template", match: { status: [404] } }],
      cooldownConfigs: {},
      onResult: vi.fn(),
    };
    // 执行评估。
    const result = evaluateRoutingError({ provider: "quwork", model: "quwork/deepseek-v4-pro", status: 404, rawText: "model not found" }, runtime);
    // 升级为长冷却。
    expect(result.decision.action).toBe("cooldown");
    expect(result.decision.category).toBe("model_missing");
    expect(result.decision.cooldownMs).toBeGreaterThanOrEqual(6 * 60 * 60 * 1000);
  });

  it("排队型 429 即使上游给 300 秒 Retry-After 也只冷却 60 秒", () => {
    // 429 规则。
    const runtime = {
      enabled: true,
      rules: [{ ruleId: "r-429", provider: "qd", category: "short_rate_limit", action: "cooldown", namespace: "auto", source: "template", match: { status: [429] } }],
      cooldownConfigs: {},
      onResult: vi.fn(),
    };
    // 带 300 秒 Retry-After 的排队限流。
    const result = evaluateRoutingError({ provider: "qd", model: "qd/qmodel_latest", status: 429, rawText: '{"isqueued":true}', headers: { "retry-after": "300" } }, runtime);
    // 类别被自动分类覆盖为 queue，时长压到 60 秒。
    expect(result.decision.category).toBe("queue");
    expect(result.decision.cooldownMs).toBe(60000);
  });
});

describe("combo 200 业务错误降级与冷却", () => {
  it("JSON 200 业务错误不记成功并触发供应商冷却", async () => {
    // 记录尝试顺序。
    const tried = [];
    // 第一个返回 200 业务错误，第二个正常返回。
    const handleSingleModel = vi.fn(async (_body, model) => {
      tried.push(model);
      if (model.startsWith("lobsterai/")) {
        return new Response(JSON.stringify({ error: { message: "账号暂时无法使用相关服务，预计于 2026-12-19 23:37:58 (UTC+08:00) 恢复。" } }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), { status: 200, headers: { "Content-Type": "application/json" } });
    });
    // 运行时回调。
    const onResult = vi.fn();
    // 空规则运行时走自动分类。
    const ruleEngine = { enabled: true, rules: [], cooldownConfigs: {}, onResult };
    // 记录请求开始时间，避免异步耗时导致毫秒级时序抖动。
    const requestedAt = Date.now();
    // 执行组合请求。
    const response = await handleComboChat({
      body: { messages: [{ role: "user", content: "hi" }] },
      models: ["lobsterai/deepseek-v4-pro", "mcode/MiniMax-M3"],
      handleSingleModel,
      log: makeLog(),
      comboName: "test-combo",
      autoSwitch: false,
      ruleEngine,
    });
    // 最终由第二个模型成功交付。
    expect(response.status).toBe(200);
    expect(tried).toEqual(["lobsterai/deepseek-v4-pro", "mcode/MiniMax-M3"]);
    // 自动分类命中账号停用并写入冷却。
    expect(onResult).toHaveBeenCalledWith(expect.objectContaining({ result: expect.objectContaining({ decision: expect.objectContaining({ category: "account_disabled", autoClassified: true }) }) }));
    // 供应商冷却记录存在且时长至少 1 小时。
    const cooldown = listProviderRateLimits().find((row) => row.provider === "lobsterai");
    expect(cooldown).toBeTruthy();
    expect(cooldown.active).toBe(true);
    // 以请求开始时间为基准，冷却截止时间至少还有 1 小时。
    expect(cooldown.expiresAt - requestedAt).toBeGreaterThanOrEqual(60 * 60 * 1000);
  });

  it("SSE 200 流内账号停用错误同样降级到下一个模型", async () => {
    // 记录尝试顺序。
    const tried = [];
    // 第一个返回 200 SSE 错误帧，第二个正常返回。
    const handleSingleModel = vi.fn(async (_body, model) => {
      tried.push(model);
      if (model.startsWith("lobsterai/")) {
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('data: {"error":{"message":"账号暂时无法使用相关服务，预计于 2026-12-19 23:37:58 (UTC+08:00) 恢复。"}}\n\n'));
            controller.close();
          },
        });
        return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), { status: 200, headers: { "Content-Type": "application/json" } });
    });
    // 运行时。
    const ruleEngine = { enabled: true, rules: [], cooldownConfigs: {}, onResult: vi.fn() };
    // 执行组合请求。
    const response = await handleComboChat({
      body: { messages: [{ role: "user", content: "hi" }] },
      models: ["lobsterai/deepseek-v4-pro", "mcode/MiniMax-M3"],
      handleSingleModel,
      log: makeLog(),
      comboName: "test-combo",
      autoSwitch: false,
      ruleEngine,
    });
    // 成功切换到第二个模型。
    expect(response.status).toBe(200);
    expect(tried).toEqual(["lobsterai/deepseek-v4-pro", "mcode/MiniMax-M3"]);
    // 冷却记录写入。
    expect(listProviderRateLimits().some((row) => row.provider === "lobsterai")).toBe(true);
  });
});

describe("PREFILTER 摘要截断", () => {
  it("列表超过上限时摘要只展示前几项并标注总数，完整明细保留在 debug 列表", () => {
    // 开启一条 trace 并填入多个冷却与跳过项。
    const id = beginTrace({ comboName: "autoModel", kind: "combo" });
    // 写入 5 组冷却与 5 个跳过。
    record(id, { cooling: [1, 2, 3, 4, 5].map((n) => ({ provider: `p${n}`, models: [`p${n}/m`], expiresAt: Date.now() + 60000, lastStatus: 429 })) });
    record(id, { skipped: [1, 2, 3, 4, 5].map((n) => ({ model: `q${n}/m`, reason: "冷却中" })) });
    // 写入一次尝试并修正状态。
    record(id, { attempt: { model: "p1/m", status: 200 } });
    updateLastAttempt(id, { status: 403, inlineError: true });
    // 结束并读取摘要。
    const trace = finishTrace(id, { outcome: "served", finalModel: "p1/m", finalStatus: 200 });
    const summary = formatTrace(trace);
    // 摘要包含截断提示。
    expect(summary).toContain("等共 5 组");
    expect(summary).toContain("等共 5 个");
    // 尝试状态被修正为 403 而不是 200。
    expect(summary).toContain("p1/m → 403");
    // 完整明细包含全部冷却项。
    const full = formatCandidateList(trace);
    expect(full).toContain("冷却明细=");
    expect(full).toContain("p5/m");
  });
});
