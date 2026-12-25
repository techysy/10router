// 验证首字节预算：默认值/夹取、超时触发、首字节后不触发、组合继续 fallback。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_FIRST_BYTE_TIMEOUT_MS,
  DEFAULT_FIRST_BYTE_RETRY_TIMEOUT_MS,
  DEFAULT_FIRST_BYTE_COOLDOWN_SECONDS,
  MIN_FIRST_BYTE_TIMEOUT_MS,
  MAX_FIRST_BYTE_TIMEOUT_MS,
  MIN_FIRST_BYTE_COOLDOWN_SECONDS,
  MAX_FIRST_BYTE_COOLDOWN_SECONDS,
  FIRST_BYTE_STRIKE_WINDOW_MS,
  clampFirstByteTimeoutMs,
  clampFirstByteRetryTimeoutMs,
  clampFirstByteCooldownSeconds,
  resolveFirstByteBudget,
  scaleFirstByteBudgetForBody,
  FIRST_BYTE_SIZE_MAX_EXTRA_MS,
  deductDecisionElapsedMs,
  MIN_FIRST_BYTE_BUDGET_AFTER_DECISION_MS,
  waitForFirstByte,
  recordFirstByteTimeout,
  clearFirstByteStrikes,
  getFirstByteStrikes,
  hasRecentFirstByteTimeout,
  resetFirstByteStrikes,
} from "@/sse/services/firstByteBudget.js";
import { DEFAULT_AUTO_OPTIMIZER, normalizeAutoOptimizer } from "@/lib/db/repos/settingsRepo.js";
import { inspectModelRateLimits, clearProviderRateLimit, listProviderRateLimits, recordRuleCooldown } from "open-sse/services/modelRateLimitCooldown.js";
import { handleComboChat } from "open-sse/services/combo.js";

// P1-5: 决策耗时需要从首字节预算中扣除，且保留 1s 保底。
describe("deductDecisionElapsedMs", () => {
  it("从首字节预算中扣除决策耗时", () => {
    // 12000ms 预算 - 3500ms 决策 = 8500ms。
    expect(deductDecisionElapsedMs(12000, 3500)).toBe(8500);
  });

  it("决策耗时超过预算时保留保底预算", () => {
    // 15000ms 预算 - 20000ms 决策不应变成负数或 0。
    expect(deductDecisionElapsedMs(15000, 20000)).toBe(MIN_FIRST_BYTE_BUDGET_AFTER_DECISION_MS);
  });

  it("负数或非法耗时按 0 处理", () => {
    // 负耗时不应反而增加预算。
    expect(deductDecisionElapsedMs(12000, -500)).toBe(12000);
    // 非法输入按 0 处理。
    expect(deductDecisionElapsedMs(12000, "bad")).toBe(12000);
  });
});

// 大请求体的首字节预算按 100KB 阶梯放大，避免 12s 把 18–47s 才出首字节的供应商判死。
describe("scaleFirstByteBudgetForBody", () => {
  const base = { timeoutMs: 30000, retryTimeoutMs: 12000, cooldownMs: 15000 };

  it("空 body 或非法字节数保持原预算", () => {
    expect(scaleFirstByteBudgetForBody(base, 0)).toBe(base);
    expect(scaleFirstByteBudgetForBody(base, -1)).toBe(base);
    expect(scaleFirstByteBudgetForBody(base, "bad")).toBe(base);
  });

  it("每 100KB 追加 1s，首选与降级同步放大", () => {
    // 660KB → +6s。
    expect(scaleFirstByteBudgetForBody(base, 660_000)).toMatchObject({
      timeoutMs: 36000,
      retryTimeoutMs: 18000,
      cooldownMs: 15000,
    });
  });

  it("追加时长封顶 30s", () => {
    // 10MB 也最多 +30s。
    expect(scaleFirstByteBudgetForBody(base, 10_000_000)).toMatchObject({
      timeoutMs: 60000,
      retryTimeoutMs: 42000,
    });
    expect(FIRST_BYTE_SIZE_MAX_EXTRA_MS).toBe(30000);
  });

  it("降级预算不得超过首选预算", () => {
    // retry 已接近 timeout 时，放大后仍以 timeout 为上限。
    const tight = { timeoutMs: 13000, retryTimeoutMs: 12500, cooldownMs: 15000 };
    const scaled = scaleFirstByteBudgetForBody(tight, 500_000);
    expect(scaled.retryTimeoutMs).toBeLessThanOrEqual(scaled.timeoutMs);
  });
});

// 构造测试日志对象。
function makeLog() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
}

beforeEach(() => {
  // 清理冷却状态。
  clearProviderRateLimit("all");
  // 清理连续超时计数。
  resetFirstByteStrikes();
});

afterEach(() => {
  // 恢复真实计时器。
  vi.useRealTimers();
});

describe("首字节预算配置", () => {
  it("默认 30s / 12s / 15s，越界输入被夹取到 5s~120s、3s~60s 与 5s~300s", () => {
    // 默认值。
    expect(DEFAULT_FIRST_BYTE_TIMEOUT_MS).toBe(30000);
    expect(DEFAULT_FIRST_BYTE_RETRY_TIMEOUT_MS).toBe(12000);
    expect(DEFAULT_FIRST_BYTE_COOLDOWN_SECONDS).toBe(15);
    // 缺省与非法值回退默认。
    expect(clampFirstByteTimeoutMs(undefined)).toBe(30000);
    expect(clampFirstByteTimeoutMs("abc")).toBe(30000);
    expect(clampFirstByteRetryTimeoutMs(undefined)).toBe(12000);
    expect(clampFirstByteCooldownSeconds(null)).toBe(15);
    // 越界夹取。
    expect(clampFirstByteTimeoutMs(1000)).toBe(MIN_FIRST_BYTE_TIMEOUT_MS);
    expect(clampFirstByteTimeoutMs(999999)).toBe(MAX_FIRST_BYTE_TIMEOUT_MS);
    expect(clampFirstByteRetryTimeoutMs(500)).toBe(3000);
    expect(clampFirstByteRetryTimeoutMs(999999)).toBe(60000);
    expect(clampFirstByteCooldownSeconds(1)).toBe(MIN_FIRST_BYTE_COOLDOWN_SECONDS);
    expect(clampFirstByteCooldownSeconds(9999)).toBe(MAX_FIRST_BYTE_COOLDOWN_SECONDS);
    // 合法值保留。
    expect(clampFirstByteTimeoutMs(45000)).toBe(45000);
    // 解析出的预算是毫秒；非首选预算不得大于首选预算。
    expect(resolveFirstByteBudget({ firstByteTimeoutMs: 45000, firstByteRetryTimeoutMs: 10000, firstByteTimeoutCooldownSeconds: 20 }))
      .toEqual({ timeoutMs: 45000, retryTimeoutMs: 10000, cooldownMs: 20000 });
    expect(resolveFirstByteBudget({ firstByteTimeoutMs: 8000, firstByteRetryTimeoutMs: 30000 }).retryTimeoutMs).toBe(8000);
    expect(resolveFirstByteBudget(null)).toEqual({ timeoutMs: 30000, retryTimeoutMs: 12000, cooldownMs: 15000 });
  });

  it("settings 规范化同样夹取首字节字段", () => {
    // 默认值写入 autoOptimizer。
    expect(DEFAULT_AUTO_OPTIMIZER.firstByteTimeoutMs).toBe(30000);
    expect(DEFAULT_AUTO_OPTIMIZER.firstByteRetryTimeoutMs).toBe(12000);
    expect(DEFAULT_AUTO_OPTIMIZER.firstByteTimeoutCooldownSeconds).toBe(15);
    // 缺省时保持默认。
    const defaults = normalizeAutoOptimizer({});
    expect(defaults.firstByteTimeoutMs).toBe(30000);
    expect(defaults.firstByteRetryTimeoutMs).toBe(12000);
    expect(defaults.firstByteTimeoutCooldownSeconds).toBe(15);
    // 越界输入被夹取。
    const bounded = normalizeAutoOptimizer({ firstByteTimeoutMs: 1, firstByteRetryTimeoutMs: 999999, firstByteTimeoutCooldownSeconds: 9999 });
    expect(bounded.firstByteTimeoutMs).toBe(5000);
    expect(bounded.firstByteRetryTimeoutMs).toBe(5000);
    expect(bounded.firstByteTimeoutCooldownSeconds).toBe(300);
    // 合法值保留。
    const custom = normalizeAutoOptimizer({ firstByteTimeoutMs: 60000, firstByteRetryTimeoutMs: 15000, firstByteTimeoutCooldownSeconds: 30 });
    expect(custom.firstByteTimeoutMs).toBe(60000);
    expect(custom.firstByteRetryTimeoutMs).toBe(15000);
    expect(custom.firstByteTimeoutCooldownSeconds).toBe(30);
  });
});

describe("连续首字节超时升级", () => {
  it("第 1 次只写模型级 15s，第 2 次起升级为供应商级并递增", () => {
    const now = 1_000_000;
    // 第 1 次：模型级 15s，不锁供应商。
    expect(recordFirstByteTimeout("qoder", { baseCooldownMs: 15000, nowMs: now }))
      .toEqual({ strikes: 1, scope: "model", modelCooldownMs: 15000, providerCooldownMs: 0 });
    // 第 2 次：模型级 30s，供应商级 60s。
    expect(recordFirstByteTimeout("qoder", { baseCooldownMs: 15000, nowMs: now + 30000 }))
      .toEqual({ strikes: 2, scope: "provider", modelCooldownMs: 30000, providerCooldownMs: 60000 });
    // 第 3 次：模型级 60s，供应商级 120s。
    expect(recordFirstByteTimeout("qoder", { baseCooldownMs: 15000, nowMs: now + 60000 }))
      .toEqual({ strikes: 3, scope: "provider", modelCooldownMs: 60000, providerCooldownMs: 120000 });
    // 计数可查询。
    expect(getFirstByteStrikes("qoder", { nowMs: now + 60000 })).toBe(3);
    // 超过连续窗口后重新从第 1 次算起。
    expect(recordFirstByteTimeout("qoder", { baseCooldownMs: 15000, nowMs: now + 60000 + FIRST_BYTE_STRIKE_WINDOW_MS + 1 }).scope).toBe("model");
  });

  it("供应商级冷却封顶 300s，真实应答或显式清理都会复位", () => {
    const now = 2_000_000;
    // 连续到第 6 次仍不超过 300s。
    let last = null;
    for (let i = 0; i < 6; i++) last = recordFirstByteTimeout("qoder-cn", { baseCooldownMs: 15000, nowMs: now + i * 1000 });
    expect(last.providerCooldownMs).toBe(300000);
    expect(last.modelCooldownMs).toBe(300000);
    // 计数清零后回到第 1 档。
    clearFirstByteStrikes("qoder-cn");
    expect(getFirstByteStrikes("qoder-cn", { nowMs: now + 6000 })).toBe(0);
    expect(recordFirstByteTimeout("qoder-cn", { baseCooldownMs: 15000, nowMs: now + 7000 }).providerCooldownMs).toBe(0);
  });
});


describe("waitForFirstByte", () => {
  it("预算耗尽时返回 timedOut 与等待时长", async () => {
    // 使用假计时器。
    vi.useFakeTimers();
    // 永不返回的任务。
    const pending = waitForFirstByte(new Promise(() => { }), { timeoutMs: 30000 });
    // 推进到预算边界。
    await vi.advanceTimersByTimeAsync(30000);
    const outcome = await pending;
    // 超时触发，等待时长达到预算。
    expect(outcome.timedOut).toBe(true);
    expect(outcome.timeoutMs).toBe(30000);
    expect(outcome.waitedMs).toBeGreaterThanOrEqual(30000);
  });

  it("首字节到达后清除计时，后续不再触发超时", async () => {
    // 使用假计时器。
    vi.useFakeTimers();
    // 100ms 后返回首字节。
    const task = new Promise((resolve) => setTimeout(() => resolve("headers"), 100));
    const pending = waitForFirstByte(task, { timeoutMs: 30000 });
    // 推进到任务完成。
    await vi.advanceTimersByTimeAsync(100);
    const outcome = await pending;
    // 正常返回且没有超时。
    expect(outcome.timedOut).toBe(false);
    expect(outcome.response).toBe("headers");
    // 再推进远超预算的时间也不会改变结果（计时器已清除）。
    await vi.advanceTimersByTimeAsync(120000);
    expect(outcome.timedOut).toBe(false);
  });

  it("任务先失败时把原始错误抛回调用方", async () => {
    // 使用假计时器。
    vi.useFakeTimers();
    // 10ms 后 reject。
    const task = new Promise((_resolve, reject) => setTimeout(() => reject(new Error("upstream boom")), 10));
    const pending = waitForFirstByte(task, { timeoutMs: 30000 });
    // 先挂上断言再推进时间，避免拒绝早于处理器导致未处理拒绝。
    const assertion = expect(pending).rejects.toThrow("upstream boom");
    // 推进到失败时间点。
    await vi.advanceTimersByTimeAsync(10);
    // 原始错误向上传递。
    await assertion;
  });

  it("超时后任务再 reject 不会产生未处理拒绝", async () => {
    // 使用假计时器。
    vi.useFakeTimers();
    // 超时之后才 reject 的任务。
    const task = new Promise((_resolve, reject) => setTimeout(() => reject(new Error("late boom")), 60000));
    const pending = waitForFirstByte(task, { timeoutMs: 30000 });
    // 先触发超时。
    await vi.advanceTimersByTimeAsync(30000);
    const outcome = await pending;
    expect(outcome.timedOut).toBe(true);
    // 再让任务失败，不应抛出未处理拒绝。
    await vi.advanceTimersByTimeAsync(30000);
  });

  it("超时回调只在中止时触发一次，首字节正常到达不触发", async () => {
    // 使用假计时器。
    vi.useFakeTimers();
    const onTimeout = vi.fn();
    const pending = waitForFirstByte(new Promise(() => { }), { timeoutMs: 30000, onTimeout });
    await vi.advanceTimersByTimeAsync(30000);
    expect((await pending).timedOut).toBe(true);
    expect(onTimeout).toHaveBeenCalledTimes(1);

    const okTimeout = vi.fn();
    const task = new Promise((resolve) => setTimeout(() => resolve("headers"), 100));
    const okPending = waitForFirstByte(task, { timeoutMs: 30000, onTimeout: okTimeout });
    await vi.advanceTimersByTimeAsync(100);
    expect((await okPending).timedOut).toBe(false);
    expect(okTimeout).not.toHaveBeenCalled();
  });
});

describe("首字节超时后的组合 fallback", () => {
  it("首个模型 504 first_byte_timeout 后继续尝试同供应商下一个模型", async () => {
    const tried = [];
    // 第一个模型首字节超时，第二个正常。
    const handleSingleModel = vi.fn(async (_body, model) => {
      tried.push(model);
      if (model === "qd/dmodel") {
        return new Response(JSON.stringify({
          error: { message: "first_byte_timeout: qd/dmodel 未在 30000ms 内返回首字节（已等待 30001ms），已中止该次尝试并继续降级。" },
        }), { status: 504, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), { status: 200, headers: { "Content-Type": "application/json" } });
    });
    const ruleEngine = { enabled: true, rules: [], cooldownConfigs: {}, onResult: vi.fn() };
    const response = await handleComboChat({
      body: { messages: [{ role: "user", content: "hi" }] },
      models: ["qd/dmodel", "qd/qmodel_latest"],
      handleSingleModel,
      log: makeLog(),
      comboName: "test-combo",
      autoSwitch: false,
      ruleEngine,
    });
    // fallback 继续，第二个模型成功。
    expect(response.status).toBe(200);
    expect(tried).toEqual(["qd/dmodel", "qd/qmodel_latest"]);
    // 记录为 transport 类、模型级，不写供应商级冷却（qd 会被别名归一为 qoder）。
    const record = listProviderRateLimits().find((row) => row.provider === "qoder");
    expect(record).toBeTruthy();
    expect(record.lastCategory).toBe("transport");
    expect(record.lastScope).toBe("model");
    expect(record.source).toBe("first_byte_timeout");
    expect(record.expiresAt || 0).toBe(0);
    // 模型级窗口是短冷却（15s 默认）。
    expect((record.modelUntil?.["qoder/dmodel"] || 0) - Date.now()).toBeLessThanOrEqual(15000 + 1000);
    // 决策没有被标成额度耗尽。
    expect(ruleEngine.onResult).toHaveBeenCalledWith(expect.objectContaining({
      result: expect.objectContaining({ decision: expect.objectContaining({ category: "transport" }) }),
    }));
    expect(record.lastCategory).not.toBe("quota_exhausted");
  });
});

// 模拟一次客户端流式请求里的组合降级链路：每个成员先等首字节，超时按策略写冷却并返回 504。
// old = 改动前（每次尝试 30s 预算，只写 15s 模型级冷却）；
// new = 非首选 12s 预算 + 同供应商连续超时升级为供应商级递增冷却；
// signal = 在 new 的基础上，首尝试也吃“最近 10 分钟超时/未过期 transport 冷却”信号。
function makeSimulatedSeat(policy, behavior) {
  return async (_body, model, seat = {}) => {
    const provider = model.split("/")[0];
    const attemptIndex = Number(seat.attemptIndex) || 0;
    // 与 chat.js 一致：该模型或同供应商最近超时过（或还有 transport 冷却），首尝试也用 12s。
    const recentSignal = policy === "signal"
      && (hasRecentFirstByteTimeout({ provider, model, nowMs: Date.now() })
        || hasRecentTransportCooldownInTest(model, Date.now()));
    // 与 chat.js 相同的预算选择：命中信号或非首选且非最后一席用更短预算。
    const budgetMs = policy === "old"
      ? 30000
      : (recentSignal || (attemptIndex > 0 && seat.lastSeat !== true) ? 12000 : 30000);
    const rule = behavior[model] || {};
    // 健康成员按设定延迟返回首字节。
    if (rule.okMs != null) {
      await new Promise((resolve) => setTimeout(resolve, rule.okMs));
      return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }),
        { status: 200, headers: { "Content-Type": "application/json" } });
    }
    // 限流成员按设定延迟返回 429。
    if (rule.status === 429) {
      await new Promise((resolve) => setTimeout(resolve, rule.delayMs || 0));
      return new Response(JSON.stringify({ error: { message: "rate limited" } }),
        { status: 429, headers: { "Content-Type": "application/json" } });
    }
    // 排队成员：上游永远不在预算内返回首字节。
    const outcome = await waitForFirstByte(new Promise(() => { }), { timeoutMs: budgetMs });
    if (outcome.timedOut) {
      if (policy === "old") {
        recordRuleCooldown(model, {
          cooldownMs: 15000, category: "transport", status: 504, scope: "model", scopeKind: "provider",
        });
      } else {
        const strike = recordFirstByteTimeout(provider, { baseCooldownMs: 15000, model });
        recordRuleCooldown(model, {
          cooldownMs: strike.modelCooldownMs, category: "transport", status: 504, scope: "model", scopeKind: "provider",
        });
        if (strike.providerCooldownMs > 0) {
          recordRuleCooldown(model, {
            cooldownMs: strike.providerCooldownMs, category: "transport", status: 504, scope: "provider", scopeKind: "provider",
          });
        }
      }
      return new Response(JSON.stringify({
        error: { message: `first_byte_timeout: ${model} 未在 ${budgetMs}ms 内返回首字节（已等待 ${budgetMs}ms），已中止该次尝试并继续降级。` },
      }), { status: 504, headers: { "Content-Type": "application/json" } });
    }
    return outcome.response;
  };
}

// 与 chat.js 的 hasRecentTransportCooldown 同义：该模型是否还有未过期的 transport 冷却。
function hasRecentTransportCooldownInTest(model, nowMs) {
  const inspection = inspectModelRateLimits([model], { enabled: true, now: nowMs });
  return (inspection.cooling || []).some((entry) =>
    entry.lastCategory === "transport" || String(entry.source || "").includes("first_byte"));
}

// 用假计时器跑完一次模拟请求，返回首个 token 的模拟耗时（毫秒）。
// setup 在冷却/记忆清零之后执行，用于预置“上一个请求留下的超时信号”。
async function runSimulation({ models, behavior, policy, setup }) {
  vi.useFakeTimers();
  clearProviderRateLimit("all");
  resetFirstByteStrikes();
  if (setup) setup(Date.now());
  const started = Date.now();
  const promise = handleComboChat({
    body: { stream: true, messages: [{ role: "user", content: "hi" }] },
    models,
    handleSingleModel: makeSimulatedSeat(policy, behavior),
    log: makeLog(),
    comboName: "autoModel",
    comboStrategy: "fallback",
    autoSwitch: false,
    modelRateLimitPolicy: { enabled: true, filter: true },
  });
  // 推进所有计时器直到请求结束。
  await vi.runAllTimersAsync();
  const response = await promise;
  expect(response.status).toBe(200);
  return Date.now() - started;
}

describe("降级链路首个 token 耗时（改动前 vs 改动后）", () => {
  it("p14nrj：qd 30s + qdc 30s → 200（63s），改动后 30s + 12s → 200", async () => {
    const models = ["qd/dmodel", "qdc/qmodel_latest", "qwc/deepseek-v4-pro"];
    const behavior = {
      "qd/dmodel": { hang: true },
      "qdc/qmodel_latest": { hang: true },
      "qwc/deepseek-v4-pro": { okMs: 2000 },
    };
    const before = await runSimulation({ models, behavior, policy: "old" });
    const after = await runSimulation({ models, behavior, policy: "new" });
    // 线上实测 63s，模拟口径同样落在 30s+30s+2s。
    expect(before).toBe(62000);
    // 非首选尝试降到 12s：30s+12s+2s。
    expect(after).toBe(44000);
    expect(after).toBeLessThan(before);
  });

  it("pw5l3u：429 + 三个 30s 504 仍在试第 5 个（>92s），改动后供应商级冷却提前收敛", async () => {
    const models = ["loomy/hy4-flash", "qdc/dmodel", "qd/dmodel", "qdc/qmodel_latest", "xhx/sn-kimi-k3-1-pro"];
    const behavior = {
      "loomy/hy4-flash": { status: 429, delayMs: 2000 },
      "qdc/dmodel": { hang: true },
      "qd/dmodel": { hang: true },
      "qdc/qmodel_latest": { hang: true },
      "xhx/sn-kimi-k3-1-pro": { okMs: 2000 },
    };
    const before = await runSimulation({ models, behavior, policy: "old" });
    const after = await runSimulation({ models, behavior, policy: "new" });
    // 线上 92s 仍在试第 5 个；模拟口径 2s+30s+30s+30s+2s。
    expect(before).toBe(94000);
    // 非首选从第一次排队尝试就降到 12s：2s+12s+12s+12s+2s；第 3 个 qoder-cn 模型
    // 超时后升级为供应商级 60s 冷却，后续请求不再各等一轮。
    expect(after).toBe(40000);
    expect(after).toBeLessThan(before);
    // 同一供应商的第三次超时已升级为供应商级窗口（60s），后续请求可直接整组跳过。
    const record = listProviderRateLimits().find((row) => row.provider === "qoder-cn");
    expect(record.lastScopeKind).toBe("provider");
    expect(record.expiresAt).toBeGreaterThan(Date.now() + 30000);
  });
});

describe("首尝试预算吃“最近超时”信号（p1q492 / pnvkbi）", () => {
  it("pnvkbi：qd 近 10 分钟超时过 → 首尝试 12s + gemini 2s ≈ 14s（改动前 32s）", async () => {
    const models = ["qd/dmodel", "gemini/gemini-2.5-pro"];
    const behavior = {
      "qd/dmodel": { hang: true },
      "gemini/gemini-2.5-pro": { okMs: 2000 },
    };
    // 上一个请求刚在 qd 上首字节超时（模型级冷却已过期，但 10 分钟记忆还在）。
    const setup = (now) => recordFirstByteTimeout("qd", { model: "qd/dmodel", baseCooldownMs: 15000, nowMs: now - 60000 });
    const before = await runSimulation({ models, behavior, policy: "old", setup });
    const after = await runSimulation({ models, behavior, policy: "signal", setup });
    // 改动前：首尝试固定 30s。
    expect(before).toBe(32000);
    // 改动后：首尝试直接用 12s，再叠 gemini 的 2s。
    expect(after).toBe(14000);
    expect(after).toBeLessThan(15000);
  });

  it("p1q492：qd 首尝试 12s，qdc 有未过期 transport 冷却被跳过 → qwc 2s ≈ 14s", async () => {
    const models = ["qd/dmodel", "qdc/qmodel_latest", "qwc/deepseek-v4-pro"];
    const behavior = {
      "qd/dmodel": { hang: true },
      "qdc/qmodel_latest": { hang: true },
      "qwc/deepseek-v4-pro": { okMs: 2000 },
    };
    // qd 近期超时过（记忆在、模型冷却已过期）；qdc 上一个请求已升级为供应商级 60s 窗口。
    const setup = (now) => {
      recordFirstByteTimeout("qd", { model: "qd/dmodel", baseCooldownMs: 15000, nowMs: now - 60000 });
      recordRuleCooldown("qdc/qmodel_latest", {
        cooldownMs: 60000, category: "transport", status: 504, scope: "provider", scopeKind: "provider", now: now - 20000,
      });
    };
    const before = await runSimulation({ models, behavior, policy: "old", setup });
    const after = await runSimulation({ models, behavior, policy: "signal", setup });
    // 改动前：qd 仍等满 30s（qdc 已冷却跳过）。
    expect(before).toBe(32000);
    // 改动后：12s 验证 qd，qdc 整组跳过，qwc 2s 出首字节。
    expect(after).toBe(14000);
    expect(after).toBeLessThan(15000);
  });

  it("没有超时信号的健康模型首尝试仍是 30s（不一刀切）", async () => {
    const models = ["healthy/h1", "ok/g2"];
    const behavior = { "healthy/h1": { hang: true }, "ok/g2": { okMs: 2000 } };
    const elapsed = await runSimulation({ models, behavior, policy: "signal" });
    // 30s（健康模型完整预算）+ 2s。
    expect(elapsed).toBe(32000);
  });
});
