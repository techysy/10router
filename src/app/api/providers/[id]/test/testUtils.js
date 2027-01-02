import { getProviderConnectionById, updateProviderConnection } from "@/lib/localDb";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { testProxyUrl } from "@/lib/network/proxyTest";
import { applyNodeCustomHeaders } from "open-sse/executors/base.js";
import { geoRedirectNote } from "open-sse/utils/error.js";
import { isOpenAICompatibleProvider, isAnthropicCompatibleProvider, USAGE_SUPPORTED_PROVIDERS, AI_PROVIDERS } from "@/shared/constants/providers";
import { getDefaultModel, getModelUpstreamId } from "open-sse/config/providerModels.js";
import { CODEX_CLI_VERSION } from "open-sse/config/appConstants.js";
import { ANTIGRAVITY_IDE_USER_AGENT } from "open-sse/providers/shared.js";
import { GROK_CLI_PAGER_USER_AGENT, GROK_CLI_VERSION } from "open-sse/config/grokCli.js";
import { resolveOllamaLocalHost, PROVIDERS } from "open-sse/config/providers.js";
import { getUsageForProvider } from "open-sse/services/usage.js";
import { extractEarliestPackageExpiry, extractDisplayPackageExpiry } from "open-sse/services/usage/expiryExtractor.js";
import { extractAccountQuotaSignals } from "@/lib/optimizer/accountQuotaSignals.js";
import { resolveQoderModels } from "open-sse/services/qoderModels.js";
import { resolvePhanthyCodeModels } from "open-sse/services/phanthycodeModels.js";
import { phanthyDataRequest } from "open-sse/shared/phanthycode/auth.js";
import { PHANTHYCODE_CONFIG } from "open-sse/config/phanthycode.js";
import {
  amazonQuickListConversationsUrl,
  buildAmazonQuickHeaders,
  resolveAmazonQuickCredentials,
} from "open-sse/shared/amazonquick/constants.js";
import { AMAZONQUICK_TIERS } from "open-sse/services/amazonquickModels.js";
import { resolveQwenWorkModels } from "open-sse/services/qwenworkModels.js";
import { qwenworkSite } from "open-sse/shared/qwenwork/constants.js";
import {
  JUNIE_CHAT_URL,
  JUNIE_FREE_HEADERS,
  JUNIE_UPSTREAM_MODEL,
} from "open-sse/shared/junie/constants.js";
import { fetchMeooPoints, resolveMeooProjectAk, getMeooControlKey } from "open-sse/services/meooAk.js";
import { autoclawPost, autoclawRegionFor, autoclawRegionConfig, isAutoclawDeadLogin } from "open-sse/shared/autoclaw/client.js";
import { AUTOCLAW_PATHS } from "open-sse/shared/autoclaw/constants.js";
import { QODER_USERINFO_URL, QODER_CN_USERINFO_URL } from "open-sse/shared/qoder/constants.js";
import { MODEL_LOCK_PREFIX, RISK_CONTROL_CLEAR_FIELDS } from "open-sse/services/accountFallback.js";
import {
  refreshProviderCredentials,
  shouldRefreshCredentials,
} from "open-sse/services/oauthCredentialManager.js";
import {
  GEMINI_CONFIG,
  ANTIGRAVITY_CONFIG,
  KIRO_CONFIG,
  CLAUDE_CONFIG,
  CLINE_CONFIG,
  KILOCODE_CONFIG,
  KIMCHI_CONFIG,
} from "@/lib/oauth/constants/oauth";
import { buildClineHeaders } from "@/shared/utils/clineAuth";
import { testQuworkConnection } from "./quworkConnection.js";
import { fetchOrcaTermBilling, refreshOrcaTermToken } from "open-sse/shared/orcaterm/auth.js";
import { fetchLobsterAIQuota, refreshLobsterAIToken } from "open-sse/shared/lobsterai/auth.js";
import { buildAccountValidationMessage } from "open-sse/utils/error.js";

// OAuth provider test endpoints
const OAUTH_TEST_CONFIG = {
  claude: { checkExpiry: true, refreshable: true },
  // 小浣熊：model_catalog 用 IAM Bearer 直接探活（无 refresh_token，过期只能重扫）。
  xiaohuanxiong: {
    url: "https://xiaohuanxiong.com/api/web/llm/v2/model_catalog",
    method: "GET",
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    extraHeaders: { Accept: "application/json" },
    refreshable: false,
  },
  codex: {
    url: "https://chatgpt.com/backend-api/codex/responses",
    method: "POST",
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    extraHeaders: { "Content-Type": "application/json", "originator": "codex_cli_rs", "User-Agent": `codex_cli_rs/${CODEX_CLI_VERSION}` },
    // Minimal invalid body — triggers fast 400 without consuming quota
    body: JSON.stringify({ model: "gpt-5.3-codex", input: [], stream: false, store: false }),
    // 400 (bad request) means auth succeeded; only 401/403 means token is bad
    acceptStatuses: [400],
    refreshable: true,
  },
  "gemini-cli": {
    url: "https://www.googleapis.com/oauth2/v1/userinfo?alt=json",
    method: "GET",
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    refreshable: true,
  },
  antigravity: {
    url: "https://www.googleapis.com/oauth2/v1/userinfo?alt=json",
    method: "GET",
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    refreshable: true,
  },
  github: {
    url: "https://api.github.com/user",
    method: "GET",
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    extraHeaders: { "User-Agent": "10Router", "Accept": "application/vnd.github+json" },
  },
  iflow: {
    // iFlow getUserInfo requires accessToken as query param, not header
    buildUrl: (token) => `https://iflow.cn/api/oauth/getUserInfo?accessToken=${encodeURIComponent(token)}`,
    method: "GET",
    noAuth: true,
  },
  kiro: { checkExpiry: true, refreshable: true },
  // qoder / qoder-cn are handled by testQoderConnection (short-circuited at the
  // top of testOAuthConnection): the one-by-one picker can select a model, and
  // verifying it needs the account's live catalog, not a plain userinfo probe.
  kimi: { checkExpiry: true, refreshable: true },
  "kimi-coding": { checkExpiry: true, refreshable: true },
  cursor: { tokenExists: true },
  kilocode: {
    url: `${KILOCODE_CONFIG.apiBaseUrl}/api/profile`,
    method: "GET",
    authHeader: "Authorization",
    authPrefix: "Bearer ",
  },
  cline: { refreshable: true },
  gitlab: {
    // Test by hitting the GitLab user API — requires api or read_user scope
    url: "https://gitlab.com/api/v4/user",
    method: "GET",
    authHeader: "Authorization",
    authPrefix: "Bearer ",
  },
  "codebuddy-cn": { tokenExists: true },
  // Same shape as CN: the connection carries an OAuth access token and the
  // gateway exposes no cheap token-validation endpoint, so presence of the
  // token *is* the probe. Missing this entry made the dashboard's Test button
  // answer "Provider test not supported" for an otherwise healthy intl account
  // (routing was never affected — only this test path).
  "codebuddy-intl": { tokenExists: true },
  kimchi: {
    url: KIMCHI_CONFIG.validationUrl || "https://api.cast.ai/v1/llm/openai/supported-providers",
    method: "GET",
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    extraHeaders: {
      Accept: "application/json",
      "User-Agent": "kimchi/0.1.40",
    },
    refreshable: false,
  },
  // Grok CLI / Grok Build — probe /v1/user (no inference quota). Headers mirror official CLI.
  "grok-cli": {
    url: PROVIDERS["grok-cli"]?.userUrl || "https://cli-chat-proxy.grok.com/v1/user",
    method: "GET",
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    extraHeaders: {
      Accept: "application/json",
      ...(PROVIDERS["grok-cli"]?.headers || {
        "User-Agent": GROK_CLI_PAGER_USER_AGENT,
        "x-xai-token-auth": "xai-grok-cli",
        "x-grok-client-identifier": "grok-pager",
        "x-grok-client-version": GROK_CLI_VERSION,
      }),
    },
    refreshable: true,
    // Subscription spending-limit is not an auth failure — token is fine, credits aren't.
    // Accept 402 so the connection stays "active" with a warning (same idea as Codex 400).
    acceptStatuses: [402],
    softFailMessage: {
      402: "Connected, but Grok Build credits are exhausted (spending limit). Add credits or upgrade SuperGrok.",
    },
  },
  // Muse Code 订阅 —— 用铸造的 LLM|… key 探 /v1/models（无 refresh，401 即重新登录）
  "muse": {
    url: "https://api.meta.ai/v1/models",
    method: "GET",
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    extraHeaders: { "x-api-version": "1.0.0" },
    refreshable: false,
  },
  // MiniMax Code (mcode) 订阅 —— 探 mavis 端点轻量 ping，带自动 refresh
  "minimax-code": {
    url: "https://agent.minimax.cn/mavis/api/v1/llm/v1/messages",
    method: "POST",
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    extraHeaders: {
      "Content-Type": "application/json",
      "User-Agent": "MiniMaxAgent",
      "X-Mavis-Agent-Id": "main",
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model: "MiniMax-M3.1-Flash",
      max_tokens: 1,
      messages: [{ role: "user", content: "ping" }],
    }),
    refreshable: true,
  },
  "minimax-code-global": {
    url: "https://agent.minimax.io/mavis/api/v1/llm/v1/messages",
    method: "POST",
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    extraHeaders: {
      "Content-Type": "application/json",
      "User-Agent": "MiniMaxAgent",
      "X-Mavis-Agent-Id": "main",
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model: "MiniMax-M3.1-Flash",
      max_tokens: 1,
      messages: [{ role: "user", content: "ping" }],
    }),
    refreshable: true,
  },
};

/**
 * Classify an OAuth probe response as success / soft-success / hard-fail.
 * Soft success (e.g. 402 spending-limit on Grok CLI) means auth works but the
 * account cannot spend — keep connection active and surface a warning.
 * Exported for unit tests.
 */
export function classifyOAuthProbeResult(res, config, bodyText = "") {
  if (!res) return { valid: false, error: "No response", soft: false };
  const status = res.status;
  const accepted = res.ok || (config?.acceptStatuses && config.acceptStatuses.includes(status));
  if (!accepted) {
    if (status === 401) return { valid: false, error: "Token invalid or revoked", soft: false };
    if (status === 403) return { valid: false, error: "Access denied", soft: false };
    return { valid: false, error: `API returned ${status}`, soft: false };
  }

  // Soft success only when the provider configured an explicit message for this
  // status (e.g. Grok CLI 402 spending-limit). Codex-style acceptStatuses:[400]
  // stays silent success — 400 there only proves auth, not a user-facing warning.
  if (!res.ok && config?.acceptStatuses?.includes(status)) {
    const softMap = config.softFailMessage || {};
    if (softMap[status]) {
      return { valid: true, error: softMap[status], soft: true };
    }
    return { valid: true, error: null, soft: false };
  }

  return { valid: true, error: null, soft: false };
}

async function probeClineAccessToken(accessToken) {
  const res = await fetch("https://api.cline.bot/api/v1/users/me", {
    method: "GET",
    headers: buildClineHeaders(accessToken, {
      Accept: "application/json",
    }),
  });

  return res;
}

const CLOUD_CODE_ASSIST_TEST_URL = "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist";
const CLOUD_CODE_ASSIST_TEST_BODY = JSON.stringify({
  metadata: {
    ideType: "IDE_UNSPECIFIED",
    platform: "PLATFORM_UNSPECIFIED",
    pluginType: "GEMINI",
  },
});

function parseProviderErrorMessage(bodyText, fallback) {
  if (!bodyText) return fallback;
  try {
    const parsed = JSON.parse(bodyText);
    const message = parsed?.error?.message || parsed?.message || parsed?.error;
    if (typeof message === "string" && message.trim()) return message.trim();
    if (message) return JSON.stringify(message);
  } catch {
    // fall through
  }
  return bodyText.trim() || fallback;
}

/**
 * Error message for a failed cloudcode-pa probe (antigravity / gemini-cli).
 *
 * Google gates a risk-flagged account with 403 VALIDATION_REQUIRED and puts the
 * one-click "Verify your account" URL inside the response body. Surface that URL —
 * the bare error.message ("Verify your account to continue.") leaves the user with
 * no next step. Exported for unit tests.
 *
 * "Requested entity was not found" on the generation probe is Google's blanket
 * answer for an account the model is not granted to (preview/灰度 not rolled out)
 * — never a token problem. Expand it into an actionable sentence instead of the
 * cryptic upstream string. Issue #82 follow-up.
 */
const NOT_FOUND_ENTITY_RE = /Requested entity was not found/i;

export function buildCloudCodeProbeError(bodyText, fallbackStatus, targetModel = null) {
  const base = (
    buildAccountValidationMessage(bodyText) ||
    parseProviderErrorMessage(bodyText, `API returned ${fallbackStatus}`)
  );
  // 404-with-entity-not-found during a MODEL probe is the preview-grant signal.
  // Both facts matter to the user: the credential is fine, and THIS account is
  // not in the model's rollout yet. Raw "Requested entity was not found" reads
  // as a server bug and sent users hunting for one.
  // Exact-match skeleton (no interpolation) so the server-side i18n dictionary
  // can translate it; the model name is appended after translation by the route.
  if (NOT_FOUND_ENTITY_RE.test(base)) {
    return targetModel
      ? "Model not available on this account (Google preview/rollout not granted)"
      : "Requested resource not available on this account (Google preview/rollout not granted)";
  }
  return base;
}

/**
 * Resolve the connection's real cloudcode project ID. The generateContent probe
 * MUST carry the account's actual project: a fabricated id makes Google answer a
 * blanket "404 Requested entity was not found" that is identical for every model
 * and looks exactly like "model not in preview" — which is how the probe burned
 * healthy accounts. Order: stored projectId → loadCodeAssist lookup.
 */
async function resolveCloudCodeProjectId(connection, accessToken, effectiveProxy = null) {
  const stored = String(connection.projectId || "").trim();
  if (stored) return stored;
  try {
    const res = await fetchWithConnectionProxy(CLOUD_CODE_ASSIST_TEST_URL, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${accessToken}`,
        "Content-Type": "application/json",
        "User-Agent": connection.provider === "antigravity"
          ? ANTIGRAVITY_IDE_USER_AGENT
          : "google-api-nodejs-client/9.15.1 gemini-cli/0.34.0",
      },
      body: JSON.stringify({ metadata: { ideType: "IDE_UNSPECIFIED", platform: "PLATFORM_UNSPECIFIED", pluginType: "GEMINI" } }),
    }, effectiveProxy);
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    const pid = data?.cloudaicompanionProject?.id || data?.cloudaicompanionProject;
    const s = typeof pid === "string" ? pid.trim() : "";
    return s || null;
  } catch {
    return null;
  }
}

async function probeAntigravityModelAccess(connection, accessToken, effectiveProxy = null, targetModel = "gemini-3.8-flash-high") {
  // Hand-rolling the envelope burned two releases: a missing requestId/sessionId
  // makes Google answer a blanket 404 identical for every model, which reads as
  // "rollout not granted" but is really a malformed probe. So the probe now goes
  // through the REAL AntigravityExecutor transform chain — same body shape, same
  // headers, same URL builder as live chat. Issue #82 follow-up x2.
  const { AntigravityExecutor } = await import("open-sse/executors/antigravity.js");
  const executor = new AntigravityExecutor();

  // No real project → skip the generation probe entirely rather than send a
  // fabricated project id (Google 404s those, indistinguishable from a
  // not-granted model and wrong for every model equally).
  const projectId = await resolveCloudCodeProjectId(connection, accessToken, effectiveProxy);
  if (!projectId) {
    return { valid: true, error: null, warning: "Credential OK; model probe skipped (no project ID — reconnect OAuth to store it)" };
  }

  const credentials = {
    accessToken,
    projectId,
    connectionId: connection.id,
    email: connection.email,
    providerSpecificData: connection.providerSpecificData,
  };

  const openaiishBody = {
    model: targetModel,
    stream: false,
    messages: [{ role: "user", content: "ping" }],
    max_tokens: 8,
  };
  // Translate to the antigravity native envelope via the same pipeline chat uses.
  const { translateRequest, initTranslators } = await import("open-sse/translator/index.js");
  const { stripThinkingSuffix } = await import("open-sse/translator/concerns/thinkingUnified.js");
  await initTranslators();
  const nativeBody = translateRequest("openai", "antigravity", targetModel, openaiishBody, false, credentials, "antigravity", null, [], connection.id, null);

  // chatCore strips the "(level)" suffix from envelope.model AFTER translation —
  // the tier rides in thinkingConfig, and Google 404s ("entity was not found")
  // any envelope whose model still carries it (e.g. gemini-3.8-flash-high(high)).
  // The probe must do the same or every model 404s identically.
  const cleanModel = stripThinkingSuffix(targetModel);
  nativeBody.model = cleanModel;

  const transformedBody = executor.transformRequest(cleanModel, nativeBody, false, credentials);
  const url = executor.buildUrl(cleanModel, false, 0, credentials);
  const headers = executor.buildHeaders(credentials, false, null, cleanModel, transformedBody);

  const res = await fetchWithConnectionProxy(url, {
    method: "POST",
    headers,
    body: JSON.stringify(transformedBody),
  }, effectiveProxy);

  // 2xx = completely valid
  if (res.ok) {
    // Drain a little so the connection is not left half-open.
    try { await res.text(); } catch { /* best effort */ }
    return { valid: true, error: null };
  }

  const bodyText = await res.text().catch(() => "");

  // 429 = credentials and model access are valid, just rate-limited
  if (res.status === 429) {
    return { valid: true, error: null, warning: "Model rate-limited (quota exhausted)" };
  }

  return {
    valid: false,
    error: buildCloudCodeProbeError(bodyText, res.status, targetModel),
    status: res.status,
  };
}

async function probeCloudCodeAssistAccess(connection, accessToken, effectiveProxy = null) {
  const userAgent = connection.provider === "antigravity"
    ? "google-api-nodejs-client/9.15.1 vscode-antigravity/1.107.0"
    : "google-api-nodejs-client/9.15.1 gemini-cli/0.34.0";

  const res = await fetchWithConnectionProxy(CLOUD_CODE_ASSIST_TEST_URL, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      "User-Agent": userAgent,
    },
    body: CLOUD_CODE_ASSIST_TEST_BODY,
  }, effectiveProxy);

  if (res.ok) return { valid: true, error: null };

  const bodyText = await res.text().catch(() => "");
  return {
    valid: false,
    error: buildCloudCodeProbeError(bodyText, res.status),
    status: res.status,
  };
}

// Token refresh for the connection-test path. MUST ride the same connection
// proxy as every probe around it (#146): with a proxy configured, a bare
// fetch to oauth2.googleapis.com/claude/kiro from a blocked egress reads as
// "refresh failed" and the test misjudges healthy credentials as expired.
// Exported for unit tests.
export async function refreshOAuthToken(connection, effectiveProxy = null) {
  const provider = connection.provider;
  const refreshToken = connection.refreshToken;
  if (!refreshToken) return null;

  try {
    if (provider === "gemini-cli" || provider === "antigravity") {
      const config = provider === "gemini-cli" ? GEMINI_CONFIG : ANTIGRAVITY_CONFIG;
      const response = await fetchWithConnectionProxy("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: config.clientId,
          client_secret: config.clientSecret,
          grant_type: "refresh_token",
          refresh_token: refreshToken,
        }),
      }, effectiveProxy);
      if (!response.ok) return null;
      const data = await response.json();
      return { accessToken: data.access_token, expiresIn: data.expires_in, refreshToken: data.refresh_token || refreshToken };
    }

    if (provider === "codex" || provider === "grok-cli" || provider === "xai" || provider === "minimax-code" || provider === "minimax-code-global") {
      return await refreshProviderCredentials(provider, connection, console);
    }

    if (provider === "claude") {
      const response = await fetchWithConnectionProxy(CLAUDE_CONFIG.tokenUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Accept": "application/json" },
        body: JSON.stringify({
          grant_type: "refresh_token",
          refresh_token: refreshToken,
          client_id: CLAUDE_CONFIG.clientId,
        }),
      }, effectiveProxy);
      if (!response.ok) return null;
      const data = await response.json();
      return { accessToken: data.access_token, expiresIn: data.expires_in, refreshToken: data.refresh_token || refreshToken };
    }

    if (provider === "kiro") {
      const psd = connection.providerSpecificData || {};
      const clientId = psd.clientId || connection.clientId;
      const clientSecret = psd.clientSecret || connection.clientSecret;
      const region = psd.region || connection.region;
      if (clientId && clientSecret) {
        const endpoint = `https://oidc.${region || "us-east-1"}.amazonaws.com/token`;
        const response = await fetchWithConnectionProxy(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ clientId, clientSecret, refreshToken, grantType: "refresh_token" }),
        }, effectiveProxy);
        if (!response.ok) return null;
        const data = await response.json();
        return { accessToken: data.accessToken, expiresIn: data.expiresIn || 3600, refreshToken: data.refreshToken || refreshToken };
      }
      const response = await fetchWithConnectionProxy(KIRO_CONFIG.socialRefreshUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", "User-Agent": "kiro-cli/1.0.0" },
        body: JSON.stringify({ refreshToken }),
      }, effectiveProxy);
      if (!response.ok) return null;
      const data = await response.json();
      return { accessToken: data.accessToken, expiresIn: data.expiresIn || 3600, refreshToken: data.refreshToken || refreshToken };
    }

    if (provider === "cline") {
      const response = await fetchWithConnectionProxy(CLINE_CONFIG.refreshUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          refreshToken,
          grantType: "refresh_token",
          clientType: "extension",
        }),
      }, effectiveProxy);
      if (!response.ok) return null;
      const payload = await response.json();
      const data = payload?.data || payload;
      const expiresIn = data?.expiresAt
        ? Math.max(1, Math.floor((new Date(data.expiresAt).getTime() - Date.now()) / 1000))
        : 3600;
      return {
        accessToken: data?.accessToken,
        expiresIn,
        refreshToken: data?.refreshToken || refreshToken,
      };
    }

    return null;
  } catch (err) {
    console.log(`Error refreshing ${provider} token:`, err.message);
    return null;
  }
}

function isTokenExpired(connection) {
  return shouldRefreshCredentials(connection.provider, connection);
}

/**
 * Qoder / Qoder CN connection test.
 *
 * Qoder's inference endpoint is a proprietary COSY-signed protocol, so a chat
 * probe would be heavy and would spend credits. Instead we fetch the account's
 * live model catalog (a COSY-signed GET /model/list — no inference, no credits),
 * which both proves the credential works AND enumerates the models this account
 * may call. A selected model is validated by its ALIAS (the catalog key, e.g.
 * "qmodel_38max"), never its display name — sending the display name is exactly
 * what used to 400 upstream.
 *
 * `options.model` is the one-by-one picker's selection (a registry id / alias).
 * With no selection, a non-empty catalog is a passing token check. On a
 * catalog-fetch failure we fall back to the cheap userinfo probe so a transient
 * blip does not mark a good credential broken.
 */
// Aggregator / virtual ids route to a real model server-side, so they never
// appear as their own key in the raw /model/list catalog — for these, a
// non-empty catalog IS the availability check.
const QODER_VIRTUAL_MODELS = new Set(["auto", "efficient"]);

/**
 * Meoo: the FULL two-stage chain, because a healthy ledger alone lies —
 * the control-plane credential (OAuth token or pasted meoo_ak_ key) reads
 * balance/check-in fine while every chat 401s "项目服务 AK 格式非法"
 * when the account has no project (2026-11-14/15 真机两踩). The test walks
 * control plane → project AK → gateway:
 *   1. points ledger proves the control-plane credential;
 *   2. resolveMeooProjectAk proves a project exists with cloud services on
 *      (its MEOO_NO_PROJECT / MEOO_CLOUD_NOT_ENABLED messages ARE the fix);
 *   3. a selected model sends a 1-token chat through the gateway (points
 *      cost ≈ nothing; same trade oxion makes) — without one, a GET /models
 *      with the fresh AK proves the gateway accepts it.
 */
async function testMeooConnection(connection, effectiveProxy = null, options = {}) {
  const psd = connection.providerSpecificData || {};
  const credential =
    (typeof connection.accessToken === "string" && connection.accessToken.trim()) ||
    getMeooControlKey({ providerSpecificData: psd });
  if (!credential) {
    return { valid: false, error: "No Meoo control-plane credential (OAuth token or meoo_ak_ key)", refreshed: false };
  }

  let account;
  try {
    account = await fetchMeooPoints(credential, { proxyOptions: effectiveProxy });
  } catch (err) {
    return { valid: false, error: `Meoo control plane: ${err.message}`, refreshed: false };
  }
  if (!account || typeof account.availableBalance !== "number") {
    return { valid: false, error: "Meoo control plane returned no points account", refreshed: false };
  }

  let resolved;
  try {
    resolved = await resolveMeooProjectAk(credential, {
      projectUrlId: psd.projectUrlId || "",
      proxyOptions: effectiveProxy,
    });
  } catch (err) {
    // MEOO_NO_PROJECT / MEOO_CLOUD_NOT_ENABLED messages read as instructions —
    // surface them verbatim; serverTranslate carries the zh pair.
    return { valid: false, error: err.message || "Meoo project service AK could not be resolved", refreshed: false };
  }
  // resolveMeooProjectAk returns the OBJECT { projectApiKey, projectUrlId,
  // projectName } — interpolating it into Bearer rendered "[object Object]"
  // and the gateway 401'd「项目服务 AK 无效」. That gateway leg was dead code
  // until the baseUrl fix above activated it (2026-11-15 真机直连 AK 探测
  // 200 全通——账号本身没问题，纯粹是这里没用 .projectApiKey）。
  const projectAk = resolved.projectApiKey;

  // config/providers.js 的 meoo 条目是顶层 baseUrl（无 transport 子对象）——
  // 读 transport.baseUrl 恒为 undefined，逐个测试永远走「Gateway URL missing」
  // 假成功分支（valid:true + error 文案 → 红字挂成功徽章，2026-11-15 用户报告）。
  const gatewayUrl = PROVIDERS["meoo"]?.baseUrl;
  if (!gatewayUrl) return { valid: true, error: "Gateway URL missing; control plane + project AK verified", refreshed: false };

  const headers = { "Content-Type": "application/json", Authorization: `Bearer ${projectAk}` };
  let res;
  try {
    if (options.model) {
      const { stripThinkingSuffix } = await import("open-sse/translator/concerns/thinkingUnified.js");
      const model = stripThinkingSuffix(getModelUpstreamId(connection.provider, options.model));
      res = await fetchWithConnectionProxy(gatewayUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({ model, messages: [{ role: "user", content: "ping" }], max_tokens: 1, stream: false }),
      }, effectiveProxy);
    } else {
      const modelsUrl = gatewayUrl.replace(/\/chat\/completions$/, "") + "/models";
      res = await fetchWithConnectionProxy(modelsUrl, { headers }, effectiveProxy);
    }
  } catch (err) {
    return {
      valid: false,
      error: "Endpoint unreachable — the provider may be under maintenance, try again later",
      maintenance: true,
    };
  }

  if (res.status === 401 || res.status === 403) return { valid: false, error: "Invalid project service AK" };
  if (res.status === 429) return { valid: true, error: "Model rate-limited (quota exhausted)" };
  const bodyText = await res.text().catch(() => "");
  if (!res.ok) {
    return {
      valid: false,
      error: parseProviderErrorMessage(bodyText, `API returned ${res.status}`),
      maintenance: res.status >= 500,
    };
  }
  return { valid: true, error: null };
}

// Capy 连接探针:铸 session JWT(Clerk 会话活着)+ 列模型(模型访问开通)。
// 中性链路,不建 jam、不需要设备在线;模型参数做可用性核对。
async function testCapyConnection(connection, effectiveProxy = null, options = {}) {
  const psd = connection.providerSpecificData || {};
  const sessionId = psd.sessionId;
  const clientJwt = connection.refreshToken;
  const orgId = psd.orgId;
  if (!sessionId || !clientJwt || !orgId) {
    return { valid: false, error: "Capy connection missing session context", refreshed: false };
  }
  const proxyFetch = (url, init) => fetchWithConnectionProxy(url, init, effectiveProxy);
  try {
    const { mintCapySessionJwt, capyModels } = await import("open-sse/shared/capy/client.js");
    const minted = await mintCapySessionJwt({ clientJwt, sessionId }, { fetchImpl: proxyFetch });
    const models = await capyModels(minted.jwt, orgId, { fetchImpl: proxyFetch });
    const list = Array.isArray(models) ? models : (models?.items ?? []);
    if (!Array.isArray(list) || list.length === 0) {
      return { valid: false, error: "Capy 会话未能获取模型列表（模型访问未开通）", refreshed: false };
    }
    const model = options?.model;
    if (model) {
      const bare = model.startsWith("capy/") ? model.slice(5) : model;
      const available = list.some((m) => (m.id || m) === bare || String(m.id || m).endsWith("/" + bare));
      if (!available) {
        return { valid: false, error: "Model " + JSON.stringify(model) + " is not available on this Capy account", refreshed: false };
      }
    }
    return {
      valid: true,
      error: null,
      refreshed: true,
      newTokens: { accessToken: minted.jwt, refreshToken: minted.rotatedClientJwt ?? clientJwt },
    };
  } catch (e) {
    const status = e?.status;
    const revoked = status === 401 || status === 403;
    return {
      valid: false,
      error: revoked ? "Token invalid or expired" : "Capy test failed: " + (e.message || e),
      refreshed: false,
    };
  }
}

async function testQoderConnection(connection, effectiveProxy = null, options = {}) {
  const { model } = options;

  let catalog = null;
  try {
    // forceRefresh: a Test button must reflect the account NOW, not the 1h cache.
    catalog = await resolveQoderModels(connection, { proxyOptions: effectiveProxy, forceRefresh: true });
  } catch {
    catalog = null;
  }

  if (catalog && Array.isArray(catalog.models)) {
    const nonEmpty = catalog.models.length > 0;
    if (model && !QODER_VIRTUAL_MODELS.has(model)) {
      const available = catalog.models.some((m) => m.id === model);
      return available
        ? { valid: true, error: null, refreshed: false }
        : { valid: false, error: `Model "${model}" is not available on this Qoder account`, refreshed: false };
    }
    // No model, or a virtual/aggregator id: a non-empty catalog proves the account.
    return nonEmpty
      ? { valid: true, error: null, refreshed: false }
      : { valid: false, error: "No models available on this Qoder account", refreshed: false };
  }

  // Catalog unavailable (COSY signing needs a userId, or a transient failure):
  // fall back to the userinfo probe so a good token is not marked broken.
  if (!connection.accessToken) return { valid: false, error: "No access token", refreshed: false };
  const userinfoUrl = connection.provider === "qoder-cn" ? QODER_CN_USERINFO_URL : QODER_USERINFO_URL;
  try {
    const res = await fetchWithConnectionProxy(
      userinfoUrl,
      {
        method: "GET",
        headers: { Authorization: `Bearer ${connection.accessToken}`, Accept: "application/json", "User-Agent": "qodercli/1.0.0" },
      },
      effectiveProxy,
    );
    if (!res.ok) {
      const revoked = res.status === 401 || res.status === 403;
      return { valid: false, error: revoked ? "Token invalid or expired" : `Qoder userinfo error (${res.status})`, refreshed: false };
    }
    // Token is good, but the catalog was unreachable so the picked model could
    // not be verified — pass with a warning rather than a hard failure.
    return model
      ? { valid: true, warning: "Credential OK, but model availability could not be verified (catalog unavailable)", error: null, refreshed: false }
      : { valid: true, error: null, refreshed: false };
  } catch (err) {
    return { valid: false, error: `Qoder test failed: ${err.message}`, refreshed: false };
  }
}

async function testQwenWorkConnection(connection, effectiveProxy = null, options = {}) {
  const { model } = options;

  let catalog = null;
  try {
    // forceRefresh: a Test button must reflect the account NOW, not the 1h cache.
    catalog = await resolveQwenWorkModels(connection, { proxyOptions: effectiveProxy, forceRefresh: true });
  } catch {
    catalog = null;
  }

  if (catalog && Array.isArray(catalog.models)) {
    const nonEmpty = catalog.models.length > 0;
    if (model) {
      const available = catalog.models.some((m) => m.id === model);
      return available
        ? { valid: true, error: null, refreshed: false }
        : { valid: false, error: `Model "${model}" is not available on this QwenWork account`, refreshed: false };
    }
    return nonEmpty
      ? { valid: true, error: null, refreshed: false }
      : { valid: false, error: "No models available on this QwenWork account", refreshed: false };
  }

  // Catalog unavailable (COSY signing needs a userId, or a transient
  // failure): fall back to the account-context probe so a good token is
  // not marked broken.
  if (!connection.accessToken) return { valid: false, error: "No access token", refreshed: false };
  const userinfoUrl = qwenworkSite(connection.provider).userInfoUrl;
  try {
    const res = await fetchWithConnectionProxy(
      userinfoUrl,
      {
        method: "GET",
        headers: { Authorization: `Bearer ${connection.accessToken}`, Accept: "application/json" },
      },
      effectiveProxy,
    );
    if (!res.ok) {
      const revoked = res.status === 401 || res.status === 403;
      return { valid: false, error: revoked ? "Token invalid or expired" : `QwenWork account-context error (${res.status})`, refreshed: false };
    }
    return model
      ? { valid: true, warning: "Credential OK, but model availability could not be verified (catalog unavailable)", error: null, refreshed: false }
      : { valid: true, error: null, refreshed: false };
  } catch (err) {
    return { valid: false, error: `QwenWork test failed: ${err.message}`, refreshed: false };
  }
}

// PhanthyCode (issue #269): probe the account's own model catalog —
// GET /api/phanthy_code/models via phanthyDataRequest (plain Bearer on the
// data plane, no inference signature, no credits). A 200 with schema_version 1
// proves the token and enumerates the models; a picked model (the one-by-one
// loop) is validated against that catalog. On a 401/403 the rotating refresh
// token is spent once (the gateway is the connection's only refresher — the
// new pair must ride back via newTokens or it is lost) and the probe retried.
// A network/schema failure does NOT mark the credential broken: without proof
// the token is dead, a transient blip must not paint a healthy account red.
async function testPhanthyCodeConnection(connection, effectiveProxy = null, options = {}) {
  const { model } = options;

  // Same proxy shape fetchWithConnectionProxy hands proxyAwareFetch — the
  // catalog fetch must ride the connection's proxy like every probe around it.
  const proxyOptions = effectiveProxy?.vercelRelayUrl
    ? { vercelRelayUrl: effectiveProxy.vercelRelayUrl }
    : {
        ...(effectiveProxy?.connectionProxyEnabled && effectiveProxy?.connectionProxyUrl
          ? {
              connectionProxyEnabled: true,
              connectionProxyUrl: effectiveProxy.connectionProxyUrl,
              connectionNoProxy: effectiveProxy.connectionNoProxy || "",
            }
          : {}),
        strictProxy: effectiveProxy?.strictProxy === true,
      };

  if (!connection.accessToken && !connection.refreshToken) {
    return { valid: false, error: "No access token", refreshed: false };
  }

  let accessToken = connection.accessToken;
  let refreshed = false;
  let newTokens = null;

  const tryRefresh = async () => {
    if (!connection.refreshToken) return false;
    const merged = await refreshProviderCredentials("phanthycode", connection, console);
    if (!merged?.accessToken) return false;
    accessToken = merged.accessToken;
    refreshed = true;
    newTokens = {
      accessToken: merged.accessToken,
      ...(merged.refreshToken ? { refreshToken: merged.refreshToken } : {}),
      ...(merged.expiresIn ? { expiresIn: merged.expiresIn } : {}),
    };
    return true;
  };

  // Proactive refresh when the stored token is already inside its refresh
  // window (PhanthyCode access tokens live ~30min): skips the guaranteed
  // 401 round-trip the one-by-one loop would otherwise pay per account.
  if (!accessToken && connection.refreshToken) {
    if (!(await tryRefresh())) {
      return { valid: false, error: "Token expired and refresh failed", refreshed: false };
    }
  }
  if (accessToken && isTokenExpired(connection) && connection.refreshToken) {
    await tryRefresh(); // best-effort; the probe below still judges the result
  }

  const credentialsFor = () => ({
    provider: connection.provider,
    accessToken,
    refreshToken: connection.refreshToken,
    providerSpecificData: connection.providerSpecificData || {},
  });

  // forceRefresh: a Test button must reflect the account NOW, not the 1h
  // catalog cache. resolvePhanthyCodeModels degrades to the static roster with
  // fetched:false on failure — split the two outcomes so a cache/static answer
  // is never mistaken for a live proof.
  const probe = async () => {
    const result = await resolvePhanthyCodeModels(credentialsFor(), { proxyOptions, forceRefresh: true });
    if (!result?.fetched) return null;
    return result;
  };

  try {
    let catalog = await probe();
    if (!catalog) {
      // Distinguish an auth rejection from a network/schema blip before
      // burning the rotating refresh token: the raw request reports the HTTP
      // status (resolvePhanthyCodeModels swallows it into fetched:false).
      const raw = await phanthyDataRequest(credentialsFor(), {
        path: PHANTHYCODE_CONFIG.modelsPath,
        proxyOptions,
      }).catch(() => null);
      const status = raw?.status || 0;
      if (status === 401 || status === 403) {
        if (refreshed || !connection.refreshToken || !(await tryRefresh())) {
          return { valid: false, error: "Token invalid or expired", refreshed, ...(newTokens ? { newTokens } : {}) };
        }
        catalog = await probe();
        // The refreshed token was rejected too (probe degraded again): the
        // rotation succeeded upstream but the account still refuses access —
        // report the auth failure, never fall through to the empty-catalog
        // message which would misread a dead token as an account quirk.
        if (!catalog) {
          return { valid: false, error: "Token invalid or expired", refreshed: true, ...(newTokens ? { newTokens } : {}) };
        }
      } else {
        // Network failure / 5xx / schema bump: the token is not proven dead.
        // Pass on the stored credential (nothing newer to persist) and let
        // real traffic be the final word — same judgment as the Trae probe.
        return { valid: true, error: null, refreshed, ...(newTokens ? { newTokens } : {}) };
      }
    }

    const models = Array.isArray(catalog?.models) ? catalog.models : [];
    if (model) {
      const available = models.some((m) => m.id === model);
      return available
        ? { valid: true, error: null, refreshed, ...(newTokens ? { newTokens } : {}) }
        : { valid: false, error: `Model "${model}" is not available on this PhanthyCode account`, refreshed, ...(newTokens ? { newTokens } : {}) };
    }
    if (models.length === 0) {
      return { valid: false, error: "No models available on this PhanthyCode account", refreshed, ...(newTokens ? { newTokens } : {}) };
    }
    return { valid: true, error: null, refreshed, ...(newTokens ? { newTokens } : {}) };
  } catch (err) {
    return { valid: false, error: `PhanthyCode test failed: ${err.message}`, refreshed, ...(newTokens ? { newTokens } : {}) };
  }
}

// Junie (JetBrains) free lane: the credential is the JBA id_token
// (stored in the accessToken slot) and the lane exposes no /models or
// userinfo probe — the cheapest truthful test is one minimal
// non-streaming chat completion (max_tokens 1; the free lane has no
// metered quota). An expired/401 id_token is refreshed once through the
// rotating refresh token and the new pair rides back via newTokens so
// the caller persists it (refresh tokens are single-use).
async function testJunieConnection(connection, effectiveProxy = null, options = {}) {
  if (!connection.accessToken && !connection.refreshToken) {
    return { valid: false, error: "No access token", refreshed: false };
  }

  let accessToken = connection.accessToken;
  let refreshed = false;
  let newTokens = null;

  const tryRefresh = async () => {
    if (!connection.refreshToken) return false;
    const merged = await refreshProviderCredentials("junie", connection, console);
    if (!merged?.accessToken) return false;
    accessToken = merged.accessToken;
    refreshed = true;
    newTokens = {
      accessToken: merged.accessToken,
      ...(merged.idToken ? { idToken: merged.idToken } : {}),
      ...(merged.refreshToken ? { refreshToken: merged.refreshToken } : {}),
      ...(merged.expiresIn ? { expiresIn: merged.expiresIn } : {}),
    };
    return true;
  };

  if (isTokenExpired(connection) && connection.refreshToken) {
    const ok = await tryRefresh();
    if (!ok) return { valid: false, error: "Token expired and refresh failed", refreshed: false };
  }

  const probe = async (token) =>
    fetchWithConnectionProxy(
      JUNIE_CHAT_URL,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Accept: "application/json",
          ...JUNIE_FREE_HEADERS,
        },
        body: JSON.stringify({
          model: JUNIE_UPSTREAM_MODEL,
          messages: [{ role: "user", content: "hello" }],
          max_tokens: 1,
          stream: false,
        }),
      },
      effectiveProxy,
    );

  try {
    let res = await probe(accessToken);
    if ((res.status === 401 || res.status === 403) && !refreshed && connection.refreshToken) {
      const ok = await tryRefresh();
      if (!ok) return { valid: false, error: "Token invalid or expired", refreshed: false };
      res = await probe(accessToken);
    }
    if (!res.ok) {
      const revoked = res.status === 401 || res.status === 403;
      return {
        valid: false,
        error: revoked ? "Token invalid or expired" : `Junie lane error (${res.status})`,
        refreshed,
        ...(newTokens ? { newTokens } : {}),
      };
    }
    return { valid: true, error: null, refreshed, ...(newTokens ? { newTokens } : {}) };
  } catch (err) {
    return { valid: false, error: `Junie test failed: ${err.message}`, refreshed, ...(newTokens ? { newTokens } : {}) };
  }
}

// AutoClaw（智谱澳龙，intl + CN）: no model-free chat probe exists and every
// chat turn spends credits, so the truthful cheap check is the account
// plane's signed user-profile read on the token's own region (JWT
// source_id). Envelope code 0 = valid; 401/403 or a dead-login code → one
// refresh through the rotating refresh token, and the new pair rides back
// via newTokens so the caller persists it.
async function testAutoclawConnection(connection, effectiveProxy = null) {
  if (!connection.accessToken && !connection.refreshToken) {
    return { valid: false, error: "No access token", refreshed: false };
  }
  let accessToken = connection.accessToken;
  let refreshed = false;
  let newTokens = null;

  const tryRefresh = async () => {
    if (!connection.refreshToken) return false;
    const merged = await refreshProviderCredentials(connection.provider, connection, console);
    if (!merged?.accessToken) return false;
    accessToken = merged.accessToken;
    refreshed = true;
    newTokens = {
      accessToken: merged.accessToken,
      ...(merged.refreshToken ? { refreshToken: merged.refreshToken } : {}),
      ...(merged.expiresIn ? { expiresIn: merged.expiresIn } : {}),
    };
    return true;
  };

  if (isTokenExpired(connection) && connection.refreshToken) {
    const ok = await tryRefresh();
    if (!ok) return { valid: false, error: "Token expired and refresh failed", refreshed: false };
  }

  const region = autoclawRegionFor(connection.provider, connection);
  const probe = (token) => autoclawPost(
    autoclawRegionConfig(region).accountHost,
    AUTOCLAW_PATHS.userProfile,
    {},
    {
      region,
      accessToken: token,
      deviceId: connection.providerSpecificData?.deviceId || null,
      fetchImpl: (url, init) => fetchWithConnectionProxy(url, init, effectiveProxy),
    },
  );
  const isAuthFailure = isAutoclawDeadLogin;

  try {
    try {
      await probe(accessToken);
    } catch (e) {
      if (!isAuthFailure(e) || refreshed || !connection.refreshToken) throw e;
      const ok = await tryRefresh();
      if (!ok) return { valid: false, error: "Token invalid or expired", refreshed: false };
      await probe(accessToken);
    }
    return { valid: true, error: null, refreshed, ...(newTokens ? { newTokens } : {}) };
  } catch (err) {
    return {
      valid: false,
      error: isAuthFailure(err) ? "Token invalid or expired" : `AutoClaw test failed: ${err.message}`,
      refreshed,
      ...(newTokens ? { newTokens } : {}),
    };
  }
}

export async function testLobsterAIConnection(connection, effectiveProxy = null) {
  let accessToken = connection.accessToken;
  let newTokens = null;
  const refresh = async () => {
    const tokens = await refreshLobsterAIToken(connection.refreshToken, null, effectiveProxy);
    if (!tokens?.accessToken) return false;
    newTokens = tokens;
    accessToken = tokens.accessToken;
    return true;
  };
  try {
    if (!accessToken && !connection.refreshToken) return { valid: false, error: "No access token", refreshed: false };
    if ((!accessToken || isTokenExpired(connection)) && connection.refreshToken && !(await refresh())) {
      return { valid: false, error: "Token expired and refresh failed — sign in again", refreshed: false };
    }
    let quota;
    try {
      quota = await fetchLobsterAIQuota(accessToken, effectiveProxy);
    } catch (error) {
      if (error?.status !== 401 || newTokens || !connection.refreshToken || !(await refresh())) throw error;
      quota = await fetchLobsterAIQuota(accessToken, effectiveProxy);
    }
    const remaining = Number(quota?.freeCreditsRemaining);
    const warning = quota?.freeCreditsExpired === true
      ? "Connected, but the free LobsterAI credits have expired"
      : (Number.isFinite(remaining) && remaining <= 0 && quota?.hasPaidCredits !== true
        ? "Connected, but the LobsterAI credits are used up"
        : null);
    return { valid: true, error: warning, ...(warning ? { warning } : {}), refreshed: !!newTokens, ...(newTokens ? { newTokens } : {}) };
  } catch (error) {
    return {
      valid: false,
      error: error?.status === 401 ? "Token invalid or expired — sign in again" : `LobsterAI test failed: ${error.message}`,
      refreshed: !!newTokens,
      ...(newTokens ? { newTokens } : {}),
    };
  }
}

async function testOAuthConnection(connection, effectiveProxy = null, options = {}) {
  if (connection.provider === "orcaterm") {
    let tokens = null;
    let accessToken = connection.accessToken;
    try {
      if (isTokenExpired(connection)) {
        tokens = await refreshOrcaTermToken(connection.refreshToken || accessToken, null, effectiveProxy);
        // OrcaTerm renews only after the access token expires. A proactive renewal
        // can therefore return null while the old grant remains valid; confirm it
        // with the read-only billing endpoint before treating the account as dead.
        if (tokens?.accessToken) accessToken = tokens.accessToken;
      }
      await fetchOrcaTermBilling(accessToken, effectiveProxy);
      return {
        valid: true, refreshed: !!tokens?.accessToken, newTokens: tokens, error: null,
        ...(options.model ? { warning: "Account verified; model access is checked when sending a request" } : {}),
      };
    } catch (error) {
      return { valid: false, error: error.message, refreshed: !!tokens, newTokens: tokens };
    }
  }
  // LobsterAI: read-only quota probe (no credit-spending chat). The quota
  // endpoint answers HTTP 200 {code:-1} for a dead token, which
  // fetchLobsterAIQuota maps to status 401 → one refresh (rotating pair) + retry.
  if (connection.provider === "lobsterai") {
    return testLobsterAIConnection(connection, effectiveProxy);
  }
  // Qoder's test is model-aware and needs the live catalog — handled here, not
  // via OAUTH_TEST_CONFIG (which qoder-cn was never in, so it answered "Provider
  // test not supported" for an otherwise healthy account).
  if (connection.provider === "qoder" || connection.provider === "qoder-cn") {
    return testQoderConnection(connection, effectiveProxy, options);
  }
  if (connection.provider === "capy") {
    // Capy: session JWT 只有 60 秒寿命,config 驱动的单请求探针表达不了
    // 「铸 session JWT → 列模型」两步链。专用探针顺带触发 clientJwt 轮换,
    // 新值随 newTokens 交回 testSingleConnection 持久化(与 capyRefreshHandler 同律)。
    return testCapyConnection(connection, effectiveProxy, options);
  }
  // QwenWork: same catalog-based test (see testQwenWorkConnection).
  if (connection.provider === "qwenwork" || connection.provider === "qwenwork-cn") {
    return testQwenWorkConnection(connection, effectiveProxy, options);
  }
  // PhanthyCode (issue #269): the account catalog (GET /api/phanthy_code/models,
  // plain Bearer, no credits) both proves the token AND enumerates the models —
  // same shape as the Qoder/QwenWork probes above. No OAUTH_TEST_CONFIG entry
  // existed, so every healthy account answered "Provider test not supported"
  // the moment the dashboard's Test button (or the one-by-one loop) ran, and
  // the connection was painted broken even though routing was wired end to end.
  if (connection.provider === "phanthycode") {
    return testPhanthyCodeConnection(connection, effectiveProxy, options);
  }
  // Junie: the free lane has no token-validation endpoint — the probe is
  // one minimal chat completion (see testJunieConnection).
  if (connection.provider === "junie") {
    return testJunieConnection(connection, effectiveProxy, options);
  }
  // AutoClaw: signed account-plane profile read (no credit-spending chat probe).
  if (connection.provider === "autoclaw" || connection.provider === "autoclaw-cn") {
    return testAutoclawConnection(connection, effectiveProxy);
  }
  // Trae / Trae CN: no stable read-only probe exists (report #207, 2026-12-08).
  // GetUserInfo is the only account endpoint in the registry, but it rejects a
  // bare request: GET returns 404, POST with Cloud-IDE-JWT returns 401 "The user
  // is not logged in" even for a token the data plane accepts, and Trae ships no
  // public model catalog. A naive network probe would therefore mark healthy
  // accounts as broken, so judge the stored credential instead: missing or
  // expired fails (Trae access tokens live 14 days and cannot be renewed in
  // place), otherwise it passes and real traffic is the final word.
  if (connection.provider === "trae" || connection.provider === "trae-cn") {
    if (!connection.accessToken) return { valid: false, error: "No access token", refreshed: false };
    if (isTokenExpired(connection)) {
      return { valid: false, error: "Token expired — sign in again", refreshed: false };
    }
    return {
      valid: true, error: null, refreshed: false,
      ...(options.model ? { warning: "Credential valid; model access is checked when sending a request" } : {}),
    };
  }
  const config = OAUTH_TEST_CONFIG[connection.provider];

  if (!config) return { valid: false, error: "Provider test not supported", refreshed: false };
  if (!connection.accessToken) return { valid: false, error: "No access token", refreshed: false };

  // Cursor uses protobuf API - can only verify token exists, not test endpoint
  if (config.tokenExists) {
    return { valid: true, error: null, refreshed: false, newTokens: null };
  }

  let accessToken = connection.accessToken;
  let refreshed = false;
  let newTokens = null;

  const tokenExpired = isTokenExpired(connection);
  if (config.refreshable && tokenExpired && connection.refreshToken) {
    const tokens = await refreshOAuthToken(connection, effectiveProxy);
    if (tokens) {
      accessToken = tokens.accessToken;
      refreshed = true;
      newTokens = tokens;
    } else {
      return { valid: false, error: "Token expired and refresh failed", refreshed: false };
    }
  }

  if (config.checkExpiry) {
    if (refreshed) return { valid: true, error: null, refreshed, newTokens };
    if (tokenExpired) return { valid: false, error: "Token expired", refreshed: false };
    return { valid: true, error: null, refreshed: false, newTokens: null };
  }

  if (connection.provider === "gemini-cli" || connection.provider === "antigravity") {
    // If a specific model was requested (e.g. from the one-by-one dropdown), probe real generation for that model
    // so that accounts lacking model access/preview access (such as 404 Requested entity not found or 403 VALIDATION_REQUIRED)
    // are correctly identified rather than giving a false positive token check. Issue #82.
    const selectedModel = options?.model;
    const targetModel = selectedModel ? getModelUpstreamId(connection.provider, selectedModel) : null;

    const runProbe = async (token) => {
      // 1. First probe general Cloud Code access
      const accessProbe = await probeCloudCodeAssistAccess(connection, token, effectiveProxy);
      if (!accessProbe.valid) return accessProbe;

      // 2. If a specific model is targeted, probe generateContent with that model
      if (targetModel) {
        const modelProbe = await probeAntigravityModelAccess(connection, token, effectiveProxy, targetModel);
        if (!modelProbe.valid) return modelProbe;
        if (modelProbe.warning) return { valid: true, error: null, warning: modelProbe.warning, soft: true };
      }
      return { valid: true, error: null };
    };

    const initial = await runProbe(accessToken);
    if (initial.valid) {
      return {
        valid: true,
        error: initial.warning || null,
        warning: initial.warning || null,
        refreshed,
        newTokens,
      };
    }

    if (initial.status === 401 && config.refreshable && !refreshed && connection.refreshToken) {
      const tokens = await refreshOAuthToken(connection, effectiveProxy);
      if (tokens?.accessToken) {
        const retry = await runProbe(tokens.accessToken);
        if (retry.valid) {
          return {
            valid: true,
            error: retry.warning || null,
            warning: retry.warning || null,
            refreshed: true,
            newTokens: tokens,
          };
        }
        return { valid: false, error: retry.error, refreshed: true, newTokens: tokens };
      }
      return { valid: false, error: "Token invalid or revoked", refreshed: false };
    }

    return { valid: false, error: initial.error, refreshed };
  }

  if (connection.provider === "cline") {
    const tryProbe = async (token) => {
      const res = await probeClineAccessToken(token);
      if (res.ok) return { valid: true, error: null, refreshed, newTokens };
      if (res.status === 401) return { valid: false, error: "Token invalid or revoked", refreshed };
      if (res.status === 403) return { valid: false, error: "Access denied", refreshed };
      return { valid: false, error: `API returned ${res.status}`, refreshed };
    };

    const initial = await tryProbe(accessToken);
    if (initial.valid || initial.error !== "Token invalid or revoked" || !connection.refreshToken) {
      return initial;
    }

    const tokens = await refreshOAuthToken(connection, effectiveProxy);
    if (!tokens?.accessToken) {
      return { valid: false, error: "Token invalid or revoked", refreshed: false };
    }

    refreshed = true;
    newTokens = tokens;
    accessToken = tokens.accessToken;
    return await tryProbe(accessToken);
  }

  try {
    const testUrl = config.buildUrl ? config.buildUrl(accessToken) : config.url;
    const headers = config.noAuth
      ? { ...config.extraHeaders }
      : { [config.authHeader]: `${config.authPrefix}${accessToken}`, ...config.extraHeaders };
    const fetchOpts = { method: config.method, headers };
    if (config.body) fetchOpts.body = config.body;
    const res = await fetchWithConnectionProxy(testUrl, fetchOpts, effectiveProxy);
    const bodyText = !res.ok ? await res.text().catch(() => "") : "";

    const classified = classifyOAuthProbeResult(res, config, bodyText);
    if (classified.valid) {
      return {
        valid: true,
        // soft success surfaces warning text without marking connection error
        error: classified.soft ? classified.error : null,
        warning: classified.soft ? classified.error : null,
        refreshed,
        newTokens,
      };
    }

    // Geo-redirect short-circuit (issue #101): a region-redirected probe
    // (agent.minimax.io → CN domain from CN networks) fails auth regardless of
    // token validity — refresh here would only churn tokens on a network
    // problem. Surface the actionable message instead.
    const geoNote = geoRedirectNote(testUrl, res);
    if (geoNote) return { valid: false, error: geoNote, refreshed: false };

    if (res.status === 401 && config.refreshable && !refreshed && connection.refreshToken) {
      const tokens = await refreshOAuthToken(connection, effectiveProxy);
      if (tokens) {
        const retryUrl = config.buildUrl ? config.buildUrl(tokens.accessToken) : testUrl;
        const retryHeaders = config.noAuth
          ? { ...config.extraHeaders }
          : { [config.authHeader]: `${config.authPrefix}${tokens.accessToken}`, ...config.extraHeaders };
        const retryOpts = { method: config.method, headers: retryHeaders };
        if (config.body) retryOpts.body = config.body;
        const retryRes = await fetchWithConnectionProxy(retryUrl, retryOpts, effectiveProxy);
        const retryBody = !retryRes.ok ? await retryRes.text().catch(() => "") : "";
        const retryClassified = classifyOAuthProbeResult(retryRes, config, retryBody);
        if (retryClassified.valid) {
          return {
            valid: true,
            error: retryClassified.soft ? retryClassified.error : null,
            warning: retryClassified.soft ? retryClassified.error : null,
            refreshed: true,
            newTokens: tokens,
          };
        }
      }
      return { valid: false, error: "Token invalid or revoked", refreshed: false };
    }

    return { valid: false, error: classified.error, refreshed };
  } catch (err) {
    return { valid: false, error: err.message, refreshed };
  }
}

async function fetchWithConnectionProxy(url, options = {}, effectiveProxy = null) {
  // Add a 15-second timeout to prevent connection testing from hanging indefinitely
  // and exhausting the browser/Node.js connection pools.
  if (!options.signal) {
    options.signal = AbortSignal.timeout(15000);
  }

  // Vercel relay: forward via relay URL
  if (effectiveProxy?.vercelRelayUrl) {
    const { proxyAwareFetch } = await import("open-sse/utils/proxyFetch.js");
    return proxyAwareFetch(url, options, {
      vercelRelayUrl: effectiveProxy.vercelRelayUrl,
    });
  }

  if (!effectiveProxy?.connectionProxyEnabled || !effectiveProxy?.connectionProxyUrl) {
    return fetch(url, options);
  }

  const { proxyAwareFetch } = await import("open-sse/utils/proxyFetch.js");
  return proxyAwareFetch(url, options, {
    connectionProxyEnabled: true,
    connectionProxyUrl: effectiveProxy.connectionProxyUrl,
    connectionNoProxy: effectiveProxy.connectionNoProxy || "",
  });
}

/**
 * Model-aware probe for generic OpenAI-compatible providers.
 *
 * With a model selected in the one-by-one picker, the user is asking for the
 * REAL generation path — a /models 200 cannot see a maintenance 503 on the
 * chat surface (live: oxion `service_upgrading` green-lit the key check while
 * every model 503'd). So a selected model sends a 1-token chat completion and
 * the verdict maps like the antigravity model probe (#82): 2xx valid, 429
 * valid + soft warning, 401/403 bad key, everything else invalid with the
 * unwrapped upstream message (the route's pattern layer localizes it).
 *
 * With no model, fall back to the cheap key check: GET the registry-declared
 * `validateUrl` (or a /models URL derived from the chat baseUrl) and judge by
 * status, auth-only. The gate for either shape is the registry's explicit
 * `validateUrl` declaration (or a baseUrl that ends in /chat/completions).
 * Providers without either — vertex, media-only, selfhosted-*, custom-format
 * chat endpoints — are not probeable this way and keep answering "Provider
 * test not supported" from the switch default. Exported for unit tests.
 */
export async function probeOpenAIModelsEndpoint(connection, effectiveProxy, options = {}) {
  const config = PROVIDERS[connection.provider];
  if (options.model && config?.baseUrl) {
    const { stripThinkingSuffix } = await import("open-sse/translator/concerns/thinkingUnified.js");
    const model = stripThinkingSuffix(getModelUpstreamId(connection.provider, options.model));
    let res;
    try {
      res = await fetchWithConnectionProxy(config.baseUrl, {
        method: "POST",
        headers: applyNodeCustomHeaders(
          { "Content-Type": "application/json", Authorization: `Bearer ${connection.apiKey}` },
          connection,
        ),
        body: JSON.stringify({ model, messages: [{ role: "user", content: "ping" }], max_tokens: 1, stream: false }),
      }, effectiveProxy);
    } catch (err) {
      return {
        valid: false,
        error: "Endpoint unreachable — the provider may be under maintenance, try again later",
        maintenance: true,
      };
    }
    if (res.status === 401 || res.status === 403) return { valid: false, error: "Invalid API key" };
    if (res.status === 429) return { valid: true, error: "Model rate-limited (quota exhausted)" };
    const bodyText = await res.text().catch(() => "");
    if (!res.ok) {
      const detail = parseProviderErrorMessage(bodyText, `API returned ${res.status}`);
      return {
        valid: false,
        error: `HTTP ${res.status}: ${detail}`,
        maintenance: res.status >= 500,
      };
    }
    return { valid: true, error: null };
  }

  // Derive /models ONLY from a chat-shaped baseUrl — appending "/models" to a
  // non-chat baseUrl (vertex's https://aiplatform.googleapis.com) fabricates a
  // garbage URL that would then be probed.
  const validateUrl = config?.validateUrl
    || (config?.baseUrl?.endsWith("/chat/completions")
      ? config.baseUrl.replace(/\/chat\/completions$/, "") + "/models"
      : null);
  if (!validateUrl || validateUrl === "/models") return { valid: false, error: "Provider test not supported" };
  let res;
  try {
    res = await fetchWithConnectionProxy(validateUrl, {
      headers: applyNodeCustomHeaders({ Authorization: `Bearer ${connection.apiKey}` }, connection),
    }, effectiveProxy);
  } catch (err) {
    // Network-level failure (DNS, timeout, TLS, connection reset) — the
    // upstream endpoint may be down / still under maintenance.
    return {
      valid: false,
      error: "Endpoint unreachable — the provider may be under maintenance, try again later",
      maintenance: true,
    };
  }
  // Verdict stays auth-only for JSON bodies (402/429/5xx say nothing about the
  // key itself — Oxion 503 `service_upgrading` was live-proven), but an HTML
  // page on a 5xx is a gateway block page (Cloudflare challenge / upstream
  // error wall): that says the endpoint is NOT serving, and the old
  // `!valid && …` guard made that branch unreachable for exactly those
  // statuses (a 503 HTML page validated as green). 403 counts as blocked in
  // both shapes — several gateways answer risk-control 403 with JSON.
  const contentType = res.headers.get("content-type") || "";
  const isHtml = /text\/html/i.test(contentType);
  const html5xx = res.status >= 500 && isHtml;
  const valid = !html5xx && res.status !== 401 && res.status !== 403;
  if (!valid && (isHtml || res.status === 403 || !/json/i.test(contentType))) {
    return {
      valid: false,
      error: "Provider may be under maintenance — blocked by its gateway (e.g. Cloudflare). Try again later or check the provider status page",
      maintenance: true,
    };
  }
  return { valid, error: valid ? null : "Invalid API key" };
}

// Exported for the test suite: the provider switch is the only place that
// knows how each provider's key is verified, so the systemone probes are
// asserted against this function rather than a copy of it.
export async function testApiKeyConnection(connection, effectiveProxy = null, options = {}) {
  const { model } = options;
  if (isOpenAICompatibleProvider(connection.provider)) {
    const modelsBase = connection.providerSpecificData?.baseUrl;
    if (!modelsBase) return { valid: false, error: "Missing base URL" };
    try {
      const res = await fetchWithConnectionProxy(`${modelsBase.replace(/\/$/, "")}/models`, {
        headers: applyNodeCustomHeaders({ "Authorization": `Bearer ${connection.apiKey}` }, connection),
      }, effectiveProxy);
      return { valid: res.ok, error: res.ok ? null : "Invalid API key or base URL" };
    } catch (err) {
      return { valid: false, error: err.message };
    }
  }

  if (isAnthropicCompatibleProvider(connection.provider)) {
    let modelsBase = connection.providerSpecificData?.baseUrl;
    if (!modelsBase) return { valid: false, error: "Missing base URL" };
    try {
      modelsBase = modelsBase.replace(/\/$/, "");
      if (modelsBase.endsWith("/messages")) modelsBase = modelsBase.slice(0, -9);
      const messagesUrl = `${modelsBase}/v1/messages`;
      // Selection (options.model) wins over the connection's configured default.
      // Do not name this `model` — the destructured option is in scope.
      const probeModel = model || connection.defaultModel || "claude-3-haiku-20240307";
      const res = await fetchWithConnectionProxy(messagesUrl, {
        method: "POST",
        headers: applyNodeCustomHeaders({
          "x-api-key": connection.apiKey,
          "anthropic-version": "2023-06-01",
          "content-type": "application/json",
          "Authorization": `Bearer ${connection.apiKey}`,
        }, connection),
        body: JSON.stringify({
          model: probeModel,
          max_tokens: 1,
          messages: [{ role: "user", content: "test" }],
        }),
      }, effectiveProxy);
      // 400/529 still confirms key accepted; only 401/403 = bad key
      const valid = res.status !== 401 && res.status !== 403;
      return { valid, error: valid ? null : "Invalid API key or base URL" };
    } catch (err) {
      return { valid: false, error: err.message };
    }
  }

  try {
    switch (connection.provider) {
      case "cloudflare-ai": {
        const psd = connection.providerSpecificData || {};
        const accountId = psd.accountId;
        if (!accountId) return { valid: false, error: "Missing Account ID" };
        const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/v1/chat/completions`;
        const testModel = model || getDefaultModel("cloudflare-ai");
        const res = await fetchWithConnectionProxy(url, {
          method: "POST",
          headers: { "Authorization": `Bearer ${connection.apiKey}`, "Content-Type": "application/json" },
          body: JSON.stringify({ model: testModel, messages: [{ role: "user", content: "test" }], max_tokens: 1 }),
        }, effectiveProxy);
        const valid = res.status !== 401 && res.status !== 403 && res.status !== 404;
        return { valid, error: valid ? null : "Invalid API token or Account ID" };
      }
      case "amazonquick": {
        // Read-only probe, deliberately NOT a minimal chat: a chat turn
        // burns the account's monthly agent hours, while ListConversations
        // rides the same qbsproxy service + cookie session and validates
        // all three credential values (cookie, awsAccountId, csrf) at once.
        const creds = resolveAmazonQuickCredentials(connection);
        if (creds.missing.length > 0) {
          return { valid: false, error: `Missing credential field(s): ${creds.missing.join(", ")}` };
        }
        if (model && !AMAZONQUICK_TIERS.some((t) => t.id === model)) {
          return { valid: false, error: `Model "${model}" is not an Amazon Quick tier (fast / smart / advanced)` };
        }
        const res = await fetchWithConnectionProxy(
          amazonQuickListConversationsUrl(creds.awsAccountId, creds.csrf),
          { method: "GET", headers: buildAmazonQuickHeaders(creds) },
          effectiveProxy,
        );
        if (res.ok) return { valid: true, error: null };
        const revoked = res.status === 401 || res.status === 403;
        return {
          valid: false,
          error: revoked
            ? "Session expired or invalid — paste a fresh Copy as cURL from a logged-in quick.aws.com tab"
            : `Amazon Quick test failed (${res.status})`,
        };
      }
      case "azure": {
        const psd = connection.providerSpecificData || {};
        const endpoint = (psd.azureEndpoint || "").replace(/\/$/, "");
        const deployment = psd.deployment || "gpt-4";
        const apiVersion = psd.apiVersion || "2024-10-01-preview";
        const url = `${endpoint}/openai/deployments/${deployment}/chat/completions?api-version=${apiVersion}`;
        const headers = { "api-key": connection.apiKey, "Content-Type": "application/json" };
        if (psd.organization) headers["OpenAI-Organization"] = psd.organization;
        // For Azure, model selection is handled via deployment name; no need for test model param
        const res = await fetchWithConnectionProxy(url, {
          method: "POST", headers,
          body: JSON.stringify({ messages: [{ role: "user", content: "test" }], max_completion_tokens: 1 }),
        }, effectiveProxy);
        const valid = res.status !== 401 && res.status !== 403;
        return { valid, error: valid ? null : "Invalid API key or Azure configuration" };
      }
      case "openai": {
        const res = await fetchWithConnectionProxy("https://api.openai.com/v1/models", { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "vercel-ai-gateway": {
        const res = await fetchWithConnectionProxy("https://ai-gateway.vercel.sh/v1/models", { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "anthropic": {
        const testModel = model || "claude-3-haiku-20240307";
        const res = await fetchWithConnectionProxy("https://api.anthropic.com/v1/messages", {
          method: "POST",
          headers: { "x-api-key": connection.apiKey, "anthropic-version": "2023-06-01", "content-type": "application/json" },
          body: JSON.stringify({ model: testModel, max_tokens: 1, messages: [{ role: "user", content: "test" }] }),
        }, effectiveProxy);
        const valid = res.status !== 401;
        return { valid, error: valid ? null : "Invalid API key" };
      }
      case "gemini": {
        const res = await fetchWithConnectionProxy(`https://generativelanguage.googleapis.com/v1/models?key=${connection.apiKey}`, {}, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "openrouter": {
        const res = await fetchWithConnectionProxy("https://openrouter.ai/api/v1/auth/key", { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "glm": {
        const testModel = model || "glm-4.7";
        const res = await fetchWithConnectionProxy("https://api.z.ai/api/anthropic/v1/messages", {
          method: "POST",
          headers: { "x-api-key": connection.apiKey, "anthropic-version": "2023-06-01", "content-type": "application/json" },
          body: JSON.stringify({ model: testModel, max_tokens: 1, messages: [{ role: "user", content: "test" }] }),
        }, effectiveProxy);
        const valid = res.status !== 401 && res.status !== 403;
        return { valid, error: valid ? null : "Invalid API key" };
      }
      case "glm-cn": {
        const testModel = model || "glm-4.7";
        const res = await fetchWithConnectionProxy("https://open.bigmodel.cn/api/coding/paas/v4/chat/completions", {
          method: "POST",
          headers: { "Authorization": `Bearer ${connection.apiKey}`, "content-type": "application/json" },
          body: JSON.stringify({ model: testModel, max_tokens: 1, messages: [{ role: "user", content: "test" }] }),
        }, effectiveProxy);
        const valid = res.status !== 401 && res.status !== 403;
        return { valid, error: valid ? null : "Invalid API key" };
      }
      case "minimax":
      case "minimax-cn": {
        const endpoints = { minimax: "https://api.minimax.io/anthropic/v1/messages", "minimax-cn": "https://api.minimaxi.com/anthropic/v1/messages" };
        const testModel = model || "minimax-m2";
        const res = await fetchWithConnectionProxy(endpoints[connection.provider], {
          method: "POST",
          headers: { "x-api-key": connection.apiKey, "anthropic-version": "2023-06-01", "content-type": "application/json" },
          body: JSON.stringify({ model: testModel, max_tokens: 1, messages: [{ role: "user", content: "test" }] }),
        }, effectiveProxy);
        const valid = res.status !== 401 && res.status !== 403;
        return { valid, error: valid ? null : "Invalid API key" };
      }
      case "kimi": {
        const testModel = model || "kimi-latest";
        const res = await fetchWithConnectionProxy("https://api.kimi.com/coding/v1/messages", {
          method: "POST",
          headers: { "x-api-key": connection.apiKey, "anthropic-version": "2023-06-01", "content-type": "application/json" },
          body: JSON.stringify({ model: testModel, max_tokens: 1, messages: [{ role: "user", content: "test" }] }),
        }, effectiveProxy);
        const valid = res.status !== 401 && res.status !== 403;
        return { valid, error: valid ? null : "Invalid API key" };
      }
      case "alicode":
      case "alicode-intl":
      case "alims-intl": {
        // Aliyun Coding Plan uses OpenAI-compatible API; alims-intl uses Model Studio compatible-mode
        const aliBaseUrl = connection.provider === "alicode-intl"
          ? "https://coding-intl.dashscope.aliyuncs.com/v1/chat/completions"
          : connection.provider === "alims-intl"
          ? "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions"
          : "https://coding.dashscope.aliyuncs.com/v1/chat/completions";
        const testModel = model || getDefaultModel(connection.provider);
        const res = await fetchWithConnectionProxy(aliBaseUrl, {
          method: "POST",
          headers: { "Authorization": `Bearer ${connection.apiKey}`, "content-type": "application/json" },
          body: JSON.stringify({ model: testModel, max_tokens: 1, messages: [{ role: "user", content: "test" }] }),
        }, effectiveProxy);
        const valid = res.status !== 401 && res.status !== 403;
        return { valid, error: valid ? null : "Invalid API key" };
      }
      case "volcengine-ark":
      case "byteplus": {
        const testModel = model || getDefaultModel(connection.provider);
        const res = await fetchWithConnectionProxy(PROVIDERS[connection.provider]?.baseUrl, {
          method: "POST",
          headers: { "Authorization": `Bearer ${connection.apiKey}`, "content-type": "application/json" },
          body: JSON.stringify({ model: testModel, max_tokens: 1, messages: [{ role: "user", content: "test" }] }),
        }, effectiveProxy);
        const valid = res.status !== 401 && res.status !== 403;
        return { valid, error: valid ? null : "Invalid API key" };
      }
      case "deepseek": {
        const res = await fetchWithConnectionProxy("https://api.deepseek.com/models", { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "groq": {
        const res = await fetchWithConnectionProxy("https://api.groq.com/openai/v1/models", { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "mistral": {
        const res = await fetchWithConnectionProxy("https://api.mistral.ai/v1/models", { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "xai": {
        const res = await fetchWithConnectionProxy("https://api.x.ai/v1/models", { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "nvidia": {
        const res = await fetchWithConnectionProxy("https://integrate.api.nvidia.com/v1/models", { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "perplexity": {
        const res = await fetchWithConnectionProxy("https://api.perplexity.ai/v1/models", { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "together": {
        const res = await fetchWithConnectionProxy("https://api.together.xyz/v1/models", { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "fireworks": {
        const res = await fetchWithConnectionProxy("https://api.fireworks.ai/inference/v1/models", { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "cerebras": {
        const res = await fetchWithConnectionProxy("https://api.cerebras.ai/v1/models", { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "cohere": {
        const res = await fetchWithConnectionProxy("https://api.cohere.ai/v1/models", { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "nebius": {
        const res = await fetchWithConnectionProxy("https://api.studio.nebius.ai/v1/models", { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "siliconflow": {
        const res = await fetchWithConnectionProxy("https://api.siliconflow.com/v1/models", { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "atlascloud": {
        // /v1/models is public (200 with or without a key) and proves nothing
        // about the credential — the gate is a minimal chat turn: 401/403 on a
        // bad key (verified live 2026-11-23), anything else means the key
        // authenticated. max_tokens 16 to clear any floor a reasoning model
        // sets; one call per explicit "Check" press, ~free.
        const res = await fetchWithConnectionProxy("https://api.atlascloud.ai/v1/chat/completions", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${connection.apiKey}` },
          body: JSON.stringify({
            model: model || "deepseek-ai/deepseek-v4-flash",
            messages: [{ role: "user", content: "ping" }],
            max_tokens: 16,
          }),
        }, effectiveProxy);
        const authed = res.status !== 401 && res.status !== 403;
        return { valid: authed, error: authed ? null : "Invalid API key" };
      }
      case "hopscotch": {
        // /v1/models needs the key (401 without one), so listing proves the credential.
        const res = await fetchWithConnectionProxy("https://api.hopscotchlabs.ai/v1/models", { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "trustedrouter": {
        // /v1/models is public, so check the credential against /v1/key (401 without a valid key).
        const res = await fetchWithConnectionProxy("https://api.trustedrouter.com/v1/key", { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "martllm": {
        // /v1/models is public, so the keyed balance endpoint proves the credential (401 on a bad key).
        const res = await fetchWithConnectionProxy("https://api.martllm.com/v1/balance", { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "aiapi-network": {
        // /v1/models needs the key (401 without one), so listing proves the credential.
        const res = await fetchWithConnectionProxy("https://api.aiapi.network/v1/models", { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "hyperbolic": {
        const res = await fetchWithConnectionProxy("https://api.hyperbolic.xyz/v1/models", { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "ollama": {
        const res = await fetch("https://ollama.com/api/tags", { headers: { Authorization: `Bearer ${connection.apiKey}` } });
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "ollama-local": {
        const host = resolveOllamaLocalHost(connection);
        const res = await fetch(`${host}/api/tags`);
        return { valid: res.ok, error: res.ok ? null : `Ollama not reachable at ${host}` };
      }
      case "deepgram": {
        const res = await fetchWithConnectionProxy("https://api.deepgram.com/v1/projects", { headers: { Authorization: `Token ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "assemblyai": {
        const res = await fetchWithConnectionProxy("https://api.assemblyai.com/v1/account", { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "nanobanana": {
        const res = await fetchWithConnectionProxy("https://api.nanobananaapi.ai/v1/models", { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "fal-ai": {
        const res = await fetchWithConnectionProxy("https://api.fal.ai/v1/models?limit=1", { headers: { Authorization: `Key ${connection.apiKey}` } }, effectiveProxy);
        const valid = res.status !== 401 && res.status !== 403;
        return { valid, error: valid ? null : "Invalid API key" };
      }
      case "chutes": {
        const res = await fetchWithConnectionProxy("https://llm.chutes.ai/v1/models", { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "lingxi": {
        // Live check = the tasks endpoint (same liveness probe CreditDaddy's
        // lingxi line uses; it carries the full WPS session jar and answers
        // 200 with data.tasks[] when the session is alive, 401/403 when dead).
        const res = await fetchWithConnectionProxy("https://lingxi.kdocs.cn/api/public/v1/tasks", {
          method: "GET",
          headers: {
            Cookie: connection.apiKey || connection.accessToken,
            Referer: "https://lingxi.kdocs.cn/",
            Accept: "application/json, text/plain, */*",
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36",
          },
        }, effectiveProxy);
        const valid = res.status === 200;
        return { valid, error: valid ? null : "WPS session expired — re-capture from a logged-in lingxi.kdocs.cn browser" };
      }
      case "grok-web": {
        const token = connection.apiKey.startsWith("sso=") ? connection.apiKey.slice(4) : connection.apiKey;
        const randomHex = (n) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => b.toString(16).padStart(2, "0")).join("");
        const statsigId = Buffer.from("e:TypeError: Cannot read properties of null (reading 'children')").toString("base64");
        const res = await fetchWithConnectionProxy("https://grok.com/rest/app-chat/conversations/new", {
          method: "POST",
          headers: {
            Accept: "*/*", "Content-Type": "application/json",
            Cookie: `sso=${token}`, Origin: "https://grok.com", Referer: "https://grok.com/",
            "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36",
            "x-statsig-id": statsigId, "x-xai-request-id": crypto.randomUUID(),
            traceparent: `00-${randomHex(16)}-${randomHex(8)}-00`,
          },
          body: JSON.stringify({ temporary: true, modelName: "grok-4", message: "ping", fileAttachments: [], imageAttachments: [], disableSearch: false, enableImageGeneration: false, sendFinalMetadata: true }),
        }, effectiveProxy);
        const valid = res.status !== 401 && res.status !== 403;
        return { valid, error: valid ? null : "Invalid SSO cookie" };
      }
      case "perplexity-web": {
        let sessionToken = connection.apiKey;
        if (sessionToken.startsWith("__Secure-next-auth.session-token=")) sessionToken = sessionToken.slice("__Secure-next-auth.session-token=".length);
        const res = await fetchWithConnectionProxy("https://www.perplexity.ai/api/auth/session", {
          method: "GET",
          headers: {
            "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36",
            Cookie: `__Secure-next-auth.session-token=${sessionToken}`,
          },
        }, effectiveProxy);
        if (!res.ok) return { valid: false, error: "Invalid session cookie" };
        const data = await res.json().catch(() => null);
        const valid = !!(data && data.user);
        return { valid, error: valid ? null : "Session expired — re-paste cookie" };
      }
      case "dumate": {
        // Live check = the gateway token exchange; tokenFor also runs the
        // silent passport relogin and returns the rotated cookie blob, which is
        // persisted here since the request-path refresh can't reach this row.
        try {
          const { tokenFor } = await import("open-sse/shared/dumate/token.js");
          const r = await tokenFor(connection.apiKey, { force: true, proxyOptions: effectiveProxy });
          const patch = { accessToken: r.token, expiresAt: new Date(r.exp).toISOString() };
          if (r.raw !== connection.apiKey) patch.apiKey = r.raw;
          await updateProviderConnection(connection.id, patch);
          return { valid: true, error: null };
        } catch (e) {
          return { valid: false, error: String(e.message || e).slice(0, 200) };
        }
      }
      case "opencode-go": {
        const res = await fetchWithConnectionProxy("https://opencode.ai/zen/go/v1/chat/completions", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${connection.apiKey}` },
          body: JSON.stringify({ model: getDefaultModel("opencode-go"), messages: [{ role: "user", content: "ping" }], max_tokens: 1, stream: false }),
        }, effectiveProxy);
        const valid = res.status !== 401 && res.status !== 403;
        return { valid, error: valid ? null : "Invalid API key" };
      }
      case "xiaomi-mimo":
      case "mimo-desktop":
      case "xiaomi-tokenplan": {
        // Xiaomi has TWO credential families and the test must exercise the one
        // this connection actually holds:
        //   • Desktop session (QR login, no sk-) → real request to a Preview
        //     model over the account-service route. That is the ONLY way to
        //     prove the session works end-to-end (a quota read can succeed
        //     while the chat route still rejects).
        //   • sk- key (manual / browser sign-in) → GET /models, as before.
        // A connection that has BOTH prefers the key (cheaper, and its failure
        // mode is clearer); the session path is the fallback.
        const authMethod = connection.providerSpecificData?.authMethod;
        const hasPlaceholderKey =
          typeof connection.apiKey === "string" && connection.apiKey.startsWith("mimo-desktop-session");
        const hasRealKey =
          typeof connection.apiKey === "string" && connection.apiKey.startsWith("sk-") && !hasPlaceholderKey;
        const isSessionConnection =
          (connection.provider === "xiaomi-mimo" || connection.provider === "mimo-desktop") &&
          !hasRealKey &&
          (authMethod === "desktop-session" || hasPlaceholderKey || Boolean(connection.providerSpecificData?.mimoPassToken));

        if (isSessionConnection) {
          try {
            const { getMimoAccountCookie } = await import("open-sse/shared/mimoAccount.js");
            const cookie = await getMimoAccountCookie(connection.providerSpecificData, effectiveProxy);
            if (!cookie) {
              return { valid: false, error: "Desktop session unavailable — sign in to MiMo Desktop once, then re-import" };
            }
            // Minimal real call against the Desktop card's live model. This must
            // name a model that exists: the retired mimo-x-*-preview pair would make
            // every session test fail with a 404-shaped upstream error that looks
            // like a bad cookie. The picker on the Desktop page offers exactly the
            // session models, so a selected id is always safe to probe; flash stays
            // the default because it is the cheapest.
            const probe = await fetchWithConnectionProxy(
              "https://mimo-server-cn.xiaomimimo.com/api/route/chat/completions",
              {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  Cookie: cookie,
                  Accept: "text/event-stream",
                },
                body: JSON.stringify({
                  model: model || "mimo-v2.6-flash",
                  stream: true,
                  max_tokens: 8,
                  messages: [
                    { role: "system", content: "You are CodeBuddy Code." },
                    // Plain string: the account-service route rejects OpenAI
                    // content-part arrays (same rule as translator/concerns/paramSupport.js).
                    { role: "user", content: "hi" },
                  ],
                }),
              },
              effectiveProxy,
            );
            if (probe.status === 401 || probe.status === 403) {
              let overseasHint = "";
              try {
                const { getEgressRegion } = await import("@/lib/network/egressRegion");
                const egress = await getEgressRegion({ timeoutMs: 1500 });
                if (egress?.countryCode && egress.countryCode !== "CN") {
                  overseasHint = " (detected non-mainland network; desktop preview models require China-side proxy)";
                }
              } catch {}
              return { valid: false, error: `Desktop session expired or unauthorized — sign in to MiMo Desktop again${overseasHint}` };
            }
            if (!probe.ok) {
              return { valid: false, error: `Preview probe failed (HTTP ${probe.status})` };
            }
            // Drain a little so the connection is not left half-open, then report.
            try {
              await probe.body?.cancel?.();
            } catch {
              /* best effort */
            }
            // Plain success: the session works. Do NOT report a `warning` —
            // that field lands in connection.lastError and renders as a red
            // error line in the dashboard, which reads as a problem when the
            // test actually passed.
            return { valid: true, error: null };
          } catch (e) {
            return { valid: false, error: e?.message || "Preview probe failed" };
          }
        }
        let testUrl = "https://api.xiaomimimo.com/v1/models";
        if (connection.provider === "xiaomi-tokenplan") {
          const { resolveXiaomiTokenplanBaseUrl } = await import("open-sse/config/providers.js");
          testUrl = `${resolveXiaomiTokenplanBaseUrl(connection)}/models`;
        } else {
          // xiaomi-mimo: a Token Plan subscriber's browser sign-in stores a
          // token-plan baseUrl — test the cluster the key actually belongs to.
          const { normalizeMimoApiBase } = await import("open-sse/config/providers.js");
          const stored = normalizeMimoApiBase(connection.providerSpecificData?.baseUrl);
          if (stored) testUrl = `${stored}/models`;
        }
        const res = await fetchWithConnectionProxy(testUrl, {
          headers: { Authorization: `Bearer ${connection.apiKey}` },
        }, effectiveProxy);
        // Xiaomi plan clusters: /models returns 403 for valid keys lacking list
        // permission; only 401 means invalid. (Billing keeps strict res.ok.)
        const isPlanCluster = connection.provider === "xiaomi-tokenplan" || testUrl.includes("token-plan");
        const valid = isPlanCluster ? res.status !== 401 : res.ok;
        return { valid, error: valid ? null : "Invalid API key" };
      }
      case "blackbox": {
        const baseUrl = PROVIDERS["blackbox"]?.baseUrl?.replace(/\/chat\/completions$/, "") || "https://api.blackbox.ai/v1";
        const res = await fetchWithConnectionProxy(`${baseUrl}/models`, {
          headers: { Authorization: `Bearer ${connection.apiKey}` },
        }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "qoder": {
        // PAT (pt-...) exchange → job token. A successful exchange proves the PAT.
        const raw = connection.apiKey || "";
        const pat = raw.startsWith("pt-") ? raw : `pt-${raw}`;
        const exRes = await fetchWithConnectionProxy(
          "https://openapi.qoder.sh/api/v1/jobToken/exchange",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Accept: "application/json",
              "Cosy-Version": "1.0.1",
              "Cosy-ClientType": "5",
            },
            body: JSON.stringify({ personal_token: pat }),
          },
          effectiveProxy,
        );
        return { valid: exRes.ok, error: exRes.ok ? null : "Invalid Personal Access Token" };
      }
case "llm7": {
        const baseUrl = connection.providerSpecificData?.baseUrl || "https://api.llm7.io/v1";
        const res = await fetchWithConnectionProxy(`${baseUrl.replace(/\/$/, "")}/models`, {
          headers: { Authorization: `Bearer ${connection.apiKey}` },
        }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key or base URL" };
      }
      case "kimchi": {
        // Dual-auth: same validation endpoint as the OAuth flow — the token (API key
        // or OAuth access token) is sent as Authorization: Bearer.
        const url = KIMCHI_CONFIG.validationUrl || "https://api.cast.ai/v1/llm/openai/supported-providers";
        const res = await fetchWithConnectionProxy(url, {
          method: "GET",
          headers: {
            Accept: "application/json",
            Authorization: `Bearer ${connection.apiKey}`,
            "User-Agent": "kimchi/0.1.40",
          },
        }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key", refreshed: false };
      }
      case "stepfun":
      case "stepfun-cn":
      case "stepfun-plan":
      case "stepfun-plan-cn":
      // StepFun's four channels (Domestic/International × Pay-as-you-go/Step Plan)
      // all expose a plain Bearer-auth GET /models — including the Step Plan
      // `/step_plan/v1/models` path (the `/accounts` quota route is the only one
      // that 404s there). Routed to the generic validator below.
      case "sensenova":
      case "longcat":
      case "bai":
      case "tokenharbor":
      case "api-airforce":
      case "bazaarlink":
      case "baidu":
      case "featherless":
      case "bluesminds":
      case "alitp-intl":
      case "alitp-cn":
      case "tokenbom":
      case "codiv":
      case "river": {
        // Generic OpenAI-compatible freeTier/apikey providers with a GET
        // /models endpoint and default Bearer auth — validate via that.
        return probeOpenAIModelsEndpoint(connection, effectiveProxy, options);
      }
      case "modelscope":
      case "sambanova":
      case "kilo-gateway": {
        // These gateways answer their /models catalog WITHOUT checking the key
        // (verified with a bogus Bearer on 2026-10-25: 200), so the generic
        // /models probe cannot discriminate — fall back to a 1-token chat ping
        // (same shape as the codebuddy/dots pattern), judged auth-only.
        // Strip the "(high)"-style thinking suffix first: getModelUpstreamId
        // preserves it by design, the upstream rejects the decorated id, and a
        // perfectly good key tests invalid (same trap antigravity #82 hit).
        const { stripThinkingSuffix } = await import("open-sse/translator/concerns/thinkingUnified.js");
        const baseUrl = PROVIDERS[connection.provider]?.baseUrl;
        if (!baseUrl) return { valid: false, error: "Provider test not supported" };
        const probeModel = options.model
          ? stripThinkingSuffix(getModelUpstreamId(connection.provider, options.model))
          : getDefaultModel(connection.provider);
        const res = await fetchWithConnectionProxy(baseUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${connection.apiKey}` },
          body: JSON.stringify({ model: probeModel, messages: [{ role: "user", content: "ping" }], max_tokens: 1, stream: false }),
        }, effectiveProxy);
        const valid = res.status !== 401 && res.status !== 403;
        return { valid, error: valid ? null : "Invalid API key" };
      }
      case "codebuddy-cn": {
        // Tencent coding plan — OpenAI-compatible chat endpoint (Bearer).
        const baseUrl = PROVIDERS["codebuddy-cn"]?.baseUrl || "https://copilot.tencent.com/v2/chat/completions";
        const res = await fetchWithConnectionProxy(baseUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${connection.apiKey}` },
          body: JSON.stringify({ model: getDefaultModel("codebuddy-cn"), messages: [{ role: "user", content: "ping" }], max_tokens: 1, stream: false }),
        }, effectiveProxy);
        const valid = res.status !== 401 && res.status !== 403;
        return { valid, error: valid ? null : "Invalid API key" };
      }
      case "codebuddy-intl": {
        // International gateway (codebuddy.ai) — same OpenAI-compatible,
        // stream-only surface as CN. The IDE-channel headers are required (an
        // unapproved channel answers 11128) and `stream:false` can be rejected
        // outright (11101), so the verdict must stay auth-only (401/403) —
        // do NOT tighten it to `res.ok` or this case reports failure forever.
        const baseUrl = PROVIDERS["codebuddy-intl"]?.baseUrl || "https://www.codebuddy.ai/v2/chat/completions";
        const res = await fetchWithConnectionProxy(baseUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${connection.apiKey}`,
            ...(PROVIDERS["codebuddy-intl"]?.headers || {}),
          },
          body: JSON.stringify({ model: getDefaultModel("codebuddy-intl"), messages: [{ role: "user", content: "ping" }], max_tokens: 1, stream: false }),
        }, effectiveProxy);
        const valid = res.status !== 401 && res.status !== 403;
        return { valid, error: valid ? null : "Invalid API key" };
      }
      case "commandcode": {
        // CommandCode — NDJSON custom format, Bearer auth. Chat ping validates the key.
        const baseUrl = PROVIDERS["commandcode"]?.baseUrl || "https://api.commandcode.ai/alpha/generate";
        const res = await fetchWithConnectionProxy(baseUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${connection.apiKey}`, "x-command-code-version": "0.25.7", "x-cli-environment": "cli" },
          body: JSON.stringify({ model: getDefaultModel("commandcode"), messages: [{ role: "user", content: "ping" }], max_tokens: 1, stream: false }),
        }, effectiveProxy);
        const valid = res.status !== 401 && res.status !== 403;
        return { valid, error: valid ? null : "Invalid API key" };
      }
      case "dots": {
        // Dots uses a custom "api-key" header (raw, not Bearer) and has no GET
        // /models endpoint — connection validation falls back to a chat ping.
        const baseUrl = PROVIDERS["dots"]?.baseUrl || "https://note3-prev-api.askdiandian.com/v1/chat/completions";
        const res = await fetchWithConnectionProxy(baseUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json", "api-key": connection.apiKey },
          body: JSON.stringify({ model: getDefaultModel("dots"), messages: [{ role: "user", content: "ping" }], max_tokens: 1, stream: false }),
        }, effectiveProxy);
        const valid = res.status !== 401 && res.status !== 403;
        return { valid, error: valid ? null : "Invalid API key" };
      }
      case "systemone-pure":
      case "drex":
      case "nace":
      case "v1m":
      case "thx":
      case "gemini-decision": {
        // Pure System One decision providers (drex / v1m / thx / gemini-decision
        // — serviceKinds is systemone-only). The decision endpoint itself is the
        // only validator: no /models, no chat surface, so without this case the
        // Test button answered "Provider test not supported" for a healthy key
        // and the row stayed "unknown" forever. Minimal typed decision in (same
        // shape as the model ping). Endpoint honors the connection-level
        // providerSpecificData.baseUrl override, mirroring handleSystemoneCore.
        // Dual-surface providers that merely list a systemone kind (codiv,
        // openrouter) keep their own probes above — do not add them here.
        //
        // 方言同 systemoneCore/validate（#110）：Gemini Decision 走 x-goog-api-key
        // + input 字段；Drex 系走 Bearer + state。400 也 NOT 一律 pass —— Google
        // 对无效 key 返回 400 + API_KEY_INVALID（2026-11-12 实测），需读 body。
        const cfg = AI_PROVIDERS[connection.provider]?.systemoneConfig;
        const baseUrl = connection.providerSpecificData?.baseUrl || cfg?.baseUrl;
        if (!baseUrl) return { valid: false, error: "Provider test not supported" };
        const isGoogle = cfg?.authHeader === "x-goog-api-key";
        const probeHeaders = { "Content-Type": "application/json" };
        if (isGoogle) probeHeaders["x-goog-api-key"] = connection.apiKey;
        else probeHeaders["Authorization"] = `Bearer ${connection.apiKey}`;
        const probeInputField = isGoogle ? "input" : "state";
        const res = await fetchWithConnectionProxy(baseUrl.replace(/\/$/, ""), {
          method: "POST",
          headers: probeHeaders,
          body: JSON.stringify({
            model: model || getDefaultModel(connection.provider) || "test",
            [probeInputField]: "Customer: I was charged twice for my order this morning.",
            questions: { probe: { type: "noul", instructions: "Is the customer reporting a billing problem?" } },
          }),
        }, effectiveProxy);
        // 404 is NOT a pass. THX-01 answers an UNAUTHENTICATED post with 404
        // carrying a full decision body (so "any non-auth status" would green
        // an empty key), and 404 also means "endpoint moved". Accept only a
        // real 2xx, or the request-shaped 4xx that can only happen once auth
        // passed (400/422 = payload/model rejected) — except a key-rejection
        // 400: Google answers a bad key with 400 + API_KEY_INVALID, which must
        // fail (same rule as /api/providers/validate).
        let valid = res.ok || res.status === 400 || res.status === 422;
        if (valid && res.status === 400) {
          let reason = "";
          try {
            const errBody = await res.json();
            const err = errBody?.error || {};
            reason = (err.details || []).map((d) => d?.reason).filter(Boolean)[0]
              || String(err.reason || err.status || err.message || "");
          } catch { /* body not JSON: keep status-based verdict */ }
          if (/API_KEY_INVALID|PERMISSION_DENIED|UNAUTHENTICATED/i.test(reason)) valid = false;
        }
        return { valid, error: valid ? null : "Invalid API key" };
      }
      default:
        // No curated case for this provider. Registry entries that declare an
        // explicit `validateUrl` are standard OpenAI-compatible gateways
        // (GET /models, Bearer) — probe them instead of dead-ending on
        // "Provider test not supported". Every provider shipped without a
        // switch case landed here with a dead Test button until someone
        // remembered the case list (modelscope / inception / apinex / oxion
        // all did); the validateUrl declaration is the real gate. Providers
        // without one keep the old answer via the helper's guard.
        return probeOpenAIModelsEndpoint(connection, effectiveProxy, options);
    }
  } catch (err) {
    return { valid: false, error: err.message };
  }
}

/**
 * Null-out every `modelLock_*` field on a connection (successful-test cleanup).
 *
 * Export for tests: the keys are flat and model-named (`modelLock_<model>`, plus
 * the account-level `modelLock___all`), so they can only be found by prefix — a
 * fixed key list would silently miss the model that is actually locked.
 *
 * @param {object} connection - raw connection row
 * @returns {Record<string, null>} patch object, safe to spread into an update
 */
export function clearModelLockFields(connection) {
  if (!connection) return {};
  return Object.fromEntries(
    Object.keys(connection)
      .filter((key) => key.startsWith(MODEL_LOCK_PREFIX))
      .map((key) => [key, null])
  );
}

/**
 * Test a single connection by ID, update DB, and return result.
 * `options.model` (optional) overrides the model used for the probe request.
 */
export async function testSingleConnection(id, options = {}) {
  const connection = await getProviderConnectionById(id);
  if (!connection) return { valid: false, error: "Connection not found", latencyMs: 0, testedAt: new Date().toISOString() };

  const effectiveProxy = await resolveConnectionProxyConfig(connection.providerSpecificData || {});

  if (effectiveProxy.connectionProxyEnabled && effectiveProxy.connectionProxyUrl && !effectiveProxy.vercelRelayUrl) {
    const proxyResult = await testProxyUrl({ proxyUrl: effectiveProxy.connectionProxyUrl });
    if (!proxyResult.ok) {
      const proxyError = proxyResult.error || `Proxy test failed with status ${proxyResult.status}`;
      await updateProviderConnection(id, {
        testStatus: "error",
        lastError: proxyError,
        lastErrorAt: new Date().toISOString(),
      });
      return { valid: false, error: proxyError, latencyMs: 0, testedAt: new Date().toISOString() };
    }
  }

  const start = Date.now();
  let result;

  // NOTE: both spellings exist in the wild — legacy rows and some routes write
  // "api_key", the dashboard/test paths use "apikey". Treat them as one.
  const isKeyLike = connection.authType === "apikey" || connection.authType === "api_key" || connection.authType === "cookie";
  // Xiaomi MiMo dual-credential rows carry authType "oauth" when they arrive
  // via transfer import (accountTransfer defaults to it), but their probe —
  // sk- key → /models, session cookie → Preview model — lives in the apikey
  // path's provider switch. Route xiaomi-mimo there regardless of authType,
  // otherwise the Test button reports "Provider test not supported".
  if (connection.provider === "quwork") {
    result = await testQuworkConnection(connection, effectiveProxy);
  } else if (connection.provider === "meoo") {
    // Meoo routes here regardless of authType: the paste-key import stores
    // authType "oauth" (line ~101 of import-apikey), but its probe is the
    // two-stage chain in testMeooConnection, not OAUTH_TEST_CONFIG — which has
    // no meoo entry and answered "Provider test not supported" for healthy
    // accounts (2026-11-15 user report).
    result = await testMeooConnection(connection, effectiveProxy, options);
  } else if (isKeyLike || connection.provider === "xiaomi-mimo" || connection.provider === "mimo-desktop") {
    result = await testApiKeyConnection(connection, effectiveProxy, options);
  } else {
    result = await testOAuthConnection(connection, effectiveProxy, options);
  }

  const latencyMs = Date.now() - start;

  // Soft success (e.g. Grok CLI 402 spending-limit): credentials are good, account is
  // out of credits. Keep testStatus active; surface the message as lastError so the
  // dashboard can show a warning without marking the connection broken.
  const softWarning = result.valid && (result.warning || result.error);
  const updateData = {
    testStatus: result.valid ? "active" : "error",
    lastError: result.valid ? (softWarning || null) : result.error,
    lastErrorAt: result.valid
      ? softWarning
        ? new Date().toISOString()
        : null
      : new Date().toISOString(),
  };

  // A successful test is proof the credential works RIGHT NOW, so no runtime
  // health state may outlive it. Without this, re-logging into an account whose
  // token had gone stale still left the old locks in place: the dashboard showed
  // a green connection while every request kept being answered with the stale
  // lock ("no account available"), so the user's fix looked like it did nothing.
  //
  // Only on success — clearing health state after a FAILED test would erase the
  // evidence the dashboard is about to show.
  if (result.valid) {
    Object.assign(updateData, {
      backoffLevel: 0,
      rateLimitedUntil: null,
      errorCode: null,
      ...clearModelLockFields(connection),
      ...RISK_CONTROL_CLEAR_FIELDS,
    });
  }

  if (result.refreshed && result.newTokens) {
    if (result.newTokens.accessToken) updateData.accessToken = result.newTokens.accessToken;
    if (result.newTokens.refreshToken) updateData.refreshToken = result.newTokens.refreshToken;
    if (result.newTokens.idToken) updateData.idToken = result.newTokens.idToken;
    if (result.newTokens.lastRefreshAt) updateData.lastRefreshAt = result.newTokens.lastRefreshAt;
    if (result.newTokens.expiresIn) updateData.expiresIn = result.newTokens.expiresIn;
    if (result.newTokens.expiresIn) {
      updateData.expiresAt = new Date(Date.now() + result.newTokens.expiresIn * 1000).toISOString();
    } else if (result.newTokens.expiresAt) {
      updateData.expiresAt = result.newTokens.expiresAt;
    }
    if (result.newTokens.providerSpecificData) {
      updateData.providerSpecificData = {
        ...(connection.providerSpecificData || {}),
        ...result.newTokens.providerSpecificData,
      };
    }
  }

  await updateProviderConnection(id, updateData);

  // Background refresh of package expiry on successful connection test
  if (result.valid && USAGE_SUPPORTED_PROVIDERS.includes(connection.provider)) {
    (async () => {
      try {
        const mergedConn = { ...connection, ...updateData };
        // `proxyOptions` was an undefined identifier here — the ReferenceError
        // hit the empty catch below, so this background expiry refresh silently
        // never ran. The resolved proxy for this connection is `effectiveProxy`.
        const usage = await getUsageForProvider(mergedConn, effectiveProxy);
        const expiryInfo = extractEarliestPackageExpiry(usage);
        const displayInfo = extractDisplayPackageExpiry(usage);
        // 账号级额度聚合三字段，与 quotaCheckedAt 同一路径一起落库。
        const quotaSignals = extractAccountQuotaSignals(usage);
        // 三字段整体补丁，禁止部分落库。
        const quotaSignalPatch = {
          aggregateRemainingRatio: quotaSignals.aggregateRemainingRatio,
          hasRecurringWindow: quotaSignals.hasRecurringWindow,
          creditBalance: quotaSignals.creditBalance,
        };
        // Display-reading twin (see expiryExtractor) — the quota wall sorts on it,
        // so it is written in BOTH branches: an account can have no ROUTING signal
        // while still owing the wall a countdown, and skipping the write here would
        // leave the card parked on a stale position until the next full refresh.
        const displayPatch = {
          displayPackageExpiry: displayInfo?.expiry || null,
          displayPackageName: displayInfo?.name || null,
        };
        if (expiryInfo) {
          await updateProviderConnection(id, {
            earliestPackageExpiry: expiryInfo.expiry || null,
            earliestPackageName: expiryInfo.name || null,
            ...displayPatch,
            earliestPackageRemaining:
              typeof expiryInfo.remainingPercentage === "number" ? expiryInfo.remainingPercentage : null,
            quotaCheckedAt: new Date().toISOString(),
            ...quotaSignalPatch,
          });
        } else if (usage?.quotas && displayInfo) {
          await updateProviderConnection(id, {
            ...displayPatch,
            quotaCheckedAt: new Date().toISOString(),
            ...quotaSignalPatch,
          });
        }
      } catch {
        // Non-blocking, ignore background errors
      }
    })();
  }

  return {
    valid: result.valid,
    error: result.warning || result.error,
    warning: result.warning || null,
    refreshed: !!result.refreshed,
    latencyMs,
    testedAt: new Date().toISOString(),
  };
}
