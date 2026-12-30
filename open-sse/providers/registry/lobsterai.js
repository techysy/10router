import { LOBSTERAI_CONFIG, LOBSTERAI_MODELS } from "../../config/lobsterai.js";

export default {
  id: "lobsterai",
  alias: "lobsterai",
  // 2026-12-30: 因封号风控从供应商列表下架隐藏；保留注册表以兼容存量连接与历史统计。
  hidden: true,
  category: "oauth",
  authType: "oauth",
  hasOAuth: true,
  authModes: ["oauth"],
  hasFree: true,
  display: {
    name: "LobsterAI",
    icon: "pets",
    color: "#F26522",
    textIcon: "LA",
    website: LOBSTERAI_CONFIG.website,
    notice: { signupUrl: `${LOBSTERAI_CONFIG.website}/portal#/login` },
    deprecated: true,
    deprecationNotice:
      "⚠️ 因存在封号风控风险，LobsterAI 及 10Router 内置签到（含自动调度与手动入口）均已下架。建议直接在 LobsterAI 官方客户端内使用；每日签到仍可在 CreditDaddy 中完成。存量连接与历史用量统计保持兼容，如需避免继续走反代请求，请手动禁用或删除对应连接。",
  },
  transport: {
    baseUrl: LOBSTERAI_CONFIG.chatUrl,
    format: "openai",
    thinkingFormat: "openai",
    // The proxy streams SSE even for stream:false requests.
    forceStream: true,
    headers: {
      "User-Agent": LOBSTERAI_CONFIG.userAgent,
      [LOBSTERAI_CONFIG.capabilitiesHeader]: LOBSTERAI_CONFIG.clientCapabilities,
      [LOBSTERAI_CONFIG.versionHeader]: LOBSTERAI_CONFIG.clientVersion,
    },
  },
  oauth: { ...LOBSTERAI_CONFIG },
  models: LOBSTERAI_MODELS.map(({ id, name, rateMultiplier, discountNote, subPriority, paidTier }) => ({
    id,
    name,
    ...(typeof rateMultiplier === "number" ? { rateMultiplier } : {}),
    ...(discountNote ? { discountNote } : {}),
    ...(subPriority ? { subPriority: true } : {}),
    ...(paidTier ? { paidTier: true } : {}),
  })),
};
