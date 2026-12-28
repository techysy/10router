// 锁定两项稳定性修复：
// 1) 同一上游家族（qoder + qoder-cn）一个请求最多 2 次首字节超时预算；
// 2) action=avoid 的 400（gemini 地域限制）不再终止组合，而是跳过该候选继续。
import { beforeEach, describe, expect, it } from "vitest";
import { handleComboChat } from "../../open-sse/services/combo.js";
import { clearProviderRateLimit } from "../../open-sse/services/modelRateLimitCooldown.js";

// 收集日志行。
function makeLog(lines) {
  return {
    info: (tag, message) => lines.push(`${tag} ${message}`),
    warn: (tag, message) => lines.push(`${tag} ${message}`),
    debug() {},
    error() {},
  };
}

// 构造带错误正文的响应。
function errorResponse(status, message) {
  return new Response(JSON.stringify({ error: { message } }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

// 构造成功响应。
function okResponse() {
  return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" } }] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

beforeEach(() => {
  clearProviderRateLimit("all");
});

describe("同家族请求级首字节预算", () => {
  it("qoder + qoder-cn 合计最多 2 次 504，之后整族跳过并继续非该家族候选", async () => {
    const calls = [];
    const lines = [];
    const models = ["qoder/a", "qoder-cn/b", "qoder/c", "qoder-cn/d", "healthy/x"];
    const response = await handleComboChat({
      body: { stream: false, messages: [{ role: "user", content: "ping" }] },
      models,
      handleSingleModel: async (_body, model) => {
        calls.push(model);
        return model === "healthy/x" ? okResponse() : errorResponse(504, `first_byte_timeout: ${model} 未在 12000ms 内返回首字节`);
      },
      log: makeLog(lines),
      comboName: "autoModel",
      comboStrategy: "fallback",
      modelRateLimitPolicy: { enabled: true, filter: true, prefilterTraceId: "req-family" },
    });
    // 恰好消耗 2 次家族预算，后面的同族成员被跳过。
    expect(calls).toEqual(["qoder/a", "qoder-cn/b", "healthy/x"]);
    expect(response.status).toBe(200);
    // 跳过有明确日志，便于解释“为什么没请求它”。
    const skipped = lines.filter((line) => line.includes("family qoder already spent"));
    expect(skipped).toHaveLength(2);
  });

  it("不同家族的候选不受影响", async () => {
    const calls = [];
    const models = ["qoder/a", "qoder/b", "gemini/c"];
    const response = await handleComboChat({
      body: { stream: false, messages: [{ role: "user", content: "ping" }] },
      models,
      handleSingleModel: async (_body, model) => {
        calls.push(model);
        return model === "gemini/c" ? okResponse() : errorResponse(504, "first_byte_timeout: timeout");
      },
      log: makeLog([]),
      comboName: "autoModel",
      comboStrategy: "fallback",
      modelRateLimitPolicy: { enabled: true, filter: true, prefilterTraceId: "req-family-2" },
    });
    expect(calls).toEqual(["qoder/a", "qoder/b", "gemini/c"]);
    expect(response.status).toBe(200);
  });
});

describe("action=avoid 的 400 继续 fallback", () => {
  it("gemini 地域限制 400 只跳过该候选，后续成员仍会被尝试", async () => {
    const calls = [];
    const lines = [];
    const models = ["gemini/gemini-3.5-flash-lite", "qwc/deepseek-v4-pro"];
    const response = await handleComboChat({
      body: { stream: false, messages: [{ role: "user", content: "ping" }] },
      models,
      handleSingleModel: async (_body, model) => {
        calls.push(model);
        return model.startsWith("gemini/")
          ? errorResponse(400, "[11128]: [11128] user location is not supported for the api use.")
          : okResponse();
      },
      log: makeLog(lines),
      comboName: "autoModel",
      comboStrategy: "fallback",
      modelRateLimitPolicy: { enabled: true, filter: true, prefilterTraceId: "req-avoid" },
      // 线上由 AI 自动规则写入的同形状 avoid 规则。
      ruleEngine: {
        enabled: true,
        cooldownConfigs: {},
        rules: [{
          ruleId: "r-geo",
          provider: "gemini",
          category: "unknown",
          action: "avoid",
          namespace: "auto",
          source: "auto",
          match: { status: [400], bodyContains: ["user location is not supported"] },
        }],
      },
    });
    // 第一个候选被 avoid 后仍切到第二个，而不是 failed (no fallback) 直接返回 400。
    expect(calls).toEqual(["gemini/gemini-3.5-flash-lite", "qwc/deepseek-v4-pro"]);
    expect(response.status).toBe(200);
    expect(lines.some((line) => line.includes("failed (no fallback)"))).toBe(false);
    expect(lines.some((line) => line.includes("blocked by rule") && line.includes("avoid"))).toBe(true);
  });
});
