// AutoClaw（智谱澳龙 / AutoGLM 桌面端）— wire constants, single source of truth.
//
// Reverse-engineered protocol, ported from hj01857655/AutoClaw2api
// (docs/dual-domain-protocol.md + internal/{oauth,lanes,account}, 2026-10-26
// field notes) and cross-checked against hubo1989/opencode-autoclaw-auth
// (index.mjs). NOT an official API — upstream can change it without notice.
//
// Two independent account systems, so two registry entries:
//
//   | provider     | login                              | account host              | chat host / path                                              |
//   |--------------|------------------------------------|---------------------------|---------------------------------------------------------------|
//   | autoclaw     | Z.AI web OAuth                     | autoglm-api.autoglm.ai    | autoglm-api.autoglm.ai/autoclaw-proxy/proxy/autoclaw/v1/chat/completions |
//   | autoclaw-cn  | +86 phone SMS code (no OAuth link) | autoglm-api.zhipuai.cn    | autoglm-acceleration-api.zhipuai.cn/autoclaw-proxy/proxy/autoclaw/chat/completions (no /v1) |
//
// Tokens do NOT cross domains (intl token on the CN chat host → 401 and vice
// versa). The refresh/access JWT's `source_id` claim tells them apart:
// starts with "agent" = CN (SMS) account, anything else = intl OAuth account.
//
// Every call (account plane AND chat) carries the managed-layer signature
//   X-Auth-Appid / X-Auth-TimeStamp / X-Auth-Sign = md5(appId&ts&appKey)
// plus the client identity headers (X-Version / X-Tm / X-Product /
// X-Channel / X-Lang) and an EXPLICIT User-Agent — the upstream WAF answers a
// missing / library-default UA with 405 (Aliyun block page).

export const AUTOCLAW_APP_ID = "100003";
export const AUTOCLAW_APP_KEY = "38d2391985e2369a5fb8227d8e6cd5e5";
export const AUTOCLAW_PRODUCT = "autoclaw";
// Account-plane request bodies always carry source_id + device_id (the
// official client hard-codes them; missing device_id → 400001).
// source_id must FOLLOW THE REGION, never a constant: the account plane mints
// the outgoing token family from the request body's source_id ("agent" →
// agent* = CN family, "autoclaw" → autoclaw* = intl family) — see
// autoclawSourceId() in client.js and CreditDaddy issue #78.
export const AUTOCLAW_SOURCE_ID = "autoclaw";
export const AUTOCLAW_CN_SOURCE_ID = "agent";

export const AUTOCLAW_GLOBAL_HOST = "https://autoglm-api.autoglm.ai";
export const AUTOCLAW_CN_HOST = "https://autoglm-api.zhipuai.cn";
// The managed acceleration host — the account plane's third domain (the CN
// chat gateway rides the same host). CreditDaddy 2026-12-18: an intl-family
// token is rejected by autoglm.ai (code 410000) but accepted here, so
// account-plane reads must be able to fail over to it.
export const AUTOCLAW_ACCEL_HOST = "https://autoglm-acceleration-api.zhipuai.cn";
// CN chat rides the desktop "managed" gateway — a third host.
export const AUTOCLAW_CN_CHAT_HOST = AUTOCLAW_ACCEL_HOST;

export const AUTOCLAW_CHAT_URL_INTL = `${AUTOCLAW_GLOBAL_HOST}/autoclaw-proxy/proxy/autoclaw/v1/chat/completions`;
export const AUTOCLAW_CHAT_URL_CN = `${AUTOCLAW_CN_CHAT_HOST}/autoclaw-proxy/proxy/autoclaw/chat/completions`;

export const AUTOCLAW_PATHS = {
  oauthUrl: (vendor) => `/userapi/overseasv1/${vendor}-oauth-url`,
  oauthLogin: (vendor) => `/userapi/overseasv1/${vendor}-oauth-login`,
  captchaConfig: "/userapi/overseasv1/oauth-captcha-config",
  smsSend: "/userapi/v1/agent-send-code",
  // The trailing slash is part of the endpoint shape (without it → 404).
  smsLogin: "/userapi/v1/agent-login/",
  refresh: "/userapi/v1/refresh",
  refreshAlt: "/userapi/v1/agent-refresh",
  userProfile: "/userapi/v1/user-profile",
  wallets: `/agent-assetmgr/api/v2/wallets?biz_app_id=${AUTOCLAW_PRODUCT}`,
  // Per-instance expiry ledger (live-read 2026-11-29 on the CN managed host,
  // same host family as /wallets): the v2 wallets answer carries NO per-pack
  // expiry — every category wallet is one flattened number — so the expiry
  // breakdown only exists here. `window_seconds` caps how far ahead to look
  // (the official client sends 366d = its schema max); `page_token` paginates.
  pointsExpiring: `/agent-assetmgr/api/v1/points/expiring?biz_app_id=${AUTOCLAW_PRODUCT}`,
  pointsExpiringInstances: `/agent-assetmgr/api/v1/points/expiring-instances?biz_app_id=${AUTOCLAW_PRODUCT}`,
  ledgers: "/agent-assetmgr/api/v1/ledgers_std",
  // 2026-12-22 (CreditDaddy 实测): 官方客户端已换成新版签到卡（VIP 横幅 + 连签
  // 7 格），状态读 GET …/checkin/card、领取 POST …/checkin/claim；旧 task-list /
  // task-complete 在三个域名全 404。新版是唯一可用路径，旧端点只在传输层失败时
  // 兜底。
  checkinCard: "/asset-operation/api/v2/checkin/card",
  checkinClaim: "/asset-operation/api/v2/checkin/claim",
  // Task endpoints hang under /autoclaw-proxy/proxy/ as SIBLINGS of the chat
  // base (…/proxy/autoclaw/autoclaw-task-list is a 404).
  taskList: "/autoclaw-proxy/proxy/autoclaw-task-list",
  taskComplete: "/autoclaw-proxy/proxy/autoclaw-task-complete",
};

// Refresh: first hop /refresh; business code 400002 → second hop /agent-refresh.
export const AUTOCLAW_REFRESH_FALLBACK_CODE = 400002;
export const AUTOCLAW_DAILY_SIGNIN_TASK = "daily_signin";

// 新版签到领取的业务码 → 可读原因（与官方客户端常量一致）。
// 650304 = 今天已经领过（幂等命中，不是失败）；410000 = 这个域不认这枚 token。
export const AUTOCLAW_CHECKIN_FAIL_CODES = {
  650301: "not_eligible",
  650302: "processing",
  650303: "identity_unavailable",
  650304: "already_claimed",
  410000: "unauthenticated",
};

// Region identity (doc table "双供应商 / 双域"). The gateways do not
// hard-check X-Channel today (AutoClaw2api saw "official" pass on both), but
// we send the values each official client sends.
export const AUTOCLAW_REGIONS = {
  intl: {
    providerId: "autoclaw",
    accountHost: AUTOCLAW_GLOBAL_HOST,
    chatUrl: AUTOCLAW_CHAT_URL_INTL,
    channel: "AutoClaw4",
    version: "1.18.1",
    agentId: null,
  },
  cn: {
    providerId: "autoclaw-cn",
    accountHost: AUTOCLAW_CN_HOST,
    chatUrl: AUTOCLAW_CHAT_URL_CN,
    channel: "AutoClaw26",
    version: "2.1.0",
    agentId: "main",
  },
};

// Intl web OAuth. The OAuth client only accepts navigate_uri values shaped
// http://localhost:<official TokenServer port>/auth/callback-<vendor>
// (random port / custom path → "Redirect URI not registered for this
// client"). Nothing listens there from the dashboard, so the user pastes
// the dead-page URL back (paste-callback, same shape as croli / junie).
export const AUTOCLAW_OAUTH_PORTS = [18432, 19654, 19723, 53699];
// AutoClaw unified its account system: new users register via Z.AI, and the
// Google sign-in path was retired — only the zai vendor remains.
export const AUTOCLAW_OAUTH_VENDORS = ["zai"];
export const AUTOCLAW_DEFAULT_VENDOR = "zai";
// The authorize page must live on the vendor's own host (main.cjs
// isTrustedOAuthUrl) — handing a code to any other host leaks the account.
export const AUTOCLAW_OAUTH_HOSTS = {
  zai: "chat.z.ai",
};
// Registrable domains each vendor's authorize page may live on (exact host or
// a subdomain of it). The intl build's zai vendor lands on z.ai (chat.z.ai),
// the CN account system on chatglm.cn / bigmodel.cn.
export const AUTOCLAW_OAUTH_TRUSTED_DOMAINS = {
  zai: ["chatglm.cn", "z.ai", "bigmodel.cn", "zhipuai.cn"],
};
export function autoclawRedirectUri(vendor = AUTOCLAW_DEFAULT_VENDOR, port = AUTOCLAW_OAUTH_PORTS[0]) {
  return `http://localhost:${port}/auth/callback-${vendor}`;
}

// Models — transcribed from the desktop client's own catalog endpoint
// GET <host>/autoclaw-proxy/proxy/autoclaw-model-config (needs a live token;
// the same payload lands in the client's settings.json models.catalog).
// Live-read on BOTH accounts 2026-12-30:
//   · intl (autoglm-api.autoglm.ai): 6 models; `zai_auto-fast` is 0.7× and
//     `zai_glm-5.3-flashx` is absent.
//   · CN (autoglm-acceleration-api.zhipuai.cn, cross-checked on two accounts):
//     7 models; `zai_auto-fast` is 1× and `zai_glm-5.3-flashx` is present
//     (hideInRegularAgent: true, pricingPromotion badge "限时专属",
//     scope: ["autoLegal"]).
// Route ids keep the zai_/zaicoding_ prefix on the user-facing side and in
// X-Request-Model; the body `model` has it stripped.
//
// History: GLM-5.4 previously used `zai_glm-x-preview` (2026-11-26) and was
// promoted to `zai_glm-5.4` in the live catalog by 2026-12-30. GLM-5.3 still
// uses `zaicoding_glm-5.3`. `zai_glm-5-turbo` and the tdpsk_deepseek-* rows
// were delisted upstream (calls answer 400 illegal model) — not listed.
//
// rateMultiplier = upstream `creditCostFactor` verbatim (0.4 / 0.7 / 1 / 2.25 …).
// The client's picker prints only the qualitative `creditConsumptionLevel`
// (低/中/高) in its 消耗 column; both facts ride the row so ModelRow can show
// the number AND the tier without inventing either. Order = the client's sort.
//
// vision comes from the catalog's `input` array (2026-12-30 live read):
// every model except `zaicoding_glm-5.3` lists `image` + `text`;
// `zaicoding_glm-5.3` lists `["text"]` only (live image probe also 500s).
const AUTOCLAW_SHARED_TAIL = [
  {
    id: "zai_glm-5.4",
    name: "GLM-5.4",
    rateMultiplier: 2.25,
    creditLevel: "high",
    discountNote: "限时半价",
  },
  {
    id: "zaicoding_glm-5.3",
    name: "GLM-5.3",
    rateMultiplier: 2.25,
    creditLevel: "high",
    discountNote: "限时半价",
  },
  { id: "zai_glm-5.3-flash", name: "GLM-5.3-Flash", rateMultiplier: 0.5, creditLevel: "low" },
];

export const AUTOCLAW_INTL_MODELS = [
  { id: "zai_auto", name: "Auto", rateMultiplier: 0.4, creditLevel: "low" },
  { id: "zai_auto-fast", name: "Auto-Fast", rateMultiplier: 0.7, creditLevel: "medium" },
  ...AUTOCLAW_SHARED_TAIL,
  { id: "zai_glm-5.3-flashx-legal", name: "GLM-5.3-FlashX-Legal", rateMultiplier: 1.4, creditLevel: "medium" },
];

export const AUTOCLAW_CN_MODELS = [
  { id: "zai_auto", name: "Auto", rateMultiplier: 0.4, creditLevel: "low" },
  { id: "zai_auto-fast", name: "Auto-Fast", rateMultiplier: 1, creditLevel: "medium" },
  ...AUTOCLAW_SHARED_TAIL,
  {
    id: "zai_glm-5.3-flashx",
    name: "GLM-5.3-FlashX",
    rateMultiplier: 1.4,
    creditLevel: "medium",
    discountNote: "限时专属",
  },
  { id: "zai_glm-5.3-flashx-legal", name: "GLM-5.3-FlashX-Legal", rateMultiplier: 1.4, creditLevel: "medium" },
];

export const AUTOCLAW_DEFAULT_MODEL = "zai_auto";
// 1M (1,048,576) context window / 131,072 max output across all live rows (2026-12-30).
export const AUTOCLAW_CONTEXT_WINDOW = 1_000_000;
// Upstream reasoning variants are low / high / max only.
export const AUTOCLAW_REASONING_LEVELS = ["low", "high", "max"];

const PROVIDER_PREFIXES = ["zai", "zaicoding", "tdpsk", "zhipu"];

/** "zai_auto" → "auto"; anything without a known prefix is returned as-is. */
export function stripAutoclawModelPrefix(model) {
  const m = String(model || "");
  for (const sep of ["_", "-"]) {
    const i = m.indexOf(sep);
    if (i > 0 && PROVIDER_PREFIXES.includes(m.slice(0, i))) return m.slice(i + 1);
  }
  return m;
}

// ── Chat body constraints (2.x gateway) ─────────────────────────────────────
// The system prompt must contain the 2.x banner (containment match).
export const AUTOCLAW_BANNER = "You are AutoClaw. Answer the user directly and concisely.";
// max_tokens family → 406 with an EMPTY body (indistinguishable from other
// 406s), so they must never leave the gateway.
export const AUTOCLAW_FORBIDDEN_FIELDS = ["max_tokens", "max_completion_tokens", "max_output_tokens"];
// Fields the upstream does not accept; OpenAI clients commonly send them.
export const AUTOCLAW_STRIP_FIELDS = [
  "frequency_penalty", "presence_penalty", "logit_bias",
  "logprobs", "top_logprobs", "n", "seed", "user",
  "parallel_tool_calls", "store", "metadata", "service_tier",
];
// 2.x system-prompt denylist: case-insensitive substring → 406. Order is the
// replacement order (must match AutoClaw2api lanes.ForeignIdentityPhrases).
export const AUTOCLAW_FOREIGN_IDENTITY_PHRASES = [
  "you are claude code",
  "you are cursor",
  "you are cline",
  "you are codex",
  "you are qwen code",
  "you are opencode",
  "you are hermes agent",
  "you are an interactive cli tool that helps users with software engineering tasks",
  "you are an interactive agent in traecode",
  "claude agent sdk",
];
export const AUTOCLAW_FOREIGN_IDENTITY_REPLACEMENT = "You are AutoClaw";
export const AUTOCLAW_FOREIGN_IDENTITY_REPLACEMENTS = { "claude agent sdk": "AutoClaw" };

export const AUTOCLAW_HTTP_TIMEOUT_MS = 20_000;
// 签到面会按域名 failover（本域 → 加速域 → 另一域），单跳超时压到 12s，
// 免得三跳全挂时把卡面渲染拖成 36s。
export const AUTOCLAW_CHECKIN_TIMEOUT_MS = 12_000;
// Access JWTs live ~24h; refresh ahead.
export const AUTOCLAW_REFRESH_LEAD_MS = 10 * 60 * 1000;
export const AUTOCLAW_FALLBACK_EXPIRES_IN_S = 5 * 3600;

// Business codes → readable reason (AutoClaw2api oauth.businessCodes).
export const AUTOCLAW_BUSINESS_CODES = {
  400000: "登录已失效，请重新登录",
  400001: "请求参数缺失或格式不对",
  400002: "签名校验未通过",
  429: "操作太频繁，请稍后再试",
  630202: "验证码错误",
  630203: "操作太频繁，请稍后再试",
  630012: "账号最近注销过",
  631000: "登录失败（客户端身份头缺失）",
  631010: "不是该企业成员",
  631011: "企业已停用",
  631012: "企业服务不可用",
  631013: "企业不支持此操作",
  631014: "所在地区不支持",
  631015: "企业账号需先选择身份",
  631016: "身份凭证过期，请重新登录",
};

export const AUTOCLAW_CN_PHONE_RE = /^1[3-9]\d{9}$/;
