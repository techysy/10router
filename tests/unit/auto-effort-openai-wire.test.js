// "auto" is not a reasoning_effort enum value on the OpenAI wire (Chat and
// Responses both document none/minimal/low/medium/high/xhigh/max); strict
// upstreams such as OpenRouter answer it with 400 "invalid option". applyThinking
// now leaves the field out for an auto intent and lets the upstream default apply.
// Transports that opted in with `autoEffortPassthrough: true` (codebuddy CN/intl)
// still receive "auto" because their executors map it themselves.
// Spotted in jy02534655's smart-routing series (#232); extracted as its own fix.
import { describe, expect, it } from "vitest";
import { applyThinking, extractThinking } from "../../open-sse/translator/concerns/thinkingUnified.js";
import { translateRequest } from "../../open-sse/translator/index.js";
import { FORMATS } from "../../open-sse/translator/formats.js";
import { CodeBuddyExecutor } from "../../open-sse/executors/codebuddy-cn.js";
import { CodeBuddyIntlExecutor } from "../../open-sse/executors/codebuddy-intl.js";

const NODE = "openai-compatible-chat-test";
const MODEL = "gpt-6.3-astra";
const apply = (targetFormat, model, body, provider) => {
  const out = JSON.parse(JSON.stringify(body));
  applyThinking(targetFormat, model, out, provider);
  return out;
};

describe("auto thinking intent on the OpenAI wire", () => {
  it("omits reasoning_effort for a chat target", () => {
    const out = apply(FORMATS.OPENAI, MODEL, { reasoning_effort: "auto" }, NODE);
    expect(out).not.toHaveProperty("reasoning_effort");
    expect(out).not.toHaveProperty("reasoning");
  });

  it("omits reasoning.effort for a Responses target", () => {
    const out = apply(FORMATS.OPENAI_RESPONSES, MODEL, { reasoning_effort: "auto" }, NODE);
    expect(out).not.toHaveProperty("reasoning");
    expect(out).not.toHaveProperty("reasoning_effort");
  });

  it("OpenRouter GLM (the upstream that answered 400)", () => {
    const out = apply(FORMATS.OPENAI, "z-ai/glm-5.3:free", { reasoning_effort: "auto" }, "openrouter");
    expect(out.reasoning_effort).toBeUndefined();
  });

  it("an OpenAI-shaped client that only turned thinking on is auto too", () => {
    expect(apply(FORMATS.OPENAI, MODEL, { enable_thinking: true }, NODE)).not.toHaveProperty("reasoning_effort");
    expect(apply(FORMATS.OPENAI, MODEL, { thinking: { type: "enabled" } }, NODE)).not.toHaveProperty("reasoning_effort");
  });

  it("survives the full translation pipeline (openai → openai-responses)", () => {
    const out = translateRequest(FORMATS.OPENAI, FORMATS.OPENAI_RESPONSES, MODEL,
      { model: MODEL, messages: [{ role: "user", content: "hi" }], reasoning_effort: "auto", stream: true },
      true, null, NODE, null, [], null, null);
    expect(extractThinking(out)).toBeNull();
    expect(out).not.toHaveProperty("reasoning");
  });

  it("real levels are untouched", () => {
    for (const level of ["low", "medium", "high", "xhigh"]) {
      expect(apply(FORMATS.OPENAI, MODEL, { reasoning_effort: level }, NODE).reasoning_effort).toBe(level);
    }
    expect(apply(FORMATS.OPENAI, MODEL, { reasoning_effort: "none" }, NODE).reasoning_effort).toBe("none");
  });
});

describe("transports that opted in still receive auto", () => {
  it.each(["codebuddy-cn", "codebuddy-intl"])("%s: auto reaches the executor", (provider) => {
    expect(apply(FORMATS.OPENAI, "deepseek-v4-pro", { reasoning_effort: "auto" }, provider).reasoning_effort).toBe("auto");
  });

  it.each([
    ["codebuddy-cn", CodeBuddyExecutor],
    ["codebuddy-intl", CodeBuddyIntlExecutor],
  ])("%s DeepSeek auto still maps to high inside the executor", (provider, Executor) => {
    const body = apply(FORMATS.OPENAI, "deepseek-v4-pro",
      { messages: [{ role: "user", content: "hi" }], reasoning_effort: "auto" }, provider);
    const out = new Executor().transformRequest("deepseek-v4-pro", body, false, {});
    expect(out.reasoning_effort).toBe("high");
  });
});
