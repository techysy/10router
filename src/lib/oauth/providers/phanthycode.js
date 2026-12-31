import { PHANTHYCODE_CONFIG } from "../constants/oauth.js";
import { createPhanthyDevice, ensurePhanthyDevice } from "open-sse/shared/phanthycode/auth.js";

// PhanthyCode (code.phanthy.com) — authorization code + PKCE with the
// public "phanthy-code-cli" client, wire-shaped like Claude Code's
// sign-in (code=true flag, Claude scope set). The registered redirect
// is the hosted success page https://code.phanthy.com/oauth/code/success,
// which displays a bare "code#state" string; the user pastes it back
// into the dashboard (OAuthModal phanthycode branch) and exchangeToken
// splits it apart again.
//
// Token exchange is form-encoded (unlike Claude's JSON body). Errors
// arrive in two shapes and both are recognized: flat OAuth
// { error: "invalid_grant", error_description } and nested
// { error: { code, message } }.
const phanthycode = {
  config: PHANTHYCODE_CONFIG,
  flowType: "authorization_code_pkce",
  buildAuthUrl: (config, redirectUri, state, codeChallenge) => {
    const params = new URLSearchParams({
      code: "true",
      client_id: config.clientId,
      response_type: "code",
      redirect_uri: redirectUri,
      scope: config.scope || (config.scopes || []).join(" "),
      code_challenge: codeChallenge,
      code_challenge_method: config.codeChallengeMethod,
      state: state,
    });
    return `${config.authorizeUrl}?${params.toString()}`;
  },
  exchangeToken: async (config, code, redirectUri, codeVerifier, state) => {
    // Parse code - the success page hands back "code#state" as one string.
    let authCode = code;
    let codeState = "";
    if (authCode.includes("#")) {
      const parts = authCode.split("#");
      authCode = parts[0];
      codeState = parts[1] || "";
    }

    const response = await fetch(config.tokenUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: config.clientId,
        code: authCode,
        state: codeState || state || "",
        code_verifier: codeVerifier,
        redirect_uri: redirectUri,
      }),
    });

    let data = null;
    try {
      data = await response.json();
    } catch {
      /* non-JSON error body */
    }
    if (!response.ok || !data?.access_token) {
      const nested = data?.error && typeof data.error === "object" ? data.error : null;
      const errCode = nested?.code || (typeof data?.error === "string" ? data.error : null) || data?.code || `HTTP ${response.status}`;
      const detail = nested?.message || data?.error_description || data?.message || "";
      throw new Error(`PhanthyCode token exchange failed: ${errCode}${detail ? ` (${detail})` : ""}`);
    }
    return data;
  },
  // Register this gateway as a device on the account right after login
  // so the executor's signed requests have a device identity from the
  // first call. Failure must not block sign-in: the freshly created
  // device psd is stored either way and ensurePhanthyDevice is retried
  // lazily by the executor/usage paths.
  postExchange: async (tokens) => {
    const providerSpecificData = createPhanthyDevice();
    try {
      const ensured = await ensurePhanthyDevice({
        accessToken: tokens.access_token,
        providerSpecificData,
      });
      return ensured?.providerSpecificData || providerSpecificData;
    } catch (err) {
      console.warn("[oauth] phanthycode device registration failed (login continues):", err?.message || err);
      return providerSpecificData;
    }
  },
  mapTokens: (tokens, providerSpecificData) => ({
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    expiresIn: tokens.expires_in,
    providerSpecificData,
  }),
};

export default phanthycode;
