import { describe, it, expect } from "vitest";
import { detectRequiredCapabilities, reorderByCapabilities, handleComboChat, resetComboRotation } from "../../open-sse/services/combo.js";
import { createRoutingIdentity, routingCaller } from "../../open-sse/services/sessionAffinity.js";
import { SESSION_ROUND_ROBIN } from "../../open-sse/config/routingStrategies.js";

describe("detectRequiredCapabilities", () => {
  it("text-only -> empty", () => {
    const r = detectRequiredCapabilities({ messages: [{ role: "user", content: "hi" }] });
    expect(r.size).toBe(0);
  });

  it("openai image_url -> vision", () => {
    const r = detectRequiredCapabilities({ messages: [{ role: "user", content: [
      { type: "image_url", image_url: { url: "x" } },
    ] }] });
    expect(r.has("vision")).toBe(true);
  });

  it("openai file -> pdf", () => {
    const r = detectRequiredCapabilities({ messages: [{ role: "user", content: [
      { type: "file", file: { file_data: "data:application/pdf;base64,x" } },
    ] }] });
    expect(r.has("pdf")).toBe(true);
  });

  it("gemini inlineData image -> vision", () => {
    const r = detectRequiredCapabilities({ contents: [{ role: "user", parts: [
      { inlineData: { mimeType: "image/png", data: "x" } },
    ] }] });
    expect(r.has("vision")).toBe(true);
  });

  it("antigravity request.contents image -> vision", () => {
    const r = detectRequiredCapabilities({ request: { contents: [{ role: "user", parts: [
      { inlineData: { mimeType: "image/jpeg", data: "x" } },
    ] }] } });
    expect(r.has("vision")).toBe(true);
  });

  it("web_search tool -> search (temporarily disabled in auto-switch)", () => {
    // 既有基线：combo.js 注释写明 "search: temporarily disabled in auto-switch (feature not wired yet)"。
    // 当工具自动切换能力正式接入后把 expect(has("search")).toBe(true) 取消即可。
    const r = detectRequiredCapabilities({ messages: [{ role: "user", content: "q" }], tools: [
      { type: "web_search" },
    ] });
    expect(r.has("search")).toBe(false);
  });

  it("responses input_image -> vision", () => {
    const r = detectRequiredCapabilities({ input: [{ role: "user", content: [
      { type: "input_image", image_url: "x" },
    ] }] });
    expect(r.has("vision")).toBe(true);
  });
});

describe("reorderByCapabilities", () => {
  it("no required -> unchanged", () => {
    const models = ["a/x", "b/y"];
    expect(reorderByCapabilities(models, new Set())).toBe(models);
  });

  it("floats vision-capable model to front, keeps fallback", () => {
    // deepseek-chat = no vision; claude-sonnet = vision
    const models = ["deepseek/deepseek-chat", "anthropic/claude-sonnet-4.6"];
    const out = reorderByCapabilities(models, new Set(["vision"]));
    expect(out[0]).toBe("anthropic/claude-sonnet-4.6");
    expect(out).toContain("deepseek/deepseek-chat"); // not dropped
    expect(out).toHaveLength(2);
  });

  it("keeps order when no model matches", () => {
    const models = ["deepseek/deepseek-chat", "deepseek/deepseek-reasoner"];
    const out = reorderByCapabilities(models, new Set(["vision"]));
    // reorderByCapabilities 在所有模型 tier 相同且均无 deferred 时返回新数组；内容完全一致。
    expect(out).toStrictEqual(models);
  });

  it("does not float an excluded/paused vision model ahead of an available candidate", () => {
    // deepseek 无视觉，claude 有视觉；优化器已排除 claude 时必须先尝试可用的 deepseek。
    const models = ["deepseek/deepseek-chat", "anthropic/claude-sonnet-4.6"];
    const out = reorderByCapabilities(models, new Set(["vision"]), new Set(["anthropic/claude-sonnet-4.6"]));
    expect(out[0]).toBe("deepseek/deepseek-chat");
    expect(out[1]).toBe("anthropic/claude-sonnet-4.6");
    // 全部候选都被后置时仍恢复能力排序，保留最终视觉兜底。
    const allDeferred = reorderByCapabilities(models, new Set(["vision"]), new Set(models));
    expect(allDeferred[0]).toBe("anthropic/claude-sonnet-4.6");
  });

  it("single model -> unchanged", () => {
    const models = ["a/x"];
    expect(reorderByCapabilities(models, new Set(["vision"]))).toBe(models);
  });

  it("handleComboChat respects deferred models during capability auto-switch", async () => {
    // 记录实际请求顺序，而不是只检查排序工具的返回值。
    const attempted = [];
    // 第一个候选返回普通非流式成功响应，组合不应继续调用视觉兜底。
    const handleSingleModel = async (body, model) => {
      attempted.push(model);
      return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" } }] }), { status: 200, headers: { "content-type": "application/json" } });
    };
    // 构造带图片的请求，触发既有视觉能力自动切换。
    const body = { stream: false, messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,x" } }] }] };
    // 已被优化器排除的视觉模型通过 deferred 参数传入真实组合入口。
    const response = await handleComboChat({
      body,
      models: ["deepseek/deepseek-chat", "anthropic/claude-sonnet-4.6"],
      optimizerDeferredModels: ["anthropic/claude-sonnet-4.6"],
      handleSingleModel,
      log: { info() {}, warn() {}, debug() {}, error() {} },
      comboName: "optimizer-deferred-test",
      comboStrategy: "fallback",
    });
    // 实际首选必须是可用文本模型，视觉模型仍保留在完整 fallback 中。
    expect(response.status).toBe(200);
    expect(attempted).toEqual(["deepseek/deepseek-chat"]);
  });

  it("纯文本 round-robin 连续三次都不优先调用 deferred 模型", async () => {
    resetComboRotation("round-robin-deferred-test");
    const attempted = [];
    // 所有模型都成功返回，确保组合在首轮就停。
    const handleSingleModel = async (body, model) => {
      attempted.push(model);
      return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" } }] }), { status: 200, headers: { "content-type": "application/json" } });
    };
    const body = { stream: false, messages: [{ role: "user", content: "纯文本问题" }] };
    const comboName = "round-robin-deferred-test";
    const models = ["p/a", "p/b", "p/c"];
    const deferred = ["p/c"];
    // 连续三次纯文本 round-robin；传 stickyLimit=1 让每次请求都切换（默认 5 分钟空闲窗口内会粘住）。
    for (let i = 0; i < 3; i++) {
      const response = await handleComboChat({
        body,
        models,
        optimizerDeferredModels: deferred,
        handleSingleModel,
        log: { info() {}, warn() {}, debug() {}, error() {} },
        comboName,
        comboStrategy: "round-robin",
        comboStickyLimit: 1,
      });
      expect(response.status).toBe(200);
    }
    // 三次首选都应在健康集合 [p/a, p/b] 内轮转，p/c 作为 deferred 只在完整 fallback 尾部。
    expect(attempted).toEqual(["p/a", "p/b", "p/a"]);
    // deferred 模型根本没有作为首选被调用，因为前两次首选都成功。
    expect(attempted).not.toContain("p/c");
    resetComboRotation(comboName);
  });

  it("session pinned 到 deferred 时优先健康候选，而非绑定的 deferred 成员", async () => {
    // 先把 session scheduler 的某模型绑成 pinned（p/c）。
    const { comboSessions } = await import("../../open-sse/services/sessionAffinity.js");
    comboSessions.reset("session-pinned-deferred-test");
    const identity = createRoutingIdentity(
      { metadata: { user_id: JSON.stringify({ session_id: "s-pinned-deferred" }) } },
      null,
      routingCaller("sk-pinned-deferred", null),
    );
    // 直接让 session 把 p/c 绑定进去，模拟旧会话被绑到后来被后置的模型。
    const members = ["p/a", "p/b", "p/c"];
    // 先跑一次，让 pool.cursor 和 binding 初始化，之后手动 commit 绑定到 p/c。
    const plan = comboSessions.plan("session-pinned-deferred-test", identity, members);
    plan.commit("p/c", []);

    const attempted = [];
    const handleSingleModel = async (body, model) => {
      attempted.push(model);
      return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" } }] }), { status: 200, headers: { "content-type": "application/json" } });
    };
    const body = { stream: false, messages: [{ role: "user", content: "纯文本问题" }] };
    const response = await handleComboChat({
      body,
      models: members,
      optimizerDeferredModels: ["p/c"],
      handleSingleModel,
      log: { info() {}, warn() {}, debug() {}, error() {} },
      comboName: "session-pinned-deferred-test",
      comboStrategy: SESSION_ROUND_ROBIN,
      routingIdentity: identity,
    });
    expect(response.status).toBe(200);
    // deferred 分组后 p/c 后置，健康集合 [p/a, p/b] 在前；首选不得是 p/c。
    expect(attempted[0]).not.toBe("p/c");
    expect(["p/a", "p/b"]).toContain(attempted[0]);
    comboSessions.reset("session-pinned-deferred-test");
    resetComboRotation("session-pinned-deferred-test");
  });

  it("全部候选都 deferred 时恢复完整 fallback，保留最终兜底能力", async () => {
    const attempted = [];
    // 故意让首选模型失败一次，验证会继续 fallback 到下一个（此时全部是 deferred）。
    let callIndex = 0;
    const handleSingleModel = async (body, model) => {
      attempted.push(model);
      callIndex++;
      if (callIndex === 1) {
        return new Response(JSON.stringify({ error: { message: "上游 503" } }), { status: 503, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "fallback ok" } }] }), { status: 200, headers: { "content-type": "application/json" } });
    };
    const body = { stream: false, messages: [{ role: "user", content: "纯文本问题" }] };
    const models = ["p/a", "p/b"];
    // 全部 deferred：此时 deferOptimizerModels 会检测到 healthy.length === 0，直接返回 models。
    const response = await handleComboChat({
      body,
      models,
      optimizerDeferredModels: models,
      handleSingleModel,
      log: { info() {}, warn() {}, debug() {}, error() {} },
      comboName: "all-deferred-test",
      comboStrategy: "fallback",
    });
    // 第二轮 fallback 到 p/b 并成功。
    expect(response.status).toBe(200);
    expect(attempted).toEqual(["p/a", "p/b"]);
  });
});
