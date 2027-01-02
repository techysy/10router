export default {
  id: "aiapi-network",
  priority: 255,
  alias: "aiapi-network",
  display: {
    name: "AI API (aiapi.network)",
    icon: "hub",
    color: "#2050FF",
    textIcon: "AI",
    website: "https://aiapi.network",
    notice: {
      apiKeyUrl: "https://aiapi.network/keys",
    },
  },
  category: "apikey",
  transport: {
    baseUrl: "https://api.aiapi.network/v1/chat/completions",
    validateUrl: "https://api.aiapi.network/v1/models",
    thinkingFormat: "openai",
  },
  // Seed list. The full catalogue comes from the model-list fetch, and other
  // ids are accepted via passthroughModels.
  models: [
    { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" },
    { id: "glm-5.3-flash", name: "GLM 5.3 Flash" },
    { id: "gpt-6.1-terra", name: "GPT-6.1 Terra" },
  ],
  passthroughModels: true,
};
