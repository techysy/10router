/**
 * #224 — Claude-shaped requests to a native Anthropic Messages target must not
 * carry the OpenAI-style `reasoning_effort`: opencode-go's /v1/messages
 * answers 400 "reasoning_effort: requires a native Anthropic Messages target"
 * and the whole call fails. The level has to travel in Anthropic's own shape
 * (thinking:{type:"enabled",budget_tokens:N}).
 *
 * Scope: the transports that declare `nativeAnthropicThinking` in the registry.
 * The official DeepSeek Anthropic endpoint tolerates reasoning_effort today
 * (200 in 1.8.8) and keeps its current wire — the fix must not disturb it.
 *
 * JSX cannot be imported by vitest in this repo, but this is plain JS: the
 * translator runs here.
 */
import { describe, it, expect } from "vitest";
import "../translator/registerAll.js";
import { translateRequest } from "../../open-sse/translator/index.js";
import { FORMATS } from "../../open-sse/translator/formats.js";
import REGISTRY from "../../open-sse/providers/registry/index.js";

const MODEL = "deepseek-v4.1-flash";

const claudeTo = (provider, body, model = MODEL) =>
  translateRequest(
    FORMATS.CLAUDE,
    FORMATS.CLAUDE,
    model,
    JSON.parse(JSON.stringify(body)),
    true,
    { apiKey: "sk-test" },
    provider,
    null,
    [],
    null,
    "claude",
  );

const openaiTo = (provider, body, model = MODEL) =>
  translateRequest(
    FORMATS.OPENAI,
    FORMATS.CLAUDE,
    model,
    JSON.parse(JSON.stringify(body)),
    true,
    { apiKey: "sk-test" },
    provider,
    null,
    [],
    null,
    "openai",
  );

describe("Anthropic Messages target: no OpenAI-style reasoning_effort (#224)", () => {
  it("the opencode-go /v1/messages transport declares native Anthropic thinking", () => {
    const entry = REGISTRY.find((r) => r.id === "opencode-go");
    const claude = entry.transports.find((t) => t.format === "claude");
    expect(claude.baseUrl).toContain("/v1/messages");
    expect(claude.nativeAnthropicThinking).toBe(true);
  });

  it("keeps the client's explicit thinking.budget_tokens as the Anthropic budget", () => {
    const out = claudeTo("opencode-go", {
      model: MODEL,
      max_tokens: 4096,
      messages: [{ role: "user", content: "hi" }],
      thinking: { type: "enabled", budget_tokens: 1024 },
    });
    expect(out.thinking).toEqual({ type: "enabled", budget_tokens: 1024 });
    expect(out.reasoning_effort).toBeUndefined();
  });

  it("turns output_config.effort into a budget instead of reasoning_effort", () => {
    const out = claudeTo("opencode-go", {
      model: MODEL,
      max_tokens: 4096,
      messages: [{ role: "user", content: "hi" }],
      output_config: { effort: "high" },
    });
    expect(out.reasoning_effort).toBeUndefined();
    expect(out.thinking.type).toBe("enabled");
    expect(out.thinking.budget_tokens).toBeGreaterThan(0);
  });

  it("clamps the budget below max_tokens (Anthropic needs max_tokens > budget_tokens)", () => {
    const out = claudeTo("opencode-go", {
      model: MODEL,
      max_tokens: 2048,
      messages: [{ role: "user", content: "hi" }],
      output_config: { effort: "high" },
    });
    expect(out.thinking.budget_tokens).toBeLessThan(out.max_tokens);
    expect(out.thinking.budget_tokens).toBeGreaterThanOrEqual(1024);
  });

  it("drops the thinking field when max_tokens leaves no room for a legal budget", () => {
    const out = claudeTo("opencode-go", {
      model: MODEL,
      max_tokens: 1024,
      messages: [{ role: "user", content: "hi" }],
      output_config: { effort: "high" },
    });
    expect(out.thinking).toBeUndefined();
    expect(out.reasoning_effort).toBeUndefined();
  });

  it("leaves thinking disabled alone", () => {
    const out = claudeTo("opencode-go", {
      model: MODEL,
      max_tokens: 4096,
      messages: [{ role: "user", content: "hi" }],
      thinking: { type: "disabled" },
    });
    expect(out.thinking).toEqual({ type: "disabled" });
    expect(out.reasoning_effort).toBeUndefined();
  });

  it("an OpenAI-shaped client routed to the same Anthropic target also loses reasoning_effort", () => {
    const out = openaiTo("opencode-go", {
      model: MODEL,
      max_tokens: 4096,
      messages: [{ role: "user", content: "hi" }],
      reasoning_effort: "high",
    });
    expect(out.reasoning_effort).toBeUndefined();
    expect(out.thinking.type).toBe("enabled");
  });

  it("the OpenAI-shaped exit keeps reasoning_effort unchanged", () => {
    const out = translateRequest(
      FORMATS.OPENAI,
      FORMATS.OPENAI,
      MODEL,
      { model: MODEL, messages: [{ role: "user", content: "hi" }], reasoning_effort: "high" },
      true,
      { apiKey: "sk-test" },
      "opencode-go",
      null,
      [],
      null,
      "openai",
    );
    expect(out.reasoning_effort).toBe("high");
  });

  it("the official DeepSeek Anthropic endpoint keeps its current wire", () => {
    // api.deepseek.com/anthropic/v1/messages accepts reasoning_effort today
    // (200 in 1.8.8) — that channel is not declared nativeAnthropicThinking,
    // so the fix must not change it.
    const entry = REGISTRY.find((r) => r.id === "deepseek");
    const claude = entry.transports.find((t) => t.format === "claude");
    expect(claude.nativeAnthropicThinking).toBeUndefined();

    const out = openaiTo("deepseek", {
      model: MODEL,
      max_tokens: 4096,
      messages: [{ role: "user", content: "hi" }],
      reasoning_effort: "high",
    });
    expect(out.reasoning_effort).toBe("high");
  });
});
