// 第 3 步速率余量窗口：计数规则、画像解析、optimizerRuntime 前置排除与 combo 准入挂点。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as rateHeadroom from "../../src/sse/services/rateHeadroom.js";
import { resolveLimitsForModel, isKeywordFreeModel } from "../../src/lib/optimizer/limitProfileStore.js";
import { handleComboChat } from "../../open-sse/services/combo.js";
import { optimizeCandidates, setOptimizerRuntimeSettings } from "../../src/sse/services/optimizerRuntime.js";
import { beginTrace, clearTraces, getTrace, record } from "../../open-sse/services/prefilterTrace.js";
import { clearProviderRateLimit, inspectModelRateLimits } from "../../open-sse/services/modelRateLimitCooldown.js";

// 收集日志行，便于断言本地跳过日志。
function makeLog(lines) {
  // 只实现需要的级别。
  return {
    info: (tag, message) => lines.push(`${tag} ${message}`),
    warn: (tag, message) => lines.push(`${tag} ${message}`),
    debug() {},
    error() {},
  };
}

// 构造成功响应。
function okResponse() {
  // 返回标准 OpenAI 风格成功体。
  return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" } }] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

// optimizerRuntime 的基础设置。
function baseSettings(limitProfiles) {
  // 返回最小可过滤设置。
  return {
    enabled: true,
    rules: [],
    comboNames: [],
    applyToCombos: true,
    applyToAdapters: true,
    rateLimitCooldownEnabled: true,
    l2RankingEnabled: false,
    limitProfiles,
  };
}

// 每个用例前重置全局状态，避免计数、trace 与冷却串扰。
beforeEach(() => {
  rateHeadroom.reset();
  clearTraces();
  clearProviderRateLimit("all");
  setOptimizerRuntimeSettings(null);
});

// 每个用例后恢复默认设置。
afterEach(() => {
  rateHeadroom.reset();
  setOptimizerRuntimeSettings(null);
});

describe("limitProfileStore 画像解析", () => {
  it("模型级覆盖优先于供应商级；未配置不设上限；tpm 被忽略", () => {
    // 供应商级 rpm 10，p/a 模型级覆盖 rpm 3。
    const profiles = {
      p: { limits: [{ type: "rate", metric: "rpm", value: 10 }] },
      "p/a": { limits: [{ type: "rate", metric: "rpm", value: 3 }] },
      q: { limits: [{ type: "rate", metric: "tpm", value: 1000 }] },
    };
    // 模型级覆盖生效。
    expect(resolveLimitsForModel("p/a", profiles)).toEqual([{ type: "rate", metric: "rpm", value: 3, windowMs: 60000, layer: "model" }]);
    // 同供应商其他模型走供应商级共享桶。
    expect(resolveLimitsForModel("p/b", profiles)).toEqual([{ type: "rate", metric: "rpm", value: 10, windowMs: 60000, layer: "provider" }]);
    // tpm 第 3 步不支持，直接忽略。
    expect(resolveLimitsForModel("q/a", profiles)).toEqual([]);
    // 未配置画像不设上限。
    expect(resolveLimitsForModel("z/a", profiles)).toEqual([]);
  });

  it("free 关键词按词边界匹配，且不会自动产生限速项", () => {
    // 常见免费命名命中。
    expect(isKeywordFreeModel("openrouter/foo:free")).toBe(true);
    expect(isKeywordFreeModel("trae-free/kimi")).toBe(true);
    // 单词内部的 free 不误伤。
    expect(isKeywordFreeModel("openrouter/freebuff-model")).toBe(false);
    // 关键词只是提示，不自动限速。
    expect(resolveLimitsForModel("openrouter/foo:free", {})).toEqual([]);
  });
});

describe("rateHeadroom 计数与原子性", () => {
  it("无限制时放行且 token 为 null，release(null) 为 no-op，headroomRatio 为 null", () => {
    // 未配置任何画像。
    rateHeadroom.configure({ resolveLimits: () => [] });
    // peek 直接可用。
    expect(rateHeadroom.peek("openai/gpt-4o")).toMatchObject({ ok: true, metric: null });
    // tryAcquire 返回空 token。
    expect(rateHeadroom.tryAcquire("openai/gpt-4o")).toMatchObject({ ok: true, token: null });
    // release(null) 不抛错。
    expect(() => rateHeadroom.release(null)).not.toThrow();
    // 无 rpm 限制时余量比例为 null。
    expect(rateHeadroom.snapshot("openai/gpt-4o").headroomRatio).toBeNull();
  });

  it("provider 级画像共享同一桶，模型级覆盖使用独立桶", () => {
    // 供应商 p 共享 rpm=1；模型 q/x 独立 rpm=2。
    rateHeadroom.configure({
      resolveLimits: (model) => resolveLimitsForModel(model, {
        p: { limits: [{ type: "rate", metric: "rpm", value: 1, windowMs: 60000 }] },
        "q/x": { limits: [{ type: "rate", metric: "rpm", value: 2, windowMs: 60000 }] },
      }),
    });
    // 固定时钟，避免真实时间影响窗口。
    const now = 1_000_000;
    // p/a 占用供应商 p 桶。
    expect(rateHeadroom.tryAcquire("p/a", now).ok).toBe(true);
    // p/b 与 p/a 共享桶，观察同一模型键之外的占用。
    const peekP = rateHeadroom.peek("p/b", now);
    // 应被限流且 used=1 cap=1。
    expect(peekP).toMatchObject({ ok: false, metric: "rpm", used: 1, cap: 1 });
    // q/x 独立桶第一次占用成功。
    expect(rateHeadroom.tryAcquire("q/x", now).ok).toBe(true);
    // q/x 第二次占用仍成功。
    expect(rateHeadroom.tryAcquire("q/x", now).ok).toBe(true);
    // q/x 第三次达到上限失败。
    expect(rateHeadroom.tryAcquire("q/x", now).ok).toBe(false);
    // q/y 没有画像，不受 q/x 的模型级覆盖影响。
    expect(rateHeadroom.peek("q/y", now).ok).toBe(true);
  });

  it("tryAcquire 原子性：并发满导致失败时 rpm 计数不增加", () => {
    // 同时配置 rpm=5 与 concurrency=1。
    rateHeadroom.configure({
      resolveLimits: (model) => resolveLimitsForModel(model, {
        r: {
          limits: [
            { type: "rate", metric: "rpm", value: 5, windowMs: 60000 },
            { type: "rate", metric: "concurrency", value: 1 },
          ],
        },
      }),
    });
    // 固定时钟。
    const now = 2_000_000;
    // 第一次占用同时消耗 rpm 与并发。
    const first = rateHeadroom.tryAcquire("r/a", now);
    // 第一次应成功且带 token。
    expect(first.ok).toBe(true);
    expect(first.token).not.toBeNull();
    // 第二次因并发已满失败。
    const second = rateHeadroom.tryAcquire("r/b", now);
    // 返回并发瓶颈。
    expect(second).toMatchObject({ ok: false, metric: "concurrency", used: 1, cap: 1 });
    // rpm 计数只能有第一次的 1，不应被失败尝试累加。
    expect(rateHeadroom.snapshot("r/b", now).rpm.used).toBe(1);
    // 释放第一次并发名额。
    rateHeadroom.release(first.token);
    // 重复释放幂等，不出现负数。
    rateHeadroom.release(first.token);
    // 并发计数归零。
    expect(rateHeadroom.snapshot("r/a", now).concurrency.used).toBe(0);
    // 释放后第二次尝试成功。
    expect(rateHeadroom.tryAcquire("r/b", now).ok).toBe(true);
  });

  it("retryAfterMs 按最早时间戳 + windowMs - now 计算，窗口过期后恢复", () => {
    // rpm=1，窗口 60 秒。
    rateHeadroom.configure({
      resolveLimits: (model) => resolveLimitsForModel(model, {
        p: { limits: [{ type: "rate", metric: "rpm", value: 1, windowMs: 60000 }] },
      }),
    });
    // 基准时间。
    const now = 1_000_000;
    // 首次占用。
    expect(rateHeadroom.tryAcquire("p/a", now).ok).toBe(true);
    // 15 秒后检查，剩余等待应为 45 秒。
    const peeked = rateHeadroom.peek("p/a", now + 15_000);
    // 断言剩余等待时间。
    expect(peeked.ok).toBe(false);
    expect(peeked.retryAfterMs).toBe(45_000);
    // 余量比例为 0（cap 有效）。
    expect(rateHeadroom.snapshot("p/a", now + 15_000).headroomRatio).toBe(0);
    // 60 秒窗口边界后名字释放，used 归零。
    expect(rateHeadroom.peek("p/a", now + 60_000)).toMatchObject({ ok: true, used: 0 });
  });
});

describe("optimizerRuntime 前置排除与 trace", () => {
  it("peek 不足的候选被排除并记录 rate_headroom_low", () => {
    // 用带 limitProfiles 的设置初始化解析器：供应商 p rpm=1。
    setOptimizerRuntimeSettings(baseSettings({
      p: { limits: [{ type: "rate", metric: "rpm", value: 1, windowMs: 60000 }] },
    }));
    // 固定时钟。
    const now = Date.now();
    // 先占满供应商 p 的共享桶。
    expect(rateHeadroom.tryAcquire("p/seed", now).ok).toBe(true);
    // 优化候选 p/a 与 q/b。
    const result = optimizeCandidates(["p/a", "q/b"], { comboName: "autoModel", kind: "combo", nowMs: now });
    // p/a 被前置排除。
    expect(result.models).toEqual(["q/b"]);
    // 读取 trace。
    const trace = getTrace(result.rateLimitPolicy.prefilterTraceId);
    // 找到 p/a 的跳过记录。
    const skipped = trace.skipped.find((item) => item.model === "p/a");
    // 原因码与文案都正确。
    expect(skipped.reasonCode).toBe("rate_headroom_low");
    expect(skipped.reason).toContain("速率余量不足");
    // 未触发兜底。
    expect(trace.headroomFallback).toBe(false);
  });

  it("全部候选都被速率排除时 fail-open 恢复并设置 rateHeadroomFallback", () => {
    // p 与 q 都限制 rpm=1。
    setOptimizerRuntimeSettings(baseSettings({
      p: { limits: [{ type: "rate", metric: "rpm", value: 1, windowMs: 60000 }] },
      q: { limits: [{ type: "rate", metric: "rpm", value: 1, windowMs: 60000 }] },
    }));
    // 固定时钟。
    const now = Date.now();
    // 两个桶都先占满。
    expect(rateHeadroom.tryAcquire("p/seed", now).ok).toBe(true);
    expect(rateHeadroom.tryAcquire("q/seed", now).ok).toBe(true);
    // 优化两个候选。
    const result = optimizeCandidates(["p/a", "q/b"], { comboName: "autoModel", kind: "combo", nowMs: now });
    // 兜底恢复原候选，不打空。
    expect(result.models).toEqual(["p/a", "q/b"]);
    // 向组合层传递跳过准入拦截的标记。
    expect(result.rateLimitPolicy.rateHeadroomFallback).toBe(true);
    // 读取 trace 校验兜底字段落盘。
    const trace = getTrace(result.rateLimitPolicy.prefilterTraceId);
    // 兜底标记可见。
    expect(trace.headroomFallback).toBe(true);
    // 被恢复的候选不算跳过。
    expect(trace.skipped.some((item) => item.reasonCode === "rate_headroom_low")).toBe(false);
  });

  it("headroomFallback 字段可以通过 prefilterTrace 落盘", () => {
    // 开启一条 trace。
    const id = beginTrace({ comboName: "c" });
    // 写入兜底标记。
    record(id, { headroomFallback: true });
    // 字段未被白名单静默丢弃。
    expect(getTrace(id).headroomFallback).toBe(true);
  });
});

describe("combo 准入挂点", () => {
  it("本地余量不足跳过该成员：不计 attempt、不写冷却、trace 记录原因并正常 fallback", async () => {
    // 配置 p rpm=1，q 无限制。
    rateHeadroom.configure({
      resolveLimits: (model) => resolveLimitsForModel(model, {
        p: { limits: [{ type: "rate", metric: "rpm", value: 1, windowMs: 60000 }] },
      }),
    });
    // 固定时钟并占满 p 桶。
    const now = Date.now();
    expect(rateHeadroom.tryAcquire("p/seed", now).ok).toBe(true);
    // 开启 trace 供 combo 写入。
    const traceId = beginTrace({ comboName: "autoModel" });
    // 记录实际尝试的模型。
    const tried = [];
    // 捕获日志。
    const lines = [];
    // 调用组合。
    const response = await handleComboChat({
      body: { stream: false, messages: [{ role: "user", content: "ping" }] },
      models: ["p/a", "q/b"],
      handleSingleModel: async (_b, model) => {
        // 记录尝试顺序。
        tried.push(model);
        // 返回成功响应。
        return okResponse();
      },
      log: makeLog(lines),
      comboName: "autoModel",
      comboStrategy: "fallback",
      comboStickyLimit: 0,
      modelRateLimitPolicy: { enabled: true, filter: true, prefilterTraceId: traceId },
      rateHeadroom,
    });
    // q/b 成功。
    expect(response.status).toBe(200);
    // 只尝试了 q/b。
    expect(tried).toEqual(["q/b"]);
    // 读取 trace。
    const trace = getTrace(traceId);
    // p/a 记录了 rate_headroom_low。
    expect(trace.skipped.find((item) => item.model === "p/a").reasonCode).toBe("rate_headroom_low");
    // 没有为 p/a 记录 attempt。
    expect(trace.attempts.map((item) => item.model)).toEqual(["q/b"]);
    // 没有写上游冷却。
    expect(inspectModelRateLimits(["p/a"], { enabled: true, now: Date.now() }).cooling).toHaveLength(0);
  });

  it("全部成员本地跳过时返回与冷却 429 同结构的本地 429，且不请求上游", async () => {
    // p 与 q 都 rpm=1。
    rateHeadroom.configure({
      resolveLimits: (model) => resolveLimitsForModel(model, {
        p: { limits: [{ type: "rate", metric: "rpm", value: 1, windowMs: 60000 }] },
        q: { limits: [{ type: "rate", metric: "rpm", value: 1, windowMs: 60000 }] },
      }),
    });
    // 固定时钟并占满两桶。
    const now = Date.now();
    expect(rateHeadroom.tryAcquire("p/seed", now).ok).toBe(true);
    expect(rateHeadroom.tryAcquire("q/seed", now).ok).toBe(true);
    // 开启 trace。
    const traceId = beginTrace({ comboName: "autoModel" });
    // 上游调用 spy，预期不被调用。
    const handleSingleModel = vi.fn(async () => okResponse());
    // 调用组合。
    const response = await handleComboChat({
      body: { stream: false, messages: [{ role: "user", content: "ping" }] },
      models: ["p/a", "q/b"],
      handleSingleModel,
      log: makeLog([]),
      comboName: "autoModel",
      comboStrategy: "fallback",
      comboStickyLimit: 0,
      modelRateLimitPolicy: { enabled: true, filter: true, prefilterTraceId: traceId },
      rateHeadroom,
    });
    // 返回 429。
    expect(response.status).toBe(429);
    // 带 Retry-After 响应头。
    expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(0);
    // 响应体与冷却 429 同结构。
    const body = await response.json();
    // 错误码标记本地速率余量。
    expect(body.error.code).toBe("local_rate_headroom");
    expect(body.error.type).toBe("rate_limit_headroom");
    expect(body.error.models).toEqual(["p/a", "q/b"]);
    // 未调用上游。
    expect(handleSingleModel).not.toHaveBeenCalled();
    // trace 记录快速失败且无 attempt。
    const trace = getTrace(traceId);
    expect(trace.outcome).toBe("fast_fail");
    expect(trace.attempts).toHaveLength(0);
  });

  it("rateHeadroomFallback 标记让 combo 跳过准入拦截，确保 fail-open 真实尝试", async () => {
    // p rpm=1 且先占满。
    rateHeadroom.configure({
      resolveLimits: (model) => resolveLimitsForModel(model, {
        p: { limits: [{ type: "rate", metric: "rpm", value: 1, windowMs: 60000 }] },
      }),
    });
    // 固定时钟并占满 p 桶。
    const now = Date.now();
    expect(rateHeadroom.tryAcquire("p/seed", now).ok).toBe(true);
    // 开启 trace。
    const traceId = beginTrace({ comboName: "autoModel" });
    // 记录尝试。
    const tried = [];
    // 调用组合并带上兜底标记。
    const response = await handleComboChat({
      body: { stream: false, messages: [{ role: "user", content: "ping" }] },
      models: ["p/a"],
      handleSingleModel: async (_b, model) => {
        // 记录真实尝试。
        tried.push(model);
        // 返回成功。
        return okResponse();
      },
      log: makeLog([]),
      comboName: "autoModel",
      comboStrategy: "fallback",
      comboStickyLimit: 0,
      modelRateLimitPolicy: { enabled: true, filter: true, prefilterTraceId: traceId, rateHeadroomFallback: true },
      rateHeadroom,
    });
    // 兜底后真实请求了上游。
    expect(response.status).toBe(200);
    expect(tried).toEqual(["p/a"]);
  });

  it("optimizeCandidates 的 fail-open 标记端到端传递到 combo 并跳过准入拦截", async () => {
    // 用带 limitProfiles 的设置初始化解析器：p rpm=1。
    setOptimizerRuntimeSettings(baseSettings({
      p: { limits: [{ type: "rate", metric: "rpm", value: 1, windowMs: 60000 }] },
    }));
    // 固定时钟。
    const now = Date.now();
    // 先占满 p 桶，使前置排除全部候选并触发 fail-open。
    expect(rateHeadroom.tryAcquire("p/seed", now).ok).toBe(true);
    // 经 optimizerRuntime 生成候选与限流策略。
    const optimized = optimizeCandidates(["p/a"], { comboName: "autoModel", kind: "combo", nowMs: now });
    // 确认兜底标记已经写入策略对象。
    expect(optimized.rateLimitPolicy.rateHeadroomFallback).toBe(true);
    // 记录真实尝试的模型。
    const tried = [];
    // 把 optimizerRuntime 的输出原样交给 combo。
    const response = await handleComboChat({
      body: { stream: false, messages: [{ role: "user", content: "ping" }] },
      models: optimized.models,
      handleSingleModel: async (_b, model) => {
        // 记录尝试顺序。
        tried.push(model);
        // 返回成功。
        return okResponse();
      },
      log: makeLog([]),
      comboName: "autoModel",
      comboStrategy: "fallback",
      comboStickyLimit: 0,
      modelRateLimitPolicy: optimized.rateLimitPolicy,
      rateHeadroom,
    });
    // 兜底标记生效，上游被真实请求而非本地 429。
    expect(response.status).toBe(200);
    expect(tried).toEqual(["p/a"]);
  });

  it("并发占用在成员调用结束后 finally 释放", async () => {
    // p 并发上限 1。
    rateHeadroom.configure({
      resolveLimits: (model) => resolveLimitsForModel(model, {
        p: { limits: [{ type: "rate", metric: "concurrency", value: 1 }] },
      }),
    });
    // 开启 trace。
    const traceId = beginTrace({ comboName: "autoModel" });
    // 记录调用期间的并发占用。
    let inflightDuring = null;
    // 调用组合。
    const response = await handleComboChat({
      body: { stream: false, messages: [{ role: "user", content: "ping" }] },
      models: ["p/a"],
      handleSingleModel: async () => {
        // 读取在途并发数。
        inflightDuring = rateHeadroom.snapshot("p/a").concurrency.used;
        // 返回成功响应。
        return okResponse();
      },
      log: makeLog([]),
      comboName: "autoModel",
      comboStrategy: "fallback",
      comboStickyLimit: 0,
      modelRateLimitPolicy: { enabled: true, filter: true, prefilterTraceId: traceId },
      rateHeadroom,
    });
    // 请求成功。
    expect(response.status).toBe(200);
    // 调用期间占用为 1。
    expect(inflightDuring).toBe(1);
    // 调用结束后释放为 0。
    expect(rateHeadroom.snapshot("p/a").concurrency.used).toBe(0);
  });
});
