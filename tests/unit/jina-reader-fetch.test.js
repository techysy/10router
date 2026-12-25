import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleFetchCore } from "../../open-sse/handlers/fetch/index.js";

const originalFetch = global.fetch;

describe("Jina Reader fetch", () => {
  beforeEach(() => {
    global.fetch = vi.fn();
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("uses Jina's JSON POST API instead of embedding the URL in the path", async () => {
    global.fetch.mockResolvedValueOnce(new Response([
      "Title: Example page",
      "",
      "URL Source: https://example.com/article",
      "",
      "Markdown Content:",
      "Hello",
    ].join("\n")));

    const result = await handleFetchCore({
      url: "https://example.com/article",
      format: "markdown",
      provider: "jina-reader",
      providerConfig: { timeoutMs: 30000 },
      credentials: { apiKey: "jina-test-key" },
    });

    expect(result.success).toBe(true);
    expect(result.data.title).toBe("Example page");
    expect(global.fetch).toHaveBeenCalledTimes(1);

    const [requestUrl, init] = global.fetch.mock.calls[0];
    expect(requestUrl).toBe("https://r.jina.ai/");
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({
      "content-type": "application/json",
      accept: "application/json",
      authorization: "Bearer jina-test-key",
    });
    expect(JSON.parse(init.body)).toEqual({ url: "https://example.com/article" });
  });

  it("parses Jina JSON envelope and exposes real token usage", async () => {
    global.fetch.mockResolvedValueOnce(new Response(JSON.stringify({
      code: 200,
      status: 20000,
      data: {
        url: "https://example.com/final",
        title: "JSON Title",
        content: "# Body",
        publishedTime: "2026-12-20T00:00:00Z",
        usage: { tokens: 432 },
      },
    }), { status: 200, headers: { "Content-Type": "application/json" } }));

    const result = await handleFetchCore({
      url: "https://example.com/start",
      format: "markdown",
      provider: "jina-reader",
      providerConfig: { timeoutMs: 30000 },
      credentials: { apiKey: "jina-test-key" },
    });

    expect(result.success).toBe(true);
    expect(result.data.url).toBe("https://example.com/final");
    expect(result.data.title).toBe("JSON Title");
    expect(result.data.content.text).toBe("# Body");
    expect(result.data.metadata.published_at).toBe("2026-12-20T00:00:00Z");
    expect(result.data.usage.tokens).toBe(432);
    expect(result.tokenUsage).toEqual({ prompt_tokens: 432, completion_tokens: 0, total_tokens: 432 });
  });

  it("maps allowlisted Jina headers and drops unknown/sensitive options", async () => {
    global.fetch.mockResolvedValueOnce(new Response(JSON.stringify({
      data: { url: "https://example.com", title: "T", content: "ok" },
    }), { status: 200, headers: { "Content-Type": "application/json", "x-usage-tokens": "123" } }));

    const result = await handleFetchCore({
      url: "https://example.com",
      provider: "jina-reader",
      providerConfig: { timeoutMs: 30000, maxTokenBudget: 100000 },
      credentials: { apiKey: "jina-test-key" },
      providerOptions: {
        engine: "browser",
        return_format: "html",
        timeout: 999,
        token_budget: 999999,
        page: "1-3",
        target_selector: "article",
        wait_for_selector: ".loaded",
        remove_selector: "nav",
        retain_images: "none",
        retain_links: "openai",
        with_links_summary: "all",
        no_cache: true,
        cookie: "evil=1",
        proxy_url: "http://127.0.0.1:8080",
      },
    });

    expect(result.success).toBe(true);
    expect(result.tokenUsage).toEqual({ prompt_tokens: 123, completion_tokens: 0, total_tokens: 123 });
    const [, init] = global.fetch.mock.calls[0];
    expect(init.headers["X-Engine"]).toBe("browser");
    expect(init.headers["X-Return-Format"]).toBe("html");
    expect(init.headers["X-Timeout"]).toBe("180");
    expect(init.headers["X-Token-Budget"]).toBe("100000");
    expect(init.headers["X-Page"]).toBe("1-3");
    expect(init.headers["X-Target-Selector"]).toBe("article");
    expect(init.headers["X-Wait-For-Selector"]).toBe(".loaded");
    expect(init.headers["X-Remove-Selector"]).toBe("nav");
    expect(init.headers["X-Retain-Images"]).toBe("none");
    expect(init.headers["X-Retain-Links"]).toBe("openai");
    expect(init.headers["X-With-Links-Summary"]).toBe("all");
    expect(init.headers["X-No-Cache"]).toBe("true");
    expect(init.headers["X-Respond-With"]).toBeUndefined();
    expect(init.headers["X-Set-Cookie"]).toBeUndefined();
    expect(init.headers["X-Proxy-Url"]).toBeUndefined();
  });

  it("enforces mandatory X-Token-Budget cap when jina-ocr-v1 is explicitly enabled", async () => {
    global.fetch.mockResolvedValueOnce(new Response(JSON.stringify({
      data: { url: "https://example.com/a.pdf", title: "PDF", content: "text" },
    }), { status: 200, headers: { "Content-Type": "application/json" } }));

    const result = await handleFetchCore({
      url: "https://example.com/a.pdf",
      provider: "jina-reader",
      providerConfig: { timeoutMs: 30000, defaultOcrTokenBudget: 40000, maxTokenBudget: 200000 },
      credentials: { apiKey: "jina-test-key" },
      providerOptions: { ocr: true },
    });

    expect(result.success).toBe(true);
    const [, init] = global.fetch.mock.calls[0];
    expect(init.headers["X-Respond-With"]).toBe("jina-ocr-v1");
    expect(init.headers["X-Token-Budget"]).toBe("40000");
  });

  it("rejects jina-ocr-v1 when disabled by policy and rejects unsupported respond_with", async () => {
    const disabled = await handleFetchCore({
      url: "https://example.com/a.pdf",
      provider: "jina-reader",
      providerConfig: { timeoutMs: 30000, disableOcr: true },
      credentials: { apiKey: "jina-test-key" },
      providerOptions: { respond_with: "jina-ocr-v1" },
    });
    expect(disabled).toMatchObject({ success: false, status: 403 });

    const unsupported = await handleFetchCore({
      url: "https://example.com/a.pdf",
      provider: "jina-reader",
      providerConfig: { timeoutMs: 30000 },
      credentials: { apiKey: "jina-test-key" },
      providerOptions: { respond_with: "unknown-model" },
    });
    expect(unsupported).toMatchObject({ success: false, status: 400 });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("returns the upstream status and error body", async () => {
    global.fetch.mockResolvedValueOnce(new Response(
      JSON.stringify({ detail: "Payment required" }),
      { status: 402, headers: { "Content-Type": "application/json" } },
    ));

    const result = await handleFetchCore({
      url: "https://example.com/article",
      provider: "jina-reader",
      providerConfig: { timeoutMs: 30000 },
      credentials: { apiKey: "jina-test-key" },
    });

    expect(result).toMatchObject({
      success: false,
      status: 402,
    });
    expect(result.error).toContain("Payment required");
  });
});
