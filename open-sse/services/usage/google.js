/**
 * Google usage handlers (Gemini CLI + Antigravity)
 */

import { CLIENT_METADATA } from "../../config/appConstants.js";
import { ANTIGRAVITY_IDE_USER_AGENT, ANTIGRAVITY_IDE_VERSION, ANTIGRAVITY_OAUTH_CLIENT } from "../../providers/shared.js";
import { U, parseResetTime, normalizeCloudCodeProjectId, fetchWithTimeout } from "./shared.js";
import {
  fetchAndParseAntigravityQuotaSummary,
  fetchAntigravityGeminiQuotaCached,
  parseAntigravityGeminiQuota,
} from "./antigravityWeeklyQuota.js";

// Antigravity API config (from Quotio) — urls from registry, oauth client + dynamic UA kept here
const ANTIGRAVITY_CONFIG = {
  ...U("antigravity"),
  ...ANTIGRAVITY_OAUTH_CLIENT,
  userAgent: ANTIGRAVITY_IDE_USER_AGENT,
};

/**
 * Gemini CLI Usage — fetch per-model quota via Cloud Code Assist API.
 * Uses retrieveUserQuota (same endpoint as `gemini /stats`) returning
 * per-model buckets with remainingFraction + resetTime.
 */
export async function getGeminiUsage(accessToken, providerSpecificData, proxyOptions = null) {
  if (!accessToken) {
    return { plan: "Free", message: "Gemini CLI access token not available." };
  }

  try {
    // Resolve project id: prefer connection-stored id, else loadCodeAssist lookup.
    // #1271: OAuth save stores projectId on the connection, not providerSpecificData.
    let projectId = normalizeCloudCodeProjectId(providerSpecificData?.projectId);
    let plan = "Free";

    if (!projectId) {
      const subInfo = await getGeminiSubscriptionInfo(accessToken, proxyOptions);
      projectId = normalizeCloudCodeProjectId(subInfo?.cloudaicompanionProject);
      plan = subInfo?.currentTier?.name || plan;
    }

    if (!projectId) {
      return {
        plan,
        message: "Gemini CLI project ID not available. Reconnect Gemini CLI, or configure a Google Cloud project with Gemini Code Assist access before checking quota.",
      };
    }

    const response = await fetchWithTimeout(
      U("gemini-cli").quotaUrl,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ project: projectId }),
      },
      10000,
      proxyOptions
    );

    if (!response.ok) {
      return { plan, message: `Gemini CLI quota error (${response.status}).` };
    }

    const data = await response.json();
    const quotas = {};

    if (Array.isArray(data.buckets)) {
      for (const bucket of data.buckets) {
        if (!bucket.modelId || bucket.remainingFraction == null) continue;

        const remainingFraction = Number(bucket.remainingFraction) || 0;
        const total = 1000; // Normalized base, matches antigravity convention
        const remaining = Math.round(total * remainingFraction);
        const used = Math.max(0, total - remaining);

        quotas[bucket.modelId] = {
          used,
          total,
          resetAt: parseResetTime(bucket.resetTime),
          remainingPercentage: remainingFraction * 100,
          unlimited: false,
        };
      }
    }

    return { plan, quotas };
  } catch (error) {
    return { message: `Gemini CLI error: ${error.message}` };
  }
}

/**
 * Get Gemini CLI subscription info via loadCodeAssist
 */
async function getGeminiSubscriptionInfo(accessToken, proxyOptions = null) {
  try {
    const response = await fetchWithTimeout(
      U("gemini-cli").loadCodeAssistUrl,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ metadata: CLIENT_METADATA }),
      },
      10000,
      proxyOptions
    );
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
}

/**
 * Antigravity quota — summary-first, per-family fallback.
 *
 * Primary source is v1internal:retrieveUserQuotaSummary, which reports exactly
 * 4 rows per account (2 model families × {5h, weekly}) — the same grouping the
 * official Antigravity quota UI shows. If that RPC is unavailable/empty for an
 * account/tier/host, we fall back to the older fetchAvailableModels per-model
 * parsing so the usage page still shows *something*.
 */
export async function getAntigravityUsage(accessToken, providerSpecificData, proxyOptions = null, options = {}) {
  try {
    const subscriptionInfo = await getAntigravitySubscriptionInfo(accessToken, proxyOptions);
    let projectId = normalizeCloudCodeProjectId(providerSpecificData?.projectId);
    if (!projectId) {
      projectId = normalizeCloudCodeProjectId(subscriptionInfo?.cloudaicompanionProject);
    }
    const plan = subscriptionInfo?.currentTier?.name || "Antigravity";

    // 1) Prefer the dual-window summary (per-family 5h + weekly).
    if (accessToken && projectId) {
      try {
        const summaryQuotas = await fetchAndParseAntigravityQuotaSummary(
          accessToken,
          projectId,
          U("antigravity").quotaSummaryApiUrls,
          ANTIGRAVITY_CONFIG.userAgent,
          proxyOptions,
          { forceRefresh: options.force === true || options.forceRefresh === true }
        );
        if (summaryQuotas && Object.keys(summaryQuotas).length > 0) {
          // 2026-12-01: daily- summary now returns only Claude/GPT groups, but
          // still 200 (so the host-order fetch short-circuits). Restore the
          // Gemini rows from the per-model RPC on the same daily host.
          if (!Object.keys(summaryQuotas).some((k) => k.startsWith("gemini_"))) {
            try {
              const geminiData = await fetchAntigravityGeminiQuotaCached(
                accessToken,
                projectId,
                U("antigravity").quotaGeminiApiUrl,
                ANTIGRAVITY_CONFIG.userAgent,
                proxyOptions,
                { forceRefresh: options.force === true || options.forceRefresh === true }
              );
              const geminiQuotas = parseAntigravityGeminiQuota(geminiData);
              Object.assign(summaryQuotas, geminiQuotas);
            } catch {
              /* keep the original Claude/GPT groups — never break the usage API */
            }
          }
          return { plan, quotas: summaryQuotas, subscriptionInfo };
        }
      } catch (summaryErr) {
        console.warn("[Antigravity Usage] Quota summary unavailable, falling back to models:", summaryErr?.message);
      }
    }

    // 2) Fallback: parse the per-model fetchAvailableModels catalog.
    const response = await fetchWithTimeout(ANTIGRAVITY_CONFIG.quotaApiUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "User-Agent": ANTIGRAVITY_CONFIG.userAgent,
        "Content-Type": "application/json",
        "X-Client-Name": "antigravity",
        "X-Client-Version": ANTIGRAVITY_IDE_VERSION,
      },
      body: JSON.stringify({
        ...(projectId ? { project: projectId } : {})
      }),
    }, 10000, proxyOptions);

    if (response.status === 403) {
      return { message: "Antigravity quota API access forbidden. Chat may still work.", quotas: {} };
    }
    if (response.status === 401) {
      return { message: "Antigravity quota API authentication expired. Chat may still work.", quotas: {} };
    }
    if (!response.ok) {
      throw new Error(`Antigravity API error: ${response.status}`);
    }

    const data = await response.json();
    const quotas = {};

    // Parse model quotas (inspired by vscode-antigravity-cockpit)
    if (data.models) {
      // Filter only recommended/important models (must match PROVIDER_MODELS ag ids)
      const importantModels = [
        'gemini-3.8-flash-high',
        'gemini-3.8-flash-medium',
        'gemini-3.8-flash-low',
        'gemini-3.7-flash-high',
        'gemini-3.7-flash-medium',
        'gemini-3.7-flash-low',
        'gemini-3.6-flash-high',
        'gemini-3.6-flash-medium',
        'gemini-3.6-flash-low',
        'gemini-3.1-pro-high',
        'gemini-pro-agent',
        'gemini-3.1-pro-low',
        // #174: the Hydrogen family publishes exactly one entity on the accounts
        // we can probe — the tier ids are aliases onto it, so the catalog (and
        // therefore this fallback quota parse) only ever carries this key.
        'gemini-4-hydrogen-sonar',
        'claude-sonnet-5-5-high',
        'claude-sonnet-5-5-medium',
        'claude-sonnet-5-5-low',
        'claude-sonnet-5-5',
        'claude-opus-5-5-high',
        'claude-opus-5-5-medium',
        'claude-opus-5-5-low',
        'claude-opus-5-5',
        'claude-sonnet-4-6',
        'claude-opus-4-6-thinking',
        'gpt-oss-120b-medium',
        // Image generation models
        'gemini-3.1-flash-image',
        'gemini-3-pro-image',
        'gemini-2.5-flash-image',
        'imagen-3.0-generate-002',
      ];

      for (const [modelKey, info] of Object.entries(data.models)) {
        if (!info.quotaInfo) continue;
        if (info.isInternal || !importantModels.includes(modelKey)) continue;

        const remainingFraction = info.quotaInfo.remainingFraction || 0;
        const remainingPercentage = remainingFraction * 100;
        const total = 1000; // Normalized base (fallback path only)
        const remaining = Math.round(total * remainingFraction);
        const used = total - remaining;

        quotas[modelKey] = {
          used,
          total,
          resetAt: parseResetTime(info.quotaInfo.resetTime),
          remainingPercentage,
          unlimited: false,
          displayName: info.displayName || modelKey,
        };
      }
    }

    return { plan, quotas, subscriptionInfo };
  } catch (error) {
    console.error("[Antigravity Usage] Error:", error.message, error.cause);
    return { message: `Antigravity error: ${error.message}` };
  }
}

/**
 * Get Antigravity subscription info
 */
async function getAntigravitySubscriptionInfo(accessToken, proxyOptions = null) {
  try {
    const response = await fetchWithTimeout(ANTIGRAVITY_CONFIG.loadProjectApiUrl, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${accessToken}`,
        "User-Agent": ANTIGRAVITY_CONFIG.userAgent,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ metadata: CLIENT_METADATA, mode: 1 }),
    }, 10000, proxyOptions);

    if (!response.ok) return null;
    return await response.json();
  } catch (error) {
    console.error("[Antigravity Subscription] Error:", error.message);
    return null;
  }
}
