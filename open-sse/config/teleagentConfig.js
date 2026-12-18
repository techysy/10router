// TeleAgent（天翼 AI 星辰超级智能体消费端）聊天网关常量。
//
// 唯一来源：registry（引擎）、宿主插件/执行器、模型目录都从这里读，禁止在别处
// 硬编码 host、路径、header 名、签名版本、限流上限与目录版本。
//
// 协议事实来自 docs/zh-CN/implementation-teleagent-provider.md §3 与
// TeleAI-接入可行性评估.md §4；未真机核对的部分（签名编码、ts 单位、网关
// apiKey 来源）单独收敛为常量，核对后只改这里一处（D-16 / D-14）。

export const TELEAGENT_GATEWAY_BASE = "https://agent.teleai.com.cn/superCowork/sapi";
// 2026-12-18 实测：/teleagent-space 已下线（服务器仍回 200，但返回的是星辰智能体
// 平台通用壳，前端路由无此路径 → 浏览器渲染 404）。产品入口为 /teleagent，与官方
// login.mjs 的 middle 回跳目标 redirect_url=https://agent.teleai.com.cn/teleagent 一致。
export const TELEAGENT_LOGIN_URL = "https://agent.teleai.com.cn/teleagent";
export const TELEAGENT_CHAT_PATH = "/api/v1/chat/completions";
export const TELEAGENT_TOKEN_REFRESH_PATH = "/cowork/auth/token-refresh";
export const TELEAGENT_CHAT_URL = `${TELEAGENT_GATEWAY_BASE}${TELEAGENT_CHAT_PATH}`;
export const TELEAGENT_TOKEN_REFRESH_URL = `${TELEAGENT_GATEWAY_BASE}${TELEAGENT_TOKEN_REFRESH_PATH}`;

// buildUrl() 必须断言 pathname 落在这个前缀下；前缀漂移是配置错误，不是连接错误。
export const TELEAGENT_PATH_PREFIX = "/superCowork/sapi";

// 签名域与版本（两段 HMAC 的消息前缀 + X-SuperAgent-Sign-Version）。
export const TELEAGENT_SIGN_DOMAIN = "superagent-auth-v1";
export const TELEAGENT_SIGN_VERSION = "v1";

// 2026-12-18：沿用仓库既有 teleagentCheckin 的 3.0.1。D-04 要求默认值等于
// 官方客户端版本并记录出处；在真机核对前不擅自改动，宿主 psd.appVersion 可覆盖。
export const TELEAGENT_DEFAULT_APP_VERSION = "3.0.1";

// D-16：以下三项是「参考实现未覆盖、只能真机确认」的假设。核对后只改常量。
export const TELEAGENT_TS_UNIT = "seconds"; // seconds | milliseconds
export const TELEAGENT_DIGEST_ENCODING = "hex"; // 第一段 HMAC 结果的编码（同时作为第二段 key 的字节）
export const TELEAGENT_SIGNATURE_ENCODING = "hex"; // 最终签名 header 的编码
export const TELEAGENT_BODY_HASH_ENCODING = "hex";

// D-14：网关 apiKey 是桌面端内置常量，来源与轮换策略待真机核对。允许环境变量
// 覆盖；缺失时执行器直接报配置错误，绝不发不带 Authorization 的请求。
export const TELEAGENT_GATEWAY_API_KEY_ENV = "TELEAGENT_GATEWAY_API_KEY";
export function resolveTeleagentGatewayApiKey(env = process.env, credentials = null) {
  const stored = credentials?.providerSpecificData?.gatewayApiKey
    ?? credentials?.gatewayApiKey
    ?? "";
  if (typeof stored === "string" && stored.trim()) return stored.trim();
  const value = env?.[TELEAGENT_GATEWAY_API_KEY_ENV];
  return typeof value === "string" ? value.trim() : "";
}

// 必需请求头（大小写与上游一致；HTTP 头本身大小写不敏感，测试按表逐项断言）。
export const TELEAGENT_HEADER_NAMES = {
  authorization: "Authorization",
  token: "X-Token",
  appVersion: "X-App-Version",
  routeTarget: "X-Route-Target",
  deviceId: "X-SuperAgent-Device-Id",
  installId: "X-SuperAgent-Install-Id",
  timestamp: "X-SuperAgent-Timestamp",
  nonce: "X-SuperAgent-Nonce",
  signature: "X-SuperAgent-Signature",
  signVersion: "X-SuperAgent-Sign-Version",
  runUnitType: "X-Teleai-Run-Unit-Type",
  contentType: "Content-Type",
  accept: "Accept",
};

export const TELEAGENT_ROUTE_TARGET = "ops-gateway";
export const TELEAGENT_RUN_UNIT_TYPE = "agent_loop";

// 目录单一事实源（设计 §7.1）。宿主的详情页 / /v1/models / 执行器都读这一份。
// 2026-12-18 真机核对：以下 model id 全部来自用户 TeleAgent.jsonc 的
// provider.NewApi.models 字段（100% 真实数据）。注意：model id 全部是小写，
// 客户端界面显示的大小写混合只是 UI 展示名（"Xing4.1-Preview" vs id "xing4.1-preview"）。
//
// contextWindow / maxOutput 直接取自 TeleAgent.jsonc 的 limit 字段；
// vision（attachment）同样取自 capabilities.input.image。
//
// NewApi provider 同时维护两类 model id：
//   1) 档位别名：chat-pro / chat-flagship / chat-flash / chat-lite / chat-nano
//      —— 客户端老版"智能/旗舰/极速"档位，底层可能路由到真实模型
//   2) 真实模型：xing4.1-preview / qwen4-max / kimi-k3.1-pro-a
//      —— 直接暴露的上游供应商标识，聊天网关也接受这些 id
// 两类都是合法的 model 参数，全部纳入目录。
export const TELEAGENT_MODELS = [
  // —— 档位别名（客户端旧版分类，底层路由） ——
  { id: "chat-pro", name: "智能 (chat-pro)", contextWindow: 400000, maxOutput: 65536, vision: false },
  { id: "chat-flagship", name: "旗舰 (chat-flagship)", contextWindow: 400000, maxOutput: 65536, vision: false },
  { id: "chat-flash", name: "极速 (chat-flash)", contextWindow: 400000, maxOutput: 65536, vision: false },
  { id: "chat-lite", name: "轻量 (chat-lite)", contextWindow: 100000, maxOutput: 16384, vision: false },
  { id: "chat-nano", name: "轻速 (chat-nano)", contextWindow: 100000, maxOutput: 16384, vision: false },
  // —— 真实模型 id（上游供应商标识，聊天网关直接接受） ——
  { id: "xing4.1-preview", name: "Xing4.1-Preview", contextWindow: 1024000, maxOutput: 128000, vision: false },
  { id: "qwen4-max", name: "Qwen4-Max", contextWindow: 1000000, maxOutput: 65536, vision: true },
  { id: "kimi-k3.1-pro-a", name: "Kimi K3.1 Pro", contextWindow: 1000000, maxOutput: 65536, vision: true },
];

export const TELEAGENT_MODEL_CATALOG = {
  version: "2026-12-18.3",
  source: "TeleAgent.jsonc provider.NewApi.models (真机 v3.2.0)",
  reviewedAt: "2026-12-18",
  models: TELEAGENT_MODELS,
};

export const TELEAGENT_MODEL_IDS = new Set(TELEAGENT_MODELS.map((m) => m.id));

// 风险知情同意文案版本（设计 §6.1）。选择页展示与 commit 服务端校验共用这一份，
// 避免文案改了版本号没跟上。
export const TELEAGENT_RISK_NOTICE_VERSION = "teleagent-risk-2026-12-18.1";

export function isTeleagentModel(model) {
  if (typeof model !== "string") return false;
  const id = model.includes("/") ? model.slice(model.lastIndexOf("/") + 1) : model;
  return TELEAGENT_MODEL_IDS.has(id);
}

// 风控常量（实施方案 §5.2）。全部落在引擎配置，宿主只引用，不在 src/ 里再写一份。
export const TELEAGENT_LIMITS = {
  MAX_CONCURRENT_PER_CONNECTION: 2,
  MAX_PER_MINUTE_PER_CONNECTION: 20,
  MIN_INTERVAL_MS: 200,
  BREAKER_401_THRESHOLD: 3,
  BREAKER_401_COOLDOWN_MS: 10 * 60 * 1000,
  QUOTA_COOLDOWN_MS: 30 * 60 * 1000,
  UPSTREAM_429_MAX_COOLDOWN_MS: 30 * 60 * 1000,
  UPSTREAM_COOLDOWN_MS: 30 * 1000,
};

export const TELEAGENT_TIMEOUT_MS = 120000;

// 网关前方不叠加执行器内重试：429/5xx 的换号/退避由宿主 fallback 决定，
// 避免在风控窗口里制造重试风暴（实施方案 §5.2）。
export const TELEAGENT_RETRY = {
  429: { attempts: 0 },
  500: { attempts: 0 },
  502: { attempts: 0 },
  503: { attempts: 0 },
  504: { attempts: 0 },
};
