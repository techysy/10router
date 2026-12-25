/**
 * Search Response Normalizers
 *
 * Each normalizer maps a provider-specific response into the unified SearchResult shape.
 */

import { assertDoubaoOk } from "../../utils/doubaoApi.js";

/** Build a unified SearchResult object. */
function makeResult(providerId, item, idx, now) {
  const url = item.url || "";
  return {
    title: item.title || "",
    url,
    display_url: url ? url.replace(/^https?:\/\/(www\.)?/, "").split("?")[0] : undefined,
    snippet: item.snippet || "",
    position: idx + 1,
    score: typeof item.score === "number" ? Math.min(1, Math.max(0, item.score)) : null,
    published_at: item.published_at || null,
    favicon_url: item.favicon_url || null,
    content: item.full_text
      ? { format: item.text_format || "text", text: item.full_text, length: item.full_text.length }
      : null,
    metadata: {
      author: item.author || null,
      language: null,
      source_type: item.source_type || null,
      image_url: item.image_url || null,
    },
    citation: { provider: providerId, retrieved_at: now, rank: idx + 1 },
    provider_raw: null,
  };
}

function normalizeSerper(data, _query, searchType) {
  const now = new Date().toISOString();
  const items = searchType === "news" ? data.news : data.organic;
  if (!Array.isArray(items)) return { results: [], totalResults: null };
  const results = items.map((item, idx) =>
    makeResult("serper", { title: item.title, url: item.link, snippet: item.snippet || item.description, published_at: item.date }, idx, now)
  );
  const total = data.searchParameters?.totalResults;
  return { results, totalResults: typeof total === "number" ? total : null };
}

function normalizeBrave(data, _query, searchType) {
  const now = new Date().toISOString();
  const container = searchType === "news" ? data.news || data : data.web;
  const items = container?.results;
  if (!Array.isArray(items)) return { results: [], totalResults: null };
  const results = items.map((item, idx) =>
    makeResult("brave-search", {
      title: item.title,
      url: item.url,
      snippet: item.description,
      published_at: item.page_age || item.age,
      favicon_url: item.meta_url?.favicon || item.favicon,
    }, idx, now)
  );
  return { results, totalResults: container?.totalCount ?? null };
}

function normalizePerplexity(data, _query, _searchType) {
  const now = new Date().toISOString();
  const items = data.results;
  if (!Array.isArray(items)) return { results: [], totalResults: null };
  const results = items.map((item, idx) =>
    makeResult("perplexity", { title: item.title, url: item.url, snippet: item.snippet, published_at: item.date || item.last_updated }, idx, now)
  );
  return { results, totalResults: results.length };
}

function normalizeExa(data, _query, _searchType) {
  const now = new Date().toISOString();
  const items = data.results;
  if (!Array.isArray(items)) return { results: [], totalResults: null };
  const results = items.map((item, idx) =>
    makeResult("exa", {
      title: item.title,
      url: item.url,
      snippet: item.highlights?.[0] || item.text?.slice(0, 300) || "",
      score: item.score,
      published_at: item.publishedDate,
      favicon_url: item.favicon,
      author: item.author,
      image_url: item.image,
      full_text: item.text,
      text_format: "text",
    }, idx, now)
  );
  return { results, totalResults: results.length };
}

function normalizeTavily(data, _query, _searchType) {
  const now = new Date().toISOString();
  const items = data.results;
  if (!Array.isArray(items)) return { results: [], totalResults: null };
  const results = items.map((item, idx) =>
    makeResult("tavily", {
      title: item.title,
      url: item.url,
      snippet: item.content || "",
      score: item.score,
      published_at: item.published_date,
      full_text: item.raw_content,
      text_format: "text",
    }, idx, now)
  );
  return { results, totalResults: results.length };
}

function normalizeGooglePse(data, _query, _searchType) {
  const now = new Date().toISOString();
  const items = Array.isArray(data.items) ? data.items : [];
  const results = items.map((item, idx) =>
    makeResult("google-pse", {
      title: item.title,
      url: item.link,
      snippet: item.snippet,
      image_url: item.pagemap?.cse_image?.[0]?.src || item.pagemap?.cse_thumbnail?.[0]?.src || item.pagemap?.metatags?.[0]?.["og:image"],
    }, idx, now)
  );
  const raw = data.searchInformation?.totalResults ?? data.queries?.request?.[0]?.totalResults ?? null;
  const total = typeof raw === "string" ? Number(raw) : raw;
  return { results, totalResults: Number.isFinite(total) ? total : null };
}

function normalizeLinkup(data, _query, _searchType) {
  const now = new Date().toISOString();
  const items = Array.isArray(data.results) ? data.results : [];
  const results = items.map((item, idx) =>
    makeResult("linkup", {
      title: item.name || item.title,
      url: item.url,
      snippet: item.content || item.snippet || "",
      source_type: item.type || "web",
      image_url: item.image_url || item.imageUrl || null,
      full_text: item.content,
      text_format: "text",
    }, idx, now)
  );
  return { results, totalResults: results.length };
}

function normalizeSearchApi(data, _query, _searchType) {
  const now = new Date().toISOString();
  const items = Array.isArray(data.organic_results) ? data.organic_results : Array.isArray(data.top_stories) ? data.top_stories : [];
  const results = items.map((item, idx) =>
    makeResult("searchapi", {
      title: item.title,
      url: item.link,
      snippet: item.snippet || item.description || "",
      published_at: item.date || item.published_at,
      favicon_url: item.favicon,
      author: item.source || null,
      image_url: item.thumbnail || null,
    }, idx, now)
  );
  const raw = data.search_information?.total_results;
  const total = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : null;
  return { results, totalResults: Number.isFinite(total) ? total : results.length };
}

function normalizeYouCom(data, _query, searchType) {
  const now = new Date().toISOString();
  const container = data?.results && typeof data.results === "object" ? data.results : undefined;
  const section = searchType === "news" ? container?.news || [] : container?.web || [];
  const items = Array.isArray(section) ? section : [];
  const results = items.map((item, idx) => {
    const firstSnippet = Array.isArray(item.snippets) ? item.snippets.find((v) => typeof v === "string") : null;
    const livecrawlText = typeof item.markdown === "string" ? item.markdown : typeof item.html === "string" ? item.html : undefined;
    const livecrawlFormat = typeof item.markdown === "string" ? "markdown" : "html";
    return makeResult("youcom", {
      title: item.title,
      url: item.url,
      snippet: typeof firstSnippet === "string" ? firstSnippet : typeof item.description === "string" ? item.description : "",
      published_at: item.page_age,
      favicon_url: item.favicon_url,
      image_url: item.thumbnail_url,
      source_type: searchType,
      full_text: livecrawlText,
      text_format: livecrawlText ? livecrawlFormat : undefined,
    }, idx, now);
  });
  return { results, totalResults: results.length };
}

function normalizeSearxng(data, _query, _searchType) {
  const now = new Date().toISOString();
  const items = Array.isArray(data.results) ? data.results : [];
  const results = items.map((item, idx) =>
    makeResult("searxng", {
      title: item.title,
      url: item.url,
      snippet: item.content || item.snippet || "",
      published_at: item.publishedDate || item.published_date || null,
      source_type: Array.isArray(item.engines) ? item.engines.join(", ") : item.engine || item.category || null,
      image_url: item.thumbnail || item.img_src || null,
    }, idx, now)
  );
  return { results, totalResults: results.length };
}

// ── TinyFish Search ─────────────────────────────────────────────────────
// API shape: { query, results: [{ position, domain, title, snippet, url,
// published_at?, publisher? }], total_results, page }
function normalizeTinyFish(data, _query, _searchType) {
  const now = new Date().toISOString();
  const items = data?.results;
  if (!Array.isArray(items)) return { results: [], totalResults: null };
  const results = items.map((item, idx) =>
    makeResult("tinyfish", {
      title: item.title,
      url: item.url,
      snippet: item.snippet || "",
      published_at: item.published_at || null,
      author: item.publisher || null,
      full_text: item.snippet || undefined,
      text_format: item.snippet ? "text" : undefined,
    }, idx, now)
  );
  const total = data?.total_results;
  return { results, totalResults: Number.isFinite(total) ? total : null };
}

// ── Keenable Search ─────────────────────────────────────────────────────
// API shape: { query, mode, results: [{ title, url, description, snippet,
// published_at, acquired_at }] } — `description` is the short summary and
// `snippet` the longer excerpt (up to snippet_max_length).
function normalizeKeenable(data, _query, _searchType) {
  const now = new Date().toISOString();
  const items = data?.results;
  if (!Array.isArray(items)) return { results: [], totalResults: null };
  const results = items.map((item, idx) =>
    makeResult("keenable", {
      title: item.title,
      url: item.url,
      snippet: item.description || item.snippet || "",
      published_at: item.published_at || null,
      full_text: item.snippet || undefined,
      text_format: item.snippet ? "text" : undefined,
    }, idx, now)
  );
  return { results, totalResults: results.length };
}

// Doubao (Volcengine 联网搜索): Result.Documents[] → 统一结果。Snippet 是数组
// 且混有 image 等类型,须过滤 Type==="text" 后拼接 Text;正文错误在 body 的
// ResponseMetadata.Error 里(HTTP 可能仍 200),归一化前先 assertDoubaoOk 翻译成
// 带 HTTP 状态的 typed error,让 tryDedicatedProvider 按真实状态码走轮询/降级。
function normalizeDoubao(data, _query, _searchType) {
  assertDoubaoOk(data);
  const now = new Date().toISOString();
  const docs = data?.Result?.Documents;
  if (!Array.isArray(docs)) return { results: [], totalResults: null };
  const results = docs.map((doc, idx) =>
    makeResult("doubao", {
      title: doc.Title,
      url: doc.Url,
      snippet: (doc.Snippet || [])
        .filter((s) => s && s.Type === "text" && typeof s.Text === "string")
        .map((s) => s.Text)
        .join("\n"),
      published_at: doc.DocumentInfo?.PublishTime || null,
      favicon_url: doc.HostInfo?.IconUrl || null,
      author: doc.HostInfo?.Hostname || null,
    }, idx, now)
  );
  const total = data?.Result?.TotalDocCount;
  return { results, totalResults: Number.isFinite(total) ? total : results.length };
}

const NORMALIZERS = {
  "serper": normalizeSerper,
  "brave-search": normalizeBrave,
  "perplexity": normalizePerplexity,
  "exa": normalizeExa,
  "tavily": normalizeTavily,
  "doubao": normalizeDoubao,
  "google-pse": normalizeGooglePse,
  "linkup": normalizeLinkup,
  "searchapi": normalizeSearchApi,
  "youcom": normalizeYouCom,
  "searxng": normalizeSearxng,
  "xquik": normalizeXquik,
  "ollama-search": normalizeOllamaSearch,
  "tinyfish": normalizeTinyFish,
  "keenable": normalizeKeenable,
  "jina-reader": normalizeJinaSearch,
};

// ── Jina Search (s.jina.ai) ──────────────────────────────────────────────
// JSON shape (Accept: application/json):
// { code, status, data: [{ title, url, description?, content?, publishedTime?, usage?: { tokens } }], meta?: { usage?: { tokens } } }
function normalizeJinaSearch(data, _query, _searchType) {
  const now = new Date().toISOString();
  const items = Array.isArray(data?.data) ? data.data : (Array.isArray(data?.results) ? data.results : []);
  const results = items.map((item, idx) => {
    const content = typeof item?.content === "string" ? item.content : undefined;
    const snippet = item?.description || item?.snippet || (content ? content.slice(0, 300) : "");
    return makeResult("jina-reader", {
      title: item?.title,
      url: item?.url,
      snippet,
      full_text: content,
      text_format: "markdown",
      published_at: item?.publishedTime || item?.published_at || null,
    }, idx, now);
  });
  return { results, totalResults: results.length };
}

/**
 * Dispatch to the appropriate normalizer based on providerId.
 * @returns {{results: Array, totalResults: number|null}}
 */
export function normalizeSearchResponse(providerId, data, query, searchType) {
  const fn = NORMALIZERS[providerId];
  return fn ? fn(data, query, searchType) : { results: [], totalResults: null };
}

// ── Xquik (X/Twitter search) ─────────────────────────────────────────────
// API shape: { tweets: [{ id, text, createdAt, author:{username,name}, media? }],
//              has_next_page, next_cursor }
function normalizeXquik(data, _query, _searchType) {
  const now = new Date().toISOString();
  const items = Array.isArray(data.tweets) ? data.tweets : [];
  const results = items.map((item, idx) => {
    const username = typeof item?.author?.username === "string" ? item.author.username : "";
    const authorName = typeof item?.author?.name === "string" ? item.author.name : "";
    const tweetId = typeof item?.id === "string" ? item.id : String(item?.id || "");
    const url = username && tweetId
      ? `https://x.com/${encodeURIComponent(username)}/status/${encodeURIComponent(tweetId)}`
      : tweetId
        ? `https://x.com/i/web/status/${encodeURIComponent(tweetId)}`
        : "";
    const author = username ? `@${username}` : authorName || null;
    const title = author ? `${author} on X` : "X post";
    const imageUrl = Array.isArray(item?.media)
      ? item.media.find((media) => typeof media?.mediaUrl === "string")?.mediaUrl
      : null;

    return makeResult("xquik", {
      title,
      url,
      snippet: typeof item?.text === "string" ? item.text : "",
      published_at: typeof item?.createdAt === "string" ? item.createdAt : null,
      author,
      image_url: imageUrl || null,
      source_type: "x_post",
      full_text: typeof item?.text === "string" ? item.text : undefined,
      text_format: "text",
    }, idx, now);
  });
  const nextCursor = typeof data.next_cursor === "string" && data.next_cursor ? data.next_cursor : null;
  return {
    results,
    totalResults: null,
    pagination: {
      has_more: data.has_next_page === true,
      next_cursor: nextCursor,
    },
  };
}

// ── Ollama Cloud web_search ──────────────────────────────────────────────
// API shape: { results: [{ title, url, content, published_at? }] }
function normalizeOllamaSearch(data, _query, _searchType) {
  const now = new Date().toISOString();
  const items = Array.isArray(data?.results) ? data.results : (Array.isArray(data) ? data : []);
  const results = items.map((item, idx) =>
    makeResult("ollama-search", {
      title: item.title,
      url: item.url,
      snippet: item.content || item.snippet || "",
      full_text: item.content,
      text_format: "text",
      published_at: item.published_at || null,
      source_type: item.source || null,
    }, idx, now)
  );
  return { results, totalResults: results.length };
}
