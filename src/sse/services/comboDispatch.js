// Unified combo candidate resolution & strategy dispatch pipeline.
//
// Single source of truth for:
//   1. Cycle / recursion-depth guard (nested combos)
//   2. Member eligibility filtering (combo.disabledModels + global disabledModels + dedupe)
//   3. Capacity-adapter augmentation (also honoring global disabledModels)
//   4. Capability auto-switch reordering
//   5. Transport-breaker partitioning (healthy vs cooled)
//   6. Strategy execution (fallback / round-robin / session-round-robin / router / fusion)
//   7. Compact combo trace headers (P2 observability)

import { getComboByName } from "@/lib/localDb";
import { getDisabledModels } from "@/lib/disabledModelsDb";
import {
  handleComboChat,
  handleFusionChat,
  detectRequiredCapabilities,
  reorderByCapabilities,
  partitionDisabledComboModels,
  filterDisabledComboModels,
} from "open-sse/services/combo.js";
import { isTransportCooling } from "open-sse/services/comboTransportBreaker.js";
import {
  augmentModelsWithCapacityAdapter,
  withCapacityAdapterStripping,
  getCapabilityFallbackModels,
} from "open-sse/services/capacityAdapter.js";
import { errorResponse } from "open-sse/utils/error.js";
import { HTTP_STATUS } from "open-sse/config/runtimeConfig.js";
import { runRouterDecision } from "../handlers/comboRouter.js";

export const MAX_COMBO_DEPTH = 4;

/**
 * Shared strategy & sticky-window lookup used by non-chat handlers
 * (fetch / search / imageGeneration / tts).
 */
export function resolveSimpleComboConfig(comboName, settings = {}) {
  const comboStrategies = settings?.comboStrategies || {};
  const entry = comboStrategies[comboName] || {};
  return {
    comboStrategy: entry.fallbackStrategy || settings?.comboStrategy || "fallback",
    comboStickyLimit: settings?.comboStickyRoundRobinLimit,
    comboStickyWindowMinutes: entry.stickyWindowMinutes ?? settings?.comboStickyWindowMinutes,
  };
}

/**
 * Safe fail-open fetch of global provider-level disabled models.
 */
export async function loadGlobalDisabledSafe() {
  try {
    return await getDisabledModels();
  } catch {
    return null;
  }
}

/**
 * Pure-ish candidate plan builder shared by runtime dispatch AND the
 * read-only diagnostic endpoint (POST /api/combos/[id]/diagnose).
 */
export function resolveComboPlan({
  comboName,
  rawModels = [],
  comboDisabledModels = [],
  globalDisabledByProvider = null,
  requiredCapabilities = new Set(),
  settings = {},
}) {
  const comboStrategies = settings?.comboStrategies || {};
  const entry = comboStrategies[comboName] || {};
  const comboStrategy = entry.fallbackStrategy || settings?.comboStrategy || "fallback";

  const { active: activeModels, filteredOut } = partitionDisabledComboModels(
    rawModels,
    comboDisabledModels,
    globalDisabledByProvider,
  );

  // Capacity adapter augmentation — also filter globally disabled pool entries
  // so disabling a model globally prevents it from re-entering via the adapter.
  const rawAugmented = activeModels.length > 0
    ? augmentModelsWithCapacityAdapter(activeModels, requiredCapabilities, settings)
    : [];
  const augmentedModels = filterDisabledComboModels(rawAugmented, null, globalDisabledByProvider);
  const adapterAdded = augmentedModels.filter((m) => !activeModels.includes(m));

  const rawCapFallbacks = getCapabilityFallbackModels(requiredCapabilities, settings);
  const capabilityFallbacks = filterDisabledComboModels(rawCapFallbacks, null, globalDisabledByProvider);
  const adapterModels = [...new Set([...adapterAdded, ...capabilityFallbacks])];

  // Reorder by capability fit first, then partition transport-dead seats to the
  // back so the router strategy only spends its decision call on healthy seats.
  const reordered = requiredCapabilities?.size > 0
    ? reorderByCapabilities(augmentedModels, requiredCapabilities)
    : augmentedModels;

  const healthyModels = [];
  const cooledModels = [];
  for (const m of reordered) {
    (comboName && isTransportCooling(comboName, m) ? cooledModels : healthyModels).push(m);
  }
  const effectiveOrder = cooledModels.length && healthyModels.length
    ? [...healthyModels, ...cooledModels]
    : reordered;

  return {
    comboName,
    comboStrategy,
    routerModel: entry.routerModel || "",
    judgeModel: entry.judgeModel || "",
    fusionTuning: entry.fusionTuning,
    comboStickyLimit: settings?.comboStickyRoundRobinLimit,
    comboStickyWindowMinutes: entry.stickyWindowMinutes ?? settings?.comboStickyWindowMinutes,
    retryOnEmpty: entry.retryOnEmpty ?? settings?.comboRetryOnEmpty ?? false,
    retryOnEmptyLimit: entry.retryOnEmptyLimit ?? settings?.comboRetryOnEmptyLimit,
    rawModels,
    filteredOut,
    activeModels,
    adapterAdded,
    capabilityFallbacks,
    adapterModels,
    healthyModels,
    cooledModels,
    effectiveOrder,
  };
}

/**
 * Append compact observability headers onto a Response without failing if the
 * response headers happen to be immutable.
 */
function withComboTraceHeaders(response, { comboName, strategy, picked = null, trace = [] } = {}) {
  if (!response) return response;
  try {
    const parts = [];
    if (comboName) parts.push(`combo=${comboName}`);
    if (strategy) parts.push(`strat=${strategy}`);
    if (picked) parts.push(`pick=${picked}`);
    if (Array.isArray(trace) && trace.length > 0) {
      parts.push(trace.map((e) => `${e.m}:${e.s}:${e.a}`).join(","));
    }
    const headerVal = parts.join("; ").slice(0, 512);
    if (headerVal) response.headers.set("X-10Router-Combo-Trace", headerVal);
    if (picked) response.headers.set("X-10Router-Combo-Picked", String(picked).slice(0, 128));
  } catch {
    // Immutable headers (e.g., redirected/opaque response) — leave untouched.
  }
  return response;
}

/**
 * Unified chat combo dispatcher (used for BOTH top-level and nested combos).
 */
export async function dispatchComboChat({
  comboName,
  body,
  fallbackModels = null,
  settings = {},
  clientRawRequest = null,
  request = null,
  apiKey = null,
  routingIdentity = null,
  log,
  handleSingleModelChat,
  comboVisited = null,
  comboDepth = 0,
}) {
  const visited = comboVisited instanceof Set ? new Set(comboVisited) : new Set();
  if (visited.has(comboName)) {
    log.warn("COMBO", `Cycle detected for combo "${comboName}" (chain: ${[...visited, comboName].join(" → ")})`);
    return errorResponse(
      HTTP_STATUS.BAD_REQUEST,
      `Combo cycle detected: ${[...visited, comboName].join(" -> ")}`,
    );
  }
  if (comboDepth >= MAX_COMBO_DEPTH) {
    log.warn("COMBO", `Max combo nesting depth (${MAX_COMBO_DEPTH}) exceeded at "${comboName}"`);
    return errorResponse(
      HTTP_STATUS.BAD_REQUEST,
      `Combo nesting depth limit (${MAX_COMBO_DEPTH}) exceeded at "${comboName}"`,
    );
  }
  visited.add(comboName);

  // Load authoritative combo row when available so we have rawModels + disabledModels
  // for accurate filtering & diagnostics; fall back to caller's list in mocked tests.
  let rawModels = Array.isArray(fallbackModels) ? fallbackModels : [];
  let comboDisabledModels = [];
  try {
    const comboRow = await getComboByName(comboName);
    if (comboRow && Array.isArray(comboRow.models)) {
      rawModels = comboRow.models;
      comboDisabledModels = Array.isArray(comboRow.disabledModels) ? comboRow.disabledModels : [];
    }
  } catch {
    // Fail-open to caller-supplied model list
  }

  const globalDisabledByProvider = await loadGlobalDisabledSafe();
  const requiredCapabilities = detectRequiredCapabilities(body);
  const plan = resolveComboPlan({
    comboName,
    rawModels,
    comboDisabledModels,
    globalDisabledByProvider,
    requiredCapabilities,
    settings,
  });

  if (plan.activeModels.length === 0) {
    const msg = `All models in combo "${comboName}" are disabled or unavailable`;
    log.warn("COMBO", msg);
    const res = new Response(
      JSON.stringify({ error: { message: msg } }),
      { status: 503, headers: { "Content-Type": "application/json" } },
    );
    return withComboTraceHeaders(res, { comboName, strategy: plan.comboStrategy, trace: [{ m: "-", s: 503, a: "all-disabled" }] });
  }

  const invokeMember = (b, m, seat) =>
    handleSingleModelChat(b, m, clientRawRequest, request, apiKey, {
      comboSeat: true,
      comboLastSeat: seat?.lastSeat === true,
      routingIdentity,
      comboLegLabel: m,
      comboVisited: visited,
      comboDepth: comboDepth + 1,
    });

  if (plan.comboStrategy === "fusion") {
    log.info("CHAT", `Combo "${comboName}" with ${plan.activeModels.length} models (strategy: fusion)`);
    const res = await handleFusionChat({
      body,
      models: plan.activeModels,
      handleSingleModel: (b, m, isPanel) => {
        let cleanRawReq = clientRawRequest;
        if (isPanel && clientRawRequest) {
          const { tools, tool_choice, ...cleanBody } = clientRawRequest.body || {};
          cleanRawReq = { ...clientRawRequest, body: cleanBody };
        }
        return handleSingleModelChat(b, m, cleanRawReq, request, apiKey, {
          routingIdentity: isPanel ? null : routingIdentity,
          comboLegLabel: m,
          comboVisited: visited,
          comboDepth: comboDepth + 1,
        });
      },
      log,
      comboName,
      judgeModel: plan.judgeModel,
      tuning: plan.fusionTuning,
      disabledModels: comboDisabledModels,
      globalDisabledByProvider,
    });
    return withComboTraceHeaders(res, { comboName, strategy: "fusion" });
  }

  let picked = null;
  let modelsToTry = plan.effectiveOrder;
  let effectiveStrategy = plan.comboStrategy;

  // Router strategy (issue #73): only ask the decision model about healthy,
  // enabled candidates. Cooling seats stay at the back of the fallback order.
  if (plan.comboStrategy === "router") {
    const decisionCandidates = plan.healthyModels.length > 0 ? plan.healthyModels : plan.effectiveOrder;
    picked = await runRouterDecision({
      routerModel: plan.routerModel,
      body,
      candidates: decisionCandidates,
      apiKey,
      endpoint: clientRawRequest?.endpoint || (request?.url ? new URL(request.url).pathname : "/v1/chat/completions"),
      disabledModels: comboDisabledModels,
      globalDisabledByProvider,
      requiredCapabilities,
    });
    if (picked) {
      log.info("CHAT", `Combo "${comboName}" router → ${picked}`);
      modelsToTry = [picked, ...plan.effectiveOrder.filter((m) => m !== picked)];
      effectiveStrategy = "fallback";
    } else {
      log.info("CHAT", `Combo "${comboName}" router degraded → fallback order`);
      effectiveStrategy = "fallback";
    }
  }

  const trace = [];
  log.info(
    "CHAT",
    `Combo "${comboName}" with ${modelsToTry.length} models (strategy: ${plan.comboStrategy}, sticky: ${plan.comboStickyLimit}, window: ${plan.comboStickyWindowMinutes}m)`,
  );
  const res = await handleComboChat({
    body,
    models: modelsToTry,
    handleSingleModel: withCapacityAdapterStripping(invokeMember, plan.adapterModels),
    log,
    comboName,
    comboStrategy: effectiveStrategy,
    routingIdentity,
    comboStickyLimit: plan.comboStickyLimit,
    comboStickyWindowMinutes: plan.comboStickyWindowMinutes,
    retryOnEmpty: plan.retryOnEmpty,
    retryOnEmptyLimit: plan.retryOnEmptyLimit,
    capabilityFallbacks: plan.capabilityFallbacks,
    onTrace: (entry) => trace.push(entry),
  });
  return withComboTraceHeaders(res, { comboName, strategy: plan.comboStrategy, picked, trace });
}
