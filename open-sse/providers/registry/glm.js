import { CLAUDE_API_HEADERS } from "../shared.js";

export default {
  id: "glm",
  priority: 140,
  alias: "glm",
  display: {
    name: "Zai GLM Coding",
    icon: "code",
    color: "#2563EB",
    textIcon: "GL",
    website: "https://open.bigmodel.cn",
    notice: {
      apiKeyUrl: "https://open.bigmodel.cn/usercenter/apikeys",
      signupUrl: "https://chat.z.ai",
    },
  },
  // 双认证（对齐上游 decolua/9router 068ce87d）：粘贴 API key，或用 Z.ai 账号
  // OAuth 登录自动签发 coding-plan key。仅适用于国际站（z.ai）；CN 站
  // （bigmodel.cn）的 OAuth 流程不同源，glm-cn 保持 apikey-only。
  category: "oauth",
  authModes: ["oauth", "apikey"],
  hasOAuth: true,
  // Z.ai OAuth = ZCode CLI 的 CLI 轮询流程（非 PKCE、无本地回调）：
  // init 签发一次性 poll token，浏览器打开服务端生成的 authorize_url，
  // poll/ready 阶段返回 Z.AI OAuth token，再换成业务 JWT，最后换长期有效
  // 的 coding-plan API key（无 refresh 授权，到期重新登录，与官方 CLI 一致）。
  oauth: {
    providerId: "zai",
    cliInitUrl: "https://zcode.z.ai/api/v1/oauth/cli/init",
    cliPollUrl: "https://zcode.z.ai/api/v1/oauth/cli/poll",
    businessLoginUrl: "https://api.z.ai/api/auth/z/login",
    apiBaseUrl: "https://api.z.ai",
    planApiKeyName: "zcode-api-key",
  },
  transport: {
    baseUrl: "https://api.z.ai/api/anthropic/v1/messages",
    format: "claude",
    urlSuffix: "?beta=true",
    headers: { ...CLAUDE_API_HEADERS },
    auth: {
      combined: true,
      header: "x-api-key",
      scheme: "raw",
    },
    usage: {
      url: "https://api.z.ai/api/monitor/usage/quota/limit",
    },
  },
  // Multi-endpoint: pick the transport matching client sourceFormat to skip translation.
  transports: [
    {
      format: "openai",
      baseUrl: "https://api.z.ai/api/coding/paas/v4/chat/completions",
      auth: { combined: true, header: "Authorization", scheme: "bearer" },
    },
    {
      format: "claude",
      baseUrl: "https://api.z.ai/api/anthropic/v1/messages",
      urlSuffix: "?beta=true",
      headers: { ...CLAUDE_API_HEADERS },
      auth: { combined: true, header: "x-api-key", scheme: "raw" },
    },
  ],
  models: [
    { id: "glm-5.3", name: "GLM 5.3" },
    // 2026-12-10 补登记：glm-5.4 官方 model code 即 `glm-5.4`（docs.z.ai
    // guides/llm/glm-5.4 明示）。不占首位——models[0] 是连接校验的 ping 模型。
    { id: "glm-5.4", name: "GLM 5.4" },
    { id: "glm-5.3-flash", name: "GLM 5.3 Flash (Vision)" },
    { id: "glm-5.2", name: "GLM 5.2" },
    { id: "glm-5.1", name: "GLM 5.1" },
    { id: "glm-5-turbo", name: "GLM 5 Turbo" },
    { id: "glm-5", name: "GLM 5" },
    { id: "glm-4.7", name: "GLM 4.7" },
    { id: "glm-4.6v", name: "GLM 4.6V (Vision)" },
  ],
  features: {
    usage: true,
    usageApikey: true,
  },
};
