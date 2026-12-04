// LobsterAI (有道龙虾) — NetEase Youdao's desktop agent. Each signed-in account
// gets a credit allowance (free plan: 300 credits, expiring) spent on the
// LobsterAI Plan models served by lobsterai-server.
//
// Sign-in mirrors the desktop client (netease-youdao/lobsterai,
// src/main/libs/authLocalCallbackServer.ts + authBrowserLogin.ts):
//   portal#/login?source=electron&redirect_uri=http://127.0.0.1:<port>/auth/callback&state=…
// The portal only honours a loopback redirect_uri whose host is exactly
// 127.0.0.1, path /auth/callback, with an explicit port. The callback carries
// ?code=&state= (plus return_to); there is no client_id and no PKCE.
//   POST /api/auth/exchange {authCode}   → {code:0, data:{accessToken, refreshToken, user, quota}}
//   POST /api/auth/refresh  {refreshToken} → {code:0, data:{accessToken, refreshToken}} (rotates both)
// Both tokens are JWTs (access ≈30 days, refresh ≈180 days). Refresh answers
// HTTP 401 / code 40100 when the refresh token is dead → re-login.
export const LOBSTERAI_CONFIG = {
  apiBase: "https://lobsterai-server.youdao.com",
  portalLoginUrl: "https://lobsterai.youdao.com/portal#/login",
  exchangeUrl: "https://lobsterai-server.youdao.com/api/auth/exchange",
  refreshUrl: "https://lobsterai-server.youdao.com/api/auth/refresh",
  quotaUrl: "https://lobsterai-server.youdao.com/api/user/quota",
  profileUrl: "https://lobsterai-server.youdao.com/api/user/profile",
  modelsUrl: "https://lobsterai-server.youdao.com/api/models/available",
  // OpenAI chat/completions; Anthropic-format rows would use …/proxy/v1/messages.
  chatUrl: "https://lobsterai-server.youdao.com/api/proxy/v1/chat/completions",
  website: "https://lobsterai.youdao.com",
  callbackPath: "/auth/callback",
  // Desktop client identity, sent on every server call the way the official
  // client does (openclawTokenProxy.buildUpstreamRequestHeaders /
  // startupCacheWarmup.buildServerModelCapabilityHeaders). No request signing.
  clientVersion: "2026.12.3",
  clientCapabilities: [
    "virtual-models-v1",
    "kimi-k3-agentic-v1",
    "thinking-level-control-v1",
    "upstream-error-details-v1",
    "context-window-selection-v1",
  ].join(","),
  capabilitiesHeader: "X-LobsterAI-Client-Capabilities",
  versionHeader: "X-LobsterAI-Client-Version",
  // Virtual preset models → presetId (sent as x-lobster-model-preset once resolved).
  presetModels: { "yd-fast": "balanced", "yd-ultra": "ultimate" },
  presetHeader: "x-lobster-model-preset",
  presetResolveUrl: (modelId) => `https://lobsterai-server.youdao.com/api/models/${encodeURIComponent(modelId)}/resolve`,
  // Electron net.fetch default UA shape: "<Chromium UA> LobsterAI/<ver> … Electron/<ver>".
  userAgent:
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) LobsterAI/2026.12.3 Chrome/144.0.0.0 Electron/43.5.0 Safari/537.36",
  // Server error codes (body.code). 40100 = login expired, 40101 = invalid token,
  // 40102 = invalid/expired auth code, -1 = "未登录" (quota endpoint answers HTTP 200).
  terminalAuthCodes: [40100, 40101, -1],
  // Invitation programme (portal ProfileView). The invitee types the code on
  // the desktop login page; the share link is the download page.
  invite: {
    progressPath: "/api/invitation/progress",
    rewardCreditsPath: "/api/invitation/reward-credits",
    codePath: "/api/invitation/code",
    shareUrl: "https://lobsterai.youdao.com/#/index?keyfrom=invitation",
  },
  // Desktop sidebar client activity (daily check-in, 100 credits/day). The
  // activity code is resolved through the slot endpoint on every run.
  activity: {
    placement: "desktop_sidebar",
    containerApiVersion: 2,
    platform: "win32",
    activityType: "daily_check_in",
    actionId: "check_in",
  },
  accessTokenLifetimeSeconds: 30 * 24 * 3600,
  requestTimeoutMs: 20000,
};

// Models a free account can use (GET /api/models/available, accessible:true,
// 2026-12-04; yd-fast is the server-resolved "balanced" preset). The live
// catalog (dashboard "Fetch models") lists every model
// the signed-in plan can reach.
export const LOBSTERAI_MODELS = [
  { id: "yd-fast", name: "LobsterAI 快速 (auto preset)", contextWindow: 400000 },
  { id: "deepseek-flash", name: "DeepSeek-V4.1-Flash", contextWindow: 400000 },
  { id: "deepseek-v4-flash", name: "DeepSeek-V4-Flash", contextWindow: 400000 },
  { id: "deepseek-v4-pro", name: "DeepSeek-V4-Pro", contextWindow: 1000000 },
  { id: "deepseek-v4-flash-vision-exp", name: "DeepSeek-V4-Flash-Vision-Exp", contextWindow: 400000 },
  { id: "glm-5.3-flash", name: "GLM-5.3-Flash", contextWindow: 1000000 },
  { id: "glm-5.3-flashx", name: "GLM-5.3-FlashX", contextWindow: 1000000 },
  { id: "MiniMax-M3", name: "MiniMax-M3", contextWindow: 1000000 },
];
