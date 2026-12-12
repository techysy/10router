export default {
  id: "firecrawl",
  alias: "firecrawl",
  display: {
    name: "Firecrawl",
    icon: "local_fire_department",
    color: "#F59E0B",
    textIcon: "FC",
    website: "https://firecrawl.dev",
    notice: {
      apiKeyUrl: "https://www.firecrawl.dev/app/api-keys"
    }
  },
  category: "apikey",
  authType: "apikey",
  serviceKinds: [
    "webFetch"
  ],
  fetchConfig: {
    // #213：官方 2026-12-10 关停 v1（实测 POST /v1/scrape 回 410
    // ENDPOINT_REMOVED），端点迁到 /v2/scrape。
    baseUrl: "https://api.firecrawl.dev/v2/scrape",
    method: "POST",
    authType: "apikey",
    authHeader: "bearer",
    costPerQuery: 0.002,
    freeMonthlyQuota: 500,
    // 连接校验用的请求体。v2 的 body 校验是严格枚举：多传一个键就回 400
    // unrecognized_keys（连鉴权都到不了），所以探针不能沿用通用的
    // {query,q,url} 形状。
    probeBody: { url: "https://example.com", formats: ["markdown"] },
    formats: [
      "markdown",
      "html",
      "text"
    ],
    maxCharacters: 200000,
    timeoutMs: 30000
  }
};
