export default {
  id: "trustedrouter",
  priority: 253,
  alias: "trustedrouter",
  display: {
    name: "TrustedRouter",
    icon: "shield",
    color: "#0B110E",
    textIcon: "TD",
    website: "https://trustedrouter.com/?utm_source=10router",
    notice: {
      apiKeyUrl: "https://trustedrouter.com/console/api-keys?utm_source=10router",
    },
  },
  category: "apikey",
  transport: {
    baseUrl: "https://api.trustedrouter.com/v1/chat/completions",
    // /v1/models is public, so it can't prove a credential. /v1/key needs one.
    validateUrl: "https://api.trustedrouter.com/v1/key",
    thinkingFormat: "openai",
    headers: {
      "X-Title": "10Router",
    },
  },
  // Seed list. The full catalogue comes from the model-list fetch, and other
  // ids are accepted via passthroughModels.
  models: [
    { id: "anthropic/claude-opus-5.6", name: "Claude Opus 5.6" },
    { id: "anthropic/claude-sonnet-5.6", name: "Claude Sonnet 5.6" },
    { id: "anthropic/claude-haiku-5.5", name: "Claude Haiku 5.5" },
    { id: "openai/gpt-6.3-astra", name: "GPT-6.3 Astra" },
    { id: "openai/gpt-6.2-sol", name: "GPT-6.2 Sol" },
    { id: "openai/gpt-6.1-terra", name: "GPT-6.1 Terra" },
    { id: "openai/gpt-6-luna", name: "GPT-6 Luna" },
    { id: "google/gemini-4-argon", name: "Gemini 4 Argon" },
    { id: "google/gemini-3.8-flash", name: "Gemini 3.8 Flash" },
    { id: "x-ai/grok-4.7", name: "Grok 4.7" },
    { id: "deepseek/deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" },
    { id: "deepseek/deepseek-v4-pro", name: "DeepSeek V4 Pro" },
    { id: "deepseek/deepseek-v4-flash", name: "DeepSeek V4 Flash" },
    { id: "moonshotai/kimi-k3.1-pro", name: "Kimi K3.1 Pro" },
    { id: "moonshotai/kimi-k3", name: "Kimi K3" },
    { id: "z-ai/glm-5.4", name: "GLM 5.4" },
    { id: "z-ai/glm-5.3", name: "GLM 5.3" },
    { id: "qwen/qwen4-max", name: "Qwen4 Max" },
    { id: "qwen/qwen3.8-max", name: "Qwen3.8 Max" },
    { id: "minimax/minimax-m4", name: "MiniMax M4" },
    { id: "mistralai/mistral-large-4", name: "Mistral Large 4" },
    { id: "meta/muse-spark-1.3", name: "Muse Spark 1.3" },
  ],
  passthroughModels: true,
};
