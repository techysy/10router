import { randomUUID } from "node:crypto";
import { detectFormat, getTargetFormat, resolveTransport } from "../services/provider.js";
import { translateRequest, needsTranslation } from "../translator/index.js";
import { applyThinking, extractThinking, stripThinkingSuffix } from "../translator/concerns/thinkingUnified.js";
import { FORMATS } from "../translator/formats.js";
import { normalizeClaudePassthrough, anchorClaudeCache } from "../translator/formats/claude.js";
import { createStreamController } from "../utils/streamHandler.js";
import { refreshWithRetry, notifyRefreshFailure } from "../services/tokenRefresh.js";
import { createRequestLogger } from "../utils/requestLogger.js";
import { getModelTargetFormat, getModelSupportedFormats, getModelStrip, getModelUpstreamId, getModelType, PROVIDER_ID_TO_ALIAS } from "../config/providerModels.js";
import { PROVIDERS } from "../config/providers.js";
import { createErrorResult, parseUpstreamError, formatProviderError } from "../utils/error.js";
import { isAccountRiskControlError, isCodeBuddy11128 } from "../services/accountFallback.js";
import { logCbRequestShape } from "../utils/cbRequestShape.js";
import { upstreamResponseHeaders } from "../utils/upstreamHeaders.js";
import { HTTP_STATUS, TOKEN_SAVER_HEADER, COMBO_PROBE_TIMEOUT_MS, FETCH_CONNECT_TIMEOUT_MS } from "../config/runtimeConfig.js";
import { comboProbeBudgetMs } from "../services/comboProbeBudget.js";
import { handleBypassRequest } from "../utils/bypassHandler.js";
import { trackPendingRequest, appendRequestLog, saveRequestDetail } from "@/lib/usageDb.js";
import { getExecutor } from "../executors/index.js";
import { supportsGrokCliReasoningEffort } from "../config/grokCli.js";
import { buildRequestDetail, extractRequestConfig, saveUsageStats } from "./chatCore/requestDetail.js";
import { handleForcedSSEToJson } from "./chatCore/sseToJsonHandler.js";
import { takeRenamedToolNames } from "../utils/opencodeFingerprint.js";
import { handleNonStreamingResponse, translateNonStreamingResponse } from "./chatCore/nonStreamingHandler.js";
import { handleStreamingResponse, buildOnStreamComplete } from "./chatCore/streamingHandler.js";
import { runDirectPreCommitGate } from "./chatCore/directStreamGate.js";
import { DIRECT_STREAM_RETRY_ATTEMPTS, DIRECT_STREAM_RETRY_TIMEOUT_MS } from "../config/runtimeConfig.js";
import { applyStopSequenceGuard, collectStopSequences, StopSequenceGuard } from "../utils/stopSequenceGuard.js";
import { detectClientTool, isNativePassthrough } from "../utils/clientDetector.js";
import { dedupeTools } from "../utils/toolDeduper.js";
import { injectCaveman } from "../rtk/caveman.js";
import { injectPonytail } from "../rtk/ponytail.js";
import { compressMessages, formatRtkLog } from "../rtk/index.js";
import { compressWithHeadroom, formatHeadroomLog, formatHeadroomSizeLog, isHeadroomPhantomSavings } from "../rtk/headroom.js";
import { compressWithPxpipe } from "../rtk/pxpipe.js";
import { getCapabilitiesForModel } from "../providers/capabilities.js";
import { stripUnsupportedModalities } from "../translator/concerns/modality.js";
import { prefetchRemoteImages } from "../translator/concerns/prefetch.js";
import { defaultClaudeToolType, shouldDefaultClaudeToolType, sanitizeToolSchemas, shouldSanitizeToolSchemas } from "../translator/concerns/toolCall.js";
import { resolveSessionId } from "../utils/sessionManager.js";
import { isFreeModel, formatFreeRateLimitMessage } from "../utils/freeModel.js";
import { mountPrivacyRedaction } from "../privacy/index.js";

/**
 * Core chat handler - shared between SSE and Worker
 * @param {object} options.body - Request body
 * @param {object} options.modelInfo - { provider, model }
 * @param {object} options.credentials - Provider credentials
 * @param {string} options.sourceFormatOverride - Override detected source format (e.g. "openai-responses")
 */
/**
 * Remove translator-internal continuity fields from the outbound upstream
 * body. The Responses→Chat request translator stashes reasoning
 * `encrypted_content` on assistant messages so a later openai→responses
 * round-trip can restore the store=false continuity blob; that stash must
 * never reach an upstream provider. Chat-native proxies reject the unknown
 * assistant-message field and answer every turn with a literal "400" body
 * (observed with multi-turn Codex sessions via OpenAI-compatible nodes).
 */
export function stripContinuityFields(body) {
  if (!body || !Array.isArray(body.messages)) return body;
  for (const msg of body.messages) {
    if (msg && typeof msg === "object") {
      delete msg.encrypted_content;
      delete msg.reasoning_encrypted_content;
    }
  }
  return body;
}

// `comboProbe` (#176): this call is ONE SEAT of a combo rotation, not a
// stand-alone delivery. It shortens the connect budget to COMBO_PROBE_TIMEOUT_MS
// and disables the in-executor transport-retry ladder — the seat loop IS the
// retry, so re-posting to a dead upstream inside a seat multiplies the handoff
// latency (measured worst case ~249s on 60s + 3×(60s+3s)). It also flags a
// no-response-at-all failure with `transport` so the combo member breaker can
// count it. Direct (non-combo) requests never set it: their delivery window,
// retry ladder and error shape are untouched.
/**
 * Peek at a 403 upstream body without consuming it, to decide whether the
 * response is an account-level business block (token is valid — skip refresh).
 * Reads at most 4KB from a clone; a body that fails to read is treated as not
 * a business block, so genuine 403 auth failures still get their refresh.
 */
async function isBusinessBlock403(response) {
  if (!response || response.status !== HTTP_STATUS.FORBIDDEN) return false;
  try {
    const text = await response.clone().text();
    return isAccountRiskControlError(HTTP_STATUS.FORBIDDEN, text);
  } catch {
    return false;
  }
}

export async function handleChatCore({ body, modelInfo, credentials, log, onCredentialsRefreshed, onCredentialsRefreshFailed, onRequestSuccess, onCompletedResponse, onDisconnect, clientRawRequest, connectionId, userAgent, apiKey, ccFilterNaming, rtkEnabled, headroomEnabled, headroomUrl, headroomCompressUserMessages, cavemanEnabled, cavemanLevel, ponytailEnabled, ponytailLevel, pxpipeEnabled, pxpipeMinChars, pxpipeTimeoutMs, pxpipeTransform, onPxpipeEvent, sourceFormatOverride, providerThinking, debugCbRequestShape = false, comboProbe = false, comboLastSeat = false, comboLegLabel = null }) {
  // Preprocessing and translators mutate nested messages, tool results and
  // media blocks. Each attempt owns its body so a failed model/account cannot
  // strip input from the next fallback (or another parallel fusion attempt).
  body = structuredClone(body);
  const { provider, model } = modelInfo;
  // Executors and credential helpers (e.g. qoderModels.js) branch on
  // credentials.provider to pick the right upstream deployment (cn vs global).
  // getProviderCredentials() doesn't carry it, so inject it here.
  if (credentials && !credentials.provider) credentials.provider = provider;
  const requestStartTime = Date.now();
  // Stable per-session color so all lines of one CLI conversation share a tag
  const sessionSeed = (() => {
    try {
      return resolveSessionId({ headers: clientRawRequest?.headers, body, connectionId, scope: provider });
    } catch {
      return connectionId || "";
    }
  })();
  const reqTag = log?.tagForSession ? log.tagForSession(sessionSeed) : (log?.nextTag ? log.nextTag() : "");

  const sourceFormat = sourceFormatOverride || detectFormat(body);

  // Check for bypass patterns (warmup, skip, cc naming)
  const bypassResponse = handleBypassRequest(body, model, userAgent, ccFilterNaming);
  if (bypassResponse) return bypassResponse;

  const alias = PROVIDER_ID_TO_ALIAS[provider] || provider;
  const modelTargetFormat = getModelTargetFormat(alias, model);
  // Multi-endpoint providers: pick transport matching sourceFormat → zero translation.
  // Per-model guard: only use the transport when the model declares support for that
  // sourceFormat — opencode-go models differ in endpoint support (kimi/glm only do
  // /chat/completions), so without this guard a claude-format request would wrongly
  // route kimi to /messages.
  const modelSupportedFormats = getModelSupportedFormats(alias, model);
  const runtimeTransport = resolveTransport(provider, sourceFormat);
  // Per-model guard: when a model declares supportedFormats, only use the
  // sourceFormat-matched transport if that format is declared (opencode-go models
  // differ — kimi/glm only do /chat/completions). Undeclared models keep the
  // upstream default (use the transport), preserving behavior for glm/deepseek/...
  const useTransport = (!modelSupportedFormats || modelSupportedFormats.includes(sourceFormat)) ? runtimeTransport : null;
  const targetFormat = modelTargetFormat || useTransport?.format || getTargetFormat(provider, credentials);
  if (useTransport && credentials) credentials.runtimeTransport = useTransport;
  // Translated request: the model's declarations excluded the sourceFormat, so the
  // body gets translated to targetFormat — point runtimeTransport at the TARGET
  // format's endpoint too, or the translated body lands on the sourceFormat baseUrl
  // (opencode-go responses-only ids: a responses-format body sent to /chat/completions
  // → upstream 400 ModelProtocolUnsupported). Models without a registry targetFormat
  // (chat-only ids) stay on the default endpoint, which is their correct one.
  if (!useTransport && modelTargetFormat && credentials) {
    const translatedTransport = resolveTransport(provider, targetFormat);
    if (translatedTransport) credentials.runtimeTransport = translatedTransport;
  }
  const stripList = getModelStrip(alias, model);
  const upstreamModel = getModelUpstreamId(alias, model);

  // Inject provider-level thinking config override (only if client hasn't set)
  // on/off → extended type (body.thinking), none/low/medium/high → effort type (body.reasoning_effort)
  if (providerThinking?.mode && providerThinking.mode !== "auto") {
    const mode = providerThinking.mode;
    if (mode === "on" && !body.thinking) {
      console.log("Injecting provider-level thinking config override: on");
      body = { ...body, thinking: { type: "enabled", budget_tokens: 10000 } };
    } else if (mode === "off" && !body.thinking) {
      body = { ...body, thinking: { type: "disabled" } };
    } else if (!body.reasoning_effort) {
      body = { ...body, reasoning_effort: mode };
    }
  }

  const clientRequestedStreaming = body.stream === true || sourceFormat === FORMATS.ANTIGRAVITY || sourceFormat === FORMATS.GEMINI || sourceFormat === FORMATS.GEMINI_CLI;
  const providerRequiresStreaming = PROVIDERS[provider]?.forceStream === true;

  // Accept header, parsed before defaulting. SDKs and curl send `*/*`, so it can
  // only ever be an explicit opt-in/out: `text/event-stream` alone asks for SSE,
  // while `application/json, text/event-stream` together is the OpenAI/Vercel AI
  // SDK non-stream signature and means JSON.
  const acceptHeader = (clientRawRequest?.headers?.accept || "").toLowerCase();
  const clientPrefersJson = acceptHeader.includes("application/json");
  const clientPrefersSSE = acceptHeader.includes("text/event-stream");

  // Spec default: an omitted `stream` field means a plain JSON response — OpenAI
  // Chat Completions and Anthropic Messages both define it that way (#4). Stream
  // only when the client asked (explicit stream:true, a stream-only source
  // format, or a pure SSE Accept opt-in) or when the provider only implements
  // streaming (drained back into a JSON body downstream when the client
  // didn't ask — see the !clientRequestedStreaming branch).
  let stream =
    providerRequiresStreaming ||
    clientRequestedStreaming ||
    (clientPrefersSSE && !clientPrefersJson && body.stream !== false);

  // Image generation models require non-streaming (Google v1internal:generateContent)
  const modelType = getModelType(alias, model);
  const isImageGenModel = modelType === "imageGen" || /image|imagen|image-generation/i.test(model);
  if (isImageGenModel && (provider === "antigravity" || provider === "gemini-cli")) {
    stream = false;
  }

  // DeepSeek-TUI: interactive TUI panel sends stream:true and needs SSE.
  // Non-interactive mode (-p flag) sends without stream and can't parse SSE.
  // Only force non-streaming when client didn't explicitly request it.
  const detectedTool = detectClientTool(clientRawRequest?.headers || {}, body);
  if (detectedTool === "deepseek-tui" && body.stream !== true) stream = false;

  // An explicit JSON-only Accept still downgrades the stream-only source formats
  // above (AI SDK compatibility) — same behavior as before the spec-default fix.
  if (clientPrefersJson && !clientPrefersSSE && body.stream !== true && !providerRequiresStreaming) {
    stream = false;
  }

  const reqLogger = await createRequestLogger(sourceFormat, targetFormat, model);
  if (clientRawRequest) reqLogger.logClientRawRequest(clientRawRequest.endpoint, clientRawRequest.body, clientRawRequest.headers);
  reqLogger.logRawRequest(body);
  log?.debug?.("FORMAT", `${sourceFormat} → ${targetFormat} | stream=${stream}`);

  // Native passthrough: CLI tool and provider are the same ecosystem
  // Skip all translation/normalization — only model and Bearer are swapped
  const clientTool = detectClientTool(clientRawRequest?.headers || {}, body);
  const passthrough = isNativePassthrough(clientTool, provider);

  // ── Privacy redaction (issue #90): per-connection opt-in, off by default ──
  // Mounted BEFORE translation (passthrough included) so placeholders ride
  // through every translator unchanged. mountPrivacyRedaction works on a DEEP
  // COPY so the caller's body stays pristine: chat.js retries the same body
  // on the next account attempt, and a trusted channel must never receive
  // placeholders minted for a failed untrusted one. Fail-open: any error
  // skips redaction and returns the original body untouched.
  let privacyCtx = null;
  ({ body, privacyCtx } = await mountPrivacyRedaction(body, credentials, (e) =>
    log?.debug?.("PRIVACY", `redaction skipped: ${e?.message || e}`),
  ));

  // Expose raw client headers to translators/executors for session-id resolution
  if (credentials) credentials.rawHeaders = clientRawRequest?.headers || {};

  // Auto-strip media blocks the model can't read (vision/audio/pdf) before translation.
  if (!passthrough) {
    const caps = getCapabilitiesForModel(provider, model);
    if (stripUnsupportedModalities(body, sourceFormat, caps)) {
      log?.debug?.("MODALITY", `stripped unsupported media for ${provider}/${model}`);
    }
    // Convert remote image URLs to base64 for targets that can't fetch URLs.
    try {
      const n = await prefetchRemoteImages(body, sourceFormat, targetFormat, { signal: undefined });
      if (n > 0) log?.debug?.("MODALITY", `prefetched ${n} remote image(s) for ${targetFormat}`);
    } catch (e) { log?.warn?.("MODALITY", `image prefetch failed: ${e.message}`); }
  }

  let translatedBody;
  let toolNameMap;
  let customToolNames;
  if (passthrough) {
    log?.debug?.("PASSTHROUGH", `${clientTool} → ${provider} | native lossless`);
    translatedBody = { ...body, model: stripThinkingSuffix(upstreamModel) };
    if (provider === "codex") {
      const suffixThinking = {};
      applyThinking(sourceFormat, upstreamModel, suffixThinking, provider);
      if (suffixThinking.reasoning_effort) {
        const reasoning = translatedBody.reasoning;
        translatedBody.reasoning = {
          ...(reasoning && typeof reasoning === "object" && !Array.isArray(reasoning) ? reasoning : {}),
          effort: suffixThinking.reasoning_effort,
        };
        delete translatedBody.reasoning_effort;
      }
    }
    // Normalize newer Cowork/CC beta shapes (adaptive thinking, mid-conversation system) the API rejects
    if (clientTool === "claude") normalizeClaudePassthrough(translatedBody, translatedBody.model);
  } else {
    translatedBody = translateRequest(sourceFormat, targetFormat, upstreamModel, body, stream, credentials, provider, reqLogger, stripList, connectionId, clientTool);
    if (!translatedBody) {
      trackPendingRequest(model, provider, connectionId, false, true);
      return createErrorResult(HTTP_STATUS.BAD_REQUEST, `Failed to translate request for ${sourceFormat} → ${targetFormat}`);
    }
    toolNameMap = translatedBody._toolNameMap;
    delete translatedBody._toolNameMap;
    customToolNames = translatedBody._customToolNames;
    delete translatedBody._customToolNames;
    translatedBody.model = stripThinkingSuffix(upstreamModel);
    stripContinuityFields(translatedBody);
  }

  // 工具归一化：MCP 等价内置工具去重（Claude 客户端）+ DeepSeek 模型同名工具
  // 去重（上游对所有端点上的重复工具名稳定报 400 "Tool names must be unique"）。
  if (Array.isArray(translatedBody.tools)) {
    const { tools: deduped, stripped } = dedupeTools(translatedBody.tools, { clientTool, model });
    if (stripped.length > 0) {
      translatedBody.tools = deduped;
      log?.debug?.("TOOLDEDUP", `stripped ${stripped.length}: ${stripped.slice(0, 3).join(", ")}${stripped.length > 3 ? "..." : ""}`);
    }
  }

  // Token savers: applied at the final body just before dispatch
  // Covers both passthrough (source shape) and translated (target shape) flows
  const finalFormat = passthrough ? sourceFormat : targetFormat;

  // Request line: one correlated summary (fmt + thinking + counts + account)
  if (log?.line) {
    const clientModel = clientRawRequest?.body?.model || `${provider}/${model}`;
    const msgN = translatedBody.messages?.length || translatedBody.input?.length || translatedBody.contents?.length || body.messages?.length || body.input?.length || 0;
    const toolN = translatedBody.tools?.length || body.tools?.length || 0;
    const fmtStr = passthrough ? `FMT: ${sourceFormat} (passthrough)` : `FMT: ${sourceFormat}→${targetFormat}`;
    const showThinking = provider !== "grok-cli" || supportsGrokCliReasoningEffort(model);
    const think = showThinking ? log.fmtThink?.(extractThinking(translatedBody)) : null;
    const acc = credentials?.connectionName || credentials?.connectionId?.slice(0, 8) || "-";
    const parts = [
      `POST ${clientModel} → ${provider}/${model}`,
      fmtStr,
      stream ? "STREAM" : "JSON",
      `${msgN} MSG`,
    ];
    if (toolN) parts.push(`${toolN} TOOL`);
    if (think) parts.push(`THINK:${think}`);
    parts.push(`ACC:${acc}`);
    if (privacyCtx?.stats?.redacted) parts.push(`PRIV:${privacyCtx.stats.redacted}`);
    log.line(reqTag, "▶", parts.join(" · "));
  }

  // TTS models don't support tool messages/function calling
  if (getModelType(alias, model) === "tts" && translatedBody.messages) {
    translatedBody.messages = translatedBody.messages.filter(msg => msg.role !== "tool");
    delete translatedBody.tools;
  }

  // Claude-format tools: a few strict gateways reject the legacy typeless tool shape, so only
  // those that declare the quirk get the explicit `type: "custom"`. Stamping it on every
  // Claude-format request breaks the opposite kind of endpoint — DeepSeek's Anthropic surface
  // 400s with "unknown variant `custom`" and clients saw a persistent 503 (#3905).
  if (shouldDefaultClaudeToolType(provider, finalFormat, translatedBody.tools, PROVIDERS)) {
    translatedBody.tools = defaultClaudeToolType(translatedBody.tools);
  }

  // Strict-gateway tool-schema downgrade (issue #27): cbcn answers 400/11129
  // for any tool whose ROOT `parameters` is not a concrete type:"object"
  // (root anyOf/oneOf/allOf/$ref/type-array/missing-type). Only providers that
  // declare the `sanitizeToolSchema` quirk get it — nested schemas are left
  // untouched, so valid tools pass through unchanged. Fixes OpenClaw and ZCode
  // auto-generated toolsets that route through cbcn.
  if (shouldSanitizeToolSchemas(provider, translatedBody.tools, PROVIDERS)) {
    translatedBody.tools = sanitizeToolSchemas(translatedBody.tools);
  }

  // Per-request opt-out: client can bypass all token savers via header
  const tokenSaverEnabled = clientRawRequest?.headers?.[TOKEN_SAVER_HEADER]?.toLowerCase() !== "off";

  // RTK: compress tool_result content
  const rtkStats = compressMessages(translatedBody, tokenSaverEnabled && rtkEnabled);
  const rtkLine = formatRtkLog(rtkStats);
  if (rtkLine) console.log(rtkLine);

  // Headroom: optional external proxy compression; fail open if proxy is absent.
  const headroomDiagnostics = {};
  const headroomStats = await compressWithHeadroom(translatedBody, { enabled: tokenSaverEnabled && headroomEnabled, url: headroomUrl, model: upstreamModel, format: finalFormat, compressUserMessages: headroomCompressUserMessages, diagnostics: headroomDiagnostics });
  const headroomLine = formatHeadroomLog(headroomStats);
  const headroomSizeLine = formatHeadroomSizeLog(headroomDiagnostics);
  if (headroomLine) {
    log?.info?.("HEADROOM", `${headroomLine}${headroomSizeLine ? ` | ${headroomSizeLine}` : ""}`);
    if (isHeadroomPhantomSavings(headroomStats, headroomDiagnostics)) {
      log?.warn?.("HEADROOM", `reported token delta, but messages and outbound JSON shrank <5% | ${formatHeadroomSizeLog(headroomDiagnostics)}`);
    }
  } else if (tokenSaverEnabled && headroomEnabled) log?.warn?.("HEADROOM", `skipped: ${headroomDiagnostics.reason || "compression unavailable"}${headroomDiagnostics.endpoint ? ` (${headroomDiagnostics.endpoint})` : ""}`);

  // Token-saver flags accumulator for the single "⚙" log line below.
  const xf = [];

  // Caveman: inject terse-style system prompt
  if (tokenSaverEnabled && cavemanEnabled && cavemanLevel) {
    injectCaveman(translatedBody, finalFormat, cavemanLevel);
    xf.push(`CAVEMAN:${cavemanLevel}`);
  }

  // Ponytail: inject lazy-senior-dev system prompt
  if (tokenSaverEnabled && ponytailEnabled && ponytailLevel) {
    injectPonytail(translatedBody, finalFormat, ponytailLevel);
    xf.push(`PONYTAIL:${ponytailLevel}`);
  }

  // PXPIPE: image bulky context (Claude-format bodies only), last saver before dispatch
  let pxpipeSummary = null;
  if (pxpipeEnabled) {
    const pxpipeResult = await compressWithPxpipe(translatedBody, {
      enabled: true, format: finalFormat, model: upstreamModel,
      minChars: pxpipeMinChars, timeoutMs: pxpipeTimeoutMs, transform: pxpipeTransform,
    });
    pxpipeSummary = pxpipeResult.summary;
    if (pxpipeResult.body) translatedBody = pxpipeResult.body;
    if (pxpipeSummary?.applied) xf.push(`PXPIPE:${pxpipeSummary.imageCount}img`);
    try { onPxpipeEvent?.({ provider, model, ...pxpipeSummary }); } catch { /* stats must not break requests */ }
  }

  if (xf.length && log?.line) log.line(reqTag, "⚙", xf.join(" · "));

  // Pin cache breakpoints to the final body — every saver above can reshape
  // system/tools/messages, and a stale anchor costs a full prefix rewrite.
  if (passthrough && clientTool === "claude") anchorClaudeCache(translatedBody);

  const executor = getExecutor(provider);
  trackPendingRequest(model, provider, connectionId, true);
  appendRequestLog({ model, provider, connectionId, status: "PENDING" }).catch(() => { });

  const msgCount = translatedBody.messages?.length || translatedBody.input?.length || translatedBody.contents?.length || translatedBody.request?.contents?.length || 0;
  log?.debug?.("REQUEST", `${provider.toUpperCase()} | ${model} | ${msgCount} msgs`);

  const streamController = createStreamController({
    onDisconnect: (reason) => {
      trackPendingRequest(model, provider, connectionId, false);
      if (onDisconnect) onDisconnect(reason);
    },
    onError: () => trackPendingRequest(model, provider, connectionId, false),
    log, provider, model, reqTag
  });

  let proxyFallbackWarning = null;
  // Issue #76: 不可直连渠道(Google cloudcode 等)默认 strictProxy——代理失败时
  // 立即抛错交给上层多账号/Combo 顺位接力,而不是回退直连被静默丢包死等数百秒。
  // 连接上显式设置过 strictProxy(true/false 都算)时以用户为准。
  const connectionStrictProxy = credentials?.providerSpecificData?.strictProxy;
  const proxyOptions = {
    connectionProxyEnabled: credentials?.providerSpecificData?.connectionProxyEnabled === true,
    connectionProxyUrl: credentials?.providerSpecificData?.connectionProxyUrl || "",
    connectionNoProxy: credentials?.providerSpecificData?.connectionNoProxy || "",
    vercelRelayUrl: credentials?.providerSpecificData?.vercelRelayUrl || "",
    strictProxy: connectionStrictProxy ?? (PROVIDERS[provider]?.strictProxy === true),
    onProxyFallback: (err) => {
      proxyFallbackWarning = `Proxy failed (${err?.message || err}); fell back to direct connection`;
      log?.warn?.("PROXY", `${provider.toUpperCase()} | ${model} | ⚠️ ${proxyFallbackWarning}`);
    },
  };

  if (proxyOptions.vercelRelayUrl) {
    const connectionName = credentials?.connectionName || credentials?.connectionId || "unknown";
    const poolId = credentials?.providerSpecificData?.connectionProxyPoolId || "none";
    log?.info?.("PROXY", `${provider.toUpperCase()} | ${model} | conn=${connectionName} | pool=${poolId} | vercel-relay=${proxyOptions.vercelRelayUrl}`);
  } else if (proxyOptions.connectionProxyEnabled && proxyOptions.connectionProxyUrl) {
    let maskedProxyUrl = proxyOptions.connectionProxyUrl;
    try {
      const parsed = new URL(proxyOptions.connectionProxyUrl);
      const host = parsed.hostname || "";
      const port = parsed.port ? `:${parsed.port}` : "";
      const protocol = parsed.protocol || "http:";
      maskedProxyUrl = `${protocol}//${host}${port}`;
    } catch {
      // Keep raw if URL parsing fails
    }

    const poolId = credentials?.providerSpecificData?.connectionProxyPoolId || "none";
    const connectionName = credentials?.connectionName || credentials?.connectionId || "unknown";
    log?.info?.("PROXY", `${provider.toUpperCase()} | ${model} | conn=${connectionName} | pool=${poolId} | url=${maskedProxyUrl}`);
  }

  if (proxyOptions.connectionProxyEnabled && proxyOptions.connectionNoProxy) {
    const connectionName = credentials?.connectionName || credentials?.connectionId || "unknown";
    log?.debug?.("PROXY", `${provider.toUpperCase()} | ${model} | conn=${connectionName} | no_proxy=${proxyOptions.connectionNoProxy}`);
  }

  // Execute request
  let providerResponse, providerUrl, providerHeaders, finalBody;
  // Most executors return their registry format. Cursor AgentService is an
  // exception: it is decoded by the executor into OpenAI-compatible output.
  let providerResponseFormat = targetFormat;
  // #176: a combo seat gets the short probe budget and no in-executor transport
  // ladder. Both execute() call sites below use it, so the post-refresh retry
  // can't silently restore the full delivery window.
  // Parity fix: the budget scales with the upstream body (prefill) and the last
  // seat gets the direct budget — see comboProbeBudgetMs.
  let probeOpts = {};
  if (comboProbe) {
    let bodyBytes = 0;
    try { bodyBytes = Buffer.byteLength(JSON.stringify(translatedBody) || ""); } catch { bodyBytes = 0; }
    const timeoutMsOverride = comboProbeBudgetMs({ bodyBytes, lastSeat: comboLastSeat, directBudgetMs: executor?.config?.timeoutMs || FETCH_CONNECT_TIMEOUT_MS });
    // Last seat: no override and the normal retry ladder — identical to a direct call.
    probeOpts = timeoutMsOverride ? { timeoutMsOverride, noTransportRetry: true } : {};
    log?.debug?.("COMBO", `probe budget ${timeoutMsOverride || "direct"}${timeoutMsOverride ? "ms" : ""} · body=${bodyBytes}B${comboLastSeat ? " · last seat" : ""}`);
  }
  try {
    const result = await executor.execute({ model, body: translatedBody, stream, credentials, providerSessionId: sessionSeed, clientTool, signal: streamController.signal, log, proxyOptions, onCredentialsRefreshed, ...probeOpts });
    providerResponse = result.response;
    providerUrl = result.url;
    providerHeaders = result.headers;
    finalBody = result.transformedBody;
    providerResponseFormat = result.responseFormat || targetFormat;
    // OpenCode free-tier fingerprinting may rename the client's own bash/glob/
    // grep/read case variants to the canonical lowercase spelling. Those renames
    // must decloak on the way back, exactly like the Claude cloak map.
    const renamedToolNames = takeRenamedToolNames(translatedBody);
    if (renamedToolNames?.size) {
      toolNameMap = new Map([...(toolNameMap || []), ...renamedToolNames]);
    }
    reqLogger.logTargetRequest(providerUrl, providerHeaders, finalBody);
  } catch (error) {
    trackPendingRequest(model, provider, connectionId, false, true);
    appendRequestLog({ model, provider, connectionId, status: `FAILED ${error.name === "AbortError" ? 499 : HTTP_STATUS.BAD_GATEWAY}` }).catch(() => { });
    saveRequestDetail(buildRequestDetail({
      provider, model, connectionId,
      latency: { ttft: 0, total: Date.now() - requestStartTime },
      tokens: { prompt_tokens: 0, completion_tokens: 0 },
      request: extractRequestConfig(body, stream),
      providerRequest: translatedBody || null,
      response: { error: error.message || String(error), status: error.name === "AbortError" ? 499 : 502, thinking: null },
      pxpipe: pxpipeSummary,
      status: "error"
    })).catch(() => { });

    if (error.name === "AbortError") {
      streamController.handleError(error);
      return createErrorResult(499, "Request aborted");
    }
    const errMsg = formatProviderError(error, provider, model, HTTP_STATUS.BAD_GATEWAY);
    if (log?.errorLine) {
      log.errorLine(reqTag, "✗", `ERROR 502 · ${provider}/${model} · ${Date.now() - requestStartTime}ms\n    ${errMsg}${error.stack ? `\n    ${error.stack}` : ""}`);
    }
    // #176: reaching here means executor.execute threw — no HTTP response was
    // ever received (a real upstream 502 body comes back as a response object and
    // goes through parseUpstreamError, NOT this catch). That is a TRANSPORT fault,
    // and on a combo seat it is what the member breaker counts. A client
    // disconnect is excluded (it took the 499 branch above, and its name is
    // AbortError); only a genuine upstream non-answer flags here. Direct requests
    // never set comboProbe, so their error shape is byte-for-byte unchanged.
    return createErrorResult(HTTP_STATUS.BAD_GATEWAY, errMsg, null, null, { transport: comboProbe && error.name !== "AbortError" });
  }

  // Handle 401/403 - try token refresh (skip for noAuth providers).
  // Exception: an account-level business block (e.g. CodeBuddy 403 [11140]
  // "request illegal") is NOT an auth expiry — the token is fine, so the 3x
  // refreshWithRetry would only burn ~3.5s and log a misleading
  // "TOKEN_REFRESH All 3 retry attempts failed" before the same 403 falls into
  // account fallback. Peek at the body (clone — the response must stay
  // unread for parseUpstreamError below) and skip the refresh for those.
  if (!executor.noAuth && (providerResponse.status === HTTP_STATUS.UNAUTHORIZED || providerResponse.status === HTTP_STATUS.FORBIDDEN)
    && !(await isBusinessBlock403(providerResponse))) {
    try {
      // Mutate credentials after each successful refresh: rotating refresh_token
      // providers (xAI/grok-cli) issue a new RT on every refresh; without this,
      // refreshWithRetry's 2nd/3rd attempt reuses the already-consumed RT →
      // invalid_grant → auth_failed retryable=false.
      const newCredentials = await refreshWithRetry(async () => {
        const result = await executor.refreshCredentials(credentials, log, proxyOptions);
        if (result?.refreshToken && result.refreshToken !== credentials.refreshToken) {
          if (result.accessToken) credentials.accessToken = result.accessToken;
          credentials.refreshToken = result.refreshToken;
        }
        return result;
      }, 3, log);
      if (newCredentials?.accessToken || newCredentials?.copilotToken || newCredentials?.apiKey) {
        if (log?.line) log.line(reqTag, "🔑", `TOKEN REFRESHED · ${provider}/${model}`);
        Object.assign(credentials, newCredentials);
        if (onCredentialsRefreshed) {
          // Deliberately not wrapped: a rotated refresh token that could not be
          // persisted must stop the request (see CredentialPersistError). Any
          // other failure is warned about and ignored by the helper itself.
          await onCredentialsRefreshed(newCredentials);
        }
        try {
          const retryResult = await executor.execute({ model, body: translatedBody, stream, credentials, providerSessionId: sessionSeed, clientTool, signal: streamController.signal, log, proxyOptions, onCredentialsRefreshed, ...probeOpts });
          // Take the retry's outcome even when it is NOT ok. Keeping the original
          // 401 in that case told the client to re-check an API key when the real
          // problem was a 429/500 on the retry, and markAccountUnavailable scored
          // it as an auth failure (2-minute model lock) instead of the backoff the
          // new response deserved — wrong error to the caller, wrong fallback for
          // every account behind this one.
          providerResponse = retryResult.response;
          providerUrl = retryResult.url;
          providerResponseFormat = retryResult.responseFormat || targetFormat;
        } catch (e) {
          // No response came back at all — the original one is all we have.
          log?.warn?.("TOKEN", `${provider.toUpperCase()} | retry after refresh failed: ${e.message}`);
        }
      } else {
        log?.warn?.("TOKEN", `${provider.toUpperCase()} | refresh failed`);
        // Permanent failure (invalid_grant / refresh_token_reused): tell the app
        // side to mark the account needs-re-auth. Transient misses stay silent —
        // the 401 below is already the fallback trigger.
        await notifyRefreshFailure(newCredentials, onCredentialsRefreshFailed, log);
      }
    } catch (e) {
      // A rotated refresh token that never reached the DB is not a refresh
      // hiccup — the connection is already dead upstream. Let it out instead of
      // logging and serving one last request off in-memory credentials.
      if (e?.persistFailed) throw e;
      log?.warn?.("TOKEN", `${provider.toUpperCase()} | refresh threw: ${e.message}`);
    }
  }

  // Provider returned error
  if (!providerResponse.ok) {
    trackPendingRequest(model, provider, connectionId, false, true);
    const { statusCode, message, resetsAtMs, unattributed429 } = await parseUpstreamError(providerResponse, executor, providerUrl);
    appendRequestLog({ model, provider, connectionId, status: `FAILED ${statusCode}` }).catch(() => { });
    const responseErrorText = proxyFallbackWarning ? `${message} [Note: ${proxyFallbackWarning}]` : message;
    saveRequestDetail(buildRequestDetail({
      provider, model, connectionId,
      latency: { ttft: 0, total: Date.now() - requestStartTime },
      tokens: { prompt_tokens: 0, completion_tokens: 0 },
      request: extractRequestConfig(body, stream),
      providerRequest: finalBody || translatedBody || null,
      response: { error: responseErrorText, status: statusCode, thinking: null },
      pxpipe: pxpipeSummary,
      status: "error"
    })).catch(() => { });

    const errMsg = formatProviderError(new Error(message), provider, model, statusCode);
    if (statusCode === HTTP_STATUS.FORBIDDEN && isAccountRiskControlError(statusCode, message) && log?.warn) {
      log.warn("TOKEN", `${provider.toUpperCase()} | ${statusCode} ${message.slice(0, 120)} — account-level risk block, token refresh skipped`);
    }
    // 11128 redacted request-shape diagnostic (default off): enabled by the
    // dashboard toggle (settings.debugCbRequestShape) or DEBUG_CB_REQUEST_SHAPE=1.
    // When an upstream 11128 hits, log a REDACTED summary (counts / field names
    // / structural hash — never message text, tool schemas, headers or
    // credentials) so success vs failure samples can be diffed.
    if (isCodeBuddy11128(statusCode, message)) {
      logCbRequestShape(log, "CB_SHAPE", {
        body: finalBody || translatedBody,
        provider,
        model,
        sourceFormat,
        targetFormat: providerResponseFormat || targetFormat,
        clientTool,
        settingsEnabled: debugCbRequestShape === true,
      });
    }
    const finalErrMsg = proxyFallbackWarning ? `${errMsg} [Note: ${proxyFallbackWarning}]` : errMsg;
    if (log?.errorLine) {
      const urlStr = providerUrl ? `\n    URL: ${providerUrl}` : "";
      log.errorLine(reqTag, "✗", `ERROR ${statusCode} · ${provider}/${model} · ${Date.now() - requestStartTime}ms${urlStr}\n    ${finalErrMsg}`);
    }
    reqLogger.logError(new Error(finalErrMsg), finalBody || translatedBody);
    // Free-tier models hit upstream rate limits often; surface a friendly,
    // actionable message (with an estimated wait when the upstream gave a reset
    // time) instead of the raw English rate-limit text. Paid models and
    // multi-account providers keep their normal fallback path untouched.
    if (statusCode === 429 && isFreeModel(model)) {
      const retryAfterMs = resetsAtMs ? Math.max(0, resetsAtMs - Date.now()) : null;
      return createErrorResult(statusCode, formatFreeRateLimitMessage(provider, model, retryAfterMs), resetsAtMs, upstreamResponseHeaders(providerResponse.headers), { unattributed429 });
    }
    // The API caller only learns THAT the proxy was bypassed: the raw dispatcher
    // error carries the proxy's host:port, which stays in the local logs above.
    const clientErrMsg = proxyFallbackWarning
      ? `${errMsg} [Note: proxy failed; fell back to direct connection]`
      : errMsg;
    return createErrorResult(statusCode, clientErrMsg, resetsAtMs, upstreamResponseHeaders(providerResponse.headers), { unattributed429 });
  }

  // ── Direct single-model pre-commit gate (issue #181) ──────────────────────
  // A 2xx that dies before its first valuable content (silent filter, upstream
  // stall, abrupt close) used to reach the client as a 0-token success. Combo
  // seats have the member-fallback gate; a direct request has no member to
  // switch to, so the gate retries the SAME model on the SAME connection —
  // bounded by a pre-commit deadline and only before anything is committed.
  // DIRECT_STREAM_RETRY_ATTEMPTS=1 disables it entirely. Attempts that were
  // discarded are booked as error rows (never a green 0-token success), and
  // once content has flowed the gate is out of the way.
  if (!comboProbe && DIRECT_STREAM_RETRY_ATTEMPTS >= 2) {
    try {
      const gated = await runDirectPreCommitGate({
        firstResponse: providerResponse,
        attempts: DIRECT_STREAM_RETRY_ATTEMPTS,
        deadlineMs: DIRECT_STREAM_RETRY_TIMEOUT_MS,
        signal: streamController.signal,
        execute: () => executor.execute({ model, body: translatedBody, stream, credentials, providerSessionId: sessionSeed, clientTool, signal: streamController.signal, log, proxyOptions, onCredentialsRefreshed, ...probeOpts }),
        onAbandoned: (attempt, info) => {
          // Usage frames captured before the discard mean the upstream already
          // billed those tokens even though nothing reached the client — book
          // them so usage stats don't undercount the replayed input. 0/0 rows
          // no-op inside saveUsageStats.
          saveUsageStats({ provider, model, tokens: info.usage, connectionId, apiKey, endpoint: clientRawRequest?.endpoint, usageKey: randomUUID(), label: "STREAM USAGE", silent: true });
          saveRequestDetail(buildRequestDetail({
            provider, model, connectionId,
            latency: { ttft: 0, total: Date.now() - requestStartTime },
            tokens: info.usage || { prompt_tokens: 0, completion_tokens: 0 },
            request: extractRequestConfig(body, stream),
            providerRequest: finalBody || translatedBody || null,
            providerResponse: "[Streaming aborted before completion]",
            response: {
              content: "[Empty before first content]",
              error: `attempt ${attempt} discarded before any valuable content (${info.reason}) — same-model retry ${attempt < DIRECT_STREAM_RETRY_ATTEMPTS ? "scheduled" : "budget exhausted"}`,
              thinking: null,
              type: "streaming",
            },
            pxpipe: pxpipeSummary,
            status: "error",
          })).catch(() => { });
        },
        onRetryLog: (attempt) => {
          log?.line?.(reqTag, "🔁", `STREAM RETRY · ${provider}/${model} | attempt ${attempt - 1} empty/stalled before first content, re-dispatching same model`);
        },
      });
      if (gated.action === "commit") {
        providerResponse = gated.response;
      } else if (gated.action === "abort") {
        streamController.handleError(new Error("Request aborted"));
        return createErrorResult(499, "Request aborted");
      } else {
        // Both attempts produced no valuable content: an explicit 504 beats the
        // 0-token HTTP 200 the client would otherwise hang on.
        trackPendingRequest(model, provider, connectionId, false, true);
        appendRequestLog({ model, provider, connectionId, status: "FAILED 504" }).catch(() => { });
        saveRequestDetail(buildRequestDetail({
          provider, model, connectionId,
          latency: { ttft: 0, total: Date.now() - requestStartTime },
          tokens: gated.lastInfo?.usage || { prompt_tokens: 0, completion_tokens: 0 },
          request: extractRequestConfig(body, stream),
          providerRequest: finalBody || translatedBody || null,
          response: { error: `no valuable content in ${gated.lastInfo?.attempt ?? DIRECT_STREAM_RETRY_ATTEMPTS} attempts (last reason: ${gated.reason})`, status: HTTP_STATUS.GATEWAY_TIMEOUT, thinking: null },
          pxpipe: pxpipeSummary,
          status: "error",
        })).catch(() => { });
        const gateErrMsg = `上游 ${provider}/${model} 连续 ${DIRECT_STREAM_RETRY_ATTEMPTS} 次在首个有效内容前未产出任何内容（最后原因：${gated.reason}）。本轮已终止为明确错误而非 0-token 空响应；请直接重试，或切换其他渠道/模型。`;
        if (log?.errorLine) {
          log.errorLine(reqTag, "✗", `ERROR 504 · ${provider}/${model} · ${Date.now() - requestStartTime}ms\n    ${gateErrMsg}`);
        }
        return createErrorResult(HTTP_STATUS.GATEWAY_TIMEOUT, gateErrMsg, null, null);
      }
    } catch (gateError) {
      // The gate itself must never take a healthy request down: an abort is the
      // client leaving (existing 499 shape); anything else falls through to the
      // normal pipeline — UNLESS the current response's body was already
      // consumed by a discarded attempt, in which case piping it would just
      // crash: return an explicit error instead.
      if (gateError?.name === "AbortError") {
        streamController.handleError(gateError);
        return createErrorResult(499, "Request aborted");
      }
      trackPendingRequest(model, provider, connectionId, false, true);
      log?.warn?.("STREAM", `${provider.toUpperCase()} | pre-commit gate threw: ${gateError?.message || gateError}`);
      if (providerResponse?.body?.locked) {
        return createErrorResult(HTTP_STATUS.BAD_GATEWAY, `pre-commit gate failed: ${gateError?.message || gateError}`, null, null);
      }
    }
  }

  // The client asked the model to halt at a stop sequence. Some upstreams accept
  // `stop`/`stop_sequences` and then ignore it (measured on CodeBuddy CN), which
  // silently breaks any client that relies on the sequence to bound the turn —
  // Claude Code's auto-mode classifier chief among them (issue #18): its stage 1
  // stops on "</block>" and its parser then requires stop_reason to be
  // stop_sequence/end_turn, so an ignored stop plus a 64-token cap reads as
  // "classifier unavailable". Enforce the contract on the SSE relay ourselves.
  // Compliant providers are unaffected: they already excluded the sequence, so
  // the scan finds nothing and the stream is relayed byte-for-byte.
  //
  // Read the CLIENT's body as well as the outbound one: the client's request is
  // the real statement of intent, and a stop that no translator mapped into the
  // upstream dialect must still be honoured.
  const requestedStops = [...new Set([...collectStopSequences(body), ...collectStopSequences(finalBody || translatedBody)])];
  if (requestedStops.length > 0 && providerResponse.body) {
    const upstreamContentType = providerResponse.headers.get("content-type") || "";
    if (upstreamContentType.includes("text/event-stream")) {
      providerResponse = new Response(applyStopSequenceGuard(providerResponse.body, new StopSequenceGuard(requestedStops)), {
        status: providerResponse.status,
        statusText: providerResponse.statusText,
        headers: providerResponse.headers,
      });
    }
  }

  // Translates an aggregated provider-format body into the caller's dialect. The
  // forced-SSE-to-JSON path needs it too (a Claude client routed to a
  // force-stream provider used to receive a raw chat.completion body); it is
  // injected rather than imported there, which would be a cycle.
  const translateToClientFormat = (rawBody) =>
    needsTranslation(providerResponseFormat, sourceFormat)
      ? translateNonStreamingResponse(rawBody, providerResponseFormat, sourceFormat, customToolNames, toolNameMap)
      : rawBody;

  const sharedCtx = { provider, model, body, stream, translatedBody, finalBody, requestStartTime, connectionId, apiKey, clientRawRequest, onRequestSuccess, onCompletedResponse, comboLegLabel, pxpipe: pxpipeSummary, reqTag, log, privacyCtx };
  const appendLog = (extra) => appendRequestLog({ model, provider, connectionId, ...extra }).catch(() => { });
  const trackDone = () => trackPendingRequest(model, provider, connectionId, false);

  // Provider forced streaming but client wants JSON
  // #192: also cover the inverse — the client asked for JSON and WE asked the
  // provider for JSON (stream=false), yet the provider answered SSE anyway (an
  // apiType=responses node ignores stream:false). The handler sniffs the body
  // dialect and returns null for a non-SSE answer, so the true non-streaming
  // branch below stays the owner of plain JSON responses.
  if (!clientRequestedStreaming) {
    const wantsJsonFromSSE = providerRequiresStreaming
      || (providerResponse.headers.get("content-type") || "").includes("text/event-stream");
    if (wantsJsonFromSSE) {
      const result = await handleForcedSSEToJson({ ...sharedCtx, providerResponse, sourceFormat, targetFormat: providerResponseFormat, customToolNames, toolNameMap, translateToClientFormat, trackDone, appendLog });
      if (result) { streamController.handleComplete(); return result; }
    }
  }

  // True non-streaming response
  if (!stream) {
    const result = await handleNonStreamingResponse({ ...sharedCtx, providerResponse, sourceFormat, targetFormat: providerResponseFormat, reqLogger, toolNameMap, customToolNames, trackDone, appendLog });
    streamController.handleComplete();
    return result;
  }

  // Streaming response
  const finalizedRef = { current: false };
  const { onStreamComplete, streamDetailId } = buildOnStreamComplete({ ...sharedCtx, finalizedRef });
  return handleStreamingResponse({ ...sharedCtx, providerResponse, sourceFormat, targetFormat: providerResponseFormat, userAgent, reqLogger, toolNameMap, customToolNames, streamController, onStreamComplete, streamDetailId, finalizedRef });
}

export function isTokenExpiringSoon(expiresAt, bufferMs = 5 * 60 * 1000) {
  if (!expiresAt) return false;
  return new Date(expiresAt).getTime() - Date.now() < bufferMs;
}
