import { PROVIDERS } from "../config/providers.js";
import { mintCapySessionJwt } from "../shared/capy/client.js";
import { refreshOrcaTermToken } from "../shared/orcaterm/auth.js";
import { refreshLobsterAIToken } from "../shared/lobsterai/auth.js";
import { refreshAtomCodeToken } from "../shared/atomcode/auth.js";
import { refreshPhanthyToken } from "../shared/phanthycode/auth.js";
import { OAUTH_ENDPOINTS, REFRESH_LEAD_MS } from "../config/appConstants.js";
import {
  refreshXaiToken,
  refreshAccessToken,
  refreshKimiToken,
  refreshClaudeOAuthToken,
  refreshGoogleToken,
  refreshCodexToken,
  refreshKiroToken,
  refreshIflowToken,
  refreshGitHubToken,
  refreshCopilotToken,
  refreshCodebuddyToken,
  refreshCodebuddyIntlToken,
  refreshMeooToken,
  refreshNousToken,
  refreshJunieToken,
  refreshQwenWorkToken,
  refreshAutoclawToken,
  refreshTraeToken,
  refreshClineToken,
  refreshZedToken,
  refreshWindsurfToken,
  refreshMinimaxCodeToken,
  refreshQuworkToken,
  classifyOAuthRefreshError,
} from "./tokenRefresh/providers.js";

// Re-export all provider refresh functions (preserves public API for all consumers)
export {
  refreshAccessToken,
  refreshKimiToken,
  refreshClaudeOAuthToken,
  refreshGoogleToken,
  refreshCodexToken,
  refreshKiroToken,
  refreshIflowToken,
  refreshGitHubToken,
  refreshCopilotToken,
  refreshCodebuddyToken,
  refreshCodebuddyIntlToken,
  refreshMeooToken,
  refreshNousToken,
  refreshJunieToken,
  refreshQwenWorkToken,
  refreshAutoclawToken,
  refreshTraeToken,
  refreshClineToken,
  refreshZedToken,
  refreshWindsurfToken,
  refreshMinimaxCodeToken,
  refreshQuworkToken,
  classifyOAuthRefreshError,
};

export const TOKEN_EXPIRY_BUFFER_MS = 5 * 60 * 1000;

export function isUnrecoverableRefreshError(result) {
  return (
    result &&
    typeof result === "object" &&
    (result.error === "unrecoverable_refresh_error" ||
      result.error === "refresh_token_reused" ||
      result.error === "invalid_request" ||
      result.error === "invalid_grant")
  );
}

/**
 * Report a FAILED refresh to the app side when — and only when — the failure is
 * unrecoverable (dead refresh token). The success side already has its sink
 * (`onCredentialsRefreshed`); without this one the permanent case was a silent
 * `else { log "refresh failed" }` and the dead account stayed in rotation,
 * getting re-probed every cooldown window forever.
 *
 * Transient failures (network, 5xx, null result) return false and call nothing —
 * those are the caller's normal retry/fallback path and must not mark anything.
 *
 * @param {object|null} newCredentials - what the refresh returned
 * @param {function} [onCredentialsRefreshFailed] - receives the failure result
 * @param {object} [log]
 * @returns {Promise<boolean>} whether the failure was unrecoverable
 */
export async function notifyRefreshFailure(newCredentials, onCredentialsRefreshFailed, log = null) {
  if (!isUnrecoverableRefreshError(newCredentials)) return false;
  log?.warn?.("TOKEN_REFRESH", "Refresh token rejected — re-authorization required", {
    code: newCredentials?.code || newCredentials?.error || null,
  });
  if (typeof onCredentialsRefreshFailed === "function") {
    try {
      await onCredentialsRefreshFailed(newCredentials);
    } catch (error) {
      log?.warn?.("TOKEN_REFRESH", `onCredentialsRefreshFailed failed: ${error?.message || error}`);
    }
  }
  return true;
}

export function getRefreshLeadMs(provider) {
  if (REFRESH_LEAD_MS[provider]) return REFRESH_LEAD_MS[provider];
  // Legacy id after kimi-coding → kimi merge
  if (provider === "kimi-coding" && REFRESH_LEAD_MS.kimi) return REFRESH_LEAD_MS.kimi;
  return TOKEN_EXPIRY_BUFFER_MS;
}

export function parseVertexSaJson(apiKey) {
  if (typeof apiKey !== "string") return null;
  try {
    const parsed = JSON.parse(apiKey);
    if (parsed.type === "service_account" && parsed.client_email && parsed.private_key && parsed.project_id) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

// Cache Vertex tokens keyed by service account email { token, expiresAt }
const vertexTokenCache = new Map();

export async function refreshVertexToken(saJson, log) {
  const cacheKey = saJson.client_email;
  const cached = vertexTokenCache.get(cacheKey);

  if (cached && cached.expiresAt - Date.now() > 5 * 60 * 1000) {
    return { accessToken: cached.token, expiresAt: cached.expiresAt };
  }

  try {
    const { SignJWT, importPKCS8 } = await import("jose");
    log?.debug?.("TOKEN_REFRESH", `Vertex minting token for ${saJson.client_email}`);
    const privateKey = await importPKCS8(saJson.private_key.replace(/\\n/g, "\n"), "RS256");
    const now = Math.floor(Date.now() / 1000);

    const jwt = await new SignJWT({ scope: "https://www.googleapis.com/auth/cloud-platform" })
      .setProtectedHeader({ alg: "RS256" })
      .setIssuer(saJson.client_email)
      .setAudience(OAUTH_ENDPOINTS.google.token)
      .setIssuedAt(now)
      .setExpirationTime(now + 3600)
      .sign(privateKey);

    const res = await fetch(OAUTH_ENDPOINTS.google.token, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion: jwt,
      }),
    });

    if (!res.ok) {
      const err = await res.text();
      log?.error?.("TOKEN_REFRESH", `Vertex token mint failed: ${err}`);
      return null;
    }

    const { access_token, expires_in } = await res.json();
    const expiresAt = Date.now() + (expires_in ?? 3600) * 1000;

    vertexTokenCache.set(cacheKey, { token: access_token, expiresAt });
    log?.info?.("TOKEN_REFRESH", `Vertex token minted for ${saJson.client_email}`);

    return { accessToken: access_token, expiresAt };
  } catch (error) {
    log?.error?.("TOKEN_REFRESH", `Vertex token error: ${error.message}`);
    return null;
  }
}

function vertexRefreshHandler(c, log) {
  const saJson = parseVertexSaJson(c.apiKey);
  if (!saJson) return null;
  return refreshVertexToken(saJson, log);
}

// Capy: "refresh" = mint a fresh 60s session JWT through Clerk's session-minter.
// refreshToken is the Clerk client JWT (rotating_token); Clerk may rotate it on
// every call, so the (possibly) new value rides back in refreshToken and the
// caller persists it via onCredentialsRefreshed.
async function capyRefreshHandler(c) {
  const sessionId = c?.providerSpecificData?.sessionId;
  const clientJwt = c?.refreshToken;
  if (!sessionId || !clientJwt) return null;
  const { jwt, rotatedClientJwt } = await mintCapySessionJwt({ clientJwt, sessionId });
  return { accessToken: jwt, refreshToken: rotatedClientJwt ?? clientJwt, expiresIn: 55 };
}

const REFRESH_HANDLERS = {
  "gemini-cli": (c, log) => refreshGoogleToken(c.refreshToken, PROVIDERS["gemini-cli"].clientId, PROVIDERS["gemini-cli"].clientSecret, log),
  antigravity: (c, log) => refreshGoogleToken(c.refreshToken, PROVIDERS.antigravity.clientId, PROVIDERS.antigravity.clientSecret, log),
  claude: (c, log) => refreshClaudeOAuthToken(c.refreshToken, log),
  codex: (c, log) => refreshCodexToken(c.refreshToken, log),
  iflow: (c, log) => refreshIflowToken(c.refreshToken, log),
  github: (c, log) => refreshGitHubToken(c.refreshToken, log),
  kiro: (c, log) => refreshKiroToken(c.refreshToken, c.providerSpecificData, log),
  xai: (c, log) => refreshXaiToken(c.refreshToken, log),
  // Grok CLI shares xAI OAuth client + token endpoint (device-code tokens refresh the same way)
  "grok-cli": (c, log) => refreshXaiToken(c.refreshToken, log),
  gcli: (c, log) => refreshXaiToken(c.refreshToken, log),
  "codebuddy-cn": (c, log) => refreshCodebuddyToken(c.refreshToken, log),
  "codebuddy-intl": (c, log) => refreshCodebuddyIntlToken(c.refreshToken, log),
  // Meoo: token refresh + project AK re-resolution in one handler.
  meoo: (c, log) => refreshMeooToken(c.refreshToken, c, log),
  // Nous Portal: header-carried single-use refresh token (see providers.js).
  nous: (c, log) => refreshNousToken(c.refreshToken, log),
  // Junie: form refresh; the returned id_token is the credential (see providers.js).
  junie: (c, log) => refreshJunieToken(c.refreshToken, log),
  orcaterm: (c, log) => refreshOrcaTermToken(c.refreshToken || c.accessToken, log),
  // LobsterAI: JSON {refreshToken}; rotates both JWTs (see shared/lobsterai/auth.js).
  lobsterai: (c, log) => refreshLobsterAIToken(c.refreshToken, log),
  atomcode: (c, log) => refreshAtomCodeToken(c.refreshToken, log),
  // QwenWork: device-token refresh, single-use rotation (see providers.js).
  qwenwork: (c, log) => refreshQwenWorkToken(c.refreshToken, "qwenwork", log),
  "qwenwork-cn": (c, log) => refreshQwenWorkToken(c.refreshToken, "qwenwork-cn", log),
  // AutoClaw: one refresher for both account systems — host order follows the
  // refresh JWT's source_id, the connection's card is only the fallback.
  autoclaw: (c, log) => refreshAutoclawToken(c.refreshToken, { region: "intl", log }),
  "autoclaw-cn": (c, log) => refreshAutoclawToken(c.refreshToken, { region: "cn", log }),
  trae: (c, log) => refreshTraeToken(c.refreshToken, c, log),
  // #99 拆线：国内站条目共用同一刷新器——站点由连接 psd.site 决定 origins
  "trae-cn": (c, log) => refreshTraeToken(c.refreshToken, c, log),
  // Cline/ClinePass: upstream demands camelCase JSON (issue #21), not the
  // generic form-encoded OAuth2 body — dedicated handler, shared endpoints.
  cline: (c, log) => refreshClineToken("cline", c.refreshToken, log),
  clinepass: (c, log) => refreshClineToken("clinepass", c.refreshToken, log),
  zed: () => refreshZedToken(),
  windsurf: (c, log) => refreshWindsurfToken(c, log),
  // Kimi Code OAuth (merged into id `kimi`); legacy id still routes here
  kimi: (c, log) => refreshKimiToken(c.refreshToken, c, log),
  "kimi-coding": (c, log) => refreshKimiToken(c.refreshToken, c, log),
  "minimax-code": (c, log) => refreshMinimaxCodeToken("minimax-code", c.refreshToken, log),
  "minimax-code-global": (c, log) => refreshMinimaxCodeToken("minimax-code-global", c.refreshToken, log),
  vertex: vertexRefreshHandler,
  "vertex-partner": vertexRefreshHandler,
  capy: capyRefreshHandler,
  // QuWork: account token renewal; llm_token (apiKey) is not rotated.
  quwork: (c, log) => refreshQuworkToken(c.refreshToken, log),
  // PhanthyCode: rotating refresh token, gateway must be the only
  // refresher (see registry/phanthycode.js).
  phanthycode: (c, log) => refreshPhanthyToken(c.refreshToken, log, c.proxyOptions),
};

export async function getAccessToken(provider, credentials, log) {
  if (!credentials || !credentials.refreshToken || typeof credentials.refreshToken !== "string") {
    log?.warn?.("TOKEN_REFRESH", `No valid refresh token available for provider: ${provider}`);
    return null;
  }
  return _getAccessTokenInternal(provider, credentials, log);
}

async function _getAccessTokenInternal(provider, credentials, log) {
  if (provider === "gemini") {
    return refreshGoogleToken(credentials.refreshToken, PROVIDERS.gemini.clientId, PROVIDERS.gemini.clientSecret, log);
  }
  const handler = REFRESH_HANDLERS[provider];
  if (!handler) {
    log?.warn?.("TOKEN_REFRESH", `Unsupported provider for token refresh: ${provider}`);
    return null;
  }
  return handler(credentials, log);
}

export async function refreshTokenByProvider(provider, credentials, log) {
  if (!credentials.refreshToken) return null;
  const handler = REFRESH_HANDLERS[provider];
  return handler ? handler(credentials, log) : refreshAccessToken(provider, credentials.refreshToken, credentials, log);
}

export function formatProviderCredentials(provider, credentials, log) {
  const config = PROVIDERS[provider];
  if (!config) {
    log?.warn?.("TOKEN_REFRESH", `No configuration found for provider: ${provider}`);
    return null;
  }

  switch (provider) {
    case "gemini":
      return {
        apiKey: credentials.apiKey,
        accessToken: credentials.accessToken,
        projectId: credentials.projectId
      };

    case "claude":
      return {
        apiKey: credentials.apiKey,
        accessToken: credentials.accessToken
      };

    case "codex":
    case "iflow":
    case "openai":
    case "openrouter":
    case "xai":
    case "grok-cli":
      return {
        apiKey: credentials.apiKey,
        accessToken: credentials.accessToken
      };

    case "antigravity":
    case "gemini-cli":
      return {
        accessToken: credentials.accessToken,
        refreshToken: credentials.refreshToken,
        projectId: credentials.projectId
      };

    default:
      return {
        apiKey: credentials.apiKey,
        accessToken: credentials.accessToken,
        refreshToken: credentials.refreshToken
      };
  }
}

export async function getAllAccessTokens(userInfo, log) {
  const results = {};

  if (userInfo.connections && Array.isArray(userInfo.connections)) {
    for (const connection of userInfo.connections) {
      if (connection.isActive && connection.provider) {
        const token = await getAccessToken(connection.provider, {
          refreshToken: connection.refreshToken
        }, log);

        if (token) {
          results[connection.provider] = token;
        }
      }
    }
  }

  return results;
}

export async function refreshWithRetry(refreshFn, maxRetries = 3, log = null) {
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    if (attempt > 0) {
      const delay = attempt * 1000;
      log?.debug?.("TOKEN_REFRESH", `Retry ${attempt}/${maxRetries} after ${delay}ms`);
      await new Promise(r => setTimeout(r, delay));
    }

    try {
      const result = await refreshFn();
      if (result) return result;
    } catch (error) {
      log?.warn?.("TOKEN_REFRESH", `Attempt ${attempt + 1}/${maxRetries} failed: ${error.message}`);
    }
  }

  log?.error?.("TOKEN_REFRESH", `All ${maxRetries} retry attempts failed`);
  return null;
}
