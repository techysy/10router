const infron = {
  id: "infron",
  priority: 255,
  alias: "infron",
  display: {
    name: "Infron",
    icon: "hub",
    color: "#27272A",
    textIcon: "IN",
    website: "https://infron.ai",
    notice: { apiKeyUrl: "https://infron.ai/dashboard/apiKeys" },
  },
  category: "apikey",
  transport: {
    baseUrl: "https://llm.onerouter.pro/v1/chat/completions",
    // The model catalog is public. Only the authenticated balance check tests the key.
    validateUrl: "https://api.onerouter.pro/v1/balance",
    thinkingFormat: "openai",
  },
  models: [
    { id: "openai/gpt-4o-mini", name: "GPT-4o Mini" },
    { id: "openai/gpt-4.1-mini", name: "GPT-4.1 Mini" },
    { id: "deepseek/deepseek-v4-flash", name: "DeepSeek V4 Flash" },
  ],
  passthroughModels: true,
};

export default infron;
