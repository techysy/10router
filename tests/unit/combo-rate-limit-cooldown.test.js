// 验证组合 fallback 真正跳过冷却成员，而不是只做排序罚分。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { handleComboChat, handleFusionChat } from "../../open-sse/services/combo.js";
import { clearProviderRateLimit, inspectModelRateLimits, recordModelRateLimit } from "../../open-sse/services/modelRateLimitCooldown.js";

// 静默测试日志，避免输出干扰。
const log = { info() {}, warn() {}, debug() {}, error() {} };
// 非流式请求体。
const body = { stream: false, messages: [{ role: "user", content: "ping" }] };
// 启用模型级冷却，但使用真实当前时间；测试记录在当前时刻之后到期。
const policy = { enabled: true, baseSeconds: 60, maxSeconds: 3600, respectRetryAfter: true, allowAllCoolingFallback: false };

// 每个用例前清空冷却表。
beforeEach(() => clearProviderRateLimit());

// 构造成功的 OpenAI 非流式响应。
function okResponse() {
  return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

describe("combo model rate-limit cooldown", () => {
  it("冷却供应商的所有模型都不调用，直接请求其他供应商", async () => {
    // 先记录 p/a 所属供应商 p 正在冷却。
    recordModelRateLimit("p/a", { ...policy, headers: new Headers({ "retry-after": "60" }) });
    // 记录实际尝试的模型。
    const attempted = [];
    // 模拟 q/b 成功；若错误调用 p/a 或 p/b，测试会如实记录。
    const handleSingleModel = vi.fn(async (_body, model) => {
      attempted.push(model);
      return okResponse();
    });
    // 执行组合，关闭轮询粘性以固定顺序。
    const response = await handleComboChat({
      body,
      models: ["p/a", "p/b", "q/b"],
      handleSingleModel,
      log,
      comboName: "cooldown-skip-test",
      comboStrategy: "fallback",
      comboStickyLimit: 0,
      modelRateLimitPolicy: policy,
    });
    // p/b 没单独收到 429，也必须随供应商 p 一起跳过，只能调用 q/b。
    expect(attempted).toEqual(["q/b"]);
    expect(response.status).toBe(200);
  });

  it("全部成员冷却时零上游调用并返回 429 Retry-After", async () => {
    // 两个不同供应商分别冷却；同供应商多模型的场景由其他用例覆盖。
    recordModelRateLimit("p/a", { ...policy, headers: new Headers({ "retry-after": "60" }) });
    recordModelRateLimit("q/b", { ...policy, headers: new Headers({ "retry-after": "90" }) });
    // 任何调用都应让测试失败。
    const handleSingleModel = vi.fn(async () => okResponse());
    // 执行组合。
    const response = await handleComboChat({
      body,
      models: ["p/a", "q/b"],
      handleSingleModel,
      log,
      comboName: "cooldown-all-test",
      comboStrategy: "fallback",
      comboStickyLimit: 0,
      modelRateLimitPolicy: policy,
    });
    // 没有调用任何模型，返回统一冷却错误。
    expect(handleSingleModel).not.toHaveBeenCalled();
    expect(response.status).toBe(429);
    expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(0);
    const payload = await response.json();
    expect(payload.error.code).toBe("model_rate_limit_cooling");
  });

  it("本次收到 429 后记录供应商，并在下一次请求跳过其所有模型", async () => {
    // 第一次请求 p/a 返回带 Retry-After 的 429，q/b 跨供应商成功。
    const firstAttempted = [];
    const first = await handleComboChat({
      body,
      models: ["p/a", "p/b", "q/b"],
      handleSingleModel: async (_body, model) => {
        firstAttempted.push(model);
        if (model === "p/a") {
          return new Response(JSON.stringify({ error: { message: "rate limited" } }), {
            status: 429,
            headers: { "content-type": "application/json", "retry-after": "120" },
          });
        }
        return okResponse();
      },
      log,
      comboName: "cooldown-record-test",
      comboStrategy: "fallback",
      comboStickyLimit: 0,
      modelRateLimitPolicy: policy,
    });
    // 首次真实请求 p/a；记录 429 后，本轮 p/b 也被跳过，直接跨供应商请求 q/b。
    expect(first.status).toBe(200);
    expect(firstAttempted).toEqual(["p/a", "q/b"]);
    // 第二次请求应直接跳过 p/a 和 p/b。
    const secondAttempted = [];
    const second = await handleComboChat({
      body,
      models: ["p/a", "p/b", "q/b"],
      handleSingleModel: async (_body, model) => {
        secondAttempted.push(model);
        return okResponse();
      },
      log,
      comboName: "cooldown-record-test",
      comboStrategy: "fallback",
      comboStickyLimit: 0,
      modelRateLimitPolicy: policy,
    });
    expect(second.status).toBe(200);
    expect(secondAttempted).toEqual(["q/b"]);
  });

  it("fusion 面板的 429 同样记录冷却，成功响应保留恢复统计", async () => {
    // 面板并发执行：p/a 限流，p/b 和 p/c 返回可融合的文本。
    const handleSingleModel = vi.fn(async (_body, model) => {
      if (model === "p/a") {
        return new Response(JSON.stringify({ error: { message: "rate limited" } }), {
          status: 429,
          headers: { "content-type": "application/json", "retry-after": "45" },
        });
      }
      return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: `answer from ${model}` }, finish_reason: "stop" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    // 至少两个有效答案才进入 judge，这里只关心面板记录，不关心最终 judge 结果。
    const response = await handleFusionChat({
      body,
      models: ["p/a", "p/b", "p/c"],
      handleSingleModel,
      log,
      comboName: "fusion-cooldown-record-test",
      judgeModel: "p/b",
      tuning: { stragglerGraceMs: 1, panelHardTimeoutMs: 5000 },
      modelRateLimitPolicy: policy,
    });
    // 两个面板答案会触发 judge；judge 再次调用 p/b 并成功。
    expect(response.status).toBe(200);
    const inspection = inspectModelRateLimits(["p/a"], policy);
    expect(inspection.cooling).toHaveLength(1);
    expect(inspection.cooling[0].lastRetryAfterMs).toBe(45000);
  });
});
