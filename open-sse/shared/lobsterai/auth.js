import { LOBSTERAI_CONFIG } from "../../config/lobsterai.js";
import { proxyAwareFetch } from "../../utils/proxyFetch.js";
import { dedupRefresh } from "../../services/tokenRefresh/dedup.js";

// LobsterAI (有道龙虾) account plane — code exchange, refresh, quota, catalog.
// Every server call carries the desktop client's identity headers; the API
// signs nothing (Bearer JWT only).

export class LobsterAIError extends Error {
  constructor(message, status = 502, code = "LOBSTERAI_ERROR") {
    super(message);
    this.name = "LobsterAIError";
    this.status = status;
    this.code = code;
  }
}

/** Identity headers the official client sends to lobsterai-server. */
export function buildLobsterAIHeaders(accessToken, extra = {}) {
  return {
    Accept: "application/json",
    "User-Agent": LOBSTERAI_CONFIG.userAgent,
    [LOBSTERAI_CONFIG.capabilitiesHeader]: LOBSTERAI_CONFIG.clientCapabilities,
    [LOBSTERAI_CONFIG.versionHeader]: LOBSTERAI_CONFIG.clientVersion,
    ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
    ...extra,
  };
}

/** Seconds until the JWT's exp claim (undefined when unreadable or past). */
export function lobsterJwtExpiresIn(token, now = Date.now()) {
  try {
    const claims = JSON.parse(Buffer.from(String(token).split(".")[1], "base64url").toString("utf8"));
    const left = Number(claims.exp) - Math.floor(now / 1000);
    return Number.isFinite(left) && left > 0 ? left : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Pull the auth code out of whatever the user handed us: a bare code, or the
 * full loopback callback URL (…/auth/callback?return_to=…&code=…&state=…).
 */
export function extractLobsterAIAuthCode(input) {
  const raw = String(input || "").trim();
  if (!raw) return "";
  if (raw.includes("://") || raw.includes("?") || raw.includes("code=")) {
    try {
      const url = new URL(raw.includes("://") ? raw : `http://127.0.0.1/auth/callback${raw.startsWith("?") ? "" : "?"}${raw}`);
      return (url.searchParams.get("code") || "").trim();
    } catch {
      return "";
    }
  }
  return raw;
}

const isTerminalCode = (code) => LOBSTERAI_CONFIG.terminalAuthCodes.includes(Number(code));

async function postJson(url, body, proxyOptions, accessToken = null) {
  let response;
  try {
    response = await proxyAwareFetch(url, {
      method: "POST",
      headers: buildLobsterAIHeaders(accessToken, { "Content-Type": "application/json" }),
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(LOBSTERAI_CONFIG.requestTimeoutMs),
    }, proxyOptions);
  } catch (error) {
    throw new LobsterAIError(`LobsterAI server unreachable (${error?.cause?.code || error?.name || "network error"})`, 502, "NETWORK_ERROR");
  }
  const payload = await response.json().catch(() => null);
  return { response, payload };
}

/** POST /api/auth/exchange {authCode} → tokens + user + quota. */
export async function exchangeLobsterAICode(code, proxyOptions = null) {
  const authCode = extractLobsterAIAuthCode(code);
  if (!authCode) throw new LobsterAIError("No LobsterAI authorization code found", 400, "MISSING_CODE");
  const { response, payload } = await postJson(LOBSTERAI_CONFIG.exchangeUrl, { authCode }, proxyOptions);
  const data = payload?.data;
  if (!response.ok || Number(payload?.code) !== 0 || !data?.accessToken) {
    const code = payload?.code ?? `http_${response.status}`;
    const message = Number(payload?.code) === 40102
      ? "LobsterAI authorization code is invalid or expired — sign in again"
      : `LobsterAI token exchange failed (${code}${payload?.message ? `: ${payload.message}` : ""})`;
    throw new LobsterAIError(message, 400, String(code));
  }
  return data;
}

/**
 * POST /api/auth/refresh {refreshToken}. Rotates both tokens.
 * Returns {accessToken, refreshToken, expiresIn}, the
 * {error:"unrecoverable_refresh_error"} marker when the refresh token is dead,
 * or null on a transient failure.
 */
export async function refreshLobsterAIToken(refreshToken, log = null, proxyOptions = null) {
  if (!refreshToken) return null;
  return dedupRefresh("lobsterai", refreshToken, async () => {
    let result;
    try {
      result = await postJson(LOBSTERAI_CONFIG.refreshUrl, { refreshToken }, proxyOptions);
    } catch (error) {
      log?.warn?.("TOKEN_REFRESH", `LobsterAI refresh failed: ${error.message}`);
      return null;
    }
    const { response, payload } = result;
    const data = payload?.data;
    if (response.ok && Number(payload?.code) === 0 && data?.accessToken) {
      return {
        accessToken: data.accessToken,
        refreshToken: data.refreshToken || refreshToken,
        expiresIn: lobsterJwtExpiresIn(data.accessToken) || LOBSTERAI_CONFIG.accessTokenLifetimeSeconds,
      };
    }
    if (response.status === 401 || isTerminalCode(payload?.code)) {
      log?.error?.("TOKEN_REFRESH", "LobsterAI refresh token invalid or expired — re-auth required", {
        status: response.status,
        code: payload?.code,
      });
      return { error: "unrecoverable_refresh_error", code: String(payload?.code ?? response.status) };
    }
    log?.error?.("TOKEN_REFRESH", "Failed to refresh LobsterAI token", { status: response.status, code: payload?.code });
    return null;
  }, log);
}

async function getJson(url, accessToken, proxyOptions) {
  let response;
  try {
    response = await proxyAwareFetch(url, {
      method: "GET",
      headers: buildLobsterAIHeaders(accessToken),
      redirect: "error",
      signal: AbortSignal.timeout(LOBSTERAI_CONFIG.requestTimeoutMs),
    }, proxyOptions);
  } catch (error) {
    throw new LobsterAIError(`LobsterAI server unreachable (${error?.cause?.code || error?.name || "network error"})`, 502, "NETWORK_ERROR");
  }
  const payload = await response.json().catch(() => null);
  if (response.status === 401 || isTerminalCode(payload?.code)) {
    throw new LobsterAIError("LobsterAI sign-in expired — sign in again", 401, String(payload?.code ?? 401));
  }
  if (!response.ok || Number(payload?.code) !== 0) {
    throw new LobsterAIError(`LobsterAI returned ${payload?.code ?? `HTTP ${response.status}`}`, 502, String(payload?.code ?? response.status));
  }
  return payload.data;
}

/**
 * GET /api/user/quota. Note: a bad token answers HTTP 200 {code:-1,"未登录"},
 * which getJson maps to a 401 LobsterAIError.
 */
export function fetchLobsterAIQuota(accessToken, proxyOptions = null) {
  return getJson(LOBSTERAI_CONFIG.quotaUrl, accessToken, proxyOptions);
}

/**
 * POST /api/models/<preset>/resolve {sessionId, requiresImage} → the concrete
 * model the server picked for this session's preset (yd-fast / yd-ultra).
 */
export async function resolveLobsterAIPreset(modelId, accessToken, { sessionId, requiresImage = false } = {}, proxyOptions = null) {
  const { response, payload } = await postJson(
    LOBSTERAI_CONFIG.presetResolveUrl(modelId),
    { sessionId, requiresImage },
    proxyOptions,
    accessToken,
  );
  const data = payload?.data;
  if (!response.ok || Number(payload?.code) !== 0 || !data?.modelId || data.accessible === false) {
    throw new LobsterAIError(
      `LobsterAI preset ${modelId} unavailable (${payload?.message || payload?.code || `HTTP ${response.status}`})`,
      response.status === 401 ? 401 : 502,
      String(payload?.code ?? response.status),
    );
  }
  return data;
}

/** GET /api/models/available → normalized catalog rows. */
export async function fetchLobsterAIModels(accessToken, proxyOptions = null) {
  const rows = await getJson(LOBSTERAI_CONFIG.modelsUrl, accessToken, proxyOptions);
  return parseLobsterAIModels(rows);
}

export function parseLobsterAIModels(rows) {
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((row) => row && typeof row.modelId === "string" && row.modelId)
    // accessible:false = the plan cannot use it (paid-only on a free account).
    .filter((row) => row.accessible !== false)
    // Every row today is apiFormat "openai"; anthropic-format rows would need
    // the /v1/messages lane, which this provider does not route.
    .filter((row) => !row.apiFormat || String(row.apiFormat).toLowerCase() === "openai")
    .map((row) => ({
      id: row.modelId,
      name: row.modelName || row.modelId,
      ...(Number(row.contextWindow) > 0 ? { contextLength: Number(row.contextWindow) } : {}),
      ...(row.supportsImage === true ? { isVL: true } : {}),
      ...(row.supportsThinking === true ? { isReasoning: true } : {}),
      ...(typeof row.description === "string" && row.description ? { description: row.description } : {}),
      // The desktop 套餐模型 picker shows a credit multiplier per row. Keep
      // it only when the catalog actually reports a positive numeric factor;
      // a missing factor stays missing — never invent a 1x price.
      ...(Number.isFinite(Number(row.creditCostFactor)) && Number(row.creditCostFactor) > 0
        ? { rateMultiplier: Number(row.creditCostFactor) }
        : {}),
    }));
}
