import { FREEBUFF_CONFIG, FREEBUFF_MODELS } from "../../config/freebuff.js";

export default {
  id: "freebuff",
  alias: "freebuff",
  category: "freeTier",
  authType: "oauth",
  hasOAuth: true,
  authModes: ["oauth"],
  hasFree: true,
  display: {
    name: "Freebuff",
    icon: "terminal",
    color: "#22C55E",
    textIcon: "FB",
    website: FREEBUFF_CONFIG.website,
    // Free mode is meant for the Freebuff CLI only; prompts on free models may
    // be used for training. One live session per account, locked to one model.
    notice: { signupUrl: `${FREEBUFF_CONFIG.website}/terms` },
  },
  transport: {
    baseUrl: FREEBUFF_CONFIG.chatUrl,
    format: "openai",
    thinkingFormat: "openai",
    headers: {},
  },
  features: {
    usage: true,
  },
  oauth: { ...FREEBUFF_CONFIG },
  models: FREEBUFF_MODELS.map(({ id, name }) => ({ id, name })),
};
