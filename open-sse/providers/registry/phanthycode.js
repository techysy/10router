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
      text: "High ban risk: Sign in with your own PhanthyCode account via OAuth (the same public phanthy-code-cli client). Community reports show accounts using third-party/proxy clients may be suspended immediately (upstream reference plugin magpie-PhanthyCode is no longer public). Implicit daily login check-in has been disabled in 10Router to reduce risk — quota checks are now read-only. Proceed at your own risk; refresh tokens rotate on every use, so this gateway must be the only refresher (do not sign the same account into the official client at the same time).",
      // The site's own "开工搭子" invitation funnel. Signing up through this
      // referral link credits BOTH sides: the invitee gets 3,000 bonus credits
      // on top of the free-tier 3,000, the inviter gets 3,000 per invitee
      // (capped at 20 invitees), both valid 30 days. The /r/<token> path
      // carries the referral, so the signup form's invite-code field
      // ("ABCD-EFGH-JK23", ≤20 chars — a different token than this 28-char
      // referral path) can be left empty.
      //
      // Both "Get API Key" buttons (provider page header + notice banner)
      // read apiKeyUrl, so pointing it here keeps the referral attached to
      // every signup that starts from this dashboard.
      signupUrl: "https://code.phanthy.com/r/j40NSFn5FSIA7AvmRxeMnZ722I7U3u5w",
      apiKeyUrl: "https://code.phanthy.com/r/j40NSFn5FSIA7AvmRxeMnZ722I7U3u5w",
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
  // Keep the published credit multiplier on the row: the detail page and
  // the model picker render their `rateMultiplier` / `promotion` badges
  // straight off the registry entry, so dropping the fields here would
  // leave the static roster badge-less until a live catalog lands.
  models: PHANTHYCODE_CONFIG.models.map((model) => ({
    id: model.id,
    name: model.name,
    rateMultiplier: model.rateMultiplier,
    ...(model.promotion ? { promotion: model.promotion } : {}),
  })),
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
