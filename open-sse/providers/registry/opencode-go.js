export default {
  id: "opencode-go",
  priority: 210,
  alias: "opencode-go",
  aliases: [
    "ocg",
  ],
  uiAlias: "ocg",
  display: {
    name: "OpenCode Go",
    icon: "terminal",
    color: "#E87040",
    textIcon: "OC",
    website: "https://opencode.ai/auth",
    notice: {
      text: "OpenCode Go subscription: $5/mo (then  0/mo). Access to Kimi, GLM, Qwen, MiMo, MiniMax, DeepSeek, Grok, GPT and more.",
      apiKeyUrl: "https://opencode.ai/auth",
    },
  },
  category: "apikey",
  features: {
    usage: true,
    usageApikey: true,
  },
  // Refresh Official Models pulls the live authenticated /v1/models endpoint;
  // the checked-in catalog below is only a fallback seed.
  transport: {
    baseUrl: "https://opencode.ai/zen/go/v1/chat/completions",
    headers: {},
  },
  // Multi-endpoint: pick the transport matching the client sourceFormat to skip
  // translation. Guarded per-model by `supportedFormats` (see chatCore) because
  // opencode-go models differ in endpoint support.
  transports: [
    { format: "openai", baseUrl: "https://opencode.ai/zen/go/v1/chat/completions", auth: { combined: true, header: "Authorization", scheme: "bearer" } },
    // /v1/messages is a native Anthropic Messages endpoint: it rejects the
    // OpenAI-style `reasoning_effort` with 400 "reasoning_effort: requires a
    // native Anthropic Messages target" (#224). `nativeAnthropicThinking` tells
    // the thinking normalizer that this endpoint speaks Anthropic's own
    // thinking shape (thinking:{type:"enabled",budget_tokens:N}).
    { format: "claude", baseUrl: "https://opencode.ai/zen/go/v1/messages", auth: { combined: true, header: "x-api-key", scheme: "raw", anthropicVersion: true }, nativeAnthropicThinking: true },
    { format: "openai-responses", baseUrl: "https://opencode.ai/zen/go/v1/responses", auth: { combined: true, header: "Authorization", scheme: "bearer" } },
  ],
  // Endpoint support follows the endpoint table in https://opencode.ai/docs/go/.
  // `/v1/models` is the authoritative *full* list (their docs say so verbatim), while that
  // table only documents the recommended subset — ids it does not cover inherit their
  // family's endpoint. A missing declaration is not harmless: chatCore uses the
  // sourceFormat-matched transport whenever the model declares nothing, so an undeclared
  // chat-only id would send a claude-format request to /messages and fail.
  models: [
    // /v1/responses only — any other client format is translated to the responses format,
    // because these ids are not served on /chat/completions or /messages.
    { id: "grok-4.7", name: "Grok 4.7", targetFormat: "openai-responses", supportedFormats: ["openai-responses"] },
    { id: "grok-4.6", name: "Grok 4.6", targetFormat: "openai-responses", supportedFormats: ["openai-responses"] },
    { id: "gpt-6-luna", name: "GPT 6 Luna", targetFormat: "openai-responses", supportedFormats: ["openai-responses"] },
    { id: "gpt-5.6-luna", name: "GPT 5.6 Luna", targetFormat: "openai-responses", supportedFormats: ["openai-responses"] },
    { id: "muse-spark-1.3-contributor", name: "Muse Spark 1.3 Contributor", targetFormat: "openai-responses", supportedFormats: ["openai-responses"] },
    { id: "muse-spark-1.2-contributor", name: "Muse Spark 1.2 Contributor", targetFormat: "openai-responses", supportedFormats: ["openai-responses"] },

    // /chat/completions only.
    { id: "glm-5.3-flash", name: "GLM 5.3 Flash (Vision)", supportedFormats: ["openai"] },
    { id: "glm-5.3", name: "GLM 5.3", supportedFormats: ["openai"] },
    { id: "glm-5.3-fast", name: "GLM 5.3 Fast", supportedFormats: ["openai"] },
    // 2026-12-10 补登记：公开 /zen/go/v1/models 实拉（HTTP 200，37 项）含
    // glm-5.4，同族 glm-5.3 同端点（chat/completions only）。
    { id: "glm-5.4", name: "GLM 5.4", supportedFormats: ["openai"] },
    { id: "glm-5.2", name: "GLM 5.2", supportedFormats: ["openai"] },
    { id: "glm-5.1", name: "GLM 5.1", supportedFormats: ["openai"] },
    { id: "glm-5", name: "GLM 5", supportedFormats: ["openai"] },
    { id: "kimi-k3", name: "Kimi K3", supportedFormats: ["openai"] },
    { id: "kimi-k3.1-pro", name: "Kimi K3.1 Pro", supportedFormats: ["openai"] },
    { id: "kimi-k3.1-pro-fast", name: "Kimi K3.1 Pro Fast", supportedFormats: ["openai"] },
    // 2026-12-23 公开目录实拉（https://opencode.ai/zen/go/v1/models，HTTP 200，41 项
    // ——该目录无需凭据即可读）新增 `kimi-k3.2-flash` / Kimi K3.2 Flash（canonical
    // moonshotai/kimi-k3.2-flash，release_date 2026-12-22）。条目自报：
    // limit.context 1048576 / limit.output 1048576、cost input $0.30 / output
    // $1.20 / cache_read $0.006 / cache_write $0.30（与 Moonshot 官方价格表
    // 逐项一致）、modalities text+image+video 进 / text 出、reasoning true
    // （default effort high，档位 low/high/max）、api 只给 chat-completions
    // （recommended_api 也是它）→ 端点声明沿用 Kimi 家族的 ["openai"]。
    // 官方文档 /docs/go/ 的模型表也已列出「Kimi K3.2 Flash」（0 天数据留存 / ZDR）。
    { id: "kimi-k3.2-flash", name: "Kimi K3.2 Flash", supportedFormats: ["openai"] },
    // ⚠️ 待办（2026-12-23 公开目录实拉发现，本次**未**登记，用户定「只保留 K3.2」）：
    // 公开目录（/zen/go/v1/models，现 41 项）相对本表还多这些行——
    //   · `gemini-4-argon`（对话模型，opencode-zen 侧已按 ["openai"] 登记，
    //     同款可照抄；canonical 有 gemini-4-argon 行，能力不用另写）
    //   · embedding 三款：text-embedding-3-small / qwen3-embedding-8b /
    //     gemini-embedding-2（**嵌入模型**，10r 的对话通道用不上；本表历史上就
    //     不收 embedding 行，别顺手加）
    //   · decision 类型五款：jev-1.14 / jev-1.16 / gemini-decision-1 /
    //     gemini-decision-2 / gpt-6-luna-decision（decision 模型，走
    //     Decisions API，与本表的 chat 端点不同，另行确认端点后再登记）
    //   · `minimax-m3.1-flash` 是**刻意不登记**的（见文件头说明），别改。
    { id: "kimi-k2.7-code", name: "Kimi K2.7 Code", supportedFormats: ["openai"] },
    { id: "kimi-k2.6", name: "Kimi K2.6", supportedFormats: ["openai"] },
    { id: "kimi-k2.5", name: "Kimi K2.5", supportedFormats: ["openai"] },
    { id: "longcat-2.0", name: "LongCat 2.0", supportedFormats: ["openai"] },
    { id: "longcat-2.5", name: "LongCat 2.5", supportedFormats: ["openai"] },
    { id: "longcat-2.5-preview-free", name: "LongCat 2.5 Preview (Free)", supportedFormats: ["openai"] },
    // 文档端点表直接收录的免费 id（无家族可继承，表就是依据）；能力行见
    // capabilities.js（models.dev 的 opencode-go/opencode 条目给了完整规格）。
    { id: "space-bunny-free", name: "Space Bunny (Free)", supportedFormats: ["openai", "claude"] },
    { id: "space-bunny", name: "Space Bunny", supportedFormats: ["openai", "claude"] },
    // V4.1-Flash 在 opencode-go 有两个 id：官方文档表主推的 deepseek-v4.1-flash，
    // 以及 /models 目录里同时列出的 deepseek-flash（与 DeepSeek 第一方同名）。
    // 文档表只把 /chat/completions 列为推荐端点，但这条通道三个端点在现网都可用
    // （同一上游的 deepseek-v4-flash 已把该 id 路由到 V4.1 Flash，等于这条声明已被
    // 现网验证过），因此 DeepSeek 组维持三端点声明。
    { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", supportedFormats: ["openai", "claude", "openai-responses"] },
    { id: "deepseek-v4.1-flash-fast", name: "DeepSeek V4.1 Flash Fast", supportedFormats: ["openai", "claude", "openai-responses"] },
    { id: "deepseek-flash", name: "DeepSeek V4.1 Flash (alias id)", supportedFormats: ["openai", "claude", "openai-responses"] },
    { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro", supportedFormats: ["openai", "claude", "openai-responses"] },
    { id: "deepseek-v4-flash", name: "DeepSeek V4 Flash", supportedFormats: ["openai", "claude", "openai-responses"] },
    { id: "deepseek-v4-flash-vision-exp", name: "DeepSeek V4 Flash Vision (Exp)", supportedFormats: ["openai", "claude", "openai-responses"] },
    { id: "mimo-v2.6-flash", name: "MiMo V2.6 Flash", supportedFormats: ["openai"] },
    { id: "mimo-v2.6-pro", name: "MiMo V2.6 Pro", supportedFormats: ["openai"] },
    { id: "mimo-v2.5", name: "MiMo V2.5", supportedFormats: ["openai"] },
    { id: "mimo-v2.5-pro", name: "MiMo V2.5 Pro", supportedFormats: ["openai"] },
    { id: "mimo-v2-pro", name: "MiMo V2 Pro", supportedFormats: ["openai"] },
    { id: "mimo-v2-omni", name: "MiMo V2 Omni", supportedFormats: ["openai"] },
    { id: "hy4-preview", name: "Hy4 Preview", supportedFormats: ["openai"] },
    { id: "hy4", name: "Hy4", supportedFormats: ["openai"] },
    { id: "hy4-flash", name: "Hy4 Flash", supportedFormats: ["openai"] },
    { id: "step-5", name: "Step 5", supportedFormats: ["openai"] },
    { id: "muse-ember-1.1", name: "Muse Ember 1.1", supportedFormats: ["openai"] },
    { id: "subq-savant-1.4-free", name: "SubQ Savant 1.4 Free", supportedFormats: ["openai"] },
    { id: "beam-contributor", name: "Beam Contributor", supportedFormats: ["openai"] },
    { id: "iceman-contributor-free", name: "Iceman Contributor Free", supportedFormats: ["openai"] },
    { id: "hy3", name: "Hy3", supportedFormats: ["openai"] },
    { id: "hy3-preview", name: "Hy3 Preview", supportedFormats: ["openai"] },

    // /messages + /chat/completions.
    // minimax-m4（2026-12-09 实拉公开目录 /zen/go/v1/models）：条目自报 api = chat-completions
    // + messages，与 MiniMax 家族一致；目录里另有 minimax-m3.1-flash，本次未纳入。
    { id: "minimax-m4", name: "MiniMax M4", supportedFormats: ["openai", "claude"] },
    { id: "claude-haiku-5-5", name: "Claude Haiku 5.5", supportedFormats: ["openai", "claude"] },
    { id: "qwen4-max", name: "Qwen 4 Max", supportedFormats: ["openai", "claude"] },
    { id: "minimax-m3", name: "MiniMax M3", supportedFormats: ["openai", "claude"] },
    { id: "minimax-m2.7", name: "MiniMax M2.7", supportedFormats: ["openai", "claude"] },
    { id: "minimax-m2.5", name: "MiniMax M2.5", supportedFormats: ["openai", "claude"] },
    { id: "qwen3.8-max", name: "Qwen 3.8 Max", supportedFormats: ["openai", "claude"] },
    { id: "qwen3.8-flash", name: "Qwen 3.8 Flash", supportedFormats: ["openai", "claude"] },
    { id: "qwen3.7-max", name: "Qwen 3.7 Max", supportedFormats: ["openai", "claude"] },
    { id: "qwen3.7-plus", name: "Qwen 3.7 Plus", supportedFormats: ["openai", "claude"] },
    { id: "qwen3.6-plus", name: "Qwen 3.6 Plus", supportedFormats: ["openai", "claude"] },
    { id: "qwen3.5-plus", name: "Qwen 3.5 Plus", supportedFormats: ["openai", "claude"] },

    // Catalog-only ids: present in /v1/models but absent from the endpoint table
    // (models.dev marks the others of this group deprecated). Endpoint inherited from
    // the family.
    { id: "grok-4.5", name: "Grok 4.5", targetFormat: "openai-responses", supportedFormats: ["openai-responses"] },
    // omen-alpha has no family and no first-party spec, so it deliberately carries no
    // supportedFormats at all: an openai-format request lands on /chat/completions exactly
    // as an explicit ["openai"] would, while claude/responses clients keep their own
    // endpoint instead of being funnelled somewhere unverified. It sits in the capability
    // audit's allowlist as a codename.
    { id: "omen-alpha", name: "Omen Alpha" },
  ],
};
