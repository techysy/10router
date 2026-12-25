export default {
  id: "jina-reader",
  alias: "jina-reader",
  display: {
    name: "Jina Reader",
    icon: "menu_book",
    color: "#000000",
    textIcon: "JR",
    website: "https://jina.ai/reader",
    notice: {
      text: "Shared Jina token pool (10M free starter tokens, non-commercial). Reuses jina-ai API key if configured. s.jina.ai bills min 10K tokens/query; jina-ocr-v1 bills 40x tokens (off by default, budget-capped).",
      apiKeyUrl: "https://jina.ai/?sui=apikey"
    }
  },
  category: "apikey",
  authType: "apikey",
  // Share the jina-ai Bearer key pool (same jina_... key for embeddings/rerank/decisions/search/reader).
  credentialFallback: "jina-ai",
  serviceKinds: [
    "webFetch",
    "webSearch"
  ],
  searchConfig: {
    baseUrl: "https://s.jina.ai/",
    method: "GET",
    authType: "apikey",
    authHeader: "bearer",
    costPerQuery: 0,
    freeMonthlyQuota: 10000000,
    searchTypes: [
      "web"
    ],
    defaultMaxResults: 5,
    maxMaxResults: 10,
    timeoutMs: 30000,
    cacheTTLMs: 300000
  },
  fetchConfig: {
    baseUrl: "https://r.jina.ai/",
    method: "POST",
    authType: "apikey",
    authHeader: "bearer",
    costPerQuery: 0,
    freeMonthlyQuota: 10000000,
    // Validate the shared Bearer key via the lightweight embeddings endpoint
    // instead of keyless r.jina.ai or 10K-token-minimum s.jina.ai.
    probeUrl: "https://api.jina.ai/v1/embeddings",
    probeMethod: "POST",
    probeBody: { input: "ping", model: "jina-embeddings-v3" },
    defaultOcrTokenBudget: 50000,
    maxTokenBudget: 200000,
    formats: [
      "markdown",
      "text",
      "html"
    ],
    maxCharacters: 200000,
    timeoutMs: 30000
  }
};
