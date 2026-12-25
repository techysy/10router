export default {
  id: "martllm",
  priority: 253,
  alias: "martllm",
  display: {
    name: "MartLLM",
    icon: "hub",
    color: "#0A0A0A",
    textIcon: "ML",
    website: "https://martllm.com?ref=agent:10router",
    notice: {
      apiKeyUrl: "https://martllm.com/signup?ref=agent:10router&next=/dashboard/keys",
    },
  },
  category: "apikey",
  transport: {
    baseUrl: "https://api.martllm.com/v1/chat/completions",
    // /v1/models answers without a key, so the keyed balance endpoint tells a
    // good key (200) from a bad one (401).
    validateUrl: "https://api.martllm.com/v1/balance",
    thinkingFormat: "openai",
  },
  models: [
    { id: "deepseek/deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" },
    { id: "z-ai/glm-5.3", name: "GLM 5.3" },
    { id: "moonshotai/kimi-k3", name: "Kimi K3" },
  ],
};
