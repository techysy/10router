// Token Harbor — OpenAI-compatible aggregator. One API key reaches every
// model, billed per-token from a prepaid wallet. Model ids are bare (e.g.
// claude-opus-5.5, gpt-6-astra, deepseek-v4.1-flash:free) and are fetched live
// from the provider.
//
// thinkingFormat is deliberately NOT declared on the transport: Token Harbor
// forwards requests verbatim, so each model must resolve its own thinking wire
// format through providers/capabilities.js. Setting a provider-wide value
// would force one format (e.g. claude-adaptive) onto every model.
// 邀请码池（用户 2026-12-28 提供，4 条）：获取 API 入口每次读取随机取一条，
// 归因分散——与 crowllm / meoo 同款 getter。getter 在 provider 信息被 JSON
// 序列化（面板 API）时求值一次，即每次页面加载换一条。
const TOKENHARBOR_INVITE_LINKS = [
  "https://tokenharbor.ai/login?invite=TH-JFJA-7PRV",
  "https://tokenharbor.ai/login?invite=TH-UW2P-JTLZ",
  "https://tokenharbor.ai/login?invite=TH-DTGU-G3LV",
  "https://tokenharbor.ai/login?invite=TH-AQKD-NBZC",
];
const pickTokenHarborInviteLink = () =>
  TOKENHARBOR_INVITE_LINKS[Math.floor(Math.random() * TOKENHARBOR_INVITE_LINKS.length)];

export default {
  id: "tokenharbor",
  alias: "tokenharbor",
  aliases: ["th", "thh"],
  uiAlias: "tokenharbor",
  display: {
    name: "Token Harbor",
    icon: "anchor",
    color: "#0F766E",
    textIcon: "TH",
    website: "https://tokenharbor.ai",
    notice: {
      // 获取 API 入口 = 邀请码池轮换（见文件头 TOKENHARBOR_INVITE_LINKS）；
      // 控制台地址仍为 https://tokenharbor.ai/dashboard。
      get apiKeyUrl() {
        return pickTokenHarborInviteLink();
      },
    },
  },
  // 2026-12-28 用户调整：从 freeTier 移回 apikey（API 密钥提供商）分组。
  category: "apikey",
  authType: "apikey",
  // Keep Token Harbor inside the visible top 20 cards in the API Key grid on
  // fresh installs (unconnected providers fall through to priority ?? 999).
  priority: 45,
  transport: {
    baseUrl: "https://tokenharbor.ai/v1/chat/completions",
    validateUrl: "https://tokenharbor.ai/v1/models",
    retry: {
      429: 2,
    },
  },
  // 2026-12-28 对齐官网 https://tokenharbor.ai/models（2 Free + 16 Frontier + 13 Value = 31 条）。
  // 2026-12-29 核对官网 RSC 分层补齐元数据：
  //   - 2 条 Free（isFree: true, $0/$0）→ billingTier: "free", rateMultiplier: 0
  //   - 29 条按量付费（isFree: false）→ billingTier: "paid"
  //   - qwen4-max 官网标注 paidOnly: true → 额外标 paidTier: true
  //   - deepseek-v4-pro / deepseek-v4.1-flash-1214 官网标注 offPeak → 额外标 discountNote
  // models[0] 保持已验证的免费模型 deepseek-v4.1-flash:free（兼容 $0 余额新账号默认探测）；
  // 其余模型走官网最新清单，运行时仍支持 modelsFetcher 动态拉取与 passthroughModels 透传。
  // Ids are bare — Token Harbor does not prefix them by upstream vendor.
  models: [
    // Free (2)
    { id: "deepseek-v4.1-flash:free", name: "DeepSeek V4.1 Flash (Free)", billingTier: "free", rateMultiplier: 0 },
    { id: "mimo-v2.6-flash:free", name: "MiMo V2.6 Flash (Free)", billingTier: "free", rateMultiplier: 0 },
    // Frontier (16)
    { id: "claude-opus-5.6", name: "Claude Opus 5.6", billingTier: "paid" },
    { id: "claude-fable-5.2", name: "Claude Fable 5.2", billingTier: "paid" },
    { id: "gpt-6.3-astra", name: "GPT-6.3 Astra", billingTier: "paid" },
    { id: "gemini-4-neon", name: "Gemini 4 Neon", billingTier: "paid" },
    { id: "claude-sonnet-5.6", name: "Claude Sonnet 5.6", billingTier: "paid" },
    { id: "gemini-4-carbon", name: "Gemini 4 Carbon", billingTier: "paid" },
    { id: "gemini-helium", name: "Gemini Helium", billingTier: "paid" },
    { id: "gpt-6.2-sol", name: "GPT-6.2 Sol", billingTier: "paid" },
    { id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", billingTier: "paid" },
    { id: "gpt-6.1-terra", name: "GPT-6.1 Terra", billingTier: "paid" },
    { id: "kimi-k3.1-pro", name: "Kimi K3.1 Pro", billingTier: "paid" },
    { id: "muse-wonder-1.0", name: "Muse Wonder 1.0", billingTier: "paid" },
    { id: "qwen4-max", name: "Qwen4 Max", billingTier: "paid", paidTier: true },
    { id: "gemini-3.8-flash", name: "Gemini 3.8 Flash", billingTier: "paid" },
    { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro", billingTier: "paid", discountNote: "非高峰期 5 折（UTC 周一至周五 01:00–04:00、06:00–10:00 以外）" },
    { id: "gemini-4-argon", name: "Gemini 4 Argon", billingTier: "paid" },
    // Value (13)
    { id: "minimax-m4", name: "MiniMax M4", billingTier: "paid" },
    { id: "deepseek-v4.1-flash-1214", name: "DeepSeek V4.1 Flash 1214", billingTier: "paid", discountNote: "非高峰期 5 折（UTC 周一至周五 01:00–04:00、06:00–10:00 以外）" },
    { id: "subq-savant-1.5", name: "Subq Savant 1.5", billingTier: "paid" },
    { id: "muse-ember-1.1", name: "Muse Ember 1.1", billingTier: "paid" },
    { id: "step-5", name: "Step 5", billingTier: "paid" },
    { id: "claude-haiku-5.5", name: "Claude Haiku 5.5", billingTier: "paid" },
    { id: "muse-glimmer-1.5", name: "Muse Glimmer 1.5", billingTier: "paid" },
    { id: "inkling-2-small", name: "Inkling 2 Small", billingTier: "paid" },
    { id: "mimo-v2.6-pro", name: "MiMo V2.6 Pro", billingTier: "paid" },
    { id: "glm-5.3-flash", name: "GLM 5.3 Flash", billingTier: "paid" },
    { id: "mistral-large-4", name: "Mistral Large 4", billingTier: "paid" },
    { id: "gpt-6-luna", name: "GPT-6 Luna", billingTier: "paid" },
    { id: "qwen4-35b-a3b", name: "Qwen4 35B A3B", billingTier: "paid" },
  ],
  modelsFetcher: { url: "https://tokenharbor.ai/v1/models", type: "openai" },
  passthroughModels: true,
};
