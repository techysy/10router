// 验证确定性错误分类：模型不可用/无可用供应商归为模型级有界避让，400 不进入额度/账号长冷却。
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  autoClassifyError,
  AUTO_UNSUPPORTED_MODEL_AVOID_TTL_MS,
  AUTO_MODEL_UNAVAILABLE_AVOID_TTL_MS,
} from "open-sse/services/errorSignature.js";
import { evaluateRoutingError, MAX_400_BLOCK_MS, getDefaultCooldownConfig } from "open-sse/services/errorRouter.js";
import { clearProviderRateLimit, inspectModelRateLimits, listProviderRateLimits } from "open-sse/services/modelRateLimitCooldown.js";
import { handleComboChat } from "open-sse/services/combo.js";

// 构造测试日志对象。
function makeLog() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
}

// 空规则运行时：走自动分类兜底。
function emptyRuntime() {
  return { enabled: true, rules: [], cooldownConfigs: {}, onResult: vi.fn() };
}

beforeEach(() => {
  // 清理冷却状态，避免用例互相影响。
  clearProviderRateLimit("all");
});

describe("autoClassifyError 确定性模板", () => {
  it("上游「has no provider supported」归为 unsupported_model 并给出有界 avoid TTL", () => {
    // ZhipuAI 400 原文。
    const result = autoClassifyError({ status: 400, errorText: "Model id : ZhipuAI/glm-5.2 , has no provider supported" });
    // 不再落进 unknown，也不会交给 AI 归类。
    expect(result).toMatchObject({ category: "unsupported_model", action: "avoid", scope: "model" });
    // TTL 有界且远小于 24h。
    expect(result.ttlMs).toBe(AUTO_UNSUPPORTED_MODEL_AVOID_TTL_MS);
    expect(result.ttlMs).toBeLessThanOrEqual(MAX_400_BLOCK_MS);
  });

  it("400 参数选项错误归为 parameter_mismatch（observe、不冷却）", () => {
    // 日志里 reasoning_effort 参数错误原文。
    const text = "reasoning_effort: invalid option: expected one of 'high' | 'low'";
    const classified = autoClassifyError({ status: 400, errorText: text });
    expect(classified).toMatchObject({ category: "parameter_mismatch", action: "observe" });
    // 路由评估只观察，不写任何供应商冷却。
    const result = evaluateRoutingError({ provider: "p", model: "p/a", status: 400, rawText: text, nowMs: 3000000 }, emptyRuntime());
    expect(result.decision).toMatchObject({ action: "observe", category: "parameter_mismatch", source: "auto", cooldownMs: 0 });
    expect(listProviderRateLimits().some((row) => row.provider === "p")).toBe(false);
  });

  it("404 能力不匹配归为 capability_mismatch，模型级短 avoid 不锁供应商", () => {
    // 上游 404 能力不匹配原文。
    const text = "No endpoints found that support image input";
    const classified = autoClassifyError({ status: 404, errorText: text });
    expect(classified).toMatchObject({ category: "capability_mismatch", action: "avoid", scope: "model" });
    // 路由评估只避让当前模型，兄弟模型继续可用。
    const model = "openrouter/gpt-4o-mini";
    const sibling = "openrouter/gpt-4o";
    const result = evaluateRoutingError({
      provider: "openrouter",
      model,
      candidates: [model, sibling],
      status: 404,
      rawText: text,
      nowMs: 4000000,
    }, emptyRuntime());
    expect(result.decision).toMatchObject({ action: "avoid", category: "capability_mismatch", scope: "model" });
    expect(result.cooldown?.lastScope).toBe("model");
    expect(result.decision.cooldownMs).toBeLessThanOrEqual(60 * 1000);
    const inspection = inspectModelRateLimits([model, sibling], { enabled: true, now: 4001000 });
    expect(inspection.available).toEqual([sibling]);
  });

  it("413 payload too large 归为 payload_too_large，模型级短冷却", () => {
    // tokenharbor 免费层原文。
    const text = "This request is larger than 4 MB, the most a free account can send.";
    const classified = autoClassifyError({ status: 413, errorText: text });
    expect(classified).toMatchObject({ category: "payload_too_large", action: "cooldown", scope: "model" });
    // 路由评估写入模型级 60s 冷却，不整组锁供应商。
    const result = evaluateRoutingError({
      provider: "tokenharbor",
      model: "tokenharbor/mimo",
      status: 413,
      rawText: text,
      nowMs: 5000000,
    }, emptyRuntime());
    expect(result.decision).toMatchObject({ category: "payload_too_large", action: "cooldown", scope: "model", cooldownMs: 60000 });
    expect(result.cooldown?.lastScope).toBe("model");
    clearProviderRateLimit("tokenharbor");
  });

  it("中文与英文暂停文案都归为 model_unavailable，而不是 quota_exhausted", () => {
    // 用户提供的原文（中英混排）。
    const zh = autoClassifyError({
      status: 400,
      errorText: "gpt-6.3-astra 已暂停使用，恢复时间另行通知。请改用 gpt-6-astra（Codex 输入 /model 切换）。 gpt-6.3-astra is paused until further notice; please use gpt-6-astra.",
    });
    expect(zh).toMatchObject({ category: "model_unavailable", action: "avoid", scope: "model" });
    expect(zh.category).not.toBe("quota_exhausted");
    expect(zh.ttlMs).toBe(AUTO_MODEL_UNAVAILABLE_AVOID_TTL_MS);
    // 纯英文文案。
    const en = autoClassifyError({ status: 400, errorText: "model gpt-6.3-astra is paused until further notice" });
    expect(en).toMatchObject({ category: "model_unavailable", action: "avoid" });
    // 纯中文文案。
    const cn = autoClassifyError({ status: 400, errorText: "模型已暂停使用，恢复时间另行通知" });
    expect(cn).toMatchObject({ category: "model_unavailable", action: "avoid" });
  });
});

describe("errorRouter 模型级有界避让", () => {
  it("ZhipuAI 400 写入模型级避让，同供应商其他模型仍可用", () => {
    // 候选集包含点名模型与同供应商兄弟模型。
    const model = "zhipuai/glm-5.2";
    const sibling = "zhipuai/glm-4.9";
    const runtime = emptyRuntime();
    // 原文错误。
    const result = evaluateRoutingError({
      provider: "zhipuai",
      model,
      candidates: [model, sibling],
      status: 400,
      rawText: "Model id : ZhipuAI/glm-5.2 , has no provider supported",
      nowMs: 1000000,
    }, runtime);
    // 决策为 avoid，类别 unsupported_model，作用域模型级。
    expect(result.decision).toMatchObject({ action: "avoid", category: "unsupported_model", scope: "model" });
    // 冷却时长有界。
    expect(result.decision.cooldownMs).toBeLessThanOrEqual(MAX_400_BLOCK_MS);
    expect(result.cooldown?.lastScope).toBe("model");
    // 模型级冷却不写 provider 级窗口。
    expect(result.cooldown?.expiresAt || 0).toBe(0);
    // 同供应商兄弟模型不被剔除。
    const inspection = inspectModelRateLimits([model, sibling], { enabled: true, now: 1001000 });
    expect(inspection.available).toEqual([sibling]);
    // 点名模型确实在模型级冷却中。
    const cooling = listProviderRateLimits({ now: 1001000 }).find((row) => row.provider === "zhipuai");
    expect(cooling?.modelUntil?.["zhipuai/glm-5.2"]).toBeGreaterThan(1001000);
  });

  it("暂停文案按 model_unavailable 处理，不按额度耗尽触发长冷却", () => {
    const runtime = emptyRuntime();
    const model = "zhipuai/gpt-6.3-astra";
    const result = evaluateRoutingError({
      provider: "zhipuai",
      model,
      candidates: [model, "zhipuai/gpt-6-astra"],
      status: 400,
      rawText: "gpt-6.3-astra 已暂停使用，恢复时间另行通知。请改用 gpt-6-astra（Codex 输入 /model 切换）。 gpt-6.3-astra is paused until further notice; please use gpt-6-astra.",
      nowMs: 2000000,
    }, runtime);
    // 类别不是额度耗尽。
    expect(result.decision.category).toBe("model_unavailable");
    expect(result.decision.action).toBe("avoid");
    // 冷却是模型级且有界（<=1h），不会出现 17.5h/24h。
    expect(result.decision.cooldownMs).toBeLessThanOrEqual(MAX_400_BLOCK_MS);
    expect(result.cooldown?.lastScope).toBe("model");
    expect(result.cooldown?.lastCategory).toBe("model_unavailable");
    // 同供应商其他模型可见。
    expect(inspectModelRateLimits(["zhipuai/gpt-6-astra"], { enabled: true, now: 2001000 }).available).toEqual(["zhipuai/gpt-6-astra"]);
  });

  it("400 + 额度文案 + 17.5 小时 Retry-After 不写任何冷却", () => {
    const runtime = emptyRuntime();
    // quota 文案与 62788 秒 Retry-After 同时出现。
    const result = evaluateRoutingError({
      provider: "modelscope",
      model: "modelscope/Moonshot/Kimi-K3",
      candidates: ["modelscope/Moonshot/Kimi-K3"],
      status: 400,
      rawText: "quota exceeded, retry later",
      headers: { "retry-after": "62788" },
      nowMs: 3000000,
    }, runtime);
    // 400 上的账号/额度类一律只观察。
    expect(result.decision).toMatchObject({ action: "observe", reason: "request_scoped_400" });
    // 没有写入冷却记录（不再出现 62788s 的长时间剔除）。
    expect(listProviderRateLimits({ now: 3001000 }).some((row) => row.provider === "modelscope")).toBe(false);
  });

  it("400 + model_missing 规则的长冷却被收敛到 1 小时以内", () => {
    // 默认 model_missing 是 6h 起；400 上必须收敛。
    expect(getDefaultCooldownConfig("model_missing").baseSeconds * 1000).toBeGreaterThan(MAX_400_BLOCK_MS);
    // 历史规则可能把 400 模型错误配成长冷却。
    const runtime = {
      enabled: true,
      rules: [{
        ruleId: "r-model-missing",
        provider: "modelscope",
        category: "model_missing",
        action: "cooldown",
        namespace: "auto",
        source: "template",
        match: { status: [400], bodyContains: ["model not found"] },
      }],
      cooldownConfigs: {},
      onResult: vi.fn(),
    };
    const model = "modelscope/Moonshot/Kimi-K3";
    const result = evaluateRoutingError({
      provider: "modelscope",
      model,
      candidates: [model],
      status: 400,
      rawText: "model not found",
      nowMs: 4000000,
    }, runtime);
    expect(result.decision.action).toBe("cooldown");
    expect(result.decision.cooldownMs).toBe(MAX_400_BLOCK_MS);
  });

  it("400 + unknown 的 avoid 规则保留 avoid（继续 fallback），冷却夹到 1h", () => {
    // 历史 AI 规则：unknown + avoid，默认 TTL 24h。
    const runtime = {
      enabled: true,
      rules: [{
        ruleId: "r-unknown-avoid",
        provider: "modelscope",
        category: "unknown",
        action: "avoid",
        namespace: "auto",
        source: "auto",
        ttlMs: 24 * 60 * 60 * 1000,
        match: { status: [400], bodyContains: ["unrecognized upstream wording"] },
      }],
      cooldownConfigs: {},
      onResult: vi.fn(),
    };
    const result = evaluateRoutingError({
      provider: "modelscope",
      model: "modelscope/Moonshot/Kimi-K3",
      candidates: ["modelscope/Moonshot/Kimi-K3"],
      status: 400,
      rawText: "unrecognized upstream wording",
      nowMs: 4500000,
    }, runtime);
    // 400 上的 avoid 不能再降级成 observe：否则组合层会走 "failed (no fallback)"，
    // 让 gemini 地域限制这类 400 直接终止整个请求。保留 avoid 只跳过该供应商，冷却夹到 1h。
    expect(result.decision.action).toBe("avoid");
    expect(result.decision.scope).toBe("provider");
    expect(result.decision.cooldownMs).toBe(MAX_400_BLOCK_MS);
    const record = listProviderRateLimits({ now: 4501000 }).find((row) => row.provider === "modelscope");
    expect(record.lastScopeKind).toBe("provider");
  });

  it("规则命中 avoid 且类别为模型不可用时同样固定到模型级", () => {
    // 宿主模板持久化后的规则形态。
    const runtime = {
      enabled: true,
      rules: [{
        ruleId: "r-paused",
        provider: "zhipuai",
        category: "model_unavailable",
        action: "avoid",
        namespace: "auto",
        source: "template",
        ttlMs: 30 * 60 * 1000,
        confidence: 0.95,
        match: { status: [400], bodyContains: ["已暂停使用"] },
      }],
      cooldownConfigs: {},
      onResult: vi.fn(),
    };
    const model = "zhipuai/gpt-6.3-astra";
    const result = evaluateRoutingError({
      provider: "zhipuai",
      model,
      candidates: [model, "zhipuai/glm-5.2"],
      status: 400,
      rawText: "gpt-6.3-astra 已暂停使用，恢复时间另行通知。",
      nowMs: 5000000,
    }, runtime);
    // 采用规则 TTL（30 分钟），模型级。
    expect(result.decision).toMatchObject({ action: "avoid", category: "model_unavailable", scope: "model", cooldownMs: 30 * 60 * 1000 });
    expect(result.cooldown?.lastScope).toBe("model");
    // 兄弟模型不被阻断。
    expect(inspectModelRateLimits(["zhipuai/glm-5.2"], { enabled: true, now: 5001000 }).available).toEqual(["zhipuai/glm-5.2"]);
  });
});

describe("combo 降级与同供应商兄弟模型", () => {
  it("暂停模型失败后继续尝试同供应商的另一个模型", async () => {
    const tried = [];
    // 第一个返回 400 暂停文案，第二个正常。
    const handleSingleModel = vi.fn(async (_body, model) => {
      tried.push(model);
      if (model === "zhipuai/gpt-6.3-astra") {
        return new Response(JSON.stringify({
          error: { message: "gpt-6.3-astra 已暂停使用，恢复时间另行通知。请改用 gpt-6-astra。 gpt-6.3-astra is paused until further notice; please use gpt-6-astra." },
        }), { status: 400, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), { status: 200, headers: { "Content-Type": "application/json" } });
    });
    const ruleEngine = emptyRuntime();
    const response = await handleComboChat({
      body: { messages: [{ role: "user", content: "hi" }] },
      models: ["zhipuai/gpt-6.3-astra", "zhipuai/glm-5.2"],
      handleSingleModel,
      log: makeLog(),
      comboName: "test-combo",
      autoSwitch: false,
      ruleEngine,
    });
    // 兄弟模型被真正尝试并交付成功。
    expect(response.status).toBe(200);
    expect(tried).toEqual(["zhipuai/gpt-6.3-astra", "zhipuai/glm-5.2"]);
    // 自动分类决策是 model_unavailable，而非额度耗尽。
    expect(ruleEngine.onResult).toHaveBeenCalledWith(expect.objectContaining({
      result: expect.objectContaining({ decision: expect.objectContaining({ category: "model_unavailable", action: "avoid", scope: "model" }) }),
    }));
    // 冷却记录仍是模型级，未升级为供应商级。
    const record = listProviderRateLimits().find((row) => row.provider === "zhipuai");
    expect(record?.expiresAt || 0).toBe(0);
    expect(record?.lastCategory).toBe("model_unavailable");
  });
});
