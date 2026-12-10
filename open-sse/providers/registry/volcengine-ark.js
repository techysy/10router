export default {
  id: "volcengine-ark",
  priority: 270,
  alias: "volcengine-ark",
  aliases: [
    "ark",
  ],
  uiAlias: "ark",
  display: {
    name: "Volcengine Ark",
    icon: "cloud",
    color: "#1677FF",
    textIcon: "ARK",
    website: "https://ark.cn-beijing.volces.com",
    notice: {
      apiKeyUrl: "https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey",
    },
  },
  category: "apikey",
  transport: {
    baseUrl: "https://ark.cn-beijing.volces.com/api/coding/v3/chat/completions",
    headers: {},
  },
  models: [
    { id: "Doubao-Seed-2.0-Code", name: "Doubao-Seed-2.0-Code" },
    { id: "Doubao-Seed-2.0-pro", name: "Doubao-Seed-2.0-pro" },
    { id: "Doubao-Seed-2.0-lite", name: "Doubao-Seed-2.0-lite" },
    { id: "Doubao-Seed-Code", name: "Doubao-Seed-Code" },
    { id: "DeepSeek-V4-Flash", name: "DeepSeek-V4-Flash" },
    { id: "DeepSeek-V4-Pro", name: "DeepSeek-V4-Pro" },
    { id: "GLM-5.1", name: "GLM-5.1" },
    // 2026-12-10 补登记：新 key 实拉 /api/coding/v3/models（HTTP 200，50 项）
    // 确认 `glm-5-4-261123`（后缀=2026-11-23 上线日，id 保持上游原样）。
    // ⚠️ 当前账号 chat 实测回 400 InvalidSubscription（模型在目录但套餐不含），
    // 与 zcode-cn 的 glm-5.4 1005 权益外同口径：目录存在即登记，出字由套餐决定。
    // 目录里 MiniMax 只到 M2.7，无 M4，不加。
    { id: "glm-5-4-261123", name: "GLM-5.4" },
    { id: "MiniMax-M2.7", name: "MiniMax-M2.7" },
    { id: "Kimi-K2.6", name: "Kimi-K2.6" },
  ],
};
