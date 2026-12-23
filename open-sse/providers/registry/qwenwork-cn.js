// QwenWork （千问办公） China — the qwenwork.cn deployment of the same
// product as `qwenwork` (international). Identical protocol, endpoints and
// COSY scheme; only the gateway host, client_id and redirect_uri differ
// (see shared/qwenwork/constants.js). Sign-in is via DingTalk / phone /
// Alibaba Cloud account on the gateway's /device/selectAccounts page, and
// the authorization step asks for an account AND a team — the selected
// team's credits are what calls are charged to.
export default {
  id: "qwenwork-cn",
  priority: 36,
  alias: "qwc",
  uiAlias: "qwc",
  display: {
    name: "QwenWork CN",
    icon: "work",
    color: "#E11D48",
    website: "https://qwenwork.cn",
    notice: {
      text: "使用您自己的千问办公账号通过设备码登录。授权页上请选择要使用的团队——调用将消耗所选团队的积分。",
      signupUrl: "https://qwenwork.cn",
    },
  },
  category: "oauth",
  // apikey 通道（CD sk-key 场景，issue #164）：CD 经 transfer/import 推
  // access-only 连接（ory_rt_ 不共享，官方客户端独占刷新），apiKey 槽位
  // 由 /api/providers 通道建连接时使用。
  authModes: ["oauth", "apikey"],
  hasOAuth: true,
  transport: {
    baseUrl: "https://gateway.qwenwork.cn/algo/api/v2/service/pro/sse/agent_chat_generation",
    headers: {},
    timeoutMs: 120000,
    stallTimeoutMs: 120000,
    usage: {
      url: "https://gateway.qwenwork.cn/api/v1/adapter/user/account-context?include=user,plan,quota,page,data_sharing",
    },
  },
  // Static fallback roster — the live "qwork" scene catalog (fetched via
  // qwenworkModels) is authoritative and plan-gated; passthroughModels lets
  // any catalog key route. Tier keys are the short names the current
  // desktop client actually offers; the qwork-* spellings are the same
  // tiers' long names.
  models: [
    { id: "flash", name: "标准" },
    { id: "pro", name: "高级" },
    { id: "qwen4-max", name: "Qwen4-Max" },
    { id: "qwen3.8-max-preview", name: "Qwen3.8-Max" },
    { id: "qwen3.8-flash", name: "Qwen3.8-Flash" },
    { id: "glm-5.4", name: "GLM-5.4" },
    { id: "ling-3.1-flash", name: "Ling-3.1-Flash" },
    { id: "deepseek-flash", name: "DeepSeek-V4.1-Flash" },
    { id: "deepseek-v4-pro", name: "Deepseek-V4-Pro" },
    { id: "glm-5.3", name: "GLM-5.3" },
    { id: "glm-5.3-flash", name: "GLM-5.3-Flash" },
    { id: "kimi-k3.1-pro", name: "Kimi-K3.1-Pro" },
    // 2026-12-23 现网实拉：CN 站 live 目录（chat-modes-v2，NAS 真实凭据走项目
    // 自带的 resolveQwenWorkModels）已下发 `kimi-k3.2-flash` / Kimi-K3.2-Flash
    // ——Kimi 官方首个 Flash 模型（描述「更快、更省，适合高频任务」）。
    // 条目字段：price_factor 0.35、is_vl true、is_reasoning true、
    // max_input_tokens 999963（context_config 1M 且为默认档）、format
    // openai/chat-completions、badges 「首发上线」、thinking_policy
    // auto→effort high / high→max / low→low、model_params.reasoning_effort=high。
    // 与 CodeBuddy CN/intl 的卡面 0.10x **不是同一口径**——这里是 QwenWork 自家
    // 积分倍率，两者不要混。live 目录是权威来源，静态行只是离线兜底。
    { id: "kimi-k3.2-flash", name: "Kimi-K3.2-Flash", rateMultiplier: 0.35 },
    // 2026-12-10 补登记：CN 站 live 目录实拉（NAS 真实凭据走项目自带的
    // resolveQwenWorkModels，chat-modes 通道）确认 `minimax-m4`（0.64x、500K 窗口、
    // enabled），两个账号目录一致。
    { id: "minimax-m4", name: "MiniMax-M4", rateMultiplier: 0.64 },
    { id: "minimax-m3.1-flash", name: "MiniMax-M3.1-Flash" },
    // ⚠️ 待办（2026-12-23 现网实拉发现，本次**未**修正，用户定「只保留 K3.2」）：
    // 下面这行的 id 是错的——CN 站 live 目录（chat-modes-v2）下发的是 **`step-5`**
    // （显示名 Step-5），上游**从不发布** `step-5-preview` 这个键，所以这行是
    // 幽灵行：passthroughModels 让它能被选中，但真发请求时 model_config 查不到
    // （`model_config for "step-5-preview" not yet known`）。
    // 改法就是把 id 换成 `step-5`（显示名照旧 Step-5）——但这会动一个已登记的
    // id（用户本地可能存过别名/模型锁），所以本次没动，需要时单独做。
    // 判据只看 live 目录，别拿客户端卡片反推 id。
    { id: "step-5-preview", name: "Step-5-Preview" },
  ],
  passthroughModels: true,
  oauth: {
    gatewayBaseUrl: "https://gateway.qwenwork.cn",
    deviceTokenUrl: "https://gateway.qwenwork.cn/api/v1/deviceToken/poll",
    refreshUrl: "https://gateway.qwenwork.cn/api/v1/deviceToken/refresh",
    userInfoUrl: "https://gateway.qwenwork.cn/api/v1/adapter/user/account-context?include=user,plan,quota,page,data_sharing",
    quotaUsageUrl: "https://gateway.qwenwork.cn/api/v1/adapter/user/account-context?include=user,plan,quota,page,data_sharing",
    loginUrl: "https://gateway.qwenwork.cn/device/selectAccounts",
    clientId: "e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb",
    redirectUri: "qwenwork-cn://",
  },
  features: {
    usage: true,
    usageApikey: true,
  },
};
