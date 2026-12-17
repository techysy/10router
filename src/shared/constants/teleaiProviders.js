// 天翼 AI 系供应商的 UI/模型静态登记（2026-12-17）。
//
// 只走 src：open-sse 的 registry 是脚本生成的引擎配置，本次不新增 executor、
// 不接聊天路由，因此这两个条目只用于供应商管理/凭据/模型目录展示。
// 模型清单来源：
//   - TeleAI 开放平台：官方文档「首次调用 API / 接入 TeleAgent」列出的
//     Chat Completions 模型（api-maas.teleai.com.cn/v1）。
//   - TeleAgent：opencode-teleagent-auth / magpie-teleagent-login 的 MODELS 常量。

export const TELEAI_PROVIDER = {
  id: "teleai",
  alias: "teleai",
  name: "TeleAI 开放平台",
  color: "#1D6FE8",
  textIcon: "TA",
  icon: "neurology",
  website: "https://www.teleai.com.cn",
  category: "apikey",
  authType: "apikey",
  serviceKinds: ["llm"],
  authHint:
    "Paste a 天翼AI开放平台 API Key. Base URL: https://api-maas.teleai.com.cn/v1 " +
    "(OpenAI-compatible Chat Completions). Create keys in the 星辰 MaaS console.",
  notice: {
    apiKeyUrl: "https://www.teleai.com.cn",
    text: "天翼AI开放平台（星辰 MaaS）— OpenAI-compatible endpoint for Xing / TeleChat models.",
  },
};

export const TELEAGENT_PROVIDER = {
  id: "teleagent",
  alias: "teleagent",
  name: "TeleAgent",
  color: "#0A7CFF",
  textIcon: "TAG",
  icon: "smart_toy",
  website: "https://agent.teleai.com.cn",
  category: "webCookie",
  authType: "cookie",
  serviceKinds: ["llm"],
  authHint:
    "Paste the portal credential from a logged-in agent.teleai.com.cn session: either the raw " +
    "operationToken, or the full Cookie header (operationToken=…; operToken=…; userId=…). " +
    "This is the 积分 portal session, separate from the chat SSO JWT. No login is simulated.",
  notice: {
    text: "TeleAgent 消费端门户（agent.teleai.com.cn）：导入 operationToken / Cookie 后可手动签到领积分。",
  },
};

export const TELEAI_PROVIDER_MODELS = [
  { id: "Xing4.1-Preview", name: "Xing 4.1 Preview" },
  { id: "Xing4.0-29B-A4B", name: "Xing 4.0 29B A4B" },
  { id: "Xing4.0-29B-Intent", name: "Xing 4.0 29B Intent" },
  { id: "TeleChat3-438B-A24B", name: "TeleChat3 438B A24B" },
];

export const TELEAGENT_PROVIDER_MODELS = [
  { id: "chat-pro", name: "智能 (chat-pro)" },
  { id: "chat-flagship", name: "旗舰 (chat-flagship)" },
  { id: "chat-flash", name: "极速 (chat-flash)" },
  { id: "chat-lite", name: "轻量 (chat-lite)" },
  { id: "chat-nano", name: "轻速 (chat-nano)" },
];

export const LOCAL_PROVIDER_MODELS = {
  [TELEAI_PROVIDER.id]: TELEAI_PROVIDER_MODELS,
  [TELEAGENT_PROVIDER.id]: TELEAGENT_PROVIDER_MODELS,
};

// /v1/models 只应暴露“真能调用”的模型。TeleAgent 目前只有门户签到/积分，
// 没有聊天网关适配器（见 TeleAI-接入可行性评估.md §5），把它列出去只会让
// 客户端拿到必然失败的模型 id，所以宿主侧目录里只有开放平台可进入该列表。
export const LOCAL_CHAT_MODEL_PROVIDERS = new Set([TELEAI_PROVIDER.id]);
