// 天翼 AI 系供应商的 UI/模型静态登记（2026-12-17）。
//
// 只走 src：供应商管理/凭据/模型目录展示。TeleAgent 的聊天执行器在 open-sse
// （定向白名单），模型目录以 open-sse/config/teleagentConfig.js 为唯一来源。
// 模型清单来源：
//   - TeleAI 开放平台：官方文档「首次调用 API / 接入 TeleAgent」列出的
//     Chat Completions 模型（api-maas.teleai.com.cn/v1）。
//   - TeleAgent：桌面端 TeleAgent.jsonc / 参考实现 MODELS 常量。
import { TELEAGENT_MODELS } from "open-sse/config/teleagentConfig.js";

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

export const TELEAGENT_PROVIDER_MODELS = TELEAGENT_MODELS.map(({ id, name }) => ({ id, name }));

export const LOCAL_PROVIDER_MODELS = {
  [TELEAI_PROVIDER.id]: TELEAI_PROVIDER_MODELS,
  [TELEAGENT_PROVIDER.id]: TELEAGENT_PROVIDER_MODELS,
};

// /v1/models 只应暴露“真能调用”的模型。TeleAgent 有聊天执行器，但只有拿到
// SSO JWT 的连接才可用；门户-only 连接在路由里被过滤掉（见 models/route.js）。
export const LOCAL_CHAT_MODEL_PROVIDERS = new Set([TELEAI_PROVIDER.id, TELEAGENT_PROVIDER.id]);
