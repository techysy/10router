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
    // An invitee's code is only accepted at sign-in: the portal login page reads
    // ?invitationCode= from its hash query, pre-fills 「输入好友的邀请码（选填）」
    // (personal mode, maxlength 6) and posts it with the login to
    // /api/auth/callback {source, username, invitationCode}. There is no
    // post-login bind endpoint, and it only counts for a newly registered account.
    loginParam: "invitationCode",
    codePattern: "^[A-Za-z0-9]{6}$",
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
  // One-time "login bonus" startup modal (client activity native_startup_credit_v1,
  // shared/activity/constants.ts). Empty most of the time; when a campaign is
  // live the slot returns a one_time_credit_reward activity whose context lists
  // the "claim" action. The client asks with its own process.platform, so both
  // desktop platforms are tried.
  startupActivity: {
    placement: "desktop_startup_modal",
    containerApiVersion: 3,
    platforms: ["win32", "darwin"],
    activityType: "one_time_credit_reward",
    actionId: "claim",
    // ActivityServerErrorCode.AlreadyClaimed / NotActive
    alreadyClaimedCode: 51104,
    notActiveCode: 51101,
  },
  accessTokenLifetimeSeconds: 30 * 24 * 3600,
  requestTimeoutMs: 20000,
};

// Models a free account can use (GET /api/models/available, accessible:true,
// refreshed 2026-12-04 13:30 CST; yd-fast / yd-ultra are the server-resolved
// "balanced" / "ultimate" presets). Accessibility follows the account's credit
// mix: with reward-pool credits (daily check-in / invitation) a free account
// unlocks this whole set, while a bare 300-credit account only reaches the
// cheap tier (yd-fast, deepseek-*, glm-5.3-flash/flashx, MiniMax-M3).
// Paid-plan-only rows (qwen4-max, glm-5.4, kimi-k3.1-pro-highspeed) are left out; the
// live catalog (dashboard "Fetch models") lists every model the signed-in plan
// can reach. /api/proxy/v1/models does not exist (404).
export const LOBSTERAI_MODELS = [
  { id: "yd-fast", name: "LobsterAI 快速 (auto preset)", contextWindow: 400000, rateMultiplier: 0.05 },
  { id: "yd-ultra", name: "LobsterAI 旗舰 (auto preset)", contextWindow: 400000, rateMultiplier: 0.71 },
  { id: "deepseek-flash", name: "DeepSeek-V4.1-Flash", contextWindow: 400000, rateMultiplier: 0.05 },
  { id: "deepseek-v4-pro", name: "DeepSeek-V4-Pro", contextWindow: 1000000, rateMultiplier: 0.26 },
  { id: "qwen3.8-flash", name: "Qwen3.8-Flash", contextWindow: 1000000, rateMultiplier: 0.06 },
  // 限时 6 折：官方当前按 0.15x 展示；原价未公开，不写 originalRateMultiplier。
  { id: "glm-5.3-flashx", name: "GLM-5.3-FlashX", contextWindow: 1000000, rateMultiplier: 0.15, discountNote: "限时6折" },
  { id: "glm-5.3-flash", name: "GLM-5.3-Flash", contextWindow: 1000000, rateMultiplier: 0.06 },
  { id: "kimi-k3.1-pro", name: "Kimi-K3.1-Pro", contextWindow: 1048576, rateMultiplier: 0.88 },
  { id: "kimi-k2.8-preview", name: "Kimi-K2.8-Preview", contextWindow: 262144, rateMultiplier: 0.73 },
  { id: "MiniMax-M4", name: "MiniMax-M4", contextWindow: 400000, rateMultiplier: 0.41 },
  { id: "MiniMax-M3.1-Flash", name: "MiniMax-M3.1-Flash", contextWindow: 1000000, rateMultiplier: 0.11 },
  { id: "MiniMax-M3", name: "MiniMax-M3", contextWindow: 1000000, rateMultiplier: 0.24 },
  { id: "doubao-seed-2-1-pro-260915", name: "Doubao-Seed-2.1-Pro", contextWindow: 256000, rateMultiplier: 0.68 },
  { id: "qwen3.8-omni-flash", name: "Qwen3.8-Omni-Flash", contextWindow: 1000000 },
  { id: "deepseek-v4-flash-vision-exp", name: "DeepSeek-V4-Flash-Vision-Exp", contextWindow: 400000 },
  { id: "deepseek-v4-flash", name: "DeepSeek-V4-Flash", contextWindow: 400000 },
  { id: "qwen3.8-max", name: "Qwen3.8-Max", contextWindow: 1000000 },
  { id: "qwen3.7-max", name: "Qwen3.7-Max", contextWindow: 1000000 },
  { id: "qwen3.7-plus", name: "Qwen3.7-Plus", contextWindow: 1000000 },
  { id: "glm-5.3", name: "GLM-5.3", contextWindow: 1000000 },
  { id: "kimi-k3", name: "Kimi-K3", contextWindow: 1048576 },
  { id: "glm-5.2", name: "GLM-5.2", contextWindow: 1000000 },
  // 订阅优先档：官方截图有订阅优先标记且带锁（当前账号不可见），不与免费档混排。
  { id: "qwen4-max", name: "Qwen4-Max", rateMultiplier: 0.71, subPriority: true, paidTier: true },
  { id: "glm-5.4", name: "GLM-5.4", rateMultiplier: 1.08, subPriority: true, paidTier: true, discountNote: "限时85折" },
  { id: "kimi-k3.1-pro-highspeed", name: "Kimi-K3.1-Pro-Highspeed", rateMultiplier: 1.16, subPriority: true, paidTier: true },
];
