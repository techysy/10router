// 锁定 PREFILTER 的 first_try 与 combo 实际第一尝试（Trying model 1/N）一致。
// 背景：日志里 pick=qwc 但第一尝试是 cbcn —— 前者是 L2/预测后的摘要，后者是 router 直选、
// cache_miss ordered fallback、auto-switch 或优化器后置之后的真实顺序。
import { describe, expect, it } from "vitest";
import { handleComboChat } from "../../open-sse/services/combo.js";

// 收集日志行（tag + message）。
function makeLog(lines) {
  return {
    info: (tag, message) => lines.push(`${tag} ${message}`),
    warn: (tag, message) => lines.push(`${tag} ${message}`),
    debug() {},
    error() {},
  };
}

// 跑一次组合：所有成员立即成功，只为观察定序日志。
async function runCombo({ models, optimizerDeferredModels = [] }) {
  const lines = [];
  const response = await handleComboChat({
    body: { stream: false, messages: [{ role: "user", content: "ping" }] },
    models,
    handleSingleModel: async () => new Response(
      JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }),
      { status: 200, headers: { "content-type": "application/json" } },
    ),
    log: makeLog(lines),
    comboName: "autoModel",
    comboStrategy: "fallback",
    comboStickyLimit: 0,
    optimizerDeferredModels,
    modelRateLimitPolicy: { enabled: true, filter: true, prefilterTraceId: "req-test" },
  });
  return { lines, response };
}

// 取第一条 first_try 的模型。
function firstTryOf(lines) {
  const line = lines.find((entry) => entry.includes("first_try="));
  return line?.match(/first_try=(\S+)/)?.[1] || null;
}

// 取第一条 Trying model 1/N 的模型。
function tryingFirstOf(lines) {
  const line = lines.find((entry) => entry.includes("Trying model 1/"));
  return line?.match(/Trying model 1\/\d+: (\S+)/)?.[1] || null;
}

describe("PREFILTER first_try 与真实第一尝试一致", () => {
  it("router 直选：选中的成员被放到第一位", async () => {
    const { lines, response } = await runCombo({ models: ["qwc/deepseek-v4-pro", "cbcn/deepseek-v4-pro"] });
    expect(response.status).toBe(200);
    expect(firstTryOf(lines)).toBe("qwc/deepseek-v4-pro");
    expect(tryingFirstOf(lines)).toBe(firstTryOf(lines));
  });

  it("cache_miss / ordered fallback：按最终顺序回填", async () => {
    const { lines, response } = await runCombo({ models: ["cbcn/deepseek-v4-pro", "qwc/deepseek-v4-pro"] });
    expect(response.status).toBe(200);
    expect(firstTryOf(lines)).toBe("cbcn/deepseek-v4-pro");
    expect(tryingFirstOf(lines)).toBe(firstTryOf(lines));
  });

  it("优化器后置/预测重排：首成员被后置后 first_try 同步更新", async () => {
    const { lines, response } = await runCombo({
      models: ["qwc/deepseek-v4-pro", "cbcn/deepseek-v4-pro"],
      optimizerDeferredModels: ["qwc/deepseek-v4-pro"],
    });
    expect(response.status).toBe(200);
    // qwc 被后置，真实第一尝试是 cbcn。
    expect(firstTryOf(lines)).toBe("cbcn/deepseek-v4-pro");
    expect(tryingFirstOf(lines)).toBe(firstTryOf(lines));
    // 只输出一条 first_try，避免多来源互相打脸。
    expect(lines.filter((entry) => entry.includes("first_try="))).toHaveLength(1);
  });
});
