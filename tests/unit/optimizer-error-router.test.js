// 验证错误路由引擎与 combo.js 请求路径接线：规则命中写供应商冷却、同供应商后续候选跳过、无运行时 fail-open。
import { describe, expect, it, vi } from "vitest";
import { evaluateRoutingError as engineEvaluate } from "open-sse/services/errorRouter.js";
import { autoClassifyError } from "open-sse/services/errorSignature.js";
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

  it("excludeAll 不按 avoid TTL 计算：规则创建超过 24h 仍是永久排除", () => {
    // 清理历史冷却状态。
    clearProviderRateLimit("numes");
    const nowMs = Date.parse("2026-12-25T10:00:00.000Z");
    const runtime = {
      enabled: true,
      // 规则创建于 24 天前；旧实现会把剩余时长夹到 1s。
      rules: [{ ruleId: "r-exclude-all", provider: "numes", category: "manual_exclude", action: "excludeAll", namespace: "user", source: "user", createdAt: "2026-12-01T00:00:00.000Z" }],
      cooldownConfigs: {},
      onResult: vi.fn(),
    };
    const result = engineEvaluate({ provider: "numes", model: "numes/a", status: 404, rawText: "No endpoints found that support image input", nowMs }, runtime);
    expect(result.matched).toBe(true);
    expect(result.decision.action).toBe("excludeAll");
    // 永久排除不写冷却；同请求阻断由 combo 的 ruleBlockedProviders 负责。
    expect(result.decision.cooldownMs).toBe(0);
    expect(result.cooldown).toBeFalsy();
    // 清理状态。
    clearProviderRateLimit("numes");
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

describe("渠道级风控（unapproved channel / 渠道风控）", () => {
  // 线上文案：codebuddy-cn 在 400 与 503 两轮里都回了同一句渠道级风控。
  const CHANNEL_RISK_TEXT = "[codebuddy-cn/deepseek-v4-pro] [11128]: [11128] illegal api invocation from an unapproved channel";

  it("自动分类为独立的 channel_risk，而不是账号级 auth_or_forbidden", () => {
    expect(autoClassifyError({ status: 400, errorText: CHANNEL_RISK_TEXT })).toMatchObject({
      category: "channel_risk",
      action: "cooldown",
    });
    // 账号级类别集合里没有它，scopeKind 因此是 provider。
    expect(autoClassifyError({ status: 503, errorText: "上游渠道风控临时冷却中" })).toMatchObject({ category: "channel_risk" });
  });

  it("400 也保留冷却，且按供应商整组剔除（同渠道其它模型不再被派上去）", () => {
    clearProviderRateLimit("codebuddy-cn");
    const onResult = vi.fn();
    const result = engineEvaluate({
      provider: "codebuddy-cn",
      model: "codebuddy-cn/deepseek-v4-pro",
      candidates: ["codebuddy-cn/deepseek-v4-pro", "codebuddy-cn/minimax-m4"],
      status: 400,
      rawText: CHANNEL_RISK_TEXT,
      nowMs: 3_000_000,
    }, { enabled: true, rules: [], cooldownConfigs: {}, onResult });
    // 400 请求级错误此前会被降级为 observe，导致模型下一轮又被选回主模型。
    expect(result.decision).toMatchObject({ action: "cooldown", category: "channel_risk", scope: "provider", cooldownMs: 60000 });
    // 同供应商的另一个模型也被整组跳过。
    const inspection = inspectModelRateLimits(["codebuddy-cn/minimax-m4"], { enabled: true, now: 3_000_000 + 1000 });
    expect(inspection.available).toEqual([]);
    expect(inspection.cooling[0]).toMatchObject({ provider: "codebuddy-cn", scope: "provider" });
    // 记录来源与作用域可供前置过滤识别。
    const record = listProviderRateLimits({ now: 3_000_000 + 1000 }).find((row) => row.provider === "codebuddy-cn");
    expect(record).toMatchObject({ lastCategory: "channel_risk", lastScope: "provider", lastScopeKind: "provider" });
    // 清理状态。
    clearProviderRateLimit("codebuddy-cn");
  });
});

describe("额度耗尽（quota_exhausted）长期冷却", () => {
  // 线上文案：lobsterai 返回 502 + “免费额度已用完”，此前只冷却 60s 后反复重试。
  const QUOTA_TEXT = "免费额度已用完，请充值后再试";
  it("默认 6h 起，并按供应商整组冷却（兄弟模型一起跳过）", () => {
    clearProviderRateLimit("lobsterai");
    const result = engineEvaluate({
      provider: "lobsterai",
      model: "lobsterai/glm-4.6",
      candidates: ["lobsterai/glm-4.6", "lobsterai/kimi-k2"],
      status: 502,
      rawText: QUOTA_TEXT,
      nowMs: 4_000_000,
    }, { enabled: true, rules: [], cooldownConfigs: {} });
    // 60s → 6h，且即使文案点名模型也按供应商整组。
    expect(result.decision).toMatchObject({
      action: "cooldown",
      category: "quota_exhausted",
      scope: "provider",
      cooldownMs: 6 * 60 * 60 * 1000,
    });
    // 同供应商的兄弟模型同样不可用。
    const inspection = inspectModelRateLimits(["lobsterai/kimi-k2"], { enabled: true, now: 4_000_000 + 1000 });
    expect(inspection.available).toEqual([]);
    expect(inspection.cooling[0]).toMatchObject({ provider: "lobsterai", scope: "provider", lastCategory: "quota_exhausted" });
    clearProviderRateLimit("lobsterai");
  });

  it("上游短 Retry-After 不会把 6h 压回分钟级", () => {
    clearProviderRateLimit("lobsterai");
    const result = engineEvaluate({
      provider: "lobsterai",
      model: "lobsterai/glm-4.6",
      candidates: ["lobsterai/glm-4.6"],
      status: 429,
      rawText: "quota exceeded",
      headers: new Headers({ "retry-after": "60" }),
      nowMs: 5_000_000,
    }, { enabled: true, rules: [], cooldownConfigs: {} });
    expect(result.decision.cooldownMs).toBe(6 * 60 * 60 * 1000);
    clearProviderRateLimit("lobsterai");
  });

  it("连续失败按指数退避，封顶 24h", () => {
    clearProviderRateLimit("lobsterai");
    const result = engineEvaluate({
      provider: "lobsterai",
      model: "lobsterai/glm-4.6",
      candidates: ["lobsterai/glm-4.6"],
      status: 502,
      rawText: QUOTA_TEXT,
      attempt: 3,
      nowMs: 6_000_000,
    }, { enabled: true, rules: [], cooldownConfigs: {} });
    // 6h × 2^3 = 48h → 封顶 24h。
    expect(result.decision.cooldownMs).toBe(24 * 60 * 60 * 1000);
    clearProviderRateLimit("lobsterai");
  });
});

describe("avoid 400 与 404 no_credentials 的作用域", () => {
  it("action=avoid 的 400 保留 avoid，不再降级成 observe", () => {
    clearProviderRateLimit("gemini");
    const result = engineEvaluate({
      provider: "gemini",
      model: "gemini/gemini-3.5-flash-lite",
      candidates: ["gemini/gemini-3.5-flash-lite", "qwc/deepseek-v4-pro"],
      status: 400,
      rawText: "[11128]: [11128] user location is not supported for the api use.",
      nowMs: 4_000_000,
    }, {
      enabled: true,
      rules: [{
        ruleId: "r-geo",
        provider: "gemini",
        category: "unknown",
        action: "avoid",
        namespace: "auto",
        source: "auto",
        match: { status: [400], bodyContains: ["user location is not supported"] },
      }],
      cooldownConfigs: {},
      onResult: vi.fn(),
    });
    // 命中规则且保留 avoid：组合层会跳过该候选继续，而不是 failed (no fallback)。
    expect(result.matched).toBe(true);
    expect(result.decision).toMatchObject({ action: "avoid", scope: "provider" });
    clearProviderRateLimit("gemini");
  });

  it("404 no_credentials 写供应商级并整组剔除，401 仍保留账号级边界", () => {
    clearProviderRateLimit("quwork");
    const missing = engineEvaluate({
      provider: "quwork",
      model: "quwork/deepseek-v4-pro",
      candidates: ["quwork/deepseek-v4-pro", "quwork/another-model"],
      status: 404,
      rawText: "No active credentials for provider: quwork",
      nowMs: 4_100_000,
    }, { enabled: true, rules: [], cooldownConfigs: {}, onResult: vi.fn() });
    expect(missing.decision).toMatchObject({ category: "no_credentials", scope: "provider" });
    // 同供应商其它模型一并剔除，不再一分钟内反复 404。
    expect(inspectModelRateLimits(["quwork/another-model"], { enabled: true, now: 4_100_001 }).available).toEqual([]);
    const missingRecord = listProviderRateLimits({ now: 4_100_001 }).find((row) => row.provider === "quwork");
    expect(missingRecord.lastScopeKind).toBe("provider");
    clearProviderRateLimit("quwork");
    // 401 是单账号凭据问题，其它账号可能仍可用：保持 account 作用域，不整组剔除。
    engineEvaluate({
      provider: "quwork",
      model: "quwork/deepseek-v4-pro",
      candidates: ["quwork/deepseek-v4-pro"],
      status: 401,
      rawText: "invalid api key for provider: quwork",
      nowMs: 4_200_000,
    }, { enabled: true, rules: [], cooldownConfigs: {}, onResult: vi.fn() });
    const invalidRecord = listProviderRateLimits({ now: 4_200_001 }).find((row) => row.provider === "quwork");
    expect(invalidRecord.lastScopeKind).toBe("account");
    clearProviderRateLimit("quwork");
  });
});
