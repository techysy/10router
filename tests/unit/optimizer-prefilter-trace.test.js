// 前置过滤解释（prefilter trace）的格式化与生命周期测试；不访问网络与数据库。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAX_PREFILTER_TRACES,
  beginTrace,
  clearTraces,
  finishTrace,
  formatCandidateList,
  formatTrace,
  getRecentTraces,
  getTrace,
  record,
} from "../../open-sse/services/prefilterTrace.js";
import { handleComboChat } from "../../open-sse/services/combo.js";
import { optimizeCandidates, setOptimizerRuntimeSettings } from "../../src/sse/services/optimizerRuntime.js";
import { noteRateLimitOutcome, resetRateLimitPredictionState } from "../../src/lib/optimizer/rateLimitPrediction.js";
import { clearProviderRateLimit, recordRuleCooldown } from "../../open-sse/services/modelRateLimitCooldown.js";

// 每个用例前清空全局 trace 表。
beforeEach(() => clearTraces());

// 收集 log.info / log.debug 的调用，便于断言“只新增 PREFILTER 行”。
function collector() {
  const info = [];
  const debug = [];
  return {
    info: (...args) => info.push(args),
    debug: (...args) => debug.push(args),
    warn: () => {},
    error: () => {},
    infoCalls: info,
    debugCalls: debug,
  };
}

// 构造成功响应。
function okResponse() {  return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" } }] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

// 构造指定状态码的失败响应。
function failResponse(status) {
  return new Response(JSON.stringify({ error: { message: `upstream ${status}` } }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("prefilter trace lifecycle", () => {
  it("begin 生成唯一短 id，record 覆盖标量并追加尝试", () => {
    const first = beginTrace({ comboName: "autoModel" });
    const second = beginTrace({ comboName: "autoModel" });
    expect(first).not.toBe(second);
    const trace = record(first, { candidateCount: 3, availableCount: 2, attempt: { model: "p/a", status: 200 } });
    expect(trace.comboName).toBe("autoModel");
    expect(trace.candidateCount).toBe(3);
    expect(trace.attempts).toEqual([{ model: "p/a", status: 200 }]);
  });

  it("finish 幂等：重复调用只输出一次摘要", () => {
    const id = beginTrace({ comboName: "c" });
    const log = collector();
    expect(finishTrace(id, { outcome: "served", finalModel: "p/a", finalStatus: 200 }, log)).not.toBeNull();
    expect(finishTrace(id, { outcome: "unavailable", finalStatus: 503 }, log)).toBeNull();
    const prefilterCalls = log.infoCalls.filter(([tag]) => tag === "PREFILTER");
    expect(prefilterCalls).toHaveLength(1);
  });

  it("环形缓冲只保留最近 N 条", () => {
    for (let i = 0; i < MAX_PREFILTER_TRACES + 5; i++) beginTrace({ comboName: `c${i}` });
    const recent = getRecentTraces(MAX_PREFILTER_TRACES);
    expect(recent).toHaveLength(MAX_PREFILTER_TRACES);
    // 最新的一条排在最前。
    expect(recent[0].comboName).toBe(`c${MAX_PREFILTER_TRACES + 4}`);
    // 被淘汰的 id 不再可读。
    expect(getRecentTraces(MAX_PREFILTER_TRACES).some((trace) => trace.comboName === "c0")).toBe(false);
  });

  it("未知 id 的 record/finish 都是空操作", () => {
    expect(record("nope", { candidateCount: 1 })).toBeNull();
    expect(finishTrace("nope", { outcome: "served" }, collector())).toBeNull();
    expect(getTrace(null)).toBeNull();
  });
});

describe("prefilter trace formatting", () => {
  it("成功且首个成员就交付时输出单行结果", () => {
    const id = beginTrace({ comboName: "autoModel", kind: "combo" });
    record(id, {
      candidateCount: 3,
      availableCount: 3,
      primary: ["trae-cn/deepseek-v4-pro", "quwork/deepseek-v4-pro"],
      cooling: [],
      filterEnabled: true,
    });
    record(id, { attempt: { model: "trae-cn/deepseek-v4-pro", status: 200 } });
    const trace = finishTrace(id, { outcome: "served", finalModel: "trae-cn/deepseek-v4-pro", finalStatus: 200 }, collector());
    const text = formatTrace(trace);
    expect(text).toContain("req=");
    expect(text).toContain("combo=autoModel");
    // 单行结构：key=value 段用空格分隔，不含换行。
    expect(text).not.toContain("\n");
    expect(text.startsWith("req=")).toBe(true);
    expect(text).toContain("模型：3 个候选 → 3 个可用");
    expect(text).toContain("冷却：无");
    expect(text).toContain("首选：trae-cn/deepseek-v4-pro");
    expect(text).toContain("备选：quwork/deepseek-v4-pro");
    expect(text).toContain("跳过：无");
    expect(text).toContain("尝试：第 1 次 trae-cn/deepseek-v4-pro → 200");
    expect(text).toContain("结果：第 1 个模型 trae-cn/deepseek-v4-pro 成功（200）");
  });

  it("轮换后的真实首选与 L2 首选不同时输出“实际首选”", () => {
    const id = beginTrace({ comboName: "autoModel", kind: "combo" });
    record(id, {
      candidateCount: 3,
      availableCount: 3,
      // L2 首选是 cbcn，但供应商轮换把 crowllm 推到第一。
      primary: ["cbcn/deepseek-v4-pro", "q/b"],
      firstTry: "crowllm/deepseek-v4-flash-0731:free",
      filterEnabled: true,
    });
    const trace = finishTrace(id, { outcome: "served", finalModel: "crowllm/deepseek-v4-flash-0731:free", finalStatus: 200 }, collector());
    const text = formatTrace(trace);
    expect(text).toContain("首选：cbcn/deepseek-v4-pro");
    expect(text).toContain("实际首选：crowllm/deepseek-v4-flash-0731:free");
  });

  it("失败后切换成员时输出切换叙事", () => {
    const id = beginTrace({ comboName: "autoModel", kind: "combo" });
    record(id, { candidateCount: 2, availableCount: 2, primary: ["p/a", "q/b"], filterEnabled: true });
    record(id, { attempt: { model: "p/a", status: 502 } });
    record(id, { attempt: { model: "q/b", status: 200 } });
    const trace = finishTrace(id, { outcome: "served", finalModel: "q/b", finalStatus: 200 }, collector());
    const text = formatTrace(trace);
    expect(text).toContain("尝试：第 1 次 p/a → 502、第 2 次 q/b → 200");
    expect(text).toContain("结果：第 1 个模型 p/a 失败（502），切到第 2 个 q/b，成功");
  });

  it("冷却跳过时列出供应商共享冷却与恢复时间", () => {
    const id = beginTrace({ comboName: "autoModel", kind: "combo" });
    record(id, {
      candidateCount: 3,
      availableCount: 1,
      primary: ["q/b"],
      cooling: [{ provider: "p", models: ["p/a", "p/b"], expiresAt: Date.now() + 60000, lastStatus: 502 }],
      filterEnabled: true,
    });
    record(id, { skip: { model: "p/a", reason: "冷却中，60s 后恢复" } });
    record(id, { attempt: { model: "q/b", status: 200 } });
    const trace = finishTrace(id, { outcome: "served", finalModel: "q/b", finalStatus: 200 }, collector());
    const text = formatTrace(trace);
    expect(text).toContain("冷却：p/a、p/b 到");
    expect(text).toContain("（502）");
    // 时间格式固定为 HH:MM:SS。
    expect(text).toMatch(/\d{2}:\d{2}:\d{2}/);
    expect(text).toContain("跳过：p/a（冷却中，60s 后恢复）");
  });

  it("全冷却 fail-open 时标注兜底语义", () => {
    const id = beginTrace({ comboName: "autoModel", kind: "combo" });
    record(id, {
      candidateCount: 2,
      availableCount: 2,
      primary: ["p/a"],
      cooling: [{ provider: "p", models: ["p/a", "p/b"], expiresAt: Date.now() + 1000, lastStatus: 429 }],
      allCooling: true,
      fallbackAllowed: true,
      filterEnabled: true,
    });
    record(id, { attempt: { model: "p/a", status: 200 } });
    const trace = finishTrace(id, { outcome: "served", finalModel: "p/a", finalStatus: 200 }, collector());
    const text = formatTrace(trace);
    expect(text).toContain("模型：2 个候选 → 2 个可用（全部冷却，fail-open 恢复原顺序）");
    expect(text).not.toContain("\n");
  });

  it("fast_fail 与 filter=off 都有明确说明", () => {
    const failId = beginTrace({ comboName: "autoModel", kind: "combo" });
    record(failId, { candidateCount: 2, availableCount: 0, cooling: [{ provider: "p", models: ["p/a", "p/b"], expiresAt: Date.now(), lastStatus: 429 }], filterEnabled: true });
    const failTrace = finishTrace(failId, { outcome: "fast_fail", finalStatus: 429 }, collector());
    expect(formatTrace(failTrace)).toContain("结果：全冷却且未启用兜底，直接返回 429（未请求上游）");
    // 未授权过滤时在标题行标注 filter=off。
    const offId = beginTrace({ comboName: "autoModel", kind: "combo" });
    record(offId, { candidateCount: 2, availableCount: 2, filterEnabled: false });
    const offTrace = finishTrace(offId, { outcome: "decided" }, collector());
    expect(formatTrace(offTrace)).toContain("filter=off");
  });

  it("完整候选名单只在 debug 输出中", () => {
    const id = beginTrace({ comboName: "autoModel" });
    record(id, { primary: ["p/a"], next: ["q/b"], deferred: ["r/c"] });
    const trace = finishTrace(id, { outcome: "decided" }, collector());
    const list = formatCandidateList(trace);
    expect(list).toContain("首选=p/a");
    expect(list).toContain("后续=q/b");
    expect(list).toContain("降权=r/c");
    // 正常摘要只带首选/备选，不出现完整名单段。
    const summary = formatTrace(trace);
    expect(summary).toContain("首选：p/a");
    expect(summary).toContain("备选：q/b");
    expect(summary).not.toContain("后续=");
    expect(summary).not.toContain("降权=");
  });

  it("emit 只调用一次 info 并带 PREFILTER 标签", () => {
    const id = beginTrace({ comboName: "autoModel" });
    // 有候选名单时才输出 debug 明细。
    record(id, { primary: ["p/a"], next: ["q/b"] });
    const log = collector();
    finishTrace(id, { outcome: "decided" }, log);
    const prefilterInfo = log.infoCalls.filter(([tag]) => tag === "PREFILTER");
    expect(prefilterInfo).toHaveLength(1);
    expect(prefilterInfo[0][1]).toContain("req=");
    expect(log.debugCalls.filter(([tag]) => tag === "PREFILTER")).toHaveLength(1);
  });
});

describe("prefilter trace combo integration", () => {
  it("组合换成员后 trace 记录两次尝试与实际交付模型", async () => {
    const id = beginTrace({ comboName: "autoModel", kind: "combo" });
    record(id, { candidateCount: 2, availableCount: 2, primary: ["p/a", "q/b"], filterEnabled: true });
    const log = collector();
    const attempted = [];
    const handleSingleModel = vi.fn(async (_body, model) => {
      attempted.push(model);
      return model === "p/a" ? failResponse(502) : okResponse();
    });
    const response = await handleComboChat({
      body: { stream: false, messages: [{ role: "user", content: "ping" }] },
      models: ["p/a", "q/b"],
      handleSingleModel,
      log,
      comboName: "autoModel",
      comboStrategy: "fallback",
      comboStickyLimit: 0,
      modelRateLimitPolicy: { enabled: true, filter: true, baseSeconds: 60, maxSeconds: 3600, prefilterTraceId: id },
    });
    expect(response.status).toBe(200);
    expect(attempted).toEqual(["p/a", "q/b"]);
    const trace = getTrace(id);
    expect(trace.outcome).toBe("served");
    expect(trace.finalModel).toBe("q/b");
    expect(trace.attempts.map((item) => item.status)).toEqual([502, 200]);
    // 摘要随交付输出一次。
    expect(log.infoCalls.filter(([tag]) => tag === "PREFILTER")).toHaveLength(1);
  });

  it("没有 traceId 时行为不变且不产生 PREFILTER 日志", async () => {
    const log = collector();
    const handleSingleModel = vi.fn(async () => okResponse());
    await handleComboChat({
      body: { stream: false, messages: [{ role: "user", content: "ping" }] },
      models: ["p/a"],
      handleSingleModel,
      log,
      comboName: "autoModel",
      comboStrategy: "fallback",
      comboStickyLimit: 0,
      modelRateLimitPolicy: { enabled: true, filter: true, baseSeconds: 60, maxSeconds: 3600 },
    });
    expect(log.infoCalls.filter(([tag]) => tag === "PREFILTER")).toHaveLength(0);
  });
});

describe("冷却原因展示", () => {
  it("无 HTTP 状态码的冷却（规则恢复/预测写入）展示类别，而不是误导性的 0", () => {
    const id = beginTrace({ comboName: "autoModel" });
    // 日志里 modelscope/Moonshot/Kimi-K3 的 59711s 冷却就是这种形态：lastStatus=0。
    record(id, {
      cooling: [{
        provider: "modelscope",
        models: ["modelscope/Moonshot/Kimi-K3"],
        expiresAt: Date.now() + 59_711_000,
        lastStatus: 0,
        lastCategory: "quota_exhausted",
      }],
    });
    const text = formatTrace(getTrace(id));
    expect(text).toContain("规则:quota_exhausted");
    expect(text).not.toContain("（0）");
  });
});

describe("池化 trace 结构化字段与跳过原因", () => {
  // 每个用例后清理冷却与运行时设置，避免影响其它用例。
  afterEach(() => {
    clearProviderRateLimit("all");
    setOptimizerRuntimeSettings(null);
  });

  it("quotaExhausted / quotaFallback / l2 / prediction / deferredDetail 不再被白名单丢弃", () => {
    const id = beginTrace({ comboName: "autoModel", kind: "combo" });
    const quotaList = ["p/a"];
    const trace = record(id, {
      quotaExhausted: quotaList,
      quotaFallback: true,
      l2: { pick: "q/b", terms: [] },
      prediction: { deferred: [], cooldown: [] },
      deferredDetail: [{ model: "r/c", paused: true, reasons: ["manual"] }],
    });
    // 数组浅拷贝：调用方后续改动不影响已记录 trace。
    quotaList.push("p/b");
    expect(trace.quotaExhausted).toEqual(["p/a"]);
    expect(trace.quotaFallback).toBe(true);
    expect(trace.l2).toEqual({ pick: "q/b", terms: [] });
    expect(trace.prediction).toEqual({ deferred: [], cooldown: [] });
    expect(trace.deferredDetail).toEqual([{ model: "r/c", paused: true, reasons: ["manual"] }]);
    // 再次 record 未传这些字段时不应清空已有值。
    record(id, { candidateCount: 2 });
    const after = getTrace(id);
    expect(after.quotaExhausted).toEqual(["p/a"]);
    expect(after.quotaFallback).toBe(true);
    expect(after.l2).toEqual({ pick: "q/b", terms: [] });
    expect(after.prediction).toEqual({ deferred: [], cooldown: [] });
    expect(after.deferredDetail).toEqual([{ model: "r/c", paused: true, reasons: ["manual"] }]);
  });

  it("纯额度耗尽被剔除时 reasonCode=quota_exhausted 且保留原中文文案", () => {
    const nowMs = Date.now();
    setOptimizerRuntimeSettings({
      enabled: true,
      rules: [],
      comboNames: [],
      applyToCombos: true,
      applyToAdapters: true,
      rateLimitCooldownEnabled: true,
      l2RankingEnabled: false,
    });
    const quotaSignals = new Map([
      ["p", { quotaExhausted: true }],
      ["q", { quotaExhausted: false }],
    ]);
    const result = optimizeCandidates(["p/a", "q/b"], { comboName: "autoModel", kind: "combo", nowMs, quotaSignals });
    const trace = getTrace(result.rateLimitPolicy?.prefilterTraceId);
    expect(result.models).toEqual(["q/b"]);
    expect(trace.quotaExhausted).toEqual(["p/a"]);
    expect(trace.quotaFallback).toBe(false);
    const skipped = trace.skipped.find((item) => item.model === "p/a");
    expect(skipped.reasonCode).toBe("quota_exhausted");
    expect(skipped.reason).toBe("额度耗尽（L0）");
  });

  it("冷却 + 额度耗尽 + quotaFallback 同时发生时按实际冷却剔除归因 rate_limited", () => {
    const nowMs = Date.now();
    // 记录 p/a 冷却 60 秒，使供应商 p 整体进入冷却。
    recordRuleCooldown("p/a", { now: nowMs, cooldownMs: 60_000, category: "rate_limit" });
    setOptimizerRuntimeSettings({
      enabled: true,
      rules: [],
      comboNames: [],
      applyToCombos: true,
      applyToAdapters: true,
      rateLimitCooldownEnabled: true,
      rateLimitAllowAllCoolingFallback: true,
      l2RankingEnabled: false,
    });
    const quotaSignals = new Map([
      ["p", { quotaExhausted: true }],
      ["q", { quotaExhausted: true }],
    ]);
    const result = optimizeCandidates(["p/a", "q/b"], { comboName: "autoModel", kind: "combo", nowMs, quotaSignals });
    const trace = getTrace(result.rateLimitPolicy?.prefilterTraceId);
    // p 被冷却剔除，q 因额度耗尽被过滤后触发 quotaFallback 恢复。
    expect(result.models).toEqual(["q/b"]);
    expect(trace.quotaFallback).toBe(true);
    const skipped = trace.skipped.find((item) => item.model === "p/a");
    expect(skipped.reasonCode).toBe("rate_limited");
    expect(skipped.reason).toContain("冷却中");
  });
});

describe("L2 pick 日志与实际尝试顺序一致", () => {
  it("预测后置后同时输出 pick 与 effective，读者能对上真实第一尝试", () => {
    // 清理全局状态，避免其它用例的冷却/预测残留。
    clearProviderRateLimit("all");
    resetRateLimitPredictionState();
    // 让 qwc 在采样窗口内出现 429：预测会把它整体后置（日志里的 aimd_recent_429）。
    noteRateLimitOutcome({ provider: "qwc", model: "deepseek-v4-pro", status: 429 });
    setOptimizerRuntimeSettings({
      enabled: true,
      rules: [],
      comboNames: [],
      applyToCombos: true,
      applyToAdapters: true,
      l2RankingEnabled: true,
      rateLimitPrediction: { enabled: true, deferEnabled: true },
    });
    const lines = [];
    vi.spyOn(console, "log").mockImplementation((line) => lines.push(String(line)));
    const result = optimizeCandidates(["qwc/deepseek-v4-pro", "cbcn/deepseek-v4-pro"], {
      comboName: "autoModel",
      kind: "combo",
      nowMs: Date.now(),
    });
    // 实际第一尝试已经是被后置规则抬上来的 cbcn。
    expect(result.models[0]).toBe("cbcn/deepseek-v4-pro");
    // 日志必须同时说明 L2 头名（pick）与生效头名（effective），不能只打 pick 造成错位。
    const line = lines.find((entry) => entry.includes("L2 rank pick="));
    expect(line).toContain("pick=qwc/deepseek-v4-pro");
    expect(line).toContain("effective=cbcn/deepseek-v4-pro");
    // 不改变既有摘要契约：仍然只有一行 L2 rank。
    expect(lines.filter((entry) => entry.includes("L2 rank pick="))).toHaveLength(1);
    vi.restoreAllMocks();
    resetRateLimitPredictionState();
    clearProviderRateLimit("all");
  });
});
