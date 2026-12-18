// 天翼 AI 开放平台的 UI/模型静态登记（2026-12-17）。
//
// 只走 src：供应商管理/凭据/模型目录展示。
// 模型清单来源：TeleAI 开放平台官方文档列出的 Chat Completions 模型
// （api-maas.teleai.com.cn/v1）。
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

export const TELEAI_PROVIDER_MODELS = [
  { id: "Xing4.1-Preview", name: "Xing 4.1 Preview" },
  { id: "Xing4.0-29B-A4B", name: "Xing 4.0 29B A4B" },
  { id: "Xing4.0-29B-Intent", name: "Xing 4.0 29B Intent" },
  { id: "TeleChat3-438B-A24B", name: "TeleChat3 438B A24B" },
];

export const LOCAL_PROVIDER_MODELS = {
  [TELEAI_PROVIDER.id]: TELEAI_PROVIDER_MODELS,
};

// /v1/models 只应暴露“真能调用”的模型。
export const LOCAL_CHAT_MODEL_PROVIDERS = new Set([TELEAI_PROVIDER.id]);
