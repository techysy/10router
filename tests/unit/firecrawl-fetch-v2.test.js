// #213 —— Firecrawl Web Fetch 迁到 /v2/scrape + 支持覆盖 baseUrl。
//
// 官方 2026-12-10 关停 v1：POST /v1/scrape 现在回 410 {"code":"ENDPOINT_REMOVED"}。
// 本文件锁住三件事：
//   1. 默认端点是 /v2/scrape（不再是已关停的 /v1/scrape）；
//   2. providerConfig.baseUrl 能覆盖端点（自托管实例 / 私有网关）；
//   3. v2 的 formats 是枚举——注册表里登记的 "text" 在 v2 会回 400 invalid_union，
//      所以非 html 的格式要落到 markdown 上。
import { describe, it, expect, afterEach } from "vitest";

import firecrawl from "../../open-sse/providers/registry/firecrawl.js";
import { handleFetchCore } from "../../open-sse/handlers/fetch/index.js";

const originalFetch = global.fetch;
const calls = [];

function stubFetch(payload, status = 200) {
  global.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify(payload), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  };
}

afterEach(() => {
  global.fetch = originalFetch;
  calls.length = 0;
});

describe("Firecrawl fetch —— #213 v2 端点", () => {
  it("注册表的端点是 /v2/scrape（v1 已于 2026-12-10 关停）", () => {
    expect(firecrawl.fetchConfig.baseUrl).toBe("https://api.firecrawl.dev/v2/scrape");
    expect(firecrawl.fetchConfig.baseUrl).not.toContain("/v1/");
  });

  it("默认走 v2 端点，并解析 v2 的 { data: { markdown, metadata } } 响应", async () => {
    stubFetch({
      success: true,
      data: { markdown: "# 页面正文", metadata: { title: "示例标题", sourceURL: "https://example.com" } },
    });

    const res = await handleFetchCore({
      url: "https://example.com/article",
      format: "markdown",
      provider: "firecrawl",
      providerConfig: firecrawl.fetchConfig,
      credentials: { apiKey: "fc-test-key" },
    });

    expect(res.success).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://api.firecrawl.dev/v2/scrape");
    expect(calls[0].init.method).toBe("POST");
    expect(calls[0].init.headers.authorization).toBe("Bearer fc-test-key");
    expect(res.data.title).toBe("示例标题");
    expect(res.data.content.text).toBe("# 页面正文");
    expect(res.data.provider).toBe("firecrawl");
  });

  it("providerConfig.baseUrl 能覆盖端点（自托管 / 私有网关）", async () => {
    stubFetch({ success: true, data: { markdown: "自托管正文", metadata: { title: "自托管" } } });

    const res = await handleFetchCore({
      url: "https://example.com/article",
      format: "markdown",
      provider: "firecrawl",
      providerConfig: { ...firecrawl.fetchConfig, baseUrl: "http://127.0.0.1:3002/v2/scrape" },
      credentials: { apiKey: "fc-test-key" },
    });

    expect(res.success).toBe(true);
    expect(calls[0].url).toBe("http://127.0.0.1:3002/v2/scrape");
    expect(res.data.content.text).toBe("自托管正文");
  });

  it("formats 只发 v2 认的值：html 原样，text/markdown 落到 markdown", async () => {
    stubFetch({ success: true, data: { markdown: "md", metadata: {} } });

    await handleFetchCore({
      url: "https://example.com",
      format: "text",
      provider: "firecrawl",
      providerConfig: firecrawl.fetchConfig,
      credentials: { apiKey: "fc-test-key" },
    });
    expect(JSON.parse(calls[0].init.body).formats).toEqual(["markdown"]);

    calls.length = 0;
    await handleFetchCore({
      url: "https://example.com",
      format: "html",
      provider: "firecrawl",
      providerConfig: firecrawl.fetchConfig,
      credentials: { apiKey: "fc-test-key" },
    });
    expect(JSON.parse(calls[0].init.body).formats).toEqual(["html"]);
  });

  it("请求体只带 v2 认的键（多传一个键 v2 直接 400 unrecognized_keys）", async () => {
    stubFetch({ success: true, data: { markdown: "ok", metadata: {} } });

    await handleFetchCore({
      url: "https://example.com",
      format: "markdown",
      provider: "firecrawl",
      providerConfig: firecrawl.fetchConfig,
      credentials: { apiKey: "fc-test-key" },
    });

    expect(Object.keys(JSON.parse(calls[0].init.body)).sort()).toEqual(["formats", "url"]);
  });

  it("上游报错时透传状态码与错误信息", async () => {
    stubFetch({ success: false, code: "BAD_REQUEST", error: "Bad Request" }, 400);

    const res = await handleFetchCore({
      url: "https://example.com",
      format: "markdown",
      provider: "firecrawl",
      providerConfig: firecrawl.fetchConfig,
      credentials: { apiKey: "fc-test-key" },
    });

    expect(res.success).toBe(false);
    expect(res.status).toBe(400);
    expect(res.error).toContain("Bad Request");
  });
});
