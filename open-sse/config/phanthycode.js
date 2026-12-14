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

// Static catalogue (18 ids attested live) — fallback when the account
// catalog (GET /api/phanthy_code/models) cannot be fetched. Context windows
// are per-family: deepseek/Phano 1050000, kimi-k3/Phai-A1/Phanthy-fast
// 1048576, kimi-k2.7-code 262144, the rest 1000000; output cap 128000.
export const PHANTHYCODE_MODELS = [
  { id: "deepseek-v4.1-flash-1017", name: "deepseek-v4.1-flash-1017", contextWindow: 1050000, maxOutput: 128000 },
  { id: "glm-5.3", name: "glm-5.3", contextWindow: 1000000, maxOutput: 128000 },
  { id: "glm-5.3-flash", name: "glm-5.3-flash", contextWindow: 1000000, maxOutput: 128000 },
  { id: "glm-5.4", name: "glm-5.4", contextWindow: 1000000, maxOutput: 128000 },
  { id: "kimi-k2.7-code", name: "kimi-k2.7-code", contextWindow: 262144, maxOutput: 128000 },
  { id: "kimi-k3", name: "kimi-k3", contextWindow: 1048576, maxOutput: 128000 },
  { id: "kimi-k3.1-pro", name: "kimi-k3.1-pro", contextWindow: 1000000, maxOutput: 128000 },
  { id: "Phai-A1", name: "Phai-A1", contextWindow: 1048576, maxOutput: 128000 },
  { id: "Phana-5.2f", name: "Phana-5.2f", contextWindow: 1000000, maxOutput: 128000 },
  { id: "Phana-5.5o", name: "Phana-5.5o", contextWindow: 1000000, maxOutput: 128000 },
  { id: "Phana-5.5s", name: "Phana-5.5s", contextWindow: 1000000, maxOutput: 128000 },
  { id: "Phano-6.1s", name: "Phano-6.1s", contextWindow: 1050000, maxOutput: 128000 },
  { id: "Phano-6a", name: "Phano-6a", contextWindow: 1050000, maxOutput: 128000 },
  { id: "Phano-6.2a", name: "Phano-6.2a", contextWindow: 1050000, maxOutput: 128000 },
  { id: "Phano-6.2s", name: "Phano-6.2s", contextWindow: 1050000, maxOutput: 128000 },
  { id: "Phanthy-fast", name: "Phanthy-fast", contextWindow: 1048576, maxOutput: 128000 },
  { id: "Phanthy-pro", name: "Phanthy-pro", contextWindow: 1000000, maxOutput: 128000 },
  { id: "Phanthy-ultra", name: "Phanthy-ultra", contextWindow: 1000000, maxOutput: 128000 },
];

PHANTHYCODE_CONFIG.models = PHANTHYCODE_MODELS;
PHANTHYCODE_CONFIG.staticModels = PHANTHYCODE_MODELS;

export default PHANTHYCODE_CONFIG;
