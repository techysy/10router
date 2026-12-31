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
import { getSettings, getChannelBlock, setChannelBlock, clearChannelBlock } from "@/lib/localDb";
import { buildChannelBlock, channelBlockRemainingMs, formatRetryAfter, withChannelScopeHint, withRateLimitHint, withInsufficientBalanceHint, isInsufficientBalanceText, withZeroQuotaHint } from "open-sse/services/accountFallback.js";
import { CHANNEL_BLOCK_MS } from "open-sse/config/errorConfig.js";
import { getModelInfo, getComboModels } from "../services/model.js";
import { isOversizedForCbcn, describeCbcnOversize } from "open-sse/executors/codebuddy-cn.js";
import { handleChatCore } from "open-sse/handlers/chatCore.js";
import { runWithAbortSignal } from "open-sse/utils/streamHandler.js";
import { DEFAULT_HEADROOM_URL } from "@/lib/headroom/detect";
import { getTransform as getPxpipeTransform } from "@/lib/pxpipe/loader.js";
import { appendPxpipeEvent } from "@/lib/pxpipe/events.js";
import { errorResponse, unavailableResponse, markTransportFault } from "open-sse/utils/error.js";
import { upstreamResponseHeaders } from "open-sse/utils/upstreamHeaders.js";
import { handleComboChat, handleFusionChat, detectRequiredCapabilities, getProviderRotatedModels, isModelGloballyDisabled, filterDisabledComboModels } from "open-sse/services/combo.js";
import { routeComboRequest } from "./comboRouter.js";
// 组合递归保护参数与全局禁用模型读取：与上游 dispatchComboChat 同一套常量/读法。
import { MAX_COMBO_DEPTH, loadGlobalDisabledSafe, loadNestedComboContext } from "../services/comboDispatch.js";
import {
  maybeCompactChatBody,
  estimateRequestTokens,
  detectChatFormat,
  resolveModelWindow,
  resolvePromptTokenHardLimit,
  DEFAULT_PROMPT_TOKEN_HARD_LIMIT,
} from "../services/autoCompact.js";
import { optimizeCandidates, prepareCapabilityFallbacks, readAccountLocks } from "../services/optimizerRuntime.js";
// 速率余量运行时：尝试前做本地准入，并发名额在调用结束后释放。
import * as rateHeadroom from "../services/rateHeadroom.js";
import { readProviderQuotaSignals } from "@/lib/optimizer/providerQuotaSignals.js";
import { evaluateL3Gate } from "@/lib/optimizer/l3Gate.js";
import { buildRateLimitCoolingResponse, buildRateHeadroomResponse, inspectModelRateLimits, recordRuleCooldown, acquireProbe, onProbeSuccess, onProbeFailure, releaseProbeLease } from "open-sse/services/modelRateLimitCooldown.js";
// 首字节预算：单次尝试等待上游响应头超时后中止并继续 fallback。
import { resolveFirstByteBudget, scaleFirstByteBudgetForBody, waitForFirstByte, recordFirstByteTimeout, clearFirstByteStrikes, hasRecentFirstByteTimeout, deductDecisionElapsedMs } from "@/sse/services/firstByteBudget.js";
import { scheduleCooldownPersist } from "@/sse/services/cooldownPersistence.js";
import { isVerifiedOptimizerRequest } from "@/sse/services/optimizerInternal.js";
import { getOptimizerRequestCapability } from "@/lib/optimizer/requestCapability.js";
import { selectRouterCandidates } from "@/lib/optimizer/routerBusynessPolicy.js";
import { createRoutingDecisionTrace } from "@/lib/optimizer/routingDecisionTrace.js";
// 限流窗口采集：成功与失败响应都读，只归一化字段并异步落库（fail-open）。
import { observeRateLimitResponse } from "@/lib/optimizer/rateLimitWindowStore.js";
// 实际使用路径的可达性记录：失败主动标记不可达，成功后恢复。
import { recordRuntimeFailure, recordRuntimeSuccess } from "@/lib/optimizer/runtimeReachability.js";
import { finishTrace } from "open-sse/services/prefilterTrace.js";
import { augmentModelsWithCapacityAdapter, withCapacityAdapterStripping, getActiveAdapterStrategy, getCapabilityFallbackModels, modelSatisfiesCapabilities } from "open-sse/services/capacityAdapter.js";
import { handleBypassRequest } from "open-sse/utils/bypassHandler.js";
import { HTTP_STATUS } from "open-sse/config/runtimeConfig.js";
import { detectFormatByEndpoint } from "open-sse/translator/formats.js";
import * as log from "../utils/logger.js";
import { updateProviderCredentials, checkAndRefreshToken, persistRefreshedCredentials, markConnectionNeedsReauth } from "../services/tokenRefresh.js";
import { getProjectIdForConnection } from "open-sse/services/projectId.js";
import { stripModelContextMarker } from "open-sse/utils/modelMarkers.js";
import { detectClientTool } from "open-sse/utils/clientDetector.js";
import { CLAUDE_COMPACT_HEADER, CLAUDE_COMPACT_TRIGGERS, isValidClaudeCompactModel } from "@/shared/constants/claudeCompact.js";
import { INTERNAL_COMPACTION_HEADER } from "@/sse/services/autoCompact.js";
import { getClientIp } from "@/lib/auth/loginLimiter.js";
import { createRoutingIdentity, routingCaller } from "open-sse/services/sessionAffinity.js";
import { onSessionResponse, observeSessionResponse } from "open-sse/services/sessionResponse.js";

// 全局禁用模型（供应商级 disabledModels）过滤：combo 原成员由 getComboModels 过滤，
// 但容量适配器池与能力兜底池不经过它，不禁用的话禁用的模型会从适配器/兜底池回流。
function withoutGloballyDisabled(models, globalDisabledByProvider) {
  const list = Array.isArray(models) ? models : [];
  if (!globalDisabledByProvider) return list;
  return list.filter((model) => !isModelGloballyDisabled(model, globalDisabledByProvider));
}

// 硬能力集合：请求带图/PDF/音频/视频时，不具备对应能力的模型不能作为候选，
// 否则会先撞上游 404（No endpoints found that support image input）再降级。
const HARD_CAPABILITIES = new Set(["vision", "pdf", "audioInput", "videoInput"]);

// 请求体字节数缓存：同一请求会在多个候选上重复计算，WeakMap 避免反复 JSON.stringify 600KB+ 正文。
const bodyBytesCache = new WeakMap();
function requestBodyBytes(body) {
  if (!body || typeof body !== "object") return 0;
  const cached = bodyBytesCache.get(body);
  if (cached != null) return cached;
  let bytes = 0;
  try {
    const text = JSON.stringify(body);
    // Node 环境按 UTF-8 字节数计算；中文/图片 base64 不会被低估。
    bytes = typeof Buffer !== "undefined" ? Buffer.byteLength(text) : text.length;
  } catch {
    bytes = 0;
  }
  bodyBytesCache.set(body, bytes);
  return bytes;
}

// 按硬能力过滤候选；全部候选都不具备时 fail-open 保留原列表，避免把请求变成“无可用模型”。
function pruneIncapableModels(models, requiredCapabilities, resolveComboMembers = null) {
  const list = Array.isArray(models) ? models : [];
  const hard = [...(requiredCapabilities || [])].filter((cap) => HARD_CAPABILITIES.has(cap));
  if (!hard.length || list.length <= 1) return list;
  const capable = list.filter((model) => modelSatisfiesCapabilities(model, hard, resolveComboMembers));
  return capable.length ? capable : list;
}

export async function handleChat(request, clientRawRequest = null) {
  return observeSessionResponse(await handleChatRequest(request, clientRawRequest));
}

// 该模型是否还有未过期的 transport 冷却（首字节超时 / 上游排队留下的记录）。
// 冷却窗口还在说明上游刚排过队，首尝试也应改用更短预算；记录不存在时返回 false。
function hasRecentTransportCooldown(modelId, nowMs) {
  // 只查这一个模型，代价是一次内存表读取。
  const inspection = inspectModelRateLimits([modelId], { enabled: true, now: nowMs });
  return (inspection.cooling || []).some((entry) => {
    // 类别为 transport，或来源标记为首字节超时。
    return entry.lastCategory === "transport" || String(entry.source || "").includes("first_byte");
  });
}

/**
 * Resolve the compact-model override written by the CLI-tools dashboard.
 * Only honored on a genuinely-marked Claude Code compaction request: the
 * client tool must be Claude, the endpoint is /v1/messages, the compaction
 * trigger header is present, and (when sent) the request class must say
 * "compaction". Anything else keeps the chat model untouched.
 */
function getClaudeCompactModel({ headers, endpoint }, body) {
  const model = headers?.[CLAUDE_COMPACT_HEADER];
  if (!model || !isValidClaudeCompactModel(model)) return null;
  if (!/^\/(?:api\/)?v1\/(?:v1\/)?messages\/?$/.test(endpoint || "")) return null;
  if (detectClientTool(headers, body) !== "claude") return null;
  if (!CLAUDE_COMPACT_TRIGGERS.includes(headers["x-claude-code-compaction"])) return null;
  const requestClass = headers["x-claude-code-request-class"];
  if (requestClass && requestClass !== "compaction") return null;
  return model.trim();
}

/**
 * 包装单模型处理器，把每次上游尝试写入路由埋点；返回的 Response 状态码用于判定 429。
 */
function withAttemptTrace(trace, handler) {
  return async (...args) => {
    // 第二个参数是本次尝试的模型 ID。
    const attempt = trace?.startAttempt?.(args[1]) || null;
    try {
      // 执行原始处理逻辑。
      const response = await handler(...args);
      // 记录响应状态；流式响应在返回时已确定状态码。
      attempt?.finish?.(response?.status ?? null);
      return response;
    } catch (error) {
      // 异常也写入尝试序列，避免序列缺项。
      attempt?.fail?.(error);
      throw error;
    }
  };
}

/**
 * 在组合/适配器调用结束时写入一次埋点；成功和异常都会收尾。
 */
function finishRoutingTrace(promise, trace, outcome) {
  return Promise.resolve(promise).then(
    (response) => {
      trace?.finish?.({ status: response?.status ?? null, outcome });
      return response;
    },
    (error) => {
      trace?.finish?.({ status: null, outcome: "error", error });
      throw error;
    },
  );
}

/**
 * Handle chat completion request
 * Supports: OpenAI, Claude, Gemini, OpenAI Responses API formats
 * Format detection and translation handled by translator
 */
async function handleChatRequest(request, clientRawRequestInput = null) {
  let clientRawRequest = clientRawRequestInput;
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
  const { model: originalModel, contextMarker: originalMarker } = stripModelContextMarker(body.model);
  if (originalMarker) body.model = originalModel;

  // The compact-model preference is private to this gateway (including on
  // normal turns) — never forward it upstream.
  const compactModel = getClaudeCompactModel(clientRawRequest, body);
  if (clientRawRequest?.headers?.[CLAUDE_COMPACT_HEADER] !== undefined) {
    const headers = { ...clientRawRequest.headers };
    delete headers[CLAUDE_COMPACT_HEADER];
    clientRawRequest = { ...clientRawRequest, headers };
  }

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

  const limitResponse = await checkApiKeyDailyLimit(apiKey, { request, model: originalModel });
  if (limitResponse) return limitResponse;

  // Both the original and the compact target must be authorized BEFORE bypass,
  // combo expansion or credential lookup; an allowed combo grants its members.
  const accessResponse = await checkApiKeyModelAccess(apiKey, originalModel);
  if (accessResponse) return accessResponse;

  const { model: modelStr, contextMarker } = compactModel
    ? stripModelContextMarker(compactModel)
    : { model: originalModel, contextMarker: originalMarker };
  if (modelStr !== originalModel) {
    const compactDenied = await checkApiKeyModelAccess(apiKey, modelStr);
    if (compactDenied) return compactDenied;
    body.model = modelStr;
  }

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

    // ── Hard upper bound on single-request prompt tokens. Evaluated AFTER
    // auto-compaction so oversized conversations get a chance to shrink first.
    // - null / unset (auto): uses the model's contextWindow when larger than
    //   DEFAULT_PROMPT_TOKEN_HARD_LIMIT (200000), otherwise 200000. For combos,
    //   uses the largest member contextWindow so a large-window member is not
    //   prematurely blocked.
    // - 0: disabled.
    // - positive integer: explicit cap applied literally to all models.
    // Skips internal compaction summary calls and fails open on estimation errors.
    const configuredLimit = settings?.promptTokenHardLimit;
    const isInternalCompaction = request?.headers?.get?.(INTERNAL_COMPACTION_HEADER) === "1";
    if (!isInternalCompaction && configuredLimit !== 0) {
      try {
        const fmt = detectChatFormat(clientRawRequest?.endpoint, body);
        if (fmt === "openai" || fmt === "claude") {
          const est = estimateRequestTokens(body, fmt);
          const isAutoMode = configuredLimit === null || configuredLimit === undefined || configuredLimit === "";
          let modelContextWindow = null;
          if (isAutoMode && est > DEFAULT_PROMPT_TOKEN_HARD_LIMIT) {
            try {
              const win = await resolveModelWindow(modelStr, { comboStrategy: "max" });
              modelContextWindow = win?.contextWindow ?? null;
            } catch {
              modelContextWindow = null;
            }
          }
          const { limit: hardLimit, source } = resolvePromptTokenHardLimit({
            configuredLimit,
            modelContextWindow,
          });
          if (hardLimit > 0 && est > hardLimit) {
            log.warn("TOKEN-LIMIT", `rejected ${modelStr}: est ${est} > hardLimit ${hardLimit} (${source})`);
            return new Response(JSON.stringify({
              error: {
                type: "context_length_exceeded",
                message: `Estimated prompt tokens (${est}) exceeds hard limit (${hardLimit}).`,
                estimatedTokens: est,
                hardLimit,
                configuredLimit: configuredLimit ?? null,
                limitSource: source,
              },
            }), { status: 400, headers: { "content-type": "application/json" } });
          }
        }
      } catch (e) {
        // 估算失败时 fail-open（和 autoCompact 保持一致），不能因为启发式工具挂了就拦真请求。
        log.warn("TOKEN-LIMIT", `est failed, skip hard limit: ${e?.message || e}`);
      }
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
    // 全局禁用模型（供应商级）+ 组合级/嵌套子组合禁用模型：
    // 容量适配器池与能力兜底池同样剔除这些模型，并展开嵌套组合用于硬能力判定（issue #258）。
    const globalDisabledByProvider = await loadGlobalDisabledSafe();
    const nestedCtx = await loadNestedComboContext(modelStr, null, globalDisabledByProvider);
    const augmentedModels = filterDisabledComboModels(
      augmentModelsWithCapacityAdapter(comboModels, requiredCapabilities, settings, {
        resolveComboMembers: nestedCtx.resolveComboMembers,
      }),
      nestedCtx.disabledModels,
      globalDisabledByProvider,
    );
    const adapterAdded = augmentedModels.filter((m) => !comboModels.includes(m));
    // Capacity-adapter pool models that can serve the request's capabilities.
    // They join the combo as LAST-RESORT seats (before the first member that
    // cannot read the media): the combo's own capable member keeps its seat, but
    // a failing capable member no longer degrades the request into a
    // media-stripped one (issue #215).
    const rawCapabilityFallbacks = filterDisabledComboModels(
      getCapabilityFallbackModels(requiredCapabilities, settings),
      nestedCtx.disabledModels,
      globalDisabledByProvider,
    );
    // 冷却总开关关闭时不再读取账号锁，避免额外的数据库查询。
    const accountLocks = settings.autoOptimizer?.rateLimitCooldownEnabled === false
      ? []
      : await readAccountLocks(augmentedModels);
    // 读取供应商级额度信号，主候选与能力兜底池都参与 L0 额度过滤。
    // 同时只读一次原始连接行，供影子额度节奏信号复用；读不到时回退原逻辑。
    let shadowConnections = null;
    try {
      const connectionsModule = await import("@/lib/db/index.js");
      const rows = await connectionsModule.getProviderConnections({ isActive: true });
      if (Array.isArray(rows)) shadowConnections = rows;
    } catch {
      shadowConnections = null;
    }
    const quotaSignals = await readProviderQuotaSignals([...new Set([...augmentedModels, ...rawCapabilityFallbacks])], {
      creditBalanceThreshold: settings.autoOptimizer?.creditBalanceThreshold,
      ...(shadowConnections ? { connections: shadowConnections } : {}),
    });
    // 在 router、fusion 与 fallback 之前应用内存中的限流/健康策略。
    const optimized = optimizeCandidates(augmentedModels, {
      settings: settings.autoOptimizer,
      comboName: modelStr,
      kind: "combo",
      adapterModels: adapterAdded,
      accountLocks,
      quotaSignals,
      // 影子额度节奏信号（模型级额度窗口）使用；仅只读，不改变排序。
      connections: shadowConnections || undefined,
      // 会话级软粘性使用（同档近分 tie-break）；已哈希，无原始会话内容。
      routingIdentity,
      internal: optimizerInternal,
      targetCapability: optimizerCapability,
    });
    // 能力兜底池同样经过冷却/凭据/额度过滤与 L2/预测排序，避免已冷却或无凭据模型重新进场。
    const capabilityFallbacks = await prepareCapabilityFallbacks(rawCapabilityFallbacks, {
      settings: settings.autoOptimizer,
      comboName: modelStr,
      quotaSignals,
      nowMs: Date.now(),
    });
    const adapterModels = [...new Set([...adapterAdded, ...capabilityFallbacks])];
    // 完整顺序保留所有可用候选，供首选失败后的 fallback 使用。
    // 带图/PDF/音频/视频的请求先剔除不具备硬能力的候选，避免先撞上游 404 再降级；
    // 全部候选都不具备时 fail-open 保留原列表。
    const rawOptimizedModels = pruneIncapableModels(optimized.models, requiredCapabilities, nestedCtx.resolveComboMembers);
    const optimizedPrimary = pruneIncapableModels(optimized.primary, requiredCapabilities, nestedCtx.resolveComboMembers);
    // 供应商维度轮换：仅对非 fallback 策略（router/round-robin/fusion 等）重排，
    // 豁免 fallback 以严格保持成员顺序、保护长上下文 Prompt 缓存命中率（#261）。
    // 每次请求推进一个供应商整体置顶，内部模型保持 L2 原始排序。
    // 只调一次，避免重复推进 ringIndex。
    const optimizedModels = comboStrategy !== "fallback" && rawOptimizedModels.length > 1
      ? getProviderRotatedModels(rawOptimizedModels, modelStr, log, { strategy: comboStrategy })
      : rawOptimizedModels;
    // router 候选按 L2 顺序取首选集合，不受供应商轮换影响；轮换只决定 fallback 顺序。
    // 若沿用轮换后的顺序，top-K 切片会把高分供应商挤出决策视野（cbcn 0.894 被轮换到第 7 位后不再可见）。
    const availableSet = new Set(optimizedModels);
    let routerCandidates = optimizedPrimary.filter((model) => availableSet.has(model));
    // 高繁忙模型不参与决策模型候选，但必须保留能力覆盖所必需的候选：
    // 只有存在等价能力（vision/pdf/audioInput/videoInput/tools）的稳定候选时才剔除。
    const highBusyModels = new Set((optimized.l2Ranking || []).filter((row) => row.busyLevel === "high").map((row) => row.model));
    if (highBusyModels.size) {
      // 计算能力要求并做边界过滤。
      const selection = selectRouterCandidates({
        candidates: routerCandidates,
        highBusyModels,
        requiredCapabilities,
        hasTools: Array.isArray(body?.tools) && body.tools.length > 0,
      });
      // 使用过滤后的决策候选。
      routerCandidates = selection.candidates;
      // 因能力覆盖被保留的高繁忙模型输出脱敏日志，便于核对没有误剔唯一可用模型。
      if (selection.keptBusy.length) {
        log.info("OPTIMIZER", `Combo "${modelStr}" kept high-busy models for capability coverage: ${selection.keptBusy.join(",")}`);
      }
    }
    // 路由决策埋点：固定 L2 前后候选与 router 候选；尝试序列在执行过程中追加。
    // 只记录模型、分数、状态码与关键设置，不记录请求正文或密钥。
    const routingTrace = createRoutingDecisionTrace({
      requestId: optimized.rateLimitPolicy?.prefilterTraceId || null,
      comboName: modelStr,
      kind: "combo",
      requestedModel: originalModel || modelStr,
      settings: settings.autoOptimizer,
      l2Before: optimized.l2Before || [],
      l2After: optimized.l2Ranking || [],
      routerCandidates: [...routerCandidates],
      // 影子对比（短窗劣化 / 额度节奏）：只记录「若启用会改谁先发」，不改变实际顺序。
      degradationShadow: optimized.degradationShadow || null,
      quotaPaceShadow: optimized.quotaPaceShadow || null,
      // 全冷却兜底会跳过 L2 并恢复全部候选；记录该事实供离线评估区分。
      allCoolingFallback: optimized.rateLimit?.fallbackAllowed === true,
    });
    // 有候选被后置时记录脱敏原因，不打印请求正文。
    if (optimized.excluded?.length) log.info("OPTIMIZER", `Combo "${modelStr}" deprioritized ${optimized.excluded.length} cooling model(s); fallback preserved`);
    // 全部候选处于限流冷却且不允许最后兜底时，不调用 router、fusion 或任何上游模型。
    if (optimized.rateLimitAllCooling) {
      // 前置过滤解释：快速失败也输出摘要，说明“没有请求任何上游”。
      finishTrace(optimized.rateLimitPolicy?.prefilterTraceId, { outcome: "fast_fail", finalStatus: 429 }, log);
      // 埋点同样记录快速失败，保持每次请求都有决策快照。
      routingTrace.finish({ status: HTTP_STATUS.RATE_LIMITED, outcome: "fast_fail" });
      return buildRateLimitCoolingResponse(optimized.rateLimit);
    }

    if (comboStrategy === "fusion") {
      log.info("CHAT", `Combo "${modelStr}" with ${optimizedModels.length} models (strategy: fusion)`);
      return finishRoutingTrace(handleFusionChat({
        body,
        models: optimizedModels,
        handleSingleModel: withAttemptTrace(routingTrace, (b, m, isPanel) => {
          let cleanRawReq = clientRawRequest;
          if (isPanel && clientRawRequest) {
            const { tools, tool_choice, ...cleanBody } = clientRawRequest.body || {};
            cleanRawReq = { ...clientRawRequest, body: cleanBody };
          }
          return handleSingleModelChat(b, m, cleanRawReq, request, apiKey, { routingIdentity: isPanel ? null : routingIdentity, comboLegLabel: m, comboVisited: new Set([modelStr]), comboDepth: 1 });
        }),
        log,
        comboName: modelStr,
        modelRateLimitPolicy: optimized.rateLimitPolicy,
        ruleEngine: optimized.ruleEngine || null,
        judgeModel: comboStrategies[modelStr]?.judgeModel,
        tuning: comboStrategies[modelStr]?.fusionTuning,
      }), routingTrace, "fusion");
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
    // failed / off-catalog / timed-out decision degrades to the optimized
    // fallback order — the advisory call never takes availability down.
    // 首选集合为空说明所有主选模型都在冷却，不再让 router 从空名单中决策；完整 fallback 仍可使用未冷却的后置候选。
    if (comboStrategy === "router" && routerCandidates.length > 0) {
      const routerModel = comboStrategies[modelStr]?.routerModel;
      // 记录路由阶段开始时间，用于计算决策耗时并从首字节预算中扣除。
      const routerStartedAt = Date.now();
      // 能力歧义判定：工具调用或视觉/音频请求必须保留决策模型判断，不直接走 top1。
      const capabilitySet = new Set(Array.from(requiredCapabilities || []));
      // 存在工具或非纯文本能力时视为歧义。
      const hasAmbiguity = (Array.isArray(body?.tools) && body.tools.length > 0)
        || ["vision", "image", "audio", "tts", "transcription"].some((cap) => capabilitySet.has(cap));
      // L2 排序后的分差门控：分差 >= margin 且无歧义时直接选 top1，跳过决策模型调用。
      const gate = evaluateL3Gate({
        candidates: routerCandidates,
        diagnostics: optimized.l2Ranking || [],
        settings: settings.autoOptimizer || {},
        ambiguity: hasAmbiguity,
      });
      // 记录最终选中的模型。
      let picked = null;
      // 记录决策阶段总耗时，供首字节预算扣除。
      let decisionElapsedMs = 0;
      // 记录本次路由来源标签，供日志区分。
      let decisionSource = "margin_gate";
      // 记录降级原因，供日志输出。
      let decisionReason = null;
      // 门控命中时直接使用 top1，不调用决策模型、不写决策记账。
      if (gate.skip) {
        // 直接取门控给出的首选。
        picked = gate.pick;
        // 门控阶段耗时同样计入决策耗时。
        decisionElapsedMs = Math.max(0, Date.now() - routerStartedAt);
        // 输出可解释日志，便于统计决策调用率。
        log.info("CHAT", `Combo "${modelStr}" router margin-gated → ${picked} (source=margin_gate, reason: ${gate.reason}, gap: ${gate.gap === null ? "n/a" : gate.gap.toFixed(3)}, elapsedMs=${decisionElapsedMs})`);
        // 埋点记录来源：未走决策模型，直接由 margin 门控选中。
        routingTrace.set("routerSource", "margin_gate");
        routingTrace.set("routerReason", gate.reason || null);
      } else {
        // 歧义或分差不足时仅喂 top-K 给决策模型；具体走哪条决策路径由决策模式决定。
        const route = await routeComboRequest({
          routerModel,
          body,
          candidates: gate.candidates,
          optimizedModels,
          comboName: modelStr,
          apiKey,
          endpoint: request?.url ? new URL(request.url).pathname : "/v1/chat/completions",
          logTag: "CHAT",
          modelRateLimitPolicy: optimized.rateLimitPolicy,
        });
        // 记录最终选中的模型。
        picked = route?.picked || null;
        // 读取路由返回的实际耗时；缺失时用墙钟兜底。
        decisionElapsedMs = Number.isFinite(Number(route?.elapsedMs))
          ? Number(route.elapsedMs)
          : Math.max(0, Date.now() - routerStartedAt);
        // 记录来源标签：cache_hit / cache_miss / sync_gated / degraded 等。
        decisionSource = route?.source || "degraded";
        // 记录降级原因。
        decisionReason = route?.degradedReason || null;
        // 埋点记录决策来源与降级原因（cache_miss / cache_hit / degraded 等）。
        routingTrace.set("routerSource", decisionSource);
        routingTrace.set("routerReason", decisionReason);
        // 决策路径给出了重排后的候选顺序（失败排除同渠道 / 缓存未命中健康排序），
        // 直接按该顺序走 fallback，决策不再主导本次请求。
        if (route?.ordered?.length && !picked) {
          // 输出可解释日志，区分降级来源与决策耗时。
          log.info("CHAT", `Combo "${modelStr}" router ${decisionSource} → ordered fallback (${route.ordered.length} models, reason=${decisionReason || "degraded"}, elapsedMs=${decisionElapsedMs})`);
          // 用重排后的顺序走 fallback，首个主调用不打决策模型所在渠道；首字节预算扣除决策耗时。
          return finishRoutingTrace(handleComboChat({
            body,
            models: route.ordered,
            handleSingleModel: withCapacityAdapterStripping(
              withAttemptTrace(routingTrace, (b, m, seat) => handleSingleModelChat(b, m, clientRawRequest, request, apiKey, { comboSeat: true, comboLastSeat: seat?.lastSeat === true, comboAttemptIndex: seat?.attemptIndex ?? 0, routingIdentity, comboLegLabel: m, comboVisited: new Set([modelStr]), comboDepth: 1, decisionElapsedMs })),
              adapterModels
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
            capabilityFallbacks,
            resolveComboMembers: nestedCtx.resolveComboMembers,
            rateHeadroom,
          }), routingTrace, "router_degraded");
        }
      }
      if (picked) {
        // 记录 router 最终选择，供离线对比决策模型与繁忙度排序的差异。
        routingTrace.set("routerPicked", picked);
        // 仅在线路经过决策模型时打印 router → 日志；门控跳过已单独记账。
        if (!gate.skip) log.info("CHAT", `Combo "${modelStr}" router ${decisionSource} → ${picked} (elapsedMs=${decisionElapsedMs})`);
        // Chosen member first, everything else keeps the optimized order so a
        // member failure still falls through the rest of the combo.
        const ordered = [picked, ...optimizedModels.filter((m) => m !== picked)];
        return finishRoutingTrace(handleComboChat({
          body,
          models: ordered,
          handleSingleModel: withCapacityAdapterStripping(
            withAttemptTrace(routingTrace, (b, m, seat) => handleSingleModelChat(b, m, clientRawRequest, request, apiKey, { comboSeat: true, comboLastSeat: seat?.lastSeat === true, comboAttemptIndex: seat?.attemptIndex ?? 0, routingIdentity, comboLegLabel: m, comboVisited: new Set([modelStr]), comboDepth: 1, decisionElapsedMs })),
            adapterModels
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
          capabilityFallbacks,
          resolveComboMembers: nestedCtx.resolveComboMembers,
          rateHeadroom,
        }), routingTrace, "router_picked");
      }
      log.info("CHAT", `Combo "${modelStr}" router ${decisionSource} degraded → fallback order (reason=${decisionReason || "degraded"}, elapsedMs=${decisionElapsedMs})`);
      // fall through to the normal handleComboChat below (still using optimizedModels)
    }

    log.info("CHAT", `Combo "${modelStr}" with ${optimizedModels.length} models (strategy: ${comboStrategy}, sticky: ${comboStickyLimit}, window: ${comboStickyWindowMinutes}m)`);
    return finishRoutingTrace(handleComboChat({
      body,
      models: optimizedModels,
      handleSingleModel: withCapacityAdapterStripping(
        withAttemptTrace(routingTrace, (b, m, seat) => handleSingleModelChat(b, m, clientRawRequest, request, apiKey, { comboSeat: true, comboLastSeat: seat?.lastSeat === true, comboAttemptIndex: seat?.attemptIndex ?? 0, routingIdentity, comboLegLabel: m, comboVisited: new Set([modelStr]), comboDepth: 1 })),
        adapterModels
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
      capabilityFallbacks,
      resolveComboMembers: nestedCtx.resolveComboMembers,
      rateHeadroom
    }), routingTrace, "combo");
  }

  // Single model request — may still switch to a capacity-adapter model if the
  // target lacks a capability the request needs (e.g. no vision, request has an image).
  // 适配器池候选同样剔除全局禁用模型（用户直接请求的 modelStr 不受影响）。
  const soloPool = augmentModelsWithCapacityAdapter([modelStr], requiredCapabilities, settings).filter((m) => m !== modelStr);
  const soloAllowedPool = withoutGloballyDisabled(soloPool, await loadGlobalDisabledSafe());
  const soloAugmented = soloAllowedPool.length ? [...soloAllowedPool, modelStr] : [modelStr];
  if (soloAugmented.length > 1) {
    const adapterAdded = soloAugmented.filter((m) => m !== modelStr);
    // 读取适配器候选的供应商级额度信号。
    const quotaSignalsSolo = await readProviderQuotaSignals(soloAugmented, {
      creditBalanceThreshold: settings.autoOptimizer?.creditBalanceThreshold,
    });
    // 单模型触发视觉/音频适配器时，同样在首个候选前应用限流策略。
    const optimizedSolo = optimizeCandidates(soloAugmented, {
      settings: settings.autoOptimizer,
      kind: "adapter",
      quotaSignals: quotaSignalsSolo,
      routingIdentity,
      internal: optimizerInternal,
      targetCapability: optimizerCapability,
    });
    // 适配器路径同样记录 L2 前后候选与实际尝试，便于对比繁忙度是否影响降级。
    const adapterTrace = createRoutingDecisionTrace({
      requestId: optimizedSolo.rateLimitPolicy?.prefilterTraceId || null,
      comboName: modelStr,
      kind: "adapter",
      requestedModel: originalModel || modelStr,
      settings: settings.autoOptimizer,
      l2Before: optimizedSolo.l2Before || [],
      l2After: optimizedSolo.l2Ranking || [],
      routerCandidates: [...(optimizedSolo.primary || optimizedSolo.models || [])],
    });
    // 适配器候选全部冷却时直接返回，不再请求原模型或适配器。
    if (optimizedSolo.rateLimitAllCooling) {
      // 前置过滤解释：适配器路径的快速失败同样留下摘要。
      finishTrace(optimizedSolo.rateLimitPolicy?.prefilterTraceId, { outcome: "fast_fail", finalStatus: 429 }, log);
      // 快速失败也写入决策快照。
      adapterTrace.finish({ status: HTTP_STATUS.RATE_LIMITED, outcome: "fast_fail" });
      return buildRateLimitCoolingResponse(optimizedSolo.rateLimit);
    }
    log.info("CHAT", `Capacity adapter for [${[...requiredCapabilities].join(",")}] on "${modelStr}" → trying ${optimizedSolo.models.join(", ")}`);
    return finishRoutingTrace(handleComboChat({
      body,
      models: optimizedSolo.models,
      handleSingleModel: withCapacityAdapterStripping(
        withAttemptTrace(adapterTrace, (b, m, seat) => handleSingleModelChat(b, m, clientRawRequest, request, apiKey, { comboSeat: true, comboLastSeat: seat?.lastSeat === true, comboAttemptIndex: seat?.attemptIndex ?? 0, routingIdentity, comboLegLabel: m, comboVisited: new Set([modelStr]), comboDepth: 1 })),
        adapterAdded
      ),
      log,
      comboName: modelStr,
      comboStrategy: getActiveAdapterStrategy(requiredCapabilities, settings),
      optimizerDeferredModels: optimizedSolo.excluded?.map((item) => item.model) || [],
      modelRateLimitPolicy: optimizedSolo.rateLimitPolicy,
      ruleEngine: optimizedSolo.ruleEngine || null,
      rateHeadroom,
    }), adapterTrace, "adapter");
  }

  // 普通单模型请求没有 L2/router，仍记录一次尝试序列，保证埋点覆盖完整。
  const soloTrace = createRoutingDecisionTrace({
    comboName: null,
    kind: "solo",
    requestedModel: originalModel || modelStr,
    settings: settings.autoOptimizer,
    l2Before: [],
    l2After: [],
    routerCandidates: [modelStr],
  });
  return finishRoutingTrace(withAttemptTrace(soloTrace, (b, m) => {
    // 半开探测准入：冷却已到期的供应商只放行一个探测请求。
    const probe = acquireProbe(m);
    // 仍在冷却窗口内时返回统一冷却 429，不请求上游。
    if (probe.state === "open") {
      return Promise.resolve(buildRateLimitCoolingResponse({
        cooling: [{ provider: probe.provider, models: [m], expiresAt: probe.expiresAt }],
        earliestExpiresAt: probe.expiresAt,
      }));
    }
    // 半开探测在途时其他并发请求返回 429，等待租约释放。
    if (probe.state === "half_open" && !probe.granted) {
      // 无有效租约时间时给 1 秒兜底。
      const leaseUntil = probe.probeLeaseUntil || Date.now() + 1000;
      return Promise.resolve(buildRateLimitCoolingResponse({
        cooling: [{ provider: probe.provider, models: [m], expiresAt: leaseUntil }],
        earliestExpiresAt: leaseUntil,
      }));
    }
    // 本次持有探测租约时记录凭证，closed 路径保持 null。
    const probeLease = probe.granted ? probe : null;
    // 单模型无其他候选可退，调用前先做一次速率余量准入。
    const admission = rateHeadroom.tryAcquire(m);
    // 本地余量不足时直接返回统一格式 429，不请求上游、不写冷却。
    if (!admission?.ok) {
      // 释放已占用的探测租约，避免名额泄漏。
      if (probeLease) releaseProbeLease(m, { leaseId: probeLease.leaseId });
      // 返回与冷却 429 同结构的响应，等待时间来自分桶窗口。
      return Promise.resolve(buildRateHeadroomResponse({
        retryAfterMs: admission?.retryAfterMs || 1000,
        metric: admission?.metric || null,
        models: [m],
      }));
    }
    // 调用真实单模型处理，并按结果结算半开探测租约。
    return Promise.resolve(handleSingleModelChat(b, m, clientRawRequest, request, apiKey, {
      inferFallback: false,
      routingIdentity,
      requestedModel: contextMarker ? `${modelStr.slice(modelStr.indexOf("/") + 1)}[${contextMarker}]` : null,
    })).then((result) => {
      // 半开探测结算：429 视为探测失败重新打开冷却，其余 HTTP 应答视为恢复。
      if (probeLease) {
        if (!result || result.status === 429) onProbeFailure(m, { leaseId: probeLease.leaseId, model: m });
        else onProbeSuccess(m, { leaseId: probeLease.leaseId, model: m });
      }
      // 透传单模型响应。
      return result;
    }).catch((error) => {
      // 抛错视为探测失败并继续向上抛出。
      if (probeLease) onProbeFailure(m, { leaseId: probeLease.leaseId, model: m });
      throw error;
    }).finally(() => {
      // 仅释放本次占用的并发名额；rpm 窗口计数保留。
      if (admission?.token) rateHeadroom.release(admission.token);
      // 兜底释放探测租约（成功/失败结算后已清空则为空操作）。
      if (probeLease) releaseProbeLease(m, { leaseId: probeLease.leaseId });
    });
  })(body, modelStr), soloTrace, "solo");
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
async function handleSingleModelChat(body, modelStr, clientRawRequest = null, request = null, apiKey = null, { inferFallback = true, requestedModel = null, comboSeat = false, comboLastSeat = false, comboAttemptIndex = 0, routingIdentity = null, comboLegLabel = null, decisionElapsedMs = 0, comboVisited = null, comboDepth = 0 } = {}) {
  const modelInfo = await getModelInfo(modelStr, { inferFallback });
  // 组合递归链上已进入过的组合名：防止 A→B→A 这类自引用组合无限递归。
  const visitedCombos = comboVisited instanceof Set ? new Set(comboVisited) : new Set();

  // If provider is null, this might be a combo name - check and handle
  if (!modelInfo.provider) {
    const comboModels = await getComboModels(modelStr);
    if (comboModels) {
      // 环检测与嵌套深度上限：与上游 comboDispatch.js 的 dispatchComboChat 同一套保护，
      // 本地组合编排不经过 dispatch，得在这里自己拦，否则循环组合会无限递归。
      if (visitedCombos.has(modelStr)) {
        log.warn("COMBO", `Cycle detected for combo "${modelStr}" (chain: ${[...visitedCombos, modelStr].join(" → ")})`);
        return errorResponse(HTTP_STATUS.BAD_REQUEST, `Combo cycle detected: ${[...visitedCombos, modelStr].join(" -> ")}`);
      }
      if (comboDepth >= MAX_COMBO_DEPTH) {
        log.warn("COMBO", `Max combo nesting depth (${MAX_COMBO_DEPTH}) exceeded at "${modelStr}"`);
        return errorResponse(HTTP_STATUS.BAD_REQUEST, `Combo nesting depth limit (${MAX_COMBO_DEPTH}) exceeded at "${modelStr}"`);
      }
      // 当前组合加入递归链，供更深一层继续传播。
      visitedCombos.add(modelStr);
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
      // 全局禁用模型 + 组合级/嵌套子组合禁用模型过滤与顶层一致（issue #258）。
      const globalDisabledByProvider = await loadGlobalDisabledSafe();
      const nestedCtx = await loadNestedComboContext(modelStr, null, globalDisabledByProvider);
      const augmentedModels = filterDisabledComboModels(
        augmentModelsWithCapacityAdapter(comboModels, requiredCapabilities, chatSettings, {
          resolveComboMembers: nestedCtx.resolveComboMembers,
        }),
        nestedCtx.disabledModels,
        globalDisabledByProvider,
      );
      const adapterAdded = augmentedModels.filter((m) => !comboModels.includes(m));
      // Last-resort capable seats from the capacity-adapter pool (issue #215).
      const rawCapabilityFallbacks = filterDisabledComboModels(
        getCapabilityFallbackModels(requiredCapabilities, chatSettings),
        nestedCtx.disabledModels,
        globalDisabledByProvider,
      );
      // 递归进入组合兜底时同样只读聚合账号锁，保持与顶层一致的标注。
      const accountLocks = chatSettings.autoOptimizer?.rateLimitCooldownEnabled === false
        ? []
        : await readAccountLocks(augmentedModels);
      // 递归分支同样读取供应商级额度信号，主候选与能力兜底池都参与 L0 过滤。
      // 同时读取原始连接行供影子额度节奏信号使用；失败时回退原逻辑。
      let shadowConnections = null;
      try {
        const connectionsModule = await import("@/lib/db/index.js");
        const rows = await connectionsModule.getProviderConnections({ isActive: true });
        if (Array.isArray(rows)) shadowConnections = rows;
      } catch {
        shadowConnections = null;
      }
      const quotaSignals = await readProviderQuotaSignals([...new Set([...augmentedModels, ...rawCapabilityFallbacks])], {
        creditBalanceThreshold: chatSettings.autoOptimizer?.creditBalanceThreshold,
        ...(shadowConnections ? { connections: shadowConnections } : {}),
      });
      // 递归进入组合兜底时同样应用优化策略，避免绕过外层候选排序。
      const optimized = optimizeCandidates(augmentedModels, {
        settings: chatSettings.autoOptimizer,
        comboName: modelStr,
        kind: "combo",
        adapterModels: adapterAdded,
        accountLocks,
        quotaSignals,
        connections: shadowConnections || undefined,
        routingIdentity,
        internal: optimizerInternal,
        targetCapability: optimizerCapability,
      });
      // 能力兜底池同样经过冷却/凭据/额度过滤与 L2/预测排序，避免已冷却或无凭据模型重新进场。
      const capabilityFallbacks = await prepareCapabilityFallbacks(rawCapabilityFallbacks, {
        settings: chatSettings.autoOptimizer,
        comboName: modelStr,
        quotaSignals,
        nowMs: Date.now(),
      });
      const adapterModels = [...new Set([...adapterAdded, ...capabilityFallbacks])];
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
            return handleSingleModelChat(b, m, cleanRawReq, request, apiKey, { routingIdentity: isPanel ? null : routingIdentity, comboLegLabel: m, comboVisited: visitedCombos, comboDepth: comboDepth + 1 });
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
          (b, m, seat) => handleSingleModelChat(b, m, clientRawRequest, request, apiKey, { comboSeat: true, comboLastSeat: seat?.lastSeat === true, comboAttemptIndex: seat?.attemptIndex ?? 0, routingIdentity, comboLegLabel: m, comboVisited: visitedCombos, comboDepth: comboDepth + 1 }),
          adapterModels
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
        capabilityFallbacks,
        resolveComboMembers: nestedCtx.resolveComboMembers,
        rateHeadroom
      });
    }
    log.warn("CHAT", "Unknown model", { model: modelStr });
    return errorResponse(
      HTTP_STATUS.BAD_REQUEST,
      `Unknown model: "${modelStr}". It is not in /v1/models — send a provider-prefixed model id from GET /v1/models.`
    );
  }

  const { provider, model } = modelInfo;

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
    const chatSettings = await getSettings();
    const providerThinking = (chatSettings.providerThinking || {})[provider] || null;
    // 首字节预算：上游排队会长时间不回响应头（实测 qd 63s / qdc 61s），
    // 超时中止该次尝试、记模型级短冷却并继续 fallback，避免耗尽整个请求预算。
    // 组合的非首选尝试改用更短预算：排队中的供应商已经用一次超时暴露了自己，
    // 后续候选不再各等满 30s（pw5l3u 曾 4 个候选各 30s、92s 仍无首字节）。
    // 首尝试也吃这个信号：该模型或同 provider 最近 10 分钟超时过（或还有未过期的
    // transport 冷却记录）说明大概率仍在排队，直接用 12s 验证，不再先花 30s。
    // 没有信号的健康模型仍用完整预算；最后一席没有别的候选可切，也用完整预算。
    // 大请求体（带图/长上下文）上游排队更久：按 body 大小放大首字节预算，
    // 避免 12s 预算把 18–47s 才出首字节的可用供应商系统性判死。
    const firstByteBudget = scaleFirstByteBudgetForBody(
      resolveFirstByteBudget(chatSettings.autoOptimizer),
      requestBodyBytes(body),
    );
    const firstByteModelId = `${provider}/${model}`;
    const firstByteRecentlyQueued = hasRecentFirstByteTimeout({
      provider,
      model: firstByteModelId,
      nowMs: Date.now(),
    }) || hasRecentTransportCooldown(firstByteModelId, Date.now());
    // 是否用更短的首字节预算：命中“最近排队”信号，或组合里已经是降级后的候选。
    // 最后一席保留完整预算——没有别的候选可切时，等久一点好过直接失败。
    const shorterFirstByteBudget = !comboLastSeat
      && (firstByteRecentlyQueued || (comboSeat && comboAttemptIndex > 0));
    const firstByteTimeoutMs = shorterFirstByteBudget
      ? firstByteBudget.retryTimeoutMs
      : firstByteBudget.timeoutMs;
    // 决策阶段耗时从首字节预算中扣除，避免慢决策与上游首字节等待叠加。
    const effectiveFirstByteTimeoutMs = deductDecisionElapsedMs(firstByteTimeoutMs, decisionElapsedMs);
    // 本次尝试的起始时刻：供短窗劣化信号采集真实端到端延迟（TTFT 慢速 penalty）。
    const attemptStartedAt = Date.now();
    // 本次尝试的外部中止句柄：首字节预算耗尽时 abort 上游，防止僵尸请求继续跑 120s。
    const attemptAbort = new AbortController();
    // 用 AsyncLocalStorage 把中止信号带给本次请求创建的 streamController；
    // 这样不需要在 chatCore 签名上增加参数（chatCore 在 open-sse 白名单外）。
    const chatPromise = runWithAbortSignal(attemptAbort.signal, async () => handleChatCore({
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
      // 11128 redacted request-shape diagnostic (settings toggle, hot-switchable;
      // env DEBUG_CB_REQUEST_SHAPE=1 also works — see cbRequestShape.js).
      debugCbRequestShape: !!chatSettings.debugCbRequestShape,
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
    }));

    // 只在客户端流式请求上启用首字节预算：非流式响应在 chatCore 内部要等完整正文，
    // 按首字节口径截断会误伤正常的长回答；非流式仍由执行器自身的连接超时兜底。
    let result;
    if (body?.stream === true) {
      const firstByte = await waitForFirstByte(chatPromise, {
        timeoutMs: effectiveFirstByteTimeoutMs,
        // 超时立即中止上游，避免孤儿请求在后台继续消耗配额并触发 120s stall 日志。
        onTimeout: () => attemptAbort.abort(),
      });
      if (firstByte.timedOut) {
        // 同一供应商连续超时升级：第 1 次只冷却该模型；第 2 次起写供应商级、递增冷却，
        // 让本次请求的后续候选和下一个请求都不再各花 30s 等同一个排队供应商。
        const strike = recordFirstByteTimeout(provider, {
          baseCooldownMs: firstByteBudget.cooldownMs,
          nowMs: Date.now(),
          // 同时记录模型级“最近超时”，供下一次请求的首尝试预算判定。
          model: firstByteModelId,
        });
        // 日志：尝试模型、实际等待时长、超时值、连续次数与本次写入的冷却。
        log.warn("CHAT", `first byte timeout · model=${provider}/${model} waited=${firstByte.waitedMs}ms budget=${firstByte.timeoutMs}ms strikes=${strike.strikes} scope=${strike.scope} cooldown=${strike.modelCooldownMs}ms providerCooldown=${strike.providerCooldownMs}ms`);
        // 传输类、模型级短冷却：只跳过该模型，不锁供应商、不按额度耗尽处理，后续 fallback 继续。
        recordRuleCooldown(`${provider}/${model}`, {
          cooldownMs: strike.modelCooldownMs,
          category: "transport",
          status: HTTP_STATUS.GATEWAY_TIMEOUT,
          now: Date.now(),
          source: "first_byte_timeout",
          scope: "model",
          scopeKind: "provider",
        });
        // 供应商级冷却：连续超时说明是整条上游在排队，换模型无用。
        if (strike.providerCooldownMs > 0) {
          recordRuleCooldown(`${provider}/${model}`, {
            cooldownMs: strike.providerCooldownMs,
            category: "transport",
            status: HTTP_STATUS.GATEWAY_TIMEOUT,
            now: Date.now(),
            source: "first_byte_timeout_escalated",
            scope: "provider",
            scopeKind: "provider",
          });
        }
        // 首字节超时视为实际使用中的不可达（timeout），写入可达性评估。
        try {
          // 异步落库不阻塞当前错误响应。
          recordRuntimeFailure({ model: firstByteModelId, status: 408, errorText: "first_byte_timeout", latencyMs: Date.now() - attemptStartedAt });
        } catch {
          // 记录失败忽略。
        }
        // 首字节超时的模型/供应商冷却立即安排落盘：进程重启后仍能整组跳过排队上游。
        scheduleCooldownPersist();
        return errorResponse(
          HTTP_STATUS.GATEWAY_TIMEOUT,
          `first_byte_timeout: ${provider}/${model} 未在 ${firstByte.timeoutMs}ms 内返回首字节（已等待 ${firstByte.waitedMs}ms），已中止该次尝试并继续降级。`,
        );
      }
      result = firstByte.response;
    } else {
      result = await chatPromise;
    }

    // 上游真的回了字节（任何真实 HTTP 状态，含 4xx/5xx）：连续超时计数清零，
    // 一条正常应答就能复位供应商级升级冷却，不会因为历史超时一直锁死。
    // 同时清该模型的“最近超时”记忆；同供应商其它超时过的模型仍保留信号。
    clearFirstByteStrikes(provider, firstByteModelId);

    if (result.success) {
      // 实际请求成功：若最近可达性结论不是 pass，则写入 pass 主动恢复。
      try {
        // 异步记录，不阻塞响应返回。带上真实端到端延迟供短窗劣化信号采集。
        recordRuntimeSuccess({ model: `${provider}/${model}`, latencyMs: Date.now() - attemptStartedAt });
      } catch {
        // 记录失败忽略。
      }
      // 成功 200 也携带限流窗口信号（Retry-After、anthropic-ratelimit-*、账号额度）：
      // 记录到归一化窗口，供下一次请求做前置预测，而不是等 429。
      observeRateLimitResponse({
        provider,
        model,
        accountId: credentials.connectionId,
        status: result.response?.status || 200,
        headers: result.response?.headers,
        accountQuota: credentials,
        policy: chatSettings.autoOptimizer?.rateLimitPrediction,
      });
      if (credentials.commitSession) onSessionResponse(result.response, credentials.commitSession);
      return result.response;
    }

    // 失败响应主动写入可达性评估：限流、封禁、超时、5xx 等都会被标记。
    try {
      // 使用完整模型 ID 记录，供可达性探针与组合生成读取。
      recordRuntimeFailure({
        model: `${provider}/${model}`,
        status: result.status,
        errorText: result.error,
        transport: result.transport === true,
        latencyMs: Date.now() - attemptStartedAt,
      });
    } catch {
      // 记录失败忽略。
    }

    // 失败响应同样采集：错误文本里的等待提示、明确 resetsAtMs 与响应头都会归一成窗口。
    observeRateLimitResponse({
      provider,
      model,
      accountId: credentials.connectionId,
      status: result.status,
      headers: result.response?.headers,
      errorText: result.error,
      resetsAtMs: result.resetsAtMs,
      accountQuota: credentials,
      policy: chatSettings.autoOptimizer?.rateLimitPrediction,
    });

    // #176: classify this account's failure for the seat-level verdict. A
    // transport fault is "executor.execute threw, no bytes back"; anything else
    // is a real HTTP answer (429/500/402/…), which belongs to #91's cooldown.
    if (comboSeat) {
      if (result.transport) seatTransportFaultSeen = true;
      else seatRealHttpSeen = true;
    }

    // Mark account unavailable (auto-calculates cooldown with exponential backoff, or precise resetsAtMs)
    const { shouldFallback, cooldownMs, channelScope, unattributed429, providerCooling } = await markAccountUnavailable(
      credentials.connectionId, result.status, result.error, provider, model, result.resetsAtMs,
      { unattributed429: result.unattributed429 === true },
    );

    if (shouldFallback && providerCooling) {
      // 突发保护（斜率限流）：冷却已由 auth 层写进供应商短冷却账本（8–15s 档），
      // 与流内 200 burst 是同一条记录。这里只快速失败并给出 Retry-After——不写
      // channelBlock，否则同一次 burst 会同时存在 8s 与 60s/10min 两套剩余时间。
      const until = new Date(Date.now() + Math.max(1000, Number(cooldownMs) || 0)).toISOString();
      const human = formatRetryAfter(until);
      log.warn("AUTH", `${provider} | burst protection cooling — aborting account fallback`);
      log.warn("CHAT", `[${provider}/${model}] ${result.error} (burst cooling, ${human})`);
      return unavailableResponse(
        429,
        withRateLimitHint(`[${provider}/${model}] ${result.error}`, provider),
        until,
        human,
      );
    }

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
