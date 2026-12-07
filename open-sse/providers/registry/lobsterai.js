import { LOBSTERAI_CONFIG, LOBSTERAI_MODELS } from "../../config/lobsterai.js";

export default {
  id: "lobsterai",
  alias: "lobsterai",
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
