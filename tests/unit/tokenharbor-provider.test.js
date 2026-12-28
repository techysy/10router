import { describe, expect, it } from "vitest";

import REGISTRY from "../../open-sse/providers/registry/index.js";
import { PROVIDERS, PROVIDER_MODELS } from "../../open-sse/providers/index.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";
import { getExecutor } from "../../open-sse/executors/index.js";
import { DefaultExecutor } from "../../open-sse/executors/default.js";

describe("Token Harbor provider", () => {
  const entry = REGISTRY.find((e) => e.id === "tokenharbor");

  it("is registered as an OpenAI-compatible apikey provider", () => {
    expect(entry).toBeDefined();
    expect(entry.category).toBe("apikey");
    expect(entry.authType).toBe("apikey");
    expect(entry.alias).toBe("tokenharbor");
    expect(entry.aliases).toContain("th");
  });

  it("rotates apiKeyUrl across the four invite links", () => {
    const expected = new Set([
      "https://tokenharbor.ai/login?invite=TH-JFJA-7PRV",
      "https://tokenharbor.ai/login?invite=TH-UW2P-JTLZ",
      "https://tokenharbor.ai/login?invite=TH-DTGU-G3LV",
      "https://tokenharbor.ai/login?invite=TH-AQKD-NBZC",
    ]);
    const seen = new Set();
    for (let i = 0; i < 64; i++) {
      const url = entry.display.notice.apiKeyUrl;
      expect(expected.has(url)).toBe(true);
      seen.add(url);
    }
    expect(seen.size).toBeGreaterThan(1);
  });

  it("points at the verified OpenAI-compatible base URL", () => {
    expect(PROVIDERS.tokenharbor.baseUrl).toBe("https://tokenharbor.ai/v1/chat/completions");
    expect(PROVIDERS.tokenharbor.validateUrl).toBe("https://tokenharbor.ai/v1/models");
    // transport.format defaults to "openai" via the shared provider default
    expect(PROVIDERS.tokenharbor.format).toBe("openai");
  });

  it("declares no provider-wide thinkingFormat so each model resolves its own", () => {
    // Token Harbor forwards bodies verbatim. A provider-wide thinkingFormat
    // would override capabilities.js and force one wire format (e.g.
    // claude-adaptive) onto every model, which an OpenAI endpoint rejects.
    expect(PROVIDERS.tokenharbor.thinkingFormat).toBeUndefined();
  });

  it("enables dynamic model discovery and passthrough", () => {
    expect(entry.passthroughModels).toBe(true);
    expect(entry.modelsFetcher).toMatchObject({
      url: "https://tokenharbor.ai/v1/models",
      type: "openai",
    });
  });

  it("exposes the refreshed bare (unprefixed) catalog with free models anchored first", () => {
    const ids = (PROVIDER_MODELS.tokenharbor || []).map((m) => m.id);
    expect(ids.length).toBe(31);
    expect(ids[0]).toBe("deepseek-v4.1-flash:free");
    expect(ids[1]).toBe("mimo-v2.6-flash:free");
    expect(ids).toContain("claude-opus-5.6");
    expect(ids).toContain("claude-sonnet-5.6");
    expect(ids).toContain("claude-haiku-5.5");
    expect(ids).toContain("gpt-6.3-astra");
    expect(ids).toContain("gpt-6.2-sol");
    expect(ids).toContain("minimax-m4");
    expect(ids).toContain("qwen4-max");
    // Token Harbor does not prefix ids by upstream vendor
    expect(ids.every((id) => !id.includes("/"))).toBe(true);
  });

  it("keeps exact specs for the free tier and dot-version Claude Haiku 5.5", () => {
    expect(getCapabilitiesForModel("tokenharbor", "claude-haiku-5.5")).toMatchObject({
      vision: true,
      reasoning: true,
      thinkingFormat: "claude-adaptive",
      contextWindow: 1000000,
      maxOutput: 128000,
    });
    expect(getCapabilitiesForModel("tokenharbor", "claude-haiku-5.5:free")).toMatchObject({
      vision: true,
      reasoning: true,
      thinkingFormat: "claude-adaptive",
      contextWindow: 1000000,
      maxOutput: 128000,
    });
    expect(getCapabilitiesForModel("tokenharbor", "mimo-v2.6-flash:free")).toMatchObject({
      vision: true,
      contextWindow: 1048576,
      maxOutput: 128000,
    });
  });

  it("routes through the shared DefaultExecutor (no custom adapter)", () => {
    expect(getExecutor("tokenharbor")).toBeInstanceOf(DefaultExecutor);
  });

  it("resolves per-model capabilities from the shared tables", () => {
    // Bare ids must still reach the canonical family patterns.
    expect(getCapabilitiesForModel("tokenharbor", "claude-opus-5.5")).toMatchObject({
      vision: true,
      reasoning: true,
      thinkingFormat: "claude-adaptive",
    });
    expect(getCapabilitiesForModel("tokenharbor", "gpt-6-astra")).toMatchObject({
      reasoning: true,
      thinkingFormat: "openai",
    });
    // The :free suffix must not drag the model onto the generic DeepSeek
    // pattern's V3-era windows.
    expect(getCapabilitiesForModel("tokenharbor", "deepseek-v4.1-flash:free")).toMatchObject({
      vision: true,
      reasoning: true,
      thinkingFormat: "deepseek",
      contextWindow: 1048576,
      maxOutput: 128000,
    });
  });

  it("does not invent capabilities for an uncatalogued model", () => {
    // Vision/reasoning must not be blanket-granted across the provider.
    const caps = getCapabilitiesForModel("tokenharbor", "some-unknown-model-x");
    expect(caps.vision).toBe(false);
    expect(caps.reasoning).toBe(false);
    expect(caps.thinkingFormat).toBeNull();
  });

  it("keeps every registry id unique after adding tokenharbor", () => {
    const ids = REGISTRY.map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
