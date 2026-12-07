import { LOBSTERAI_CONFIG } from "open-sse/config/lobsterai.js";
import { exchangeLobsterAICode, lobsterJwtExpiresIn } from "open-sse/shared/lobsterai/auth.js";

// LobsterAI (有道龙虾) — browser sign-in on the portal with a loopback callback,
// the same handshake as the desktop client (authBrowserLogin.ts):
//   portal#/login?source=electron&redirect_uri=<127.0.0.1:<port>/auth/callback?return_to=…>&state=…
// Query params live in the hash route. No client_id, no PKCE; the portal
// rejects any redirect_uri that is not http://127.0.0.1:<port>/auth/callback.

/** Insert params into the portal's hash-route query (portal#/login?…). */
export function appendLobsterLoginParams(baseUrl, params) {
  const parsed = new URL(baseUrl);
  if (parsed.hash) {
    const hash = parsed.hash.slice(1);
    const queryStart = hash.indexOf("?");
    const hashPath = queryStart >= 0 ? hash.slice(0, queryStart) : hash;
    const hashParams = new URLSearchParams(queryStart >= 0 ? hash.slice(queryStart + 1) : "");
    for (const [key, value] of Object.entries(params)) hashParams.set(key, value);
    const query = hashParams.toString();
    parsed.hash = query ? `${hashPath}?${query}` : hashPath;
    return parsed.toString();
  }
  for (const [key, value] of Object.entries(params)) parsed.searchParams.set(key, value);
  return parsed.toString();
}

/** Normalize a dashboard redirect to the only shape the portal accepts. */
export function toLobsterLoopbackRedirect(redirectUri) {
  let port = "";
  try {
    port = new URL(redirectUri).port;
  } catch {
    port = "";
  }
  return `http://127.0.0.1:${port || "20128"}${LOBSTERAI_CONFIG.callbackPath}`;
}

/** A friend's invitation code (6 letters/digits, case-sensitive) or "" when absent/invalid. */
export function normalizeLobsterInviteCode(value) {
  const code = typeof value === "string" ? value.trim() : "";
  const pattern = new RegExp(LOBSTERAI_CONFIG.invite?.codePattern || "^[A-Za-z0-9]{6}$");
  return pattern.test(code) ? code : "";
}

const lobsterai = {
  config: LOBSTERAI_CONFIG,
  flowType: "authorization_code",
  callbackPath: LOBSTERAI_CONFIG.callbackPath,
  buildAuthUrl: (config, redirectUri, state, _codeChallenge, meta = {}) => {
    const loopback = toLobsterLoopbackRedirect(redirectUri);
    // The official client appends return_to (back to the portal) to the callback;
    // the portal round-trips it, so the callback URL carries it before code/state.
    const returnTo = appendLobsterLoginParams(config.portalLoginUrl, { source: "electron", electronLogin: "success" });
    const callback = new URL(loopback);
    const invitationCode = normalizeLobsterInviteCode(meta?.invitationCode);
    // The portal round-trips return_to after login; keep the code there too so
    // a fresh sign-up posts it to /api/auth/callback from that very page.
    const returnWithCode = appendLobsterLoginParams(returnTo,
      invitationCode ? { [config.invite?.loginParam || "invitationCode"]: invitationCode } : {});
    callback.searchParams.set("return_to", returnWithCode);
    return appendLobsterLoginParams(config.portalLoginUrl, {
      source: "electron",
      redirect_uri: callback.toString(),
      state,
      // Pre-fills the portal's friend-invitation field; bound on first sign-up only.
      ...(invitationCode ? { [config.invite?.loginParam || "invitationCode"]: invitationCode } : {}),
    });
  },
  exchangeToken: async (config, code) => {
    const data = await exchangeLobsterAICode(code);
    return data;
  },
  mapTokens: (data) => {
    const user = data?.user && typeof data.user === "object" ? data.user : {};
    const nickname = typeof user.nickname === "string" && user.nickname.trim() ? user.nickname.trim() : "";
    return {
      accessToken: data.accessToken,
      refreshToken: data.refreshToken,
      expiresIn: lobsterJwtExpiresIn(data.accessToken) || LOBSTERAI_CONFIG.accessTokenLifetimeSeconds,
      ...(nickname ? { displayName: nickname } : {}),
      providerSpecificData: {
        ...(user.userId != null ? { userId: String(user.userId) } : {}),
        ...(user.yid ? { yid: String(user.yid) } : {}),
        ...(user.accountMode ? { accountMode: String(user.accountMode) } : {}),
        ...(typeof data?.quota?.planName === "string" ? { planName: data.quota.planName } : {}),
      },
    };
  },
};

export default lobsterai;
