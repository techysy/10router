// issue #187 + issue #186: combo member-failure semantics.
//
// #187 — a 413 / overflow-worded 400 means "this member cannot hold the request":
// the round must move on to the next member (switchMember hint from
// checkFallbackError) instead of ending, while the account layer stays untouched.
// A request-scoped 4xx that is NOT about volume/context still ends the round —
// no member can take a malformed body either.
//
// #186 — when every member fails, the final status must come from the LAST
// attempt (lastStatus follows lastError), and the gateway's own
// "No active credentials for provider: <id>" body must classify as 503
// (retryable) instead of leaking the first attempt's 402 into clients that
// then crawl through slow quota retries.
import { describe, expect, it, vi } from "vitest";
import { handleComboChat } from "../../open-sse/services/combo.js";

const logger = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });
const fail = (status, message) => new Response(JSON.stringify({ error: { message } }), {
  status,
  headers: { "content-type": "application/json" },
});
const ok = (content) => new Response(JSON.stringify({
  choices: [{ message: { content }, finish_reason: "stop" }],
}), {
  status: 200,
  headers: { "content-type": "application/json" },
});

describe("combo member switch on volume/context overflow (issue #187)", () => {
  it("moves to the next member when a member answers 413 request entity too large", async () => {
    const log = logger();
    const handleSingleModel = vi.fn()
      .mockResolvedValueOnce(fail(413, "[413]: request entity too large, check bodyParser config"))
      .mockResolvedValueOnce(ok("Fits in member 2"));

    const result = await handleComboChat({
      body: { messages: [] },
      models: ["meoo/qwen3.8-flash", "dumate/glm-53-flash"],
      handleSingleModel,
      log,
      autoSwitch: false,
    });

    expect(handleSingleModel).toHaveBeenCalledTimes(2);
    expect(result.status).toBe(200);
    const body = await result.json();
    expect(body.choices[0].message.content).toBe("Fits in member 2");
  });

  it("moves on for an overflow-worded 400 as well", async () => {
    const log = logger();
    const handleSingleModel = vi.fn()
      .mockResolvedValueOnce(fail(400, "[11115] prompt is too long: 100001 tokens > 100000 maximum"))
      .mockResolvedValueOnce(ok("Taken by member 2"));

    const result = await handleComboChat({
      body: { messages: [] },
      models: ["codebuddy-cn/glm-5.3-flash", "dumate/glm-53-flash"],
      handleSingleModel,
      log,
      autoSwitch: false,
    });

    expect(handleSingleModel).toHaveBeenCalledTimes(2);
    expect(result.status).toBe(200);
    const body = await result.json();
    expect(body.choices[0].message.content).toBe("Taken by member 2");
  });

  it("moves to the next member when a member answers 406 model_not_supported", async () => {
    const log = logger();
    const handleSingleModel = vi.fn()
      .mockResolvedValueOnce(fail(406, "model_not_supported"))
      .mockResolvedValueOnce(ok("Handled by sibling"));

    const result = await handleComboChat({
      body: { messages: [] },
      models: ["autoclaw-cn/zai_auto", "cbai/deepseek-v4.1-flash"],
      handleSingleModel,
      log,
      autoSwitch: false,
    });

    expect(handleSingleModel).toHaveBeenCalledTimes(2);
    expect(result.status).toBe(200);
    const body = await result.json();
    expect(body.choices[0].message.content).toBe("Handled by sibling");
  });

  it("matches provider-scoped ERROR_RULES when combo stores provider aliases (cbai/...)", async () => {
    const log = logger();
    // codebuddy-intl rule: "conversation id missing" → channelScope:true, shouldFallback:true
    const handleSingleModel = vi.fn()
      .mockResolvedValueOnce(fail(400, "conversation id missing"))
      .mockResolvedValueOnce(ok("Fallback after alias rule"));

    const result = await handleComboChat({
      body: { messages: [] },
      models: ["cbai/deepseek-v4.1-flash", "dumate/glm-53-flash"],
      handleSingleModel,
      log,
      autoSwitch: false,
    });

    expect(handleSingleModel).toHaveBeenCalledTimes(2);
    expect(result.status).toBe(200);
  });

  it("still ends the round for a request-scoped 400 that is not about overflow", async () => {
    const log = logger();
    const handleSingleModel = vi.fn()
      .mockResolvedValueOnce(fail(400, "invalid request body: missing model"));

    const result = await handleComboChat({
      body: { messages: [] },
      models: ["a/m1", "b/m2"],
      handleSingleModel,
      log,
      autoSwitch: false,
    });

    expect(handleSingleModel).toHaveBeenCalledTimes(1);
    expect(result.status).toBe(400);
    expect(log.warn).toHaveBeenCalledWith("COMBO", expect.stringContaining("failed (no fallback)"), expect.anything());
  });
});

describe("combo all-failed status/body coherence (issue #186 / P1-7)", () => {
  it("reports 503, not the first attempt's 402, when the last member has no active credentials", async () => {
    const log = logger();
    const handleSingleModel = vi.fn()
      .mockResolvedValueOnce(fail(402, "Insufficient balance: quota exceeded for this account"))
      .mockResolvedValueOnce(fail(429, "rate limit reached, try again later"))
      .mockResolvedValueOnce(fail(404, "No active credentials for provider: cbai"));

    const result = await handleComboChat({
      body: { messages: [] },
      models: ["autoclaw-cn/zai_glm-5.3-flash", "cbcn/glm-5.3-flash", "cbai/glm-5.3-flash"],
      handleSingleModel,
      log,
      autoSwitch: false,
    });

    // 全失败统一 503 + combo_unavailable + Retry-After。
    expect(result.status).toBe(503);
    expect(result.headers.get("retry-after")).toMatch(/^\d+$/);
    const body = await result.json();
    expect(body.error.code).toBe("combo_unavailable");
    expect(body.error.message).toContain("No active credentials for provider: cbai");
    // 按错误类别汇总摘要，而不是只保留最后一个成员的状态码。
    expect(body.error.message).toContain("quota: autoclaw-cn/zai_glm-5.3-flash(402)");
    expect(body.error.message).toContain("rate_limit: cbcn/glm-5.3-flash(429)");
    expect(body.error.message).toContain("credentials: cbai/glm-5.3-flash(404)");
  });

  it("unifies all-failed status to 503 instead of letting the last attempt's status win", async () => {
    // 413 switches member (issue #187); the last attempt is a plain 404.
    // P1-7: 全失败统一返回 503，并在摘要里保留每个成员的真实状态码与最后错误。
    const log = logger();
    const handleSingleModel = vi.fn()
      .mockResolvedValueOnce(fail(413, "request entity too large"))
      .mockResolvedValueOnce(fail(404, "model not available"));

    const result = await handleComboChat({
      body: { messages: [] },
      models: ["a/m1", "b/m2"],
      handleSingleModel,
      log,
      autoSwitch: false,
    });

    expect(result.status).toBe(503);
    expect(result.headers.get("retry-after")).toMatch(/^\d+$/);
    const body = await result.json();
    expect(body.error.code).toBe("combo_unavailable");
    expect(body.error.message).toContain("model not available");
    expect(body.error.message).toContain("client_error: a/m1(413), b/m2(404)");
  });
});
