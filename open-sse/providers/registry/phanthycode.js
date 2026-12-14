import { PHANTHYCODE_CONFIG } from "../../config/phanthycode.js";

// PhanthyCode (code.phanthy.com) — OAuth sign-in with the public
// "phanthy-code-cli" client (authorization code + PKCE, Claude Code
// scope set). The success page shows a bare "code#state" string the
// user pastes back into the dashboard (see OAuthModal phanthycode
// branch); there is no loopback redirect to register.
//
// WARNING (accepted by the operator): driving the account from a
// third-party client may violate PhanthyCode's terms and can get the
// account banned. Refresh tokens rotate on every use, so the gateway
// must be the ONLY refresher for a connection — signing the same
// account into the official client at the same time can revoke the
// session (same single-refresher rule as nous/qwenwork).
export default {
  id: "phanthycode",
  // OAuth cluster tail: after github (40), before cursor (50) — new
  // provider appends without displacing any existing card order.
  priority: 41,
  alias: "pc",
  uiAlias: "pc",
  display: {
    name: "PhanthyCode",
    icon: "code",
    color: "#7C3AED",
    textIcon: "PC",
    website: "https://code.phanthy.com",
    notice: {
      text: "Sign in with your own PhanthyCode account via OAuth (the same public phanthy-code-cli client). Using a third-party client may violate PhanthyCode's terms and can get the account banned — proceed at your own risk. Refresh tokens rotate on every use, so this gateway must be the only refresher for the connection: do not sign the same account into the official client at the same time.",
      signupUrl: "https://code.phanthy.com",
      apiKeyUrl: "https://code.phanthy.com",
    },
  },
  category: "oauth",
  authType: "oauth",
  hasOAuth: true,
  authModes: ["oauth"],
  transport: {
    baseUrl: "https://code.phanthy.com/v1/messages?beta=true",
    format: "claude",
    forceStream: true,
    timeoutMs: 120000,
  },
  passthroughModels: true,
  models: PHANTHYCODE_CONFIG.models.map(({ id, name }) => ({ id, name })),
  oauth: {
    clientId: "phanthy-code-cli",
    authorizeUrl: "https://code.phanthy.com/oauth/authorize",
    tokenUrl: "https://code.phanthy.com/oauth/token",
    refreshUrl: "https://code.phanthy.com/oauth/token",
    scope: "org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload",
    codeChallengeMethod: "S256",
    refreshLeadMs: 300000,
  },
  features: {
    usage: true,
  },
};
