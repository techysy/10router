// Provider definitions
import REGISTRY from "open-sse/providers/registry/index.js";
import { RISK_NOTICE } from "@/shared/constants/providersDisplay.js";
import { TELEAI_PROVIDER } from "@/shared/constants/teleaiProviders.js";

const MEDIA_ENTRY_KEYS = [
  "serviceKinds", "ttsConfig", "sttConfig", "embeddingConfig",
  "imageConfig", "imageToTextConfig", "videoConfig", "musicConfig",
  "searchViaChat", "searchConfig", "fetchConfig", "credentialFallback", "systemoneConfig",
  "rerankConfig",
  "modelsFetcher", "mediaPriority", "hiddenKinds",
];

// Build provider UI object from registry entry
function buildProviderEntry(r) {
  const mediaFields = {};
  if (r.media) Object.assign(mediaFields, r.media);
  for (const k of MEDIA_ENTRY_KEYS) {
    if (r[k] !== undefined) mediaFields[k] = r[k];
  }
  const display = { ...(r.display || {}) };
  if (display.deprecationNotice === "RISK_NOTICE") display.deprecationNotice = RISK_NOTICE;
  return {
    ...display,
    id: r.id,
    alias: r.uiAlias || r.alias,
    ...(r.hidden ? { hidden: true } : {}),
    ...(r.topologyHiddenByDefault ? { topologyHiddenByDefault: true } : {}),
    ...mediaFields,
    ...(r.priority !== undefined ? { priority: r.priority } : {}),
    ...(r.hasFree ? { hasFree: true } : {}),
    ...(r.thinkingConfig ? { thinkingConfig: r.thinkingConfig } : {}),
    ...(r.regions ? { regions: r.regions, defaultRegion: r.defaultRegion } : {}),
    ...(r.hasProviderSpecificData ? { hasProviderSpecificData: true } : {}),
    ...(r.noAuth ? { noAuth: true } : {}),
    ...(r.exposeStaticModels ? { exposeStaticModels: true } : {}),
    ...(r.passthroughModels ? { passthroughModels: true } : {}),
    // Trial provider (体验) — hidden by default on the providers
    // page unless the "Show community providers" toggle is on.
    ...(r.community ? { community: true } : {}),
    // 官方挂价但未计费(dots 等) — 卡片挂绿色「免费」徽章;恢复收费删旗标。
    ...(r.freeTrial ? { freeTrial: true } : {}),
    ...(r.hasOAuth ? { hasOAuth: true } : {}),
    ...(r.authModes ? { authModes: r.authModes } : {}),
    // OAuth 机制在（刷新/传输/回调），但页面上不提供「OAuth 登录」按钮 ——
    // 上游只注册了回环 redirect_uri，仪表盘发起的授权必然
    // invalid_redirect_uri（meoo）。登录走 CreditDaddy 同步或粘贴 Key。
    ...(r.oauthLoginHidden ? { oauthLoginHidden: true } : {}),
    ...(r.authType ? { authType: r.authType } : {}),
    ...(r.authHint ? { authHint: r.authHint } : {}),
  };
}

const byCategory = (cat) => Object.fromEntries(
  REGISTRY.filter(r => r.category === cat).map(r => [r.id, buildProviderEntry(r)])
);

export const FREE_PROVIDERS = byCategory("free");
export const FREE_TIER_PROVIDERS = byCategory("freeTier");

// Thinking config definitions
// options: list of selectable modes ("auto" = no override from server)
// defaultMode: fallback when user hasn't configured
// extended: claude-style thinking (thinking.type + budget_tokens) — used by most providers
// effort: openai-style reasoning_effort — only openai + codex
export const THINKING_CONFIG = {
  extended: {
    options: ["auto", "on", "off"],
    defaultMode: "auto",
    defaultBudgetTokens: 10000
  },
  effort: {
    options: ["auto", "none", "low", "medium", "high"],
    defaultMode: "auto"
  }
};

export const OAUTH_PROVIDERS = byCategory("oauth");
// TeleAI 开放平台：标准 API Key 供应商，静态模型目录（docs: api-maas.teleai.com.cn/v1）。
// registry 在 open-sse 内且本次不动引擎，所以宿主侧追加一条 UI/连接条目。
export const APIKEY_PROVIDERS = { ...byCategory("apikey"), [TELEAI_PROVIDER.id]: TELEAI_PROVIDER };

// Web Cookie Providers (use browser session cookie instead of API key)
export const WEB_COOKIE_PROVIDERS = byCategory("webCookie");

// Media provider kinds — each kind maps to a route and endpoint config
export const MEDIA_PROVIDER_KINDS = [
  { id: "embedding",   label: "Embedding",      icon: "data_array",        endpoint: { method: "POST", path: "/v1/embeddings" } },
  { id: "image",       label: "Text to Image",  icon: "brush",             endpoint: { method: "POST", path: "/v1/images/generations" } },
  { id: "imageToText", label: "Image to Text",  icon: "image_search",      endpoint: { method: "POST", path: "/v1/images/understanding" } },
  { id: "tts",         label: "Text To Speech", icon: "record_voice_over", endpoint: { method: "POST", path: "/v1/audio/speech" } },
  { id: "stt",         label: "Speech To Text", icon: "mic",               endpoint: { method: "POST", path: "/v1/audio/transcriptions" } },
  { id: "webSearch",   label: "Web Search",     icon: "travel_explore",    endpoint: { method: "POST", path: "/v1/search" } },
  { id: "webFetch",    label: "Web Fetch",      icon: "language",          endpoint: { method: "POST", path: "/v1/web/fetch" } },
  { id: "video",       label: "Video",          icon: "movie",             endpoint: { method: "POST", path: "/v1/videos/generations" } },
  { id: "music",       label: "Music",          icon: "music_note",        endpoint: { method: "POST", path: "/v1/audio/music" }, isNew: true },
  { id: "systemone",   label: "System One",     icon: "psychology",        endpoint: { method: "POST", path: "/v1/systemone" }, isNew: true },
  { id: "rerank",      label: "Rerank",         icon: "sort",              endpoint: { method: "POST", path: "/v1/rerank" }, isNew: true },
];

export const OPENAI_COMPATIBLE_PREFIX = "openai-compatible-";
export const ANTHROPIC_COMPATIBLE_PREFIX = "anthropic-compatible-";
export const CUSTOM_EMBEDDING_PREFIX = "custom-embedding-";

export function isOpenAICompatibleProvider(providerId) {
  return typeof providerId === "string" && providerId.startsWith(OPENAI_COMPATIBLE_PREFIX);
}

export function isAnthropicCompatibleProvider(providerId) {
  return typeof providerId === "string" && providerId.startsWith(ANTHROPIC_COMPATIBLE_PREFIX);
}

export function isCustomEmbeddingProvider(providerId) {
  return typeof providerId === "string" && providerId.startsWith(CUSTOM_EMBEDDING_PREFIX);
}

// All providers (combined)
export const AI_PROVIDERS = { ...FREE_PROVIDERS, ...FREE_TIER_PROVIDERS, ...OAUTH_PROVIDERS, ...APIKEY_PROVIDERS, ...WEB_COOKIE_PROVIDERS };

// Auth methods
export const AUTH_METHODS = {
  oauth: { id: "oauth" },
  apikey: { id: "apikey" },
  cookie: { id: "cookie" },
};

// Display-name override for providers that were removed from the registry but
// whose usage history still lives in the database — keeps the usage page from
// showing bare lowercase ids like "teleagent". Keys match the former registry
// id; values are the grayed-out display strings for the history-only rows.
export const REMOVED_PROVIDER_DISPLAY_NAMES = {
  teleagent: "TeleAgent（已移除）",
};

// Helper: Get provider by alias
export function getProviderByAlias(alias) {
  for (const provider of Object.values(AI_PROVIDERS)) {
    if (provider.alias === alias || provider.id === alias) {
      return provider;
    }
  }
  return null;
}

// Helper: Get provider ID from alias
export function resolveProviderId(aliasOrId) {
  const provider = getProviderByAlias(aliasOrId);
  return provider?.id || aliasOrId;
}

// Helper: Get alias from provider ID
export function getProviderAlias(providerId) {
  const provider = AI_PROVIDERS[providerId];
  return provider?.alias || providerId;
}

// Alias to ID mapping (for quick lookup)
export const ALIAS_TO_ID = Object.values(AI_PROVIDERS).reduce((acc, p) => {
  acc[p.alias] = p.id;
  return acc;
}, {});

// ID to Alias mapping
export const ID_TO_ALIAS = Object.values(AI_PROVIDERS).reduce((acc, p) => {
  acc[p.id] = p.alias;
  return acc;
}, {});

// Helper: Get providers by service kind (e.g. "tts", "embedding", "image")
// Providers without serviceKinds default to ["llm"]
export function getProvidersByKind(kind) {
  return Object.values(AI_PROVIDERS)
    .filter((p) => {
      const kinds = p.serviceKinds ?? ["llm"];
      if (!kinds.includes(kind)) return false;
      if (p.hidden) return false;
      if (p.hiddenKinds?.includes(kind)) return false;
      return true;
    })
    .sort((a, b) => (a.priority ?? a.mediaPriority ?? 999) - (b.priority ?? b.mediaPriority ?? 999));
}

// registry 派生的配额支持供应商列表
const _USAGE_SUPPORTED_FROM_REGISTRY = REGISTRY
  .filter((r) => r.features?.usage || r.features?.usageCookie || r.features?.usageApikey)
  .map((r) => r.id);

// 注册表漏声明 features 但 handler 已实现的供应商列表。
// 当 registry 层补完 features.usage 后，这里的条目应逐一删除。
const USAGE_FORCED_PROVIDERS = [
  "lobsterai",        // 有 getLobsterAIUsage，但 registry 无 features
  "atomcode",         // 有 getAtomCodeUsage，但 registry 无 features
  "clixad",           // 有 getClixadUsage，但 registry 无 features
  "freepi",           // 有 getFreePiUsage，但 registry 无 features
  "iflow",            // 有 getIflowUsage，但 registry 无 features
  "xiaomi-tokenplan", // 有 getXiaomiTokenPlanUsage，但 registry 无 features
  "alitp-intl",       // 有 getAlibabaTokenPlanUsage，但 registry 无 features
  "alitp-cn",         // 有 getAlibabaTokenPlanUsage，但 registry 无 features
];

// 合并 registry 派生 + 手动补全，去重后导出。
export const USAGE_SUPPORTED_PROVIDERS = [...new Set([..._USAGE_SUPPORTED_FROM_REGISTRY, ...USAGE_FORCED_PROVIDERS])];

export const USAGE_APIKEY_PROVIDERS = REGISTRY
  .filter(r => r.features?.usageApikey)
  .map(r => r.id);

export const USAGE_COOKIE_PROVIDERS = REGISTRY
  .filter(r => r.features?.usageCookie)
  .map(r => r.id);

// Provider 主页(官网/控制台),供 UI 一键跳转(配额卡片图标等)。
// 回退顺序与 providers/[id]/page.js 的官网链接一致:notice.webUrl →
// apiKeyUrl → signupUrl → website。接受 id 或别名(与 resolveProviderId
// 同一归一口径);注册表没有这个 provider(自定义连接)或没配任何 URL 时返回
// null — 调用方据此不渲染链接,而不是硬造一个。
export function getProviderWebsite(providerIdOrAlias) {
  // 空值先挡住:resolveProviderId(undefined) 会被「没有 alias 的 provider」
  // 匹配到(alias === undefined),把图标链到不相干的官网。
  if (!providerIdOrAlias || typeof providerIdOrAlias !== "string") return null;
  const p =
    AI_PROVIDERS[providerIdOrAlias] || AI_PROVIDERS[resolveProviderId(providerIdOrAlias)];
  if (!p) return null;
  return p.notice?.webUrl || p.notice?.apiKeyUrl || p.notice?.signupUrl || p.website || null;
}

// 供应商管理详情页路径(/dashboard/providers/[id]),供 UI 内部跳转(配额卡片
// 图标等)。与 getProviderWebsite 同一归一口径:接受 id 或别名;注册表认识这个
// provider(或它是 OpenAI/Anthropic 兼容节点,详情页走 providerNode 渲染)时
// 返回页内路径,否则返回 null — 调用方据此不渲染链接,而不是链到一个
// "Provider not found" 页。官网/控制台外链不在这里:详情页头部已有同一
// notice.* 回退链的外链(Web console / Get API Key),配额卡片不重复出口。
export function getProviderPagePath(providerIdOrAlias) {
  if (!providerIdOrAlias || typeof providerIdOrAlias !== "string") return null;
  if (isOpenAICompatibleProvider(providerIdOrAlias) || isAnthropicCompatibleProvider(providerIdOrAlias)) {
    return `/dashboard/providers/${providerIdOrAlias}`;
  }
  const p =
    AI_PROVIDERS[providerIdOrAlias] || AI_PROVIDERS[resolveProviderId(providerIdOrAlias)];
  return p ? `/dashboard/providers/${p.id}` : null;
}
