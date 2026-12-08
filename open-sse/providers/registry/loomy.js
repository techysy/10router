export default {
  id: "loomy",
  priority: 96,
  alias: "loomy",
  uiAlias: "loomy",
  display: {
    name: "Loomy",
    icon: "auto_awesome",
    color: "#0284C7",
    textIcon: "LM",
    website: "https://loomy.xunfei.cn",
    notice: {
      // 凭据不是开放注册的 API Key，而是 Loomy 客户端（loomy.xunfei.cn）登录后的
      // 会话 token：本机客户端登录后由 CreditDaddy「本机导入 / 手机直登」捕获，
      // 或直接粘贴 session。chat 认 Bearer；/models 只认自定义 token 头（见
      // PROVIDER_MODELS_CONFIG.loomy）。session 约 14 天有效，客户端退出不影响。
      // 2026-11-15 用户点名：页面上要点明 CreditDaddy 的多账号管理 + 邀请码
      // 复制/填写能力 —— 多账号是 Loomy 的主用法，不写出来用户不知道去哪管理。
      text: "Manage multiple Loomy accounts in CreditDaddy — one-click copy & fill of invite codes, balances auto-synced to 10Router.",
      // 描述里的产品名渲染成内联链接（最新 Release 页）—— 用户看到
      // CreditDaddy 时下一反应就是「去哪下载」。
      textLink: {
        term: "CreditDaddy",
        href: "https://github.com/techysy/CreditDaddy/releases/latest",
      },
      apiKeyUrl: "https://loomy.xunfei.cn",
    },
  },
  category: "freeTier",
  authModes: ["apikey"],
  transport: {
    baseUrl: "https://loomyad.xunfei.cn/api/v1/chat/completions",
    format: "openai",
    auth: {
      combined: true,
      header: "Authorization",
      scheme: "bearer",
    },
  },
  // 2026-12-08 对齐 Loomy 2.0 桌面端模型选择器（截图权威源；本机 10R 无
  // Loomy 连接、客户端已迁 workspace 登录，无法用旧 token 打 live /models）：
  // 聊天 6 款——spark-x2.6 倍率从 2.5 降到 1.0（限时免费结束后重新定价），
  // qwen3.8-flash 1.0（此前 0.8），GLM-5.3-Flash 0.8 不变，DeepSeek V4.1
  // Flash 与 1017 变体均 2.0 不变，新增 Hy4 Flash 0.5。1017 仍带「推荐模型」
  // 徽标（客户端选中态，静态清单不编码为字段）。画图和 auto 档不在本 provider
  // （serviceKinds: ["llm"]）。2.0 客户端 live 目录来自 Core /api/v1/models，
  // 当前 10R 的 /models 探活仍走旧 loomyad 端点；如上游下线旧端点，刷新模型
  // 列表可能空手而归，但静态清单保证请求与选择器可用。
  models: [
    { id: "spark-x2.6", name: "Spark X2.6", rateMultiplier: 1.0 },
    { id: "DeepSeek-V4.1-Flash", name: "DeepSeek V4.1 Flash", rateMultiplier: 2.0 },
    { id: "deepseek-v4-flash-1017", name: "DeepSeek V4.1 Flash 1017", rateMultiplier: 2.0 },
    { id: "hy4-flash", name: "Hy4 Flash", rateMultiplier: 0.5 },
    { id: "GLM-5.3-Flash", name: "GLM 5.3 Flash", rateMultiplier: 0.8 },
    { id: "qwen3.8-flash", name: "Qwen 3.8 Flash", rateMultiplier: 1.0 },
  ],
  serviceKinds: ["llm"],
  passthroughModels: true,
  // 积分额度卡（issue #93）：records 探测出「永久积分 + 每日赠送积分」两张条
  features: {
    usage: true,
    usageApikey: true,
  },
};
