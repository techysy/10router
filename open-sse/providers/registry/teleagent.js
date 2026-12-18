import {
  TELEAGENT_CHAT_URL,
  TELEAGENT_DEFAULT_APP_VERSION,
  TELEAGENT_MODEL_CATALOG,
  TELEAGENT_RETRY,
  TELEAGENT_TIMEOUT_MS,
} from "../../config/teleagentConfig.js";

// TeleAgent（agent.teleai.com.cn）消费端 — 逆向聊天网关。
//
// 传输不是标准 OpenAI 兼容：每个请求都要 SSO JWT + 设备指纹 + 两段 HMAC
// （见 open-sse/executors/teleagent.js），所以这里只声明 baseUrl/目录/超时，
// 由专用 executor 负责 URL 断言、签名头与续期。
//
// 2026-12-18 用户书面授权：`open-sse/config/teleagentConfig.js`、
// `open-sse/providers/registry/teleagent.js`、`open-sse/executors/teleagent.js`
// 与 `open-sse/executors/index.js` 三行是本供应商的定向白名单。
export default {
  id: "teleagent",
  priority: 186,
  alias: "teleagent",
  category: "webCookie",
  authType: "cookie",
  serviceKinds: ["llm"],
  display: {
    name: "TeleAgent",
    icon: "smart_toy",
    color: "#0A7CFF",
    textIcon: "TAG",
    website: "https://agent.teleai.com.cn",
    deprecationNotice: "RISK_NOTICE",
    notice: {
      text:
        "TeleAgent 消费端没有官方开放接口。连接使用你本人登录后的凭据，可能违反服务条款并触发限流/封禁。" +
        `默认客户端版本 ${TELEAGENT_DEFAULT_APP_VERSION}。`,
    },
  },
  authHint:
    "连接方式二选一：① 浏览器登录（桌面壳会话窗 / 浏览器书签捕获）；② 从本机已登录的 TeleAgent 客户端读取。" +
    "两条路径由你显式选择，失败不会自动切换；也可在底部粘贴 operationToken / Cookie。",
  transport: {
    baseUrl: TELEAGENT_CHAT_URL,
    format: "openai",
    timeoutMs: TELEAGENT_TIMEOUT_MS,
    retry: TELEAGENT_RETRY,
    // 静态指纹只放不随请求变化的头；签名/设备头由 executor 每次尝试现算。
    headers: {
      "User-Agent": "super-agent/1.0",
      "X-Route-Target": "ops-gateway",
      "X-Teleai-Run-Unit-Type": "agent_loop",
    },
  },
  // 消费端逆向，只有门户签到接口可读（累计积分 + 签到状态），
  // 当前可用余额没有公开 API——usage handler 返回签到状态 + 说明。
  features: { usageCookie: true },
  models: TELEAGENT_MODEL_CATALOG.models,
};
