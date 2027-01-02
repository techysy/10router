import { getRoutingIdentity } from "../services/routingIdentity.js";
import {
  getProviderCredentials,
  markAccountUnavailable,
  clearAccountError,
  extractApiKey,
  isValidApiKey,
  checkApiKeyDailyLimit,
} from "../services/auth.js";
import { getSettings } from "@/lib/localDb";
import { getModelInfo } from "../services/model.js";
import { handleSystemoneCore } from "open-sse/handlers/systemoneCore.js";
import { errorResponse, unavailableResponse } from "open-sse/utils/error.js";
import { withErrorRedaction } from "../services/errorRedaction.js";
import { HTTP_STATUS } from "open-sse/config/runtimeConfig.js";
import * as log from "../utils/logger.js";
import { checkAndRefreshToken } from "../services/tokenRefresh.js";
import { saveRequestUsage } from "@/lib/usageDb.js";
import { checkFallbackError } from "open-sse/services/accountFallback.js";
import { isCapabilityMismatchError } from "open-sse/services/errorSignature.js";
import { resolveProviderAlias } from "open-sse/services/model.js";
import {
  isDecisionComboRef,
  resolveDecisionComboMembers,
  resolveDecisionComboStrategy,
  rotateDecisionComboMembers,
} from "../services/decisionCombo.js";

function systemoneComboUnavailableResponse(message) {
  return new Response(
    JSON.stringify({
      type: "error",
      error: {
        type: "api_error",
        code: "combo_unavailable",
        message,
      },
    }),
    {
      status: HTTP_STATUS.SERVICE_UNAVAILABLE,
      headers: { "Content-Type": "application/json" },
    },
  );
}

function shouldSwitchSystemoneMember(outcome, provider) {
  if (!outcome) return true;
  if (outcome.noCredentials || outcome.allRateLimited || outcome.threw) return true;
  const status = Number(outcome.status) || 0;
  const errorText = String(outcome.error || "");
  if (isCapabilityMismatchError(status, errorText)) return true;
  const decision = checkFallbackError(status, errorText, 0, resolveProviderAlias(provider));
  return Boolean(decision.shouldFallback || decision.switchMember);
}

async function executeSingleSystemoneModel({ modelInfo, body, apiKey, pathname, routingIdentity }) {
  const { provider, model } = modelInfo;

  // Credential + fallback loop (mirrors handleEmbeddings)
  const excludeConnectionIds = new Set();
  let lastError = null;
  let lastStatus = null;

  while (true) {
    const credentials = await getProviderCredentials(provider, excludeConnectionIds, model, { routingIdentity });

    // All accounts unavailable
    if (!credentials || credentials.allRateLimited) {
      if (credentials?.allRateLimited) {
        const errorMsg = lastError || credentials.lastError || "Unavailable";
        const status = lastStatus || Number(credentials.lastErrorCode) || HTTP_STATUS.SERVICE_UNAVAILABLE;
        log.warn("SYSTEMONE", `[${provider}/${model}] ${errorMsg} (${credentials.retryAfterHuman})`);
        return {
          success: false,
          allRateLimited: true,
          status,
          error: errorMsg,
          response: unavailableResponse(status, `[${provider}/${model}] ${errorMsg}`, credentials.retryAfter, credentials.retryAfterHuman),
        };
      }
      if (excludeConnectionIds.size === 0) {
        log.error("AUTH", `No credentials for provider: ${provider}`);
        return {
          success: false,
          noCredentials: true,
          status: HTTP_STATUS.BAD_REQUEST,
          error: `No credentials for provider: ${provider}`,
          response: errorResponse(HTTP_STATUS.BAD_REQUEST, `No credentials for provider: ${provider}`),
        };
      }
      log.warn("SYSTEMONE", "No more accounts available", { provider });
      const status = lastStatus || HTTP_STATUS.SERVICE_UNAVAILABLE;
      const errorMsg = lastError || "All accounts unavailable";
      return {
        success: false,
        allRateLimited: true,
        status,
        error: errorMsg,
        response: errorResponse(status, errorMsg),
      };
    }

    log.info("AUTH", `\x1b[32mUsing ${provider} account: ${credentials.connectionName}\x1b[0m`);

    const refreshedCredentials = await checkAndRefreshToken(provider, credentials);

    const result = await handleSystemoneCore({
      body,
      modelInfo: { provider, model },
      credentials: refreshedCredentials,
      log,
      onRequestSuccess: async () => {
        await clearAccountError(credentials.connectionId, credentials, model);
      },
    });

    if (result.success) {
      credentials.commitSession?.([]);
      if (result.usage) {
        saveRequestUsage({
          provider,
          model,
          connectionId: credentials.connectionId,
          apiKey,
          endpoint: pathname,
          tokens: {
            ...result.usage,
            total_tokens: result.usage.prompt_tokens + result.usage.completion_tokens,
          },
          status: "success",
        }).catch(() => {});
      }
      return { success: true, status: 200, error: null, response: result.response };
    }

    const { shouldFallback } = await markAccountUnavailable(credentials.connectionId, result.status, result.error, provider, model);

    if (shouldFallback) {
      log.warn("AUTH", `Account ${credentials.connectionName} unavailable (${result.status}), trying fallback`);
      excludeConnectionIds.add(credentials.connectionId);
      lastError = result.error;
      lastStatus = result.status;
      continue;
    }

    return {
      success: false,
      status: result.status,
      error: result.error,
      response: result.response,
    };
  }
}

/**
 * Handle System One (Jev) decision requests for the Next.js server.
 * Follows the same auth + account-fallback pattern as handleEmbeddings.
 *
 * @param {Request} request
 */
export const handleSystemone = withErrorRedaction(handleSystemoneImpl);

async function handleSystemoneImpl(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    log.warn("SYSTEMONE", "Invalid JSON body");
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid JSON body");
  }

  const url = new URL(request.url);
  const modelStr = body.model;

  log.request("POST", `${url.pathname} | ${modelStr}`);

  // Log API key (masked)
  const apiKey = extractApiKey(request);
  if (apiKey) {
    log.debug("AUTH", `API Key: ${log.maskKey(apiKey)}`);
  } else {
    log.debug("AUTH", "No API key provided (local mode)");
  }

  // Enforce API key if enabled in settings
  const settings = await getSettings();
  if (settings.requireApiKey) {
    if (!apiKey) {
      log.warn("AUTH", "Missing API key (requireApiKey=true)");
      return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Missing API key");
    }
    const valid = await isValidApiKey(apiKey);
    if (!valid) {
      log.warn("AUTH", "Invalid API key (requireApiKey=true)");
      return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Invalid API key");
    }
  }

  const limitResponse = await checkApiKeyDailyLimit(apiKey, { request, model: modelStr });
  if (limitResponse) return limitResponse;

  if (!modelStr) {
    log.warn("SYSTEMONE", "Missing model");
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Missing model");
  }
  // 输入字段按供应商方言校验（与 systemoneCore 同规则）：Drex/Jev 系 state，
  // Gemini Decision input（issue #110）。探测 provider 先于校验 —— getModelInfo
  // 需要合法 modelStr，这里先松校验再由 core 精确报错。
  const hasState = body.state !== undefined && body.state !== null;
  const hasInput = body.input !== undefined && body.input !== null;
  if (!hasState && !hasInput) {
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Missing required field: state (or input for Gemini Decision)");
  }
  if (!body.questions || typeof body.questions !== "object" || Array.isArray(body.questions)) {
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Missing required field: questions");
  }

  const routingIdentity = getRoutingIdentity(request, apiKey, body);
  const modelInfo = await getModelInfo(modelStr);
  if (!modelInfo.provider) {
    // Issue #268: support combo names on POST /v1/systemone with per-call
    // round-robin + failover using the same error classification as combos.
    if (isDecisionComboRef(modelStr)) {
      const members = await resolveDecisionComboMembers(modelStr, { log, logTag: "SYSTEMONE" });
      if (members !== null) {
        if (members.length === 0) {
          const msg = `All models in combo "${modelStr}" are disabled or unavailable`;
          log.warn("SYSTEMONE", msg);
          return systemoneComboUnavailableResponse(msg);
        }

        const strategy = resolveDecisionComboStrategy(modelStr, settings);
        const orderedMembers = rotateDecisionComboMembers(modelStr, members, strategy);
        const failures = [];

        for (let i = 0; i < orderedMembers.length; i += 1) {
          const memberStr = orderedMembers[i];
          log.info("SYSTEMONE", `Combo "${modelStr}" trying ${i + 1}/${orderedMembers.length}: ${memberStr}`);

          let memberInfo;
          try {
            memberInfo = await getModelInfo(memberStr);
          } catch (err) {
            const reason = err?.message || "model_resolve_error";
            failures.push(`${memberStr}:${reason}`);
            log.warn("SYSTEMONE", `Combo "${modelStr}" member ${memberStr} failed (${reason}), trying next`);
            continue;
          }
          if (!memberInfo?.provider) {
            failures.push(`${memberStr}:invalid_model`);
            log.warn("SYSTEMONE", `Combo "${modelStr}" member ${memberStr} failed (invalid_model), trying next`);
            continue;
          }

          let outcome;
          try {
            outcome = await executeSingleSystemoneModel({
              modelInfo: memberInfo,
              body,
              apiKey,
              pathname: url.pathname,
              routingIdentity,
            });
          } catch (err) {
            outcome = {
              success: false,
              threw: true,
              status: 0,
              error: err?.message || "unexpected_error",
              response: null,
            };
          }

          if (outcome.success) {
            if (i > 0) {
              log.info("SYSTEMONE", `Combo "${modelStr}" served by ${memberStr} after ${i} failover(s)`);
            }
            return outcome.response;
          }

          if (shouldSwitchSystemoneMember(outcome, memberInfo.provider)) {
            const label = outcome.noCredentials ? "no_credentials" : (outcome.status || "error");
            failures.push(`${memberStr}:${label}`);
            log.warn("SYSTEMONE", `Combo "${modelStr}" member ${memberStr} failed (${label}), trying next`);
            continue;
          }

          // Request-scoped non-recoverable 4xx (e.g. malformed 400): return verbatim.
          return outcome.response;
        }

        const summary = failures.join("; ");
        const msg = `All combo models failed (${failures.length} attempts) — ${summary}`;
        log.warn("SYSTEMONE", `Combo "${modelStr}" ${msg}`);
        return systemoneComboUnavailableResponse(msg);
      }
    }

    log.warn("SYSTEMONE", "Invalid model format", { model: modelStr });
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid model format");
  }

  const { provider, model } = modelInfo;

  if (modelStr !== `${provider}/${model}`) {
    log.info("ROUTING", `${modelStr} → ${provider}/${model}`);
  } else {
    log.info("ROUTING", `Provider: ${provider}, Model: ${model}`);
  }

  const outcome = await executeSingleSystemoneModel({
    modelInfo: { provider, model },
    body,
    apiKey,
    pathname: url.pathname,
    routingIdentity,
  });
  return outcome.response;
}
