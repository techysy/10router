export default {
  id: "hopscotch",
  priority: 252,
  alias: "hopscotch",
  display: {
    name: "Hopscotch",
    icon: "cloud_queue",
    color: "#1A1A1A",
    textIcon: "HS",
    website: "https://hopscotchlabs.ai",
    notice: {
      apiKeyUrl: "https://platform.hopscotchlabs.ai/keys",
    },
  },
  category: "apikey",
  transport: {
    baseUrl: "https://api.hopscotchlabs.ai/v1/chat/completions",
    validateUrl: "https://api.hopscotchlabs.ai/v1/models",
    thinkingFormat: "openai",
  },
  models: [
    { id: "z-ai/glm-5.3", name: "GLM 5.3" },
    { id: "z-ai/glm-5.3-flash", name: "GLM 5.3 Flash" },
    { id: "google-aistudio/gemini-4-neon", name: "Gemini 4 Neon" },
  ],
};
