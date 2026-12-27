// #231: the dashboard "Thinking: X" picker (settings.providerThinking) is a DEFAULT.
// It fills in a level only when the request carries no thinking intent of its own.
// The guard used to check body.reasoning_effort alone, so a client that stated its
// level in any other shape (Responses reasoning.effort, Gemini thinkingConfig,
// Qwen enable_thinking) had it replaced by the picker — an explicit OFF included.
// On the wire: "model(level)" suffix > client's own intent > picker > upstream default.
import { describe, expect, it } from "vitest";
import { applyProviderThinkingDefault, extractThinking } from "../../open-sse/translator/concerns/thinkingUnified.js";
import { translateRequest } from "../../open-sse/translator/index.js";
import { FORMATS } from "../../open-sse/translator/formats.js";

const NODE = "openai-compatible-chat-test";
const MODEL = "gpt-6.3-astra";
const HIGH = { mode: "high" };
const base = () => ({ messages: [{ role: "user", content: "hi" }], stream: true });

// chatCore's order: provider default → translateRequest → the request line reads
// extractThinking(translatedBody). Returns what the request line would print.
const wireIntent = (clientBody, { model = MODEL, target = FORMATS.OPENAI_RESPONSES, picker = HIGH } = {}) => {
  const body = applyProviderThinkingDefault({ ...clientBody, model }, picker);
  const out = translateRequest(FORMATS.OPENAI, target, model, body, true, null, NODE, null, [], null, null);
  return extractThinking(out);
};

describe("provider Thinking picker is a default, not an override (#231)", () => {
  it("leaves the client's own reasoning_effort alone when the model name is bare", () => {
    expect(wireIntent({ ...base(), reasoning_effort: "medium" })).toEqual({ mode: "level", level: "medium" });
  });

  it("fills in the picked level when the request states no thinking intent", () => {
    expect(wireIntent(base())).toEqual({ mode: "level", level: "high" });
  });

  it("the model(level) suffix still beats a client-sent level", () => {
    expect(wireIntent({ ...base(), reasoning_effort: "medium" }, { model: `${MODEL}(high)` })).toEqual({ mode: "level", level: "high" });
  });

  it("auto sends nothing when the client states no thinking intent", () => {
    expect(wireIntent(base(), { picker: { mode: "auto" } })).toBeNull();
    expect(wireIntent(base(), { picker: null })).toBeNull();
  });

  it("Responses-shape reasoning.effort from the client is honored", () => {
    expect(wireIntent({ ...base(), reasoning: { effort: "medium" } })).toEqual({ mode: "level", level: "medium" });
  });

  it("Gemini-shape thinkingConfig.thinkingLevel from the client is honored", () => {
    expect(wireIntent({ ...base(), generationConfig: { thinkingConfig: { thinkingLevel: "low" } } })).toEqual({ mode: "level", level: "low" });
  });

  it("Claude-shape output_config.effort from the client is honored", () => {
    expect(wireIntent({ ...base(), output_config: { effort: "low" } })).toEqual({ mode: "level", level: "low" });
  });

  it("an explicit OFF is never switched back on", () => {
    expect(wireIntent({ ...base(), enable_thinking: false })).toEqual({ mode: "none" });
    expect(wireIntent({ ...base(), thinking: { type: "disabled" } })).toEqual({ mode: "none" });
    expect(wireIntent({ ...base(), reasoning_effort: "none" })).toEqual({ mode: "none" });
  });

  it("an explicit OFF survives a chat (non-responses) target too", () => {
    expect(wireIntent({ ...base(), enable_thinking: false }, { target: FORMATS.OPENAI })).toEqual({ mode: "none" });
  });

  it("a client that only says 'on' without a level gets no level from the picker either", () => {
    // "auto" is not sent on the OpenAI wire (auto-effort-openai-wire.test.js), so the
    // request carries no effort at all and the upstream default applies.
    expect(wireIntent({ ...base(), enable_thinking: true })).toBeNull();
    expect(wireIntent({ ...base(), enable_thinking: true }, { picker: { mode: "auto" } })).toBeNull();
  });

  it("on/off modes no longer replace a client-sent level", () => {
    expect(wireIntent({ ...base(), reasoning_effort: "low" }, { picker: { mode: "on" } })).toEqual({ mode: "level", level: "low" });
    expect(wireIntent({ ...base(), reasoning_effort: "low" }, { picker: { mode: "off" } })).toEqual({ mode: "level", level: "low" });
  });

  it("off still applies to a request with no thinking intent", () => {
    expect(wireIntent(base(), { picker: { mode: "off" } })).toEqual({ mode: "none" });
  });
});

describe("applyProviderThinkingDefault (pure)", () => {
  it("returns the very same object when there is nothing to fill in", () => {
    const b = base();
    expect(applyProviderThinkingDefault(b, null)).toBe(b);
    expect(applyProviderThinkingDefault(b, { mode: "auto" })).toBe(b);
    expect(applyProviderThinkingDefault(b, {})).toBe(b);
    const stated = { ...b, reasoning: { effort: "low" } };
    expect(applyProviderThinkingDefault(stated, HIGH)).toBe(stated);
    expect(applyProviderThinkingDefault(null, HIGH)).toBeNull();
  });

  it("a level is written as reasoning_effort; on/off as the extended thinking type", () => {
    expect(applyProviderThinkingDefault(base(), HIGH)).toMatchObject({ reasoning_effort: "high" });
    expect(applyProviderThinkingDefault(base(), { mode: "off" })).toMatchObject({ thinking: { type: "disabled" } });
    expect(applyProviderThinkingDefault(base(), { mode: "on" })).toMatchObject({ thinking: { type: "enabled" } });
  });

  it("does not mutate the caller's body", () => {
    const b = base();
    applyProviderThinkingDefault(b, HIGH);
    expect(b).not.toHaveProperty("reasoning_effort");
  });
});
