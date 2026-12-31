// 邀请码池（用户 2026-11-22 提供，3 条）。
const MEOO_INVITE_LINKS = [
  "https://meoo.com/?inviteCode=2i2N6e2y",
  "https://meoo.com/?inviteCode=ycDdBjLV",
  "https://meoo.com/?inviteCode=Raxntxwk",
];
const pickMeooInviteLink = () => MEOO_INVITE_LINKS[Math.floor(Math.random() * MEOO_INVITE_LINKS.length)];
const meoo = {
  id: "meoo",
  // 2026-12-31: 每日签到不再发放积分且 API 已无法使用，从供应商列表下架隐藏；保留注册表以兼容存量连接与历史统计。
  hidden: true,
  priority: 32,
  alias: "meoo",
  uiAlias: "meoo",
  display: {
    name: "Meoo",
    icon: "auto_awesome",
    color: "#6C5CE7",
    website: "https://meoo.com",
    notice: {
      // 聊天 AK 按项目签发（api.meoo.host 401「项目服务 AK 格式非法」的头号
      // 原因：账号下没有任何项目）。指引直接写在供应商页顶部提示条上，
      // 用户不用翻日志 —— 2026-11-15 真机踩坑后用户点名要上页面。
      // 用户提供的阿里云公告原文（2026-12-08）：Free 套餐云服务转 7 天体验、
      // 12-08 结束后 14 天冻结、第 15 天未订阅删除云服务及数据库。作为第二条
      // 提示条挂在 Meoo 详情页（notice.notices 由详情页逐条渲染），保持原文
      // 直显——用户要求原文照抄，不改写也不精简，故不走 translate()。
      notices: ["【阿里云】Meoo个人版权益12月1日起调整：Free套餐云服务将转为7天限时体验，12月8日00:00结束后进入14天冻结期，第15天仍未订阅将删除云服务及数据库，欢迎尽早订阅享受新用户首单折扣。详情登录Meoo查看。"],
      text: "Meoo chat needs a project service AK — create at least one project on meoo.com (cloud services on) first. Once it exists, the AK is picked up automatically; until then chat returns 401 while balance and check-in keep working.",
      signupUrl: "https://meoo.com",
      // 邀请码池轮换（croli 5 码池同款 getter）：provider 信息被面板 API
      // 序列化时求值一次，即每次页面加载换一条，新账号归因分散。
      get apiKeyUrl() {
        return pickMeooInviteLink();
      },
    },
    deprecated: true,
    deprecationNotice:
      "⚠️ Meoo 每日签到已不再发放积分且 API 已无法使用，已从 10Router 供应商列表及内置签到（含自动调度与手动入口）下架。存量连接与历史用量统计保持兼容，如需避免继续向已失效端点发请求，请手动禁用或删除对应连接。",
  },
  category: "oauth",
  authModes: ["oauth", "apikey"],
  hasOAuth: true,
  // Meoo's production OAuth app only registers the CLI's loopback
  // redirect_uri — a dashboard-initiated login ALWAYS dies with
  // invalid_redirect_uri (2026-11-14/15 真机两踩). The login therefore
  // happens inside CreditDaddy and syncs over (creditDaddySync), or the
  // user pastes the control-plane key. authModes keeps "oauth" so
  // CD-pushed OAuth-token connections still refresh/transfer.
  oauthLoginHidden: true,
  // API-key mode takes a PROJECT service AK (meoo_project_service_v1.…),
  // issued per project by the control plane — not the meoo_ak_ control key
  // and not an OAuth token (both are rejected by the gateway with 401).
  authHint: "项目服务 AK (meoo_project_service_v1....) — 在 Meoo 项目的云服务环境中获取，或粘贴控制面 Key 自动解析；登录授权走 CreditDaddy 同步",
  transport: {
    baseUrl: "https://api.meoo.host/meoo-ai/compatible-mode/v1/chat/completions",
    validateUrl: "https://api.meoo.host/meoo-ai/compatible-mode/v1/models",
    headers: {},
    timeoutMs: 120000,
  },
  // Live catalog: GET /models on the gateway (Bearer = project AK) returns
  // bare ids; open-sse/services/meooModels.js merges specs + handles AK
  // re-resolution, and /v1/models prefers it over the static list below.
  modelsFetcher: { url: "https://api.meoo.host/meoo-ai/compatible-mode/v1/models", type: "openai" },
  // Usage = the control-plane points ledger. API-key (paste-key)
  // connections read it with the stored control key, so the usage route
  // must admit them alongside OAuth connections (USAGE_APIKEY_PROVIDERS
  // derives from this flag).
  features: {
    usage: true,
    usageApikey: true,
  },
  passthroughModels: true,
  models: [
    // priceTier: Meoo 官方模型选择器的价格倾向分级（便宜/适中/较贵/超贵），
    // 2026-11-15 官网逐一比对；官方未展示的模型不标（诚实缺省）。
    { id: "qwen3.8-max", name: "Qwen3.8-Max", priceTier: "premium" },
    { id: "qwen3.8-flash", name: "Qwen3.8-Flash", priceTier: "cheap" },
    // 2026-11-18 live 探测:Qwen4-Max 正式版上架 id `qwen4-max`(官网选择器同示
    // 「超贵」),preview 已从网关下架;小写口径沿用(大写形式 400,2026-11-13 实测)。
    { id: "qwen4-max", name: "Qwen4-Max", priceTier: "premium" },
    { id: "qwen3.7-max", name: "Qwen3.7-Max", priceTier: "pricey" },
    { id: "qwen3.7-plus", name: "Qwen3.7-Plus", priceTier: "cheap" },
    { id: "deepseek-v4.1-flash-1017", name: "DeepSeek V4.1 Flash", priceTier: "cheap" },
    { id: "deepseek-v4-pro-0813", name: "DeepSeek V4 Pro", priceTier: "moderate" },
    { id: "deepseek-v4-flash-0731", name: "DeepSeek V4 Flash", priceTier: "cheap" },
    { id: "glm-5.2", name: "GLM-5.2", priceTier: "pricey" },
    { id: "glm-5.2-fast-preview", name: "GLM-5.2-Fast", priceTier: "premium" },
  ],
  oauth: {
    // Public OAuth client shipped inside the official CLI
    // (@aliyun-meoo/cli, dist/lib/oauth.js): no secret, PKCE S256,
    // scope "cli.compat". resolveMeooCliClientId picks prod vs test by
    // API hostname; the gateway only ever talks to the production host.
    clientId: "meoo_app_tdWlRbpvAxN1EjmZ8XICxdTh",
    testClientId: "meoo_app_SFNvmHUFNePxyyfGjCd9hyaE",
    authorizeUrl: "https://meoo.com/oauth/authorize",
    tokenUrl: "https://meoo.com/oauth/token",
    refreshUrl: "https://meoo.com/oauth/token",
    revokeUrl: "https://meoo.com/oauth/revoke",
    scope: "cli.compat",
    codeChallengeMethod: "S256",
    refresh: { encoding: "form" },
    apiBaseUrl: "https://meoo.com",
    gatewayBaseUrl: "https://api.meoo.host/meoo-ai/compatible-mode/v1",
    userInfoUrl: "https://meoo.com/open/v1/cli-compat/account/identity",
    pointsUrl: "https://meoo.com/open/v1/cli-compat/account/points",
  },
};

export default meoo;
