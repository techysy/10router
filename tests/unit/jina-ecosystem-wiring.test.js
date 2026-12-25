import { afterEach, describe, expect, it, vi } from "vitest";
import jinaReader from "open-sse/providers/registry/jina-reader.js";
import jinaAi from "open-sse/providers/registry/jina-ai.js";
import { buildSearchRequest } from "open-sse/handlers/search/callers.js";
import { normalizeSearchResponse } from "open-sse/handlers/search/normalizers.js";
import { handleSearchCore } from "open-sse/handlers/search/index.js";
import { handleSystemoneCore } from "open-sse/handlers/systemoneCore.js";
import { AI_PROVIDERS, getProvidersByKind } from "@/shared/constants/providers.js";

const originalFetch = global.fetch;

describe("Jina ecosystem wiring", () => {
  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("wires jina-reader as webFetch + webSearch with jina-ai credentialFallback", () => {
    expect(jinaReader.credentialFallback).toBe("jina-ai");
    expect(jinaReader.serviceKinds).toEqual(expect.arrayContaining(["webFetch", "webSearch"]));
    expect(jinaReader.fetchConfig.method).toBe("POST");
    expect(jinaReader.fetchConfig.probeUrl).toBe("https://api.jina.ai/v1/embeddings");
    expect(jinaReader.searchConfig.baseUrl).toBe("https://s.jina.ai/");
    expect(AI_PROVIDERS["jina-reader"].credentialFallback).toBe("jina-ai");
    expect(getProvidersByKind("webSearch").map((p) => p.id)).toContain("jina-reader");
    expect(getProvidersByKind("webFetch").map((p) => p.id)).toContain("jina-reader");
  });

  it("wires jina-ai with reranker v3/m0 and jina-decision-v1 on systemone lane", () => {
    expect(jinaAi.serviceKinds).toEqual(expect.arrayContaining(["embedding", "rerank", "systemone"]));
    const rerankIds = jinaAi.rerankConfig.models.map((m) => m.id);
    expect(rerankIds).toContain("jina-reranker-v3.5");
    expect(rerankIds).toContain("jina-reranker-v3");
    expect(rerankIds).toContain("jina-reranker-m0");
    expect(rerankIds).toContain("jina-reranker-v2-base-multilingual");
    expect(jinaAi.systemoneConfig.baseUrl).toBe("https://api.jina.ai/v1/decisions");
    expect(jinaAi.models).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "jina-decision-v1", kind: "systemone" }),
      ]),
    );
  });

  it("builds s.jina.ai GET request with Bearer auth, Accept JSON, and allowlisted headers", () => {
    const { url, init } = buildSearchRequest(
      { id: "jina-reader", ...jinaReader.searchConfig },
      {
        query: "jina reader docs",
        token: "jina_key",
        searchType: "web",
        maxResults: 5,
        domainFilter: ["jina.ai", "-reddit.com"],
        providerOptions: {
          engine: "browser",
          timeout: 300,
          token_budget: 250000,
          no_cache: true,
        },
      },
    );

    const parsed = new URL(url);
    expect(`${parsed.origin}${parsed.pathname}`).toBe("https://s.jina.ai/");
    expect(parsed.searchParams.get("q")).toBe("jina reader docs");
    expect(init.method).toBe("GET");
    expect(init.headers.Authorization).toBe("Bearer jina_key");
    expect(init.headers.Accept).toBe("application/json");
    expect(init.headers["X-Site"]).toBe("jina.ai");
    expect(init.headers["X-Engine"]).toBe("browser");
    expect(init.headers["X-Timeout"]).toBe("180");
    expect(init.headers["X-Token-Budget"]).toBe("200000");
    expect(init.headers["X-No-Cache"]).toBe("true");
  });

  it("refuses to build s.jina.ai request without an API key", () => {
    expect(() =>
      buildSearchRequest(
        { id: "jina-reader", ...jinaReader.searchConfig },
        { query: "test", token: undefined, searchType: "web", maxResults: 5 },
      ),
    ).toThrow(/Jina Search requires an API key/);
  });

  it("normalizes Jina search envelope and captures real token usage", async () => {
    const payload = {
      code: 200,
      status: 20000,
      data: [
        {
          title: "Jina Docs",
          url: "https://jina.ai/reader",
          description: "Reader API docs",
          content: "# Reader\nConvert URL to markdown",
          publishedTime: "2026-12-01T00:00:00Z",
          usage: { tokens: 10000 },
        },
      ],
    };

    const normalized = normalizeSearchResponse("jina-reader", payload, "jina", "web");
    expect(normalized.results).toHaveLength(1);
    expect(normalized.results[0]).toMatchObject({
      title: "Jina Docs",
      url: "https://jina.ai/reader",
      snippet: "Reader API docs",
      published_at: "2026-12-01T00:00:00Z",
      content: { format: "markdown", text: "# Reader\nConvert URL to markdown" },
    });

    global.fetch = vi.fn().mockResolvedValueOnce(
      new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "Content-Type": "application/json", "x-usage-tokens": "10240" },
      }),
    );

    const res = await handleSearchCore({
      body: { query: "jina" },
      provider: jinaReader,
      providerConfig: jinaReader.searchConfig,
      credentials: { apiKey: "jina_key" },
    });
    expect(res.success).toBe(true);
    expect(res.tokenUsage).toEqual({ prompt_tokens: 10240, completion_tokens: 0, total_tokens: 10240 });
    expect(res.data.usage.tokens).toBe(10240);
  });

  it("normalizes prompt_tokens/total_tokens usage for jina-decision-v1 in systemoneCore", async () => {
    global.fetch = vi.fn().mockResolvedValueOnce(
      new Response(JSON.stringify({
        model: "jina-decision-v1",
        answers: { ok: { noul: 0.92 } },
        usage: { prompt_tokens: 55, completion_tokens: 0, total_tokens: 55 },
      }), { status: 200, headers: { "Content-Type": "application/json" } }),
    );

    const res = await handleSystemoneCore({
      body: {
        state: "hello",
        questions: { ok: { type: "noul", instructions: "Is it ok?" } },
      },
      modelInfo: { provider: "jina-ai", model: "jina-decision-v1" },
      credentials: { apiKey: "jina_key" },
    });

    expect(res.success).toBe(true);
    expect(res.usage).toEqual({ prompt_tokens: 55, completion_tokens: 0 });
    const [targetUrl, init] = global.fetch.mock.calls[0];
    expect(targetUrl).toBe("https://api.jina.ai/v1/decisions");
    expect(init.headers.Authorization).toBe("Bearer jina_key");
  });
});
