import "open-sse/index.js";

import {
  getProviderCredentials,
  markAccountUnavailable,
  clearAccountError,
  invalidateQuotaCache,
  extractApiKey,
  isValidApiKey,
  checkApiKeyDailyLimit,
  checkApiKeyModelAccess,
} from "../services/auth.js";
import { getSettings, getChannelBlock, setChannelBlock, clearChannelBlock, updateProviderConnection } from "@/lib/localDb";
import { buildChannelBlock, channelBlockRemainingMs, formatRetryAfter, withChannelScopeHint, withRateLimitHint, withInsufficientBalanceHint, isInsufficientBalanceText, withZeroQuotaHint } from "open-sse/services/accountFallback.js";
import { CHANNEL_BLOCK_MS } from "open-sse/config/errorConfig.js";
import { getModelInfo, getComboModels } from "../services/model.js";
import { isOversizedForCbcn, describeCbcnOversize } from "open-sse/executors/codebuddy-cn.js";
import { handleChatCore } from "open-sse/handlers/chatCore.js";
import { DEFAULT_HEADROOM_URL } from "@/lib/headroom/detect";
import { getTransform as getPxpipeTransform } from "@/lib/pxpipe/loader.js";
import { appendPxpipeEvent } from "@/lib/pxpipe/events.js";
import { errorResponse, unavailableResponse, markTransportFault } from "open-sse/utils/error.js";
import { upstreamResponseHeaders } from "open-sse/utils/upstreamHeaders.js";
import { handleComboChat, handleFusionChat, detectRequiredCapabilities } from "open-sse/services/combo.js";
import { runRouterDecision } from "./comboRouter.js";
import { maybeCompactChatBody } from "../services/autoCompact.js";
import { augmentModelsWithCapacityAdapter, withCapacityAdapterStripping, getActiveAdapterStrategy } from "open-sse/services/capacityAdapter.js";
import { optimizeCandidates, readAccountLocks } from "../services/optimizerRuntime.js";
import { buildRateLimitCoolingResponse } from "open-sse/services/modelRateLimitCooldown.js";
import { handleBypassRequest } from "open-sse/utils/bypassHandler.js";
import { HTTP_STATUS } from "open-sse/config/runtimeConfig.js";
import { detectFormatByEndpoint } from "open-sse/translator/formats.js";
import * as log from "../utils/logger.js";
import { updateProviderCredentials, checkAndRefreshToken, persistRefreshedCredentials, markConnectionNeedsReauth } from "../services/tokenRefresh.js";
import {
  acquireTeleagentSlot,
  recordTeleagentAuthFailure,
  recordTeleagentAuthSuccess,
} from "../services/teleagentRateLimit.js";
import { mapTeleagentFailure, teleagentLocalLimitBody } from "../services/teleagentErrors.js";
import { isTeleagentModel, TELEAGENT_MODEL_IDS } from "open-sse/config/teleagentConfig.js";
import { getProjectIdForConnection } from "open-sse/services/projectId.js";
import { stripModelContextMarker } from "open-sse/utils/modelMarkers.js";
import { INTERNAL_COMPACTION_HEADER } from "@/sse/services/autoCompact.js";
import { isVerifiedOptimizerRequest } from "@/sse/services/optimizerInternal.js";
import { getOptimizerRequestCapability } from "@/lib/optimizer/requestCapability.js";
import { getClientIp } from "@/lib/auth/loginLimiter.js";
import { createRoutingIdentity, routingCaller } from "open-sse/services/sessionAffinity.js";
import { onSessionResponse, observeSessionResponse } from "open-sse/services/sessionResponse.js";
import { finishTrace } from "open-sse/services/prefilterTrace.js";
import { redactUpstreamErrorResponse } from "../services/errorRedaction.js";

export async function handleChat(request, clientRawRequest = null) {
  // 统一出口：上游 error.message 里的 operationToken / JWT / Cookie / apiKey
  // 不能原样回给前端；所有 chat 形态路由都经过这里。
  return redactUpstreamErrorResponse(
    await observeSessionResponse(await handleChatRequest(request, clientRawRequest)),
  );
}

/**
 * Handle chat completion request
 * Supports: OpenAI, Claude, Gemini, OpenAI Responses API formats
 * Format detection and translation handled by translator
 */
async function handleChatRequest(request, clientRawRequest = null) {
  let body;
  try {
    body = await request.json();
  } catch {
    log.warn("CHAT", "Invalid JSON body");
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid JSON body");
  }

  // Build clientRawRequest for logging (if not provided)
  if (!clientRawRequest) {
    const url = new URL(request.url);
    clientRawRequest = {
      endpoint: url.pathname,
      body,
      headers: Object.fromEntries(request.headers.entries())
    };
  }
  // Claude Code 会把 1M 上下文请求标成 `<model>[1m]`；标记匹配不到任何
  // combo/alias/provider-model 对，必须剥掉再进解析——能力由 anthropic-beta
  // 请求头原样透传。codex 侧则用 contextMarker 拼回请求侧 id，喂给账号
  // enabledModels 过滤（上游 v0.5.95, 9f41ee75）。
  const { model: modelStr, contextMarker } = stripModelContextMarker(body.model);
  if (contextMarker) body.model = modelStr;

  // Request summary is emitted as the unified "▶" line in chatCore (has fmt/thinking/account)

  // Log API key (masked)
  const authHeader = request.headers.get("Authorization");
  const apiKey = extractApiKey(request);
  if (authHeader && apiKey) {
    const masked = log.maskKey(apiKey);
    log.debug("AUTH", `API Key: ${masked}`);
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

  const accessResponse = await checkApiKeyModelAccess(apiKey, modelStr);
  if (accessResponse) return accessResponse;

  if (!modelStr) {
    log.warn("CHAT", "Missing model");
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Missing model");
  }

  // Bypass naming/warmup requests before combo rotation to avoid wasting rotation slots
  const userAgent = request?.headers?.get("user-agent") || "";
  const bypassResponse = handleBypassRequest(body, modelStr, userAgent, !!settings.ccFilterNaming);
  if (bypassResponse) return bypassResponse.response || bypassResponse;

  // 内部标记必须同时携带本机 CLI token，外部客户端伪造请求头不能获得绕过能力。
  const optimizerInternal = await isVerifiedOptimizerRequest(request);
  const routingIdentity = request.headers.get(INTERNAL_COMPACTION_HEADER) !== "1" && !optimizerInternal
    ? createRoutingIdentity(body, request.headers, routingCaller(apiKey, apiKey ? null : getClientIp(request)))
    : null;

  // ── Auto-compaction for oversized contexts. Runs before combo/adapter
  // dispatch so every downstream path (single model, combo, fusion, capacity
  // adapter) sees ONE summarized body instead of individually hitting
  // "prompt is too long". Fail-open by design: any error keeps the original
  // request byte-identical. The internal summary call carries a guard header
  // so it can never recurse into this layer.
  // 优化器的小样本探针和内部分析不触发上下文压缩，避免额外模型调用和摘要副作用。
  if (!optimizerInternal) {
    try {
      await maybeCompactChatBody({
        request,
        body,
        modelStr,
        endpoint: clientRawRequest?.endpoint,
        settings,
      });
    } catch (e) {
      log.warn("COMPACT", `skipped: ${e?.message || e}`);
    }
  }

  const requiredCapabilities = detectRequiredCapabilities(body);
  // 将请求结构归一为策略能力分组。
  const optimizerCapability = getOptimizerRequestCapability(requiredCapabilities, body);

  // Check if model is a combo (has multiple models with fallback)
  const comboModels = await getComboModels(modelStr);
  if (comboModels) {
    // Check for combo-specific strategy first, fallback to global
    const comboStrategies = settings.comboStrategies || {};
    const comboSpecificStrategy = comboStrategies[modelStr]?.fallbackStrategy;
    const comboStrategy = comboSpecificStrategy || settings.comboStrategy || "fallback";
    const augmentedModels = augmentModelsWithCapacityAdapter(comboModels, requiredCapabilities, settings);
    const adapterAdded = augmentedModels.filter((m) => !comboModels.includes(m));
    // 账号锁只读标注：只在实时冷却开启时读取，失败返回空数组，不影响请求。
    const accountLocks = settings.autoOptimizer?.rateLimitCooldownEnabled === false
      ? []
      : await readAccountLocks(augmentedModels);
    // 在 router 和 fallback 之前应用内存中的限流/健康策略。
    const optimized = optimizeCandidates(augmentedModels, {
      settings: settings.autoOptimizer,
      comboName: modelStr,
      kind: "combo",
      adapterModels: adapterAdded,
      accountLocks,
      internal: optimizerInternal,
      targetCapability: optimizerCapability,
    });
    // 完整顺序保留所有原候选，供首选失败后的 fallback 使用。
    const optimizedModels = optimized.models;
    // router 只在未冷却的首选集合中决策。
    const routerCandidates = optimized.primary;
    // 将冷却状态传给决策卡；普通首选集合中的模型通常没有暂停标记。
    const optimizerRisks = new Map((optimized.excluded || []).map((item) => [item.model, { paused: item.paused, excludedByRule: item.excludedByRule, reasons: item.reasons }]));
    // 有候选被后置时记录脱敏原因，不打印请求正文。
    if (optimized.excluded?.length) log.info("OPTIMIZER", `Combo "${modelStr}" deprioritized ${optimized.excluded.length} cooling model(s); fallback preserved`);
    // 全部候选处于限流冷却且不允许最后兜底时，不调用 router、fusion 或任何上游模型。
    if (optimized.rateLimitAllCooling) {
      // 前置过滤解释：快速失败也输出摘要，说明“没有请求任何上游”。
      finishTrace(optimized.rateLimitPolicy?.prefilterTraceId, { outcome: "fast_fail", finalStatus: 429 }, log);
      return buildRateLimitCoolingResponse(optimized.rateLimit);
    }

    if (comboStrategy === "fusion") {
      log.info("CHAT", `Combo "${modelStr}" with ${optimizedModels.length} models (strategy: fusion)`);
      return handleFusionChat({
        body,
        models: optimizedModels,
        handleSingleModel: (b, m, isPanel) => {
          let cleanRawReq = clientRawRequest;
          if (isPanel && clientRawRequest) {
            const { tools, tool_choice, ...cleanBody } = clientRawRequest.body || {};
            cleanRawReq = { ...clientRawRequest, body: cleanBody };
          }
          return handleSingleModelChat(b, m, cleanRawReq, request, apiKey, { routingIdentity: isPanel ? null : routingIdentity, comboLegLabel: m });
        },
        log,
        comboName: modelStr,
        modelRateLimitPolicy: optimized.rateLimitPolicy,
        ruleEngine: optimized.ruleEngine || null,
        judgeModel: comboStrategies[modelStr]?.judgeModel,
        tuning: comboStrategies[modelStr]?.fusionTuning,
      });
    }

    const comboStickyLimit = settings.comboStickyRoundRobinLimit;
    // Time-window sticky (per-combo override wins): within the idle window the
    // same member keeps answering — group assistants (Hermes/openclaw) interleave
    // requests, so per-request rotation switched members mid-conversation.
    const comboStickyWindowMinutes = comboStrategies[modelStr]?.stickyWindowMinutes ?? settings.comboStickyWindowMinutes;
    const retryOnEmpty = comboStrategies[modelStr]?.retryOnEmpty ?? settings.comboRetryOnEmpty ?? false;
    const retryOnEmptyLimit = comboStrategies[modelStr]?.retryOnEmptyLimit ?? settings.comboRetryOnEmptyLimit;

    // Router strategy (issue #73): a System One decision model picks WHICH
    // member answers, then that member runs the normal combo pipeline. A
    // failed / off-catalog / timed-out decision degrades to the untouched
    // fallback order — the advisory call never takes availability down.
    // 首选集合为空说明所有主选模型都在冷却，不再让 router 从空名单中决策；完整 fallback 仍可使用未冷却的后置候选。
    if (comboStrategy === "router" && routerCandidates.length > 0) {
      const routerModel = comboStrategies[modelStr]?.routerModel;
      const picked = await runRouterDecision({
        routerModel,
        body,
        candidates: routerCandidates,
        optimizerRisks,
        apiKey,
        endpoint: request?.url ? new URL(request.url).pathname : "/v1/chat/completions",
      });
      if (picked) {
        log.info("CHAT", `Combo "${modelStr}" router → ${picked}`);
        // Chosen member first, everything else keeps the original order so a
        // member failure still falls through the rest of the combo.
        const ordered = [picked, ...optimizedModels.filter((m) => m !== picked)];
        return handleComboChat({
          body,
          models: ordered,
          handleSingleModel: withCapacityAdapterStripping(
            (b, m, seat) => handleSingleModelChat(b, m, clientRawRequest, request, apiKey, { comboSeat: true, comboLastSeat: seat?.lastSeat === true, routingIdentity, comboLegLabel: m }),
            adapterAdded
          ),
          log,
          comboName: modelStr,
          // Rotation is meaningless for a decision-pinned pick; the fallback
          // loop + auto-switch stay active below it.
          comboStrategy: "fallback",
          routingIdentity,
          comboStickyLimit,
          comboStickyWindowMinutes,
          retryOnEmpty,
          retryOnEmptyLimit,
          optimizerDeferredModels: optimized.excluded?.map((item) => item.model) || [],
          modelRateLimitPolicy: optimized.rateLimitPolicy,
          ruleEngine: optimized.ruleEngine || null,
        });
      }
      log.info("CHAT", `Combo "${modelStr}" router degraded → fallback order`);
      // fall through to the normal handleComboChat below
    }

    log.info("CHAT", `Combo "${modelStr}" with ${optimizedModels.length} models (strategy: ${comboStrategy}, sticky: ${comboStickyLimit}, window: ${comboStickyWindowMinutes}m)`);
    return handleComboChat({
      body,
      models: optimizedModels,
      handleSingleModel: withCapacityAdapterStripping(
        (b, m, seat) => handleSingleModelChat(b, m, clientRawRequest, request, apiKey, { comboSeat: true, comboLastSeat: seat?.lastSeat === true, routingIdentity, comboLegLabel: m }),
        adapterAdded
      ),
      log,
      comboName: modelStr,
      comboStrategy,
      routingIdentity,
      comboStickyLimit,
      comboStickyWindowMinutes,
      retryOnEmpty,
      retryOnEmptyLimit,
      optimizerDeferredModels: optimized.excluded?.map((item) => item.model) || [],
      modelRateLimitPolicy: optimized.rateLimitPolicy,
      ruleEngine: optimized.ruleEngine || null,
    });
  }

  // Single model request — may still switch to a capacity-adapter model if the
  // target lacks a capability the request needs (e.g. no vision, request has an image).
  const soloAugmented = augmentModelsWithCapacityAdapter([modelStr], requiredCapabilities, settings);
  if (soloAugmented.length > 1) {
    const adapterAdded = soloAugmented.filter((m) => m !== modelStr);
    // 单模型触发视觉/音频适配器时，同样在首个候选前应用限流策略。
    const optimizedSolo = optimizeCandidates(soloAugmented, {
      settings: settings.autoOptimizer,
      kind: "adapter",
      internal: optimizerInternal,
      targetCapability: optimizerCapability,
    });
    // 适配器候选全部冷却时直接返回，不再请求原模型或适配器。
    if (optimizedSolo.rateLimitAllCooling) {
      // 前置过滤解释：适配器路径的快速失败同样留下摘要。
      finishTrace(optimizedSolo.rateLimitPolicy?.prefilterTraceId, { outcome: "fast_fail", finalStatus: 429 }, log);
      return buildRateLimitCoolingResponse(optimizedSolo.rateLimit);
    }
    log.info("CHAT", `Capacity adapter for [${[...requiredCapabilities].join(",")}] on "${modelStr}" → trying ${optimizedSolo.models.join(", ")}`);
    return handleComboChat({
      body,
      models: optimizedSolo.models,
      handleSingleModel: withCapacityAdapterStripping(
        (b, m, seat) => handleSingleModelChat(b, m, clientRawRequest, request, apiKey, { comboSeat: true, comboLastSeat: seat?.lastSeat === true, routingIdentity, comboLegLabel: m }),
        adapterAdded
      ),
      log,
      comboName: modelStr,
      comboStrategy: getActiveAdapterStrategy(requiredCapabilities, settings),
      optimizerDeferredModels: optimizedSolo.excluded?.map((item) => item.model) || [],
      modelRateLimitPolicy: optimizedSolo.rateLimitPolicy,
      ruleEngine: optimizedSolo.ruleEngine || null,
    });
  }

  return handleSingleModelChat(body, modelStr, clientRawRequest, request, apiKey, {
    inferFallback: false,
    routingIdentity,
    requestedModel: contextMarker ? `${modelStr.slice(modelStr.indexOf("/") + 1)}[${contextMarker}]` : null,
  });
}

/**
 * Handle single model chat request
 *
 * `inferFallback` stays TRUE for combo-internal model entries (a combo author
 * explicitly listed those names) and is FALSE only for the top-level client
 * request: there a bare name that matches no alias/combo is a client error —
 * /v1/models never advertises bare ids (#34), and the old prefix guess
 * produced misleading "No active credentials for provider: <guess>" 404s.
 *
 * `requestedModel` 是客户端要求的原始模型 id（可能带 [1m] 标记），与解析后的
 * 基础 id 分开传递：账号 enabledModels 勾选过滤按它判断（codex [1m]）。
 */
async function handleSingleModelChat(body, modelStr, clientRawRequest = null, request = null, apiKey = null, { inferFallback = true, requestedModel = null, comboSeat = false, comboLastSeat = false, routingIdentity = null, comboLegLabel = null } = {}) {
  const modelInfo = await getModelInfo(modelStr, { inferFallback });

  // If provider is null, this might be a combo name - check and handle
  if (!modelInfo.provider) {
    const comboModels = await getComboModels(modelStr);
    if (comboModels) {
      const chatSettings = await getSettings();
      // 递归组合分支重新校验内部来源，不能引用外层 handleChatRequest 的局部变量。
      const optimizerInternal = await isVerifiedOptimizerRequest(request);
      // Check for combo-specific strategy first, fallback to global
      const comboStrategies = chatSettings.comboStrategies || {};
      const comboSpecificStrategy = comboStrategies[modelStr]?.fallbackStrategy;
      const comboStrategy = comboSpecificStrategy || chatSettings.comboStrategy || "fallback";
      const requiredCapabilities = detectRequiredCapabilities(body);
      // 递归分支重新计算能力分组，保持与外层一致。
      const optimizerCapability = getOptimizerRequestCapability(requiredCapabilities, body);
      const augmentedModels = augmentModelsWithCapacityAdapter(comboModels, requiredCapabilities, chatSettings);
      const adapterAdded = augmentedModels.filter((m) => !comboModels.includes(m));
      // 递归进入组合兜底时同样只读聚合账号锁，保持与顶层一致的标注。
      const accountLocks = chatSettings.autoOptimizer?.rateLimitCooldownEnabled === false
        ? []
        : await readAccountLocks(augmentedModels);
      // 递归进入组合兜底时同样应用优化策略，避免绕过外层候选排序。
      const optimized = optimizeCandidates(augmentedModels, {
        settings: chatSettings.autoOptimizer,
        comboName: modelStr,
        kind: "combo",
        adapterModels: adapterAdded,
        accountLocks,
        internal: optimizerInternal,
        targetCapability: optimizerCapability,
      });
      // 递归入口同样在全部冷却时快速失败，且 fusion 使用剔除冷却成员后的名单。
      if (optimized.rateLimitAllCooling) {
        // 前置过滤解释：递归入口的快速失败也输出摘要。
        finishTrace(optimized.rateLimitPolicy?.prefilterTraceId, { outcome: "fast_fail", finalStatus: 429 }, log);
        return buildRateLimitCoolingResponse(optimized.rateLimit);
      }

      if (comboStrategy === "fusion") {
        log.info("CHAT", `Combo "${modelStr}" with ${optimized.models.length} models (strategy: fusion)`);
        return handleFusionChat({
          body,
          models: optimized.models,
          handleSingleModel: (b, m, isPanel) => {
            let cleanRawReq = clientRawRequest;
            if (isPanel && clientRawRequest) {
              const { tools, tool_choice, ...cleanBody } = clientRawRequest.body || {};
              cleanRawReq = { ...clientRawRequest, body: cleanBody };
            }
            return handleSingleModelChat(b, m, cleanRawReq, request, apiKey, { routingIdentity: isPanel ? null : routingIdentity, comboLegLabel: m });
          },
          log,
          comboName: modelStr,
          modelRateLimitPolicy: optimized.rateLimitPolicy,
          ruleEngine: optimized.ruleEngine || null,
          judgeModel: comboStrategies[modelStr]?.judgeModel,
          tuning: comboStrategies[modelStr]?.fusionTuning,
        });
      }

      const comboStickyLimit = chatSettings.comboStickyRoundRobinLimit;
      const comboStickyWindowMinutes = comboStrategies[modelStr]?.stickyWindowMinutes ?? chatSettings.comboStickyWindowMinutes;
      const retryOnEmpty = comboStrategies[modelStr]?.retryOnEmpty ?? chatSettings.comboRetryOnEmpty ?? false;
      const retryOnEmptyLimit = comboStrategies[modelStr]?.retryOnEmptyLimit ?? chatSettings.comboRetryOnEmptyLimit;
      log.info("CHAT", `Combo "${modelStr}" with ${optimized.models.length} models (strategy: ${comboStrategy}, sticky: ${comboStickyLimit}, window: ${comboStickyWindowMinutes}m)`);
      return handleComboChat({
        body,
        models: optimized.models,
        handleSingleModel: withCapacityAdapterStripping(
          (b, m, seat) => handleSingleModelChat(b, m, clientRawRequest, request, apiKey, { comboSeat: true, comboLastSeat: seat?.lastSeat === true, routingIdentity, comboLegLabel: m }),
          adapterAdded
        ),
        log,
        comboName: modelStr,
        comboStrategy,
        routingIdentity,
        comboStickyLimit,
        comboStickyWindowMinutes,
        retryOnEmpty,
        retryOnEmptyLimit,
        optimizerDeferredModels: optimized.excluded?.map((item) => item.model) || [],
        modelRateLimitPolicy: optimized.rateLimitPolicy,
        ruleEngine: optimized.ruleEngine || null,
      });
    }
    log.warn("CHAT", "Unknown model", { model: modelStr });
    return errorResponse(
      HTTP_STATUS.BAD_REQUEST,
      `Unknown model: "${modelStr}". It is not in /v1/models — send a provider-prefixed model id from GET /v1/models.`
    );
  }

  const { provider, model } = modelInfo;

  // TeleAgent 目录是白名单：未知 id 绝不能透传到上游（既浪费签名请求，
  // 也会让上游把「猜 id」当成自动化行为）。
  if (provider === "teleagent" && !isTeleagentModel(model)) {
    // 动态拼接可用模型列表，避免与 teleagentConfig.js 漂移。
    const available = Array.from(TELEAGENT_MODEL_IDS).join(", ");
    return errorResponse(
      HTTP_STATUS.NOT_FOUND,
      `Unknown TeleAgent model: "${model}". Use one of: ${available}.`,
    );
  }

  // Routing shown in the unified "▶" line (client model → provider/model)

  // Extract userAgent from request
  const userAgent = request?.headers?.get("user-agent") || "";

  // Try with available accounts (fallback on errors)
  const excludeConnectionIds = new Set();
  let lastError = null;
  let lastStatus = null;
  let lastHeaders = null;
  // #176: on a combo seat, remember WHICH KIND of failure every account gave.
  // The member breaker counts only a seat where NO account produced any HTTP
  // answer at all (pure transport death); one real 429/500/402 anywhere in the
  // walk belongs to #91's account cooldown, not here.
  let seatTransportFaultSeen = false;
  let seatRealHttpSeen = false;

  // Pre-emptive protection for CodeBuddy CN — EXTREME-SIZE BACKSTOP ONLY.
  //
  // Evidence (2026-09-17, cbcn requestDetails + app log): 11128 fires on
  // requests as small as ~60KB while a 113KB request on the same account
  // succeeded. Payload size is therefore NOT the discriminating factor — the
  // upstream WAF keys on request *content/shape*, which we cannot evaluate
  // locally. This guard exists only to stop the pathological case (a ~5MB
  // agentic session, measured failing 100% of the time) from burning a
  // channel-breaker strike; it does NOT and cannot prevent ordinary 11128.
  // Real 11128 handling is the channel breaker below.
  if (provider === "codebuddy-cn" && isOversizedForCbcn(body)) {
    const stats = describeCbcnOversize(body);
    log.warn("CHAT", `[${provider}/${model}] payload exceeds extreme-size backstop (${stats}); rejected locally`);
    const hint = withChannelScopeHint(
      `[${provider}/${model}] 请求体积已达极端量级（${stats}），已在本地拦截，避免触发上游渠道级风控。`
    );
    return errorResponse(HTTP_STATUS.BAD_REQUEST, hint);
  }

  // A channel-scope failure (e.g. CodeBuddy 11128 "unapproved channel") is a
  // property of the channel, not of one account: every sibling answers exactly
  // the same, and walking the list only multiplies the burst. So the first such
  // answer stops the whole provider for CHANNEL_BLOCK_MS instead of retrying.
  const activeChannelBlock = await getChannelBlock(provider);
  const channelBlockLeftMs = channelBlockRemainingMs(activeChannelBlock);
  if (channelBlockLeftMs > 0) {
    const until = activeChannelBlock.until;
    const human = formatRetryAfter(until);
    log.warn("AUTH", `${provider} | channel blocked (${human}) — skipping all accounts`);
    return unavailableResponse(
      HTTP_STATUS.SERVICE_UNAVAILABLE,
      withChannelScopeHint(`[${provider}/${model}] 上游渠道风控临时冷却中（${human}自动解冻）`),
      until,
      human,
    );
  }

  // `x-connection-id` pins the request to one account. The media example cards
  // (image/video/music) already send it, and callers that reach chat through a
  // media endpoint (music → acemusic) need it honoured here too. Only a first
  // pick: excluded connections still fall through the normal rotation.
  const preferredConnectionId = excludeConnectionIds.size === 0
    ? (request?.headers?.get("x-connection-id") || null)
    : null;

  while (true) {
    const credentials = await getProviderCredentials(provider, excludeConnectionIds, model, {
      requestedModel: requestedModel || model,
      preferredConnectionId,
      routingIdentity,
    });

    // TeleAgent 只有「仅签到」连接：不冒充无限流，也不发上游，直接给可读错误。
    if (credentials?.portalOnlyChat) {
      log.warn("CHAT", `[${provider}/${model}] portal-only connection cannot chat`);
      return errorResponse(HTTP_STATUS.UNAUTHORIZED, credentials.lastError);
    }

    // All accounts unavailable
    if (!credentials || credentials.allRateLimited) {
      if (credentials?.allRateLimited) {
        const errorMsg = lastError || credentials.lastError || "Unavailable";
        const status = lastStatus || Number(credentials.lastErrorCode) || HTTP_STATUS.SERVICE_UNAVAILABLE;
        log.warn("CHAT", `[${provider}/${model}] ${errorMsg} (${credentials.retryAfterHuman})`);
        const baseMsg = `[${provider}/${model}] ${errorMsg}`;
        const hintedMsg = withZeroQuotaHint(
          status === 402 || isInsufficientBalanceText(errorMsg)
            ? withInsufficientBalanceHint(baseMsg, provider)
            : withRateLimitHint(baseMsg, provider),
        );
        return markTransportFault(
          unavailableResponse(
            status,
            hintedMsg,
            credentials.retryAfter,
            credentials.retryAfterHuman,
            lastHeaders,
          ),
          // #176: the walk ran dry mid-seat (the account just walked here died
          // at the transport layer, the rest are #91-cooling). Only THIS walk's
          // evidence counts — one real HTTP answer here vetoes the verdict.
          comboSeat && seatTransportFaultSeen && !seatRealHttpSeen,
        );
      }
      if (excludeConnectionIds.size === 0) {
        log.warn("AUTH", `No active credentials for provider: ${provider}`);
        return errorResponse(HTTP_STATUS.NOT_FOUND, `No active credentials for provider: ${provider}`);
      }
      log.warn("CHAT", "No more accounts available", { provider });
      const baseLastError = lastError || "All accounts unavailable";
      const hintedLastError = withZeroQuotaHint(
        lastStatus === 402 || isInsufficientBalanceText(baseLastError)
          ? withInsufficientBalanceHint(baseLastError, provider)
          : withRateLimitHint(baseLastError, provider),
      );
      return markTransportFault(
        errorResponse(
          lastStatus || HTTP_STATUS.SERVICE_UNAVAILABLE,
          hintedLastError,
          lastHeaders,
        ),
        // #176: seat-level verdict, only when this member walked every account and
        // NOTHING ever answered with an HTTP status. One real 429/500/402 anywhere
        // in the walk belongs to #91's account cooldown, not the transport breaker.
        comboSeat && seatTransportFaultSeen && !seatRealHttpSeen,
      );
    }

    // Account selection shown in the unified "▶" line (acc:...)
    const refreshedCredentials = await checkAndRefreshToken(provider, credentials);

    // Ensure real project ID is available for providers that need it (P0 fix: cold miss)
    if ((provider === "antigravity" || provider === "gemini-cli") && !refreshedCredentials.projectId) {
      const pid = await getProjectIdForConnection(credentials.connectionId, refreshedCredentials.accessToken, provider);
      if (pid) {
        refreshedCredentials.projectId = pid;
        // Persist to DB in background so subsequent requests have it immediately
        updateProviderCredentials(credentials.connectionId, { projectId: pid }).catch(() => { });
      }
    }

    // Use shared chatCore
    // TeleAgent 本地风控：并发/每分钟/最小间隔。超限在发请求前就拒绝，
    // 不写 markAccountUnavailable、不换号；401 熔断由失败分支处理。
    const teleagentGate = provider === "teleagent"
      ? acquireTeleagentSlot(credentials.connectionId, refreshedCredentials.providerSpecificData)
      : null;
    if (teleagentGate && !teleagentGate.ok) {
      log.warn("CHAT", `[teleagent] local limit (${teleagentGate.reason}) — request rejected before upstream`);
      if (teleagentGate.status === 401) {
        return errorResponse(HTTP_STATUS.UNAUTHORIZED, teleagentGate.message);
      }
      const retryAfterSec = Math.max(1, Math.ceil((teleagentGate.retryAfterMs || 1000) / 1000));
      return new Response(
        JSON.stringify(teleagentLocalLimitBody(teleagentGate.message, teleagentGate.retryAfterMs)),
        {
          status: 429,
          headers: {
            "Content-Type": "application/json",
            "Access-Control-Allow-Origin": "*",
            "Retry-After": String(retryAfterSec),
          },
        },
      );
    }

    const chatSettings = await getSettings();
    const providerThinking = (chatSettings.providerThinking || {})[provider] || null;
    const result = await handleChatCore({
      body: { ...body, model: `${provider}/${model}` },
      modelInfo: { provider, model },
      credentials: refreshedCredentials,
      log,
      clientRawRequest,
      connectionId: credentials.connectionId,
      userAgent,
      apiKey,
      ccFilterNaming: !!chatSettings.ccFilterNaming,
      rtkEnabled: !!chatSettings.rtkEnabled,
      headroomEnabled: !!chatSettings.headroomEnabled,
      headroomUrl: chatSettings.headroomUrl || DEFAULT_HEADROOM_URL,
      headroomCompressUserMessages: !!chatSettings.headroomCompressUserMessages,
      cavemanEnabled: !!chatSettings.cavemanEnabled,
      cavemanLevel: chatSettings.cavemanLevel || "full",
      ponytailEnabled: !!chatSettings.ponytailEnabled,
      ponytailLevel: chatSettings.ponytailLevel || "full",
      pxpipeEnabled: !!chatSettings.pxpipeEnabled,
      pxpipeMinChars: chatSettings.pxpipeMinChars,
      pxpipeTimeoutMs: chatSettings.pxpipeTimeoutMs,
      // Lazily warms the in-process module on first use; null when not installed (fail-open)
      pxpipeTransform: chatSettings.pxpipeEnabled ? await getPxpipeTransform() : null,
      onPxpipeEvent: appendPxpipeEvent,
      providerThinking,
      // #176: this walk is one SEAT of a combo — probe on the short budget, skip
      // the in-executor transport ladder, and let a no-answer failure be flagged.
      comboProbe: comboSeat,
      // Last seat of the rotation: nobody to hand off to → direct budget.
      comboLastSeat: comboSeat && comboLastSeat,
      // #173 collection: combo legs get their real streaming verdict logged from
      // onStreamComplete (the head-time "succeeded" is gone for streams), so the
      // leg label must reach the callback. Solo requests leave it null.
      comboLegLabel,
      // Detect source format by endpoint + body
      sourceFormatOverride: request?.url ? detectFormatByEndpoint(new URL(request.url).pathname, body) : null,
      // Shared with every other handler on purpose: the inlined copies used to
      // disagree on which fields to write (some dropped lastRefreshAt/expiresAt,
      // which the "DB is newer" adoption guard compares on) and all of them
      // ignored the persist result. See persistRefreshedCredentials.
      onCredentialsRefreshed: async (newCreds) => {
        await persistRefreshedCredentials(credentials.connectionId, newCreds, {
          providerSpecificData: credentials.providerSpecificData,
          provider,
          log,
        });
      },
      // The failure sink that pairs with the one above: an unrecoverable refresh
      // (invalid_grant / refresh_token_reused) marks the account needs-re-auth
      // instead of leaving it in rotation to be re-probed every cooldown window.
      onCredentialsRefreshFailed: async (err) => {
        await markConnectionNeedsReauth(credentials.connectionId, { provider, reason: err, log });
      },
      onRequestSuccess: async () => {
        await clearAccountError(credentials.connectionId, credentials, model);
        // A success proves the channel is serving again — drop any block
        // immediately instead of making callers wait out the remaining window.
        // If one was actually in force, the covered window may have crossed a
        // package boundary, so invalidate the cached expiry timestamps too and
        // let the next selection refetch them (earliest-expiry ordering must not
        // rank accounts on data collected before the breaker).
        const hadBlock = (await getChannelBlock(provider)) !== null;
        await clearChannelBlock(provider);
        if (hadBlock) await invalidateQuotaCache(provider);
      }
    }).finally(() => {
      if (teleagentGate?.ok) teleagentGate.release();
    });

    if (result.success) {
      if (provider === "teleagent") recordTeleagentAuthSuccess(credentials.connectionId);
      if (credentials.commitSession) onSessionResponse(result.response, credentials.commitSession);
      return result.response;
    }

    // TeleAgent：401/403/模型无权不进入账号轮换（换号只会放大风控签名）。
    // 连续 401 到阈值才写 needs-reauth + 10 分钟熔断，避免一次抖动就锁号。
    if (provider === "teleagent") {
      const mapped = mapTeleagentFailure(result);
      if (mapped.markNeedsReauth) {
        const breaker = recordTeleagentAuthFailure(credentials.connectionId);
        if (breaker.tripped) {
          const psd = {
            ...(refreshedCredentials.providerSpecificData || {}),
            teleagentAuthFailedAt: new Date().toISOString(),
          };
          updateProviderConnection(credentials.connectionId, { providerSpecificData: psd }).catch(() => {});
          await markConnectionNeedsReauth(credentials.connectionId, {
            provider,
            reason: { error: "invalid_grant", message: "three consecutive TeleAgent 401s" },
            log,
          }).catch(() => {});
          log.warn("AUTH", `[teleagent] breaker open after ${breaker.count} consecutive 401s`);
        }
        return errorResponse(mapped.status, mapped.message);
      }
      if (mapped.noFallback) {
        log.warn("CHAT", `[teleagent] ${mapped.code} — no account fallback`);
        return errorResponse(mapped.status, mapped.message);
      }
    }

    // #176: classify this account's failure for the seat-level verdict. A
    // transport fault is "executor.execute threw, no bytes back"; anything else
    // is a real HTTP answer (429/500/402/…), which belongs to #91's cooldown.
    if (comboSeat) {
      if (result.transport) seatTransportFaultSeen = true;
      else seatRealHttpSeen = true;
    }

    // Mark account unavailable (auto-calculates cooldown with exponential backoff, or precise resetsAtMs)
    const { shouldFallback, channelScope, unattributed429 } = await markAccountUnavailable(
      credentials.connectionId, result.status, result.error, provider, model, result.resetsAtMs,
      { unattributed429: result.unattributed429 === true },
    );

    if (shouldFallback && unattributed429) {
      // #147：Google 伪 429（WAF 身份识别类）。账号已按常规冷却锁住，但
      // **绝不轮换 sibling**——一次请求亚秒级打穿全池留下的连续被拒记录
      // 正是 Google abuse 判定吃的信号（60 天日志 1688 次全池锁定 + 两号
      // TOS_VIOLATION 实证）。改为渠道级暂停：窗口内该 provider 直接快速
      // 失败（selection 侧已有 channelBlock 预检），时长走 google429 档
      // （首犯 5min，升级窗内再犯 30min）。
      const prev = await getChannelBlock(provider);
      const block = buildChannelBlock(prev, Date.now(), {
        short: CHANNEL_BLOCK_MS.google429,
        long: CHANNEL_BLOCK_MS.google429Long,
      });
      await setChannelBlock(provider, block);
      const human = formatRetryAfter(block.until);
      log.warn("AUTH", `${provider} | unattributed 429 (#147) — channel blocked for ${Math.round(block.durationMs / 1000)}s (strike ${block.strikes}${block.escalated ? ", escalated" : ""}), account fallback aborted`);
      log.warn("CHAT", `[${provider}/${model}] ${result.error} (unattributed 429, ${human})`);
      return unavailableResponse(
        result.status || HTTP_STATUS.SERVICE_UNAVAILABLE,
        withRateLimitHint(`[${provider}/${model}] ${result.error}`, provider),
        block.until,
        human,
      );
    }

    if (shouldFallback && channelScope) {
      // Channel-scope: stop the whole provider rather than trying the next
      // account. Sibling accounts answer identically (verified on a 4-account
      // CodeBuddy pool: all four 11128 within one second), so the retry burst is
      // pure amplification. Escalates to a longer pause on repeat offences.
      const prev = await getChannelBlock(provider);
      const block = buildChannelBlock(prev);
      await setChannelBlock(provider, block);
      const human = formatRetryAfter(block.until);
      log.warn("AUTH", `${provider} | channel blocked for ${Math.round(block.durationMs / 1000)}s (strike ${block.strikes}${block.escalated ? ", escalated" : ""}) — aborting account fallback`);
      log.warn("CHAT", `[${provider}/${model}] ${result.error} (channel blocked, ${human})`);
      return unavailableResponse(
        result.status || HTTP_STATUS.SERVICE_UNAVAILABLE,
        withChannelScopeHint(`[${provider}/${model}] ${result.error}`),
        block.until,
        human,
      );
    }

    if (shouldFallback) {
      log.warn("FALLBACK", `⇄ ACC:${credentials.connectionName} UNAVAILABLE (${result.status}) → NEXT ACCOUNT`);
      excludeConnectionIds.add(credentials.connectionId);
      lastError = result.error;
      lastStatus = result.status;
      lastHeaders = upstreamResponseHeaders(result.response?.headers);
      continue;
    }

    return result.response;
  }
}
