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

describe("combo all-failed status/body coherence (issue #186)", () => {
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

    expect(result.status).toBe(503);
    const body = await result.json();
    expect(body.error.message).toContain("No active credentials for provider: cbai");
  });

  it("final status comes from the last attempt, not the first", async () => {
    // 413 switches member (issue #187); the last attempt is a plain 404. Before
    // lastStatus followed lastError, the round answered with the FIRST
    // attempt's 413 while the body described the 404.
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

    expect(result.status).toBe(404);
    const body = await result.json();
    expect(body.error.message).toContain("model not available");
  });
});
