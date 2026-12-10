export default {
  id: "qoder",
  priority: 30,
  alias: "qd",
  uiAlias: "qd",
  display: {
    name: "Qoder",
    icon: "water_drop",
    color: "#EC4899",
    website: "https://qoder.com",
    notice: {
      signupUrl: "https://qoder.com",
    },
  },
  category: "oauth",
  authModes: ["oauth", "apikey"],
  hasOAuth: true,
  authHint: "Personal Access Token (pt-...) từ https://qoder.com/account/integrations",
  transport: {
    baseUrl: "https://api3.qoder.sh/algo/api/v2/service/pro/sse/agent_chat_generation",
    headers: {},
    timeoutMs: 120000,
    stallTimeoutMs: 120000,
    usage: {
      url: "https://openapi.qoder.sh/api/v2/quota/usage",
    },
  },
  models: [
    // 2026-09-19 cleanup: "lite" removed — neither region's live catalog
    // publishes it (not even as enable:false); it was a marketing-era row.
    // Ultimate/Performance/Efficient stay: the INTL catalog prices them
    // (1.6x / 1.1x / 0.3x) and badges render from that live data.
    { id: "auto", name: "Auto" },
    // HungerG（`hmodel`）与 Fast（`fast`）：2026-11-25 live 探测，国际站官方
    // 选型器同样有这两行（HungerG 带 Free 徽章 / 0x，Fast 0.6x），但目录按
    // Cosy-Clienttype 门控——CLI 指纹（ct=5）不下发，ct=0 才下发（见
    // QODER_CATALOG_CLIENT_TYPE）。在此之前这两行国际站根本取不到
    // model_config，选了必报 `model_config ... not yet known`。
    // hmodel：price_factor 0 + tags:[free] + is_free:true，1M、is_vl、
    // is_reasoning；status 常为 busy（官方免费档高峰期排队）。
    { id: "hmodel", name: "HungerG", rateMultiplier: 0 },
    { id: "fast", name: "Fast", rateMultiplier: 0.6 },
    // 2026-11-07: QoDuck（lmodel）— app 场景独占的免费模型，同 qoder-cn 行；
    // 国际版 app 端同样可见（用户界面截图 2026-11-07）。2026-11-11 转正为
    // Qwen4-Max-Preview（key qmodel_latest），lmodel 行撤下 —— live 目录已无此 key。
    { id: "ultimate", name: "Ultimate" },
    { id: "performance", name: "Performance" },
    { id: "efficient", name: "Efficient" },
    { id: "qmodel_38max", name: "Qwen3.8-Max" },
    // 2026-11-18 live 目录探测（GET /algo/api/v2/model/list，与 CN 同构）：
    // Qwen4-Max 正式版 = 上游 key `qmodel_latest`（复用，0.4x/1M）；
    // Qwen4-Max-Preview 拆为独立 key `qmodel_latest_preview`（0.1x/原价 0.5x）。
    // 2026-11-11 的 QoDuck（lmodel）→ Qwen4-Max-Preview 复用 qmodel_latest 口径
    // 已被本次拆分取代；旧名 Qwen3.7-Max 作废。
    { id: "qmodel_latest", name: "Qwen4-Max", rateMultiplier: 0.4 },
    { id: "qmodel_latest_preview", name: "Qwen4-Max-Preview", rateMultiplier: 0.1 },
    { id: "qmodel", name: "Qwen3.7-Plus" },
    { id: "qfmodel", name: "Qwen3.8-Flash" },
    { id: "kmodel_latest", name: "Kimi-K3.1-Pro" },
    { id: "kmodel", name: "Kimi-K2.8-Preview" },
    { id: "gmodel", name: "GLM-5.3" },
    // GLM-5.4 = 上游 key `gmodel_latest`（0.8x、tags:[new]、is_vl true）。
    // 2026-11-25 live 探测双端同构，国际版 1.0.0 目录即已下发，无需 CN 那样的
    // catalog 版本门。
    { id: "gmodel_latest", name: "GLM-5.4", rateMultiplier: 0.8 },
    { id: "gfmodel", name: "GLM-5.3-Flash" },
    { id: "dmodel", name: "DeepSeek-V4-Pro" },
    // Qoder 界面上 dfmodel 就是「DeepSeek-Flash / DeepSeek-V4.1-Flash-1017」
    // （2026-10-20 客户端模型卡确认），旧名 DeepSeek-V4-Flash 已过时。
    // 限免：个人版 0.0x 至 2026-10-25 00:00 (UTC+8)，之后回 0.1x。
    // 用带时区的 ISO 写死边界——裸日期会被当成 UTC 零点，等于多送 8 小时。
    { id: "dfmodel", name: "DeepSeek-Flash", rateMultiplier: 0.1 },
    // MiniMax-M4 = 上游独立 key `mmodel_latest`（2026-12-10 live 目录实拉，与
    // gmodel_latest 同构：is_vl/is_reasoning true、tags:[new]、0.16x），不是
    // M3.1-Flash 的别名——两者是目录里并存的独立 key。
    { id: "mmodel_latest", name: "MiniMax-M4", rateMultiplier: 0.16 },
    { id: "mmodel", name: "MiniMax-M3.1-Flash" },
  ],
  oauth: {
    openApiBaseUrl: "https://openapi.qoder.sh",
    centerBaseUrl: "https://center.qoder.sh",
    chatBaseUrl: "https://api3.qoder.sh",
    deviceTokenUrl: "https://openapi.qoder.sh/api/v1/deviceToken/poll",
    refreshUrl: "https://center.qoder.sh/algo/api/v3/user/refresh_token",
    userInfoUrl: "https://openapi.qoder.sh/api/v1/userinfo",
    quotaUsageUrl: "https://openapi.qoder.sh/api/v2/quota/usage",
    loginUrl: "https://qoder.com/device/selectAccounts",
  },
  features: {
    usage: true,
    // PAT (apikey) connections also carry quota usage (via job-token exchange).
    usageApikey: true,
  },
};
