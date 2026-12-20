// 验证首字节预算：默认值/夹取、超时触发、首字节后不触发、组合继续 fallback。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_FIRST_BYTE_TIMEOUT_MS,
  DEFAULT_FIRST_BYTE_COOLDOWN_SECONDS,
  MIN_FIRST_BYTE_TIMEOUT_MS,
  MAX_FIRST_BYTE_TIMEOUT_MS,
  MIN_FIRST_BYTE_COOLDOWN_SECONDS,
  MAX_FIRST_BYTE_COOLDOWN_SECONDS,
  clampFirstByteTimeoutMs,
  clampFirstByteCooldownSeconds,
  resolveFirstByteBudget,
  waitForFirstByte,
} from "@/sse/services/firstByteBudget.js";
import { DEFAULT_AUTO_OPTIMIZER, normalizeAutoOptimizer } from "@/lib/db/repos/settingsRepo.js";
import { clearProviderRateLimit, listProviderRateLimits } from "open-sse/services/modelRateLimitCooldown.js";
import { handleComboChat } from "open-sse/services/combo.js";

// 构造测试日志对象。
function makeLog() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
}

beforeEach(() => {
  // 清理冷却状态。
  clearProviderRateLimit("all");
});

afterEach(() => {
  // 恢复真实计时器。
  vi.useRealTimers();
});

describe("首字节预算配置", () => {
  it("默认 30s / 15s，越界输入被夹取到 5s~120s 与 5s~300s", () => {
    // 默认值。
    expect(DEFAULT_FIRST_BYTE_TIMEOUT_MS).toBe(30000);
    expect(DEFAULT_FIRST_BYTE_COOLDOWN_SECONDS).toBe(15);
    // 缺省与非法值回退默认。
    expect(clampFirstByteTimeoutMs(undefined)).toBe(30000);
    expect(clampFirstByteTimeoutMs("abc")).toBe(30000);
    expect(clampFirstByteCooldownSeconds(null)).toBe(15);
    // 越界夹取。
    expect(clampFirstByteTimeoutMs(1000)).toBe(MIN_FIRST_BYTE_TIMEOUT_MS);
    expect(clampFirstByteTimeoutMs(999999)).toBe(MAX_FIRST_BYTE_TIMEOUT_MS);
    expect(clampFirstByteCooldownSeconds(1)).toBe(MIN_FIRST_BYTE_COOLDOWN_SECONDS);
    expect(clampFirstByteCooldownSeconds(9999)).toBe(MAX_FIRST_BYTE_COOLDOWN_SECONDS);
    // 合法值保留。
    expect(clampFirstByteTimeoutMs(45000)).toBe(45000);
    // 解析出的预算是毫秒。
    expect(resolveFirstByteBudget({ firstByteTimeoutMs: 45000, firstByteTimeoutCooldownSeconds: 20 })).toEqual({ timeoutMs: 45000, cooldownMs: 20000 });
    expect(resolveFirstByteBudget(null)).toEqual({ timeoutMs: 30000, cooldownMs: 15000 });
  });

  it("settings 规范化同样夹取首字节字段", () => {
    // 默认值写入 autoOptimizer。
    expect(DEFAULT_AUTO_OPTIMIZER.firstByteTimeoutMs).toBe(30000);
    expect(DEFAULT_AUTO_OPTIMIZER.firstByteTimeoutCooldownSeconds).toBe(15);
    // 缺省时保持默认。
    const defaults = normalizeAutoOptimizer({});
    expect(defaults.firstByteTimeoutMs).toBe(30000);
    expect(defaults.firstByteTimeoutCooldownSeconds).toBe(15);
    // 越界输入被夹取。
    const bounded = normalizeAutoOptimizer({ firstByteTimeoutMs: 1, firstByteTimeoutCooldownSeconds: 9999 });
    expect(bounded.firstByteTimeoutMs).toBe(5000);
    expect(bounded.firstByteTimeoutCooldownSeconds).toBe(300);
    // 合法值保留。
    const custom = normalizeAutoOptimizer({ firstByteTimeoutMs: 60000, firstByteTimeoutCooldownSeconds: 30 });
    expect(custom.firstByteTimeoutMs).toBe(60000);
    expect(custom.firstByteTimeoutCooldownSeconds).toBe(30);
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
