// PhanthyCode (code.phanthy.com) — OAuth 2.1 + desktop device proof protocol
// recovered from the official desktop client 2.51.0 (see magpie-phanthy
// PROTOCOL-INFERENCE.md). Three ed25519 keys (identity / device / inference)
// live in providerSpecificData; inference requests carry a short-lived
// desktop_inference_token plus a per-request proof signature
// (shared/phanthycode/proof.js + auth.js, executors/phanthycode.js).
//
// Two user agents, never mixed: the data plane (profile / register /
// activities / rewards / models / token) speaks as the CLI, the inference
// plane (/v1/messages, the only endpoint with a live 200 on record —
// PROTOCOL-INFERENCE.md §9.5; the chat/completions compat channel
// answers proof-bound accounts with an empty HTTP 500) as the embedded
// claude-cli sidecar.

const BASE = "https://code.phanthy.com";
const APP_VERSION = "2.51.0";

export const PHANTHYCODE_CONFIG = {
  base: BASE,
  baseUrl: BASE,
  clientId: "phanthy-code-cli",
  scope:
    "org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload",
  authorizeUrl: `${BASE}/oauth/authorize`,
  tokenUrl: `${BASE}/oauth/token`,
  // Browser callback page the OAuth flow lands on (code shown for paste-back).
  redirectUri: `${BASE}/oauth/code/success`,
  appVersion: APP_VERSION,
  clientVersion: APP_VERSION,
  edition: "phanthy_work",
  dataUserAgent: `phanthy-code-cli/${APP_VERSION}`,
  inferenceUserAgent: "claude-cli/2.1.92 (external, cli)",
  userAgent: `phanthy-code-cli/${APP_VERSION}`,
  clientSource: "desktop",
  messagesPath: "/v1/messages",
  // The embedded claude-cli sidecar posts to /v1/messages?beta=true (the
  // bridge entry condition in PROTOCOL-INFERENCE.md §一 names exactly this
  // query); the proof canonical still signs the bare pathname.
  messagesUrl: `${BASE}/v1/messages?beta=true`,
  anthropicVersion: "2023-06-01",
  anthropicBeta: "claude-code-20250219",
  profilePath: "/api/oauth/profile",
  registerPath: "/api/oauth/desktop-installations/register",
  activitySummaryPath: "/api/oauth/activities/summary",
  dailyClaimPath: "/api/oauth/activities/daily-login/claim",
  rewardsPath: "/api/oauth/rewards",
  modelsPath: "/api/phanthy_code/models",
  usagePath: "/api/oauth/usage",
  usageSummaryPath: "/api/oauth/usage/summary",
  // Data-plane requests are short JSON calls; the official client bounds
  // them at 10s and never follows redirects (a 3xx is an upstream fault).
  dataTimeoutMs: 10_000,
  requestTimeoutMs: 10_000,
  // expires_in missing from a token response means 1800s upstream.
  defaultExpiresIn: 1800,
  // A register 409 (desktop_installation_conflict) is account-terminal:
  // do not retry registration for 24h unless explicitly forced.
  registerConflictCooldownMs: 24 * 60 * 60 * 1000,
  // desktop_inference_token lives ~3 minutes; refresh 30s before expiry.
  inferenceTokenRefreshSkewMs: 30_000,
};

// ── 积分倍率（credit multiplier）────────────────────────────
// 上游按「积分」计价（pricing.unit = points_per_1m_tokens），官网模型选择器
// 把积分换算成「倍率」列：倍率 = 输入积分 ÷ 3000（3000 积分 = 1.00x 基准，
// 即 kimi-k3 的目录价）。2026-12-15 用真号 GET /api/phanthy_code/models 取回
// 的 pricing.input_credits_per_million_tokens 全表（19 行）与官网倍率列逐行
// 核对一致（0.04 / 0.10 / 0.31 / 0.33 / 0.38 / 0.67 / 1.00 / 1.33 / 1.67 /
// 0.00），官网截图同值。
export const PHANTHYCODE_MULTIPLIER_BASE_CREDITS = 3000;

/**
 * 输入积分 → 倍率（两位小数）。
 * null = 上游没发布价格（官网「价格暂不可用」）。**绝不**用 0 顶替：0 是真
 * 免费档，缺价是「价格暂不可用」——两者徽章含义不同，混同即对用户谎报免费。
 */
export function phanthyCodeRateMultiplier(inputCredits) {
  let credits = inputCredits;
  if (typeof credits === "string") {
    const trimmed = credits.trim();
    if (!trimmed) return null;
    credits = Number(trimmed);
  }
  if (typeof credits !== "number" || !Number.isFinite(credits) || credits < 0) return null;
  return Math.round((credits / PHANTHYCODE_MULTIPLIER_BASE_CREDITS) * 100) / 100;
}

// pricing_version 的哨兵值 = 官网「限时免费」；其余行是价格表版本号哈希
// （Phai-A1 与付费行同版本 → 那是常驻免费档，不是限免）。
export const PHANTHYCODE_LIMITED_TIME_FREE_VERSION = "limited_time_free";

/** 限免徽章（官网 i18n: models.limitedTimeFree =「限时免费」）。 */
export function phanthyCodeLimitedTimeFreePromotion() {
  return { active: true, badge: { en: "Limited-time free", zh: "限时免费" } };
}

// Static catalogue (19 ids attested live) — fallback when the account
// catalog (GET /api/phanthy_code/models) cannot be fetched. Context windows
// are per-family: deepseek/Phano 1050000, kimi-k3/Phai-A1/Phanthy-fast
// 1048576, kimi-k2.7-code 262144, the rest 1000000; output cap 128000.
// `inputCredits` = 上游 pricing.input_credits_per_million_tokens（逐行抄自
// 真号目录）；倍率由公式派生，不手抄两位小数。
const PHANTHYCODE_MODEL_SPECS = [
  { id: "deepseek-v4.1-flash-1017", contextWindow: 1050000, maxOutput: 128000, inputCredits: 300 },
  { id: "glm-5.3", contextWindow: 1000000, maxOutput: 128000, inputCredits: 1140 },
  { id: "glm-5.3-flash", contextWindow: 1000000, maxOutput: 128000, inputCredits: 120 },
  { id: "glm-5.4", contextWindow: 1000000, maxOutput: 128000, inputCredits: 1140 },
  { id: "kimi-k2.7-code", contextWindow: 262144, maxOutput: 128000, inputCredits: 920 },
  { id: "kimi-k3", contextWindow: 1048576, maxOutput: 128000, inputCredits: 3000 },
  { id: "kimi-k3.1-pro", contextWindow: 1000000, maxOutput: 128000, inputCredits: 2000 },
  { id: "Phai-A1", contextWindow: 1048576, maxOutput: 128000, inputCredits: 0 },
  { id: "Phana-5.2f", contextWindow: 1000000, maxOutput: 128000, inputCredits: 4000 },
  { id: "Phana-5.5o", contextWindow: 1000000, maxOutput: 128000, inputCredits: 2000 },
  { id: "Phana-5.5s", contextWindow: 1000000, maxOutput: 128000, inputCredits: 1000 },
  { id: "Phano-6.1s", contextWindow: 1050000, maxOutput: 128000, inputCredits: 1000 },
  { id: "Phano-6.2a", contextWindow: 1050000, maxOutput: 128000, inputCredits: 4000 },
  { id: "Phano-6.2s", contextWindow: 1050000, maxOutput: 128000, inputCredits: 1000 },
  { id: "Phano-6.3a", contextWindow: 1000000, maxOutput: 128000, inputCredits: 4000 },
  { id: "Phano-6a", contextWindow: 1050000, maxOutput: 128000, inputCredits: 5000 },
  // 限免：上游 pricing_version = "limited_time_free"（官网「限时免费」），
  // 与常驻免费档 Phai-A1 的同版本哈希不同 —— 徽章要分开说。
  { id: "Phanthy-fast", contextWindow: 1048576, maxOutput: 128000, inputCredits: 0, limitedTimeFree: true },
  { id: "Phanthy-pro", contextWindow: 1000000, maxOutput: 128000, inputCredits: 1000 },
  { id: "Phanthy-ultra", contextWindow: 1000000, maxOutput: 128000, inputCredits: 2000 },
];

export const PHANTHYCODE_MODELS = PHANTHYCODE_MODEL_SPECS.map((spec) => ({
  id: spec.id,
  name: spec.id,
  contextWindow: spec.contextWindow,
  maxOutput: spec.maxOutput,
  rateMultiplier: phanthyCodeRateMultiplier(spec.inputCredits),
  ...(spec.limitedTimeFree ? { promotion: phanthyCodeLimitedTimeFreePromotion() } : {}),
}));

PHANTHYCODE_CONFIG.models = PHANTHYCODE_MODELS;
PHANTHYCODE_CONFIG.staticModels = PHANTHYCODE_MODELS;

export default PHANTHYCODE_CONFIG;
