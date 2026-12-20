/**
 * #223 — Qoder adapter parameters: the converted request's thinking knobs
 * (qwen dialect's enable_thinking / thinking_budget), temperature, stop, etc.
 * used to be dropped — only max_tokens reached agent_chat_generation. The
 * official client field names are now used (thinking_budget →
 * reasoning_budget_tokens) and the selected context window tier is sent as
 * context_length (from model_config.context_config).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const qoderModelConfig = vi.hoisted(() => ({ current: null }));

vi.mock("open-sse/utils/proxyFetch.js", () => ({
  // buildQoderRequestBody asks getQoderModelConfig first; the catalog fetch
  // path is mocked to a live-looking catalog so the real getQoderModelConfig
  // returns the test's qfmodel entry (with context_config).
  proxyAwareFetch: async () => ({
    ok: true,
    status: 200,
    json: async () => ({ chat: qoderModelConfig.current ? [qoderModelConfig.current] : [] }),
  }),
}));

const { clearQoderCatalog } = await import("../../open-sse/services/qoderModels.js");
const { __test__ } = await import("../../open-sse/executors/qoder.js");
const { buildQoderRequestBody } = __test__;

const QFMODEL = {
  key: "qfmodel",
  display_name: "Qwen3.8-Flash",
  is_reasoning: true,
  max_output_tokens: 65536,
  max_input_tokens: 180000,
  context_config: [
    { context_length: 200000, is_default: true },
    { context_length: 400000 },
    { context_length: 1000000 },
  ],
};

let seq = 0;
const creds = () => {
  seq += 1;
  return { provider: "qoder-cn", accessToken: "dt-test", providerSpecificData: { userId: `u-${seq}` } };
};
const body = (extra = {}) => ({
  model: "qfmodel",
  max_tokens: 32768,
  messages: [{ role: "user", content: "hi" }],
  ...extra,
});

beforeEach(() => {
  qoderModelConfig.current = QFMODEL;
  clearQoderCatalog();
});

describe("Qoder buildQoderRequestBody parameters (#223)", () => {
  it("maps qwen-dialect thinking_budget to the official reasoning_budget_tokens name", async () => {
    const { payload } = await buildQoderRequestBody({
      model: "qfmodel",
      body: body({ enable_thinking: true, thinking_budget: 24576 }),
      credentials: creds(),
    });
    expect(payload.parameters.max_tokens).toBe(32768);
    expect(payload.parameters.enable_thinking).toBe(true);
    expect(payload.parameters.reasoning_budget_tokens).toBe(24576);
    expect(payload.parameters.thinking_budget).toBeUndefined();
  });

  it("forwards temperature, top_p, top_k, stop, tool_choice, reasoning_effort, preserve_thinking", async () => {
    const { payload } = await buildQoderRequestBody({
      model: "qfmodel",
      body: body({
        temperature: 0.3,
        top_p: 0.9,
        top_k: 40,
        stop: ["\n\n"],
        tool_choice: { type: "function", function: { name: "read_file" } },
        reasoning_effort: "high",
        preserve_thinking: true,
      }),
      credentials: creds(),
    });
    expect(payload.parameters).toMatchObject({
      temperature: 0.3,
      top_p: 0.9,
      top_k: 40,
      stop: ["\n\n"],
      tool_choice: { type: "function", function: { name: "read_file" } },
      reasoning_effort: "high",
      preserve_thinking: true,
    });
  });

  it("omits knobs the request did not set (parameters stays {max_tokens, context_length})", async () => {
    const { payload } = await buildQoderRequestBody({ model: "qfmodel", body: body(), credentials: creds() });
    expect(payload.parameters).toEqual({ max_tokens: 32768, context_length: 200000 });
  });

  it("sends context_length from model_config.context_config: the smallest tier that fits", async () => {
    const { payload } = await buildQoderRequestBody({ model: "qfmodel", body: body(), credentials: creds() });
    // A short request fits the 200K tier (the model's is_default tier).
    expect(payload.parameters.context_length).toBe(200000);
  });

  it("grows context_length to the next tier when the request outgrows the smaller one", async () => {
    // ~1.2M chars of prompt → ~300K tokens + 32K output: fits 400K, not 200K.
    const long = body({
      messages: [{ role: "user", content: "x".repeat(1_200_000) }],
    });
    const { payload } = await buildQoderRequestBody({ model: "qfmodel", body: long, credentials: creds() });
    expect(payload.parameters.context_length).toBe(400000);
  });

  it("uses the largest tier when the request outgrows every published tier", async () => {
    const huge = body({ messages: [{ role: "user", content: "x".repeat(5_000_000) }] });
    const { payload } = await buildQoderRequestBody({ model: "qfmodel", body: huge, credentials: creds() });
    expect(payload.parameters.context_length).toBe(1000000);
  });

  it("omits context_length when model_config publishes no context_config tiers", async () => {
    qoderModelConfig.current = { ...QFMODEL, context_config: undefined };
    const { payload } = await buildQoderRequestBody({ model: "qfmodel", body: body(), credentials: creds() });
    expect(payload.parameters.context_length).toBeUndefined();
    expect(payload.parameters).toEqual({ max_tokens: 32768 });
  });

  it("accepts the camelCase contextLength spelling too", async () => {
    qoderModelConfig.current = {
      ...QFMODEL,
      context_config: [{ contextLength: 200000, isDefault: true }, { contextLength: 1000000 }],
    };
    const { payload } = await buildQoderRequestBody({
      model: "qfmodel",
      body: body({ max_tokens: 400000 }),
      credentials: creds(),
    });
    expect(payload.parameters.context_length).toBe(200000);
  });
});
