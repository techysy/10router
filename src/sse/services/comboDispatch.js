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
 * Turn a Map or plain object of nested combo active members into a lookup function.
 */
function toNestedComboResolver(nestedComboModels, resolveComboMembers = null) {
  if (typeof resolveComboMembers === "function") return resolveComboMembers;
  if (nestedComboModels instanceof Map) {
    return (name) => nestedComboModels.get(name) || null;
  }
  if (nestedComboModels && typeof nestedComboModels === "object") {
    return (name) => (Object.prototype.hasOwnProperty.call(nestedComboModels, name) ? nestedComboModels[name] : null);
  }
  return null;
}

/**
 * Recursively collect combo-level disabledModels (outer + nested combos) and
 * active member lists for every reachable nested combo (issue #258).
 * Cycle-safe and bounded by MAX_COMBO_DEPTH; fail-open on DB errors.
 */
export async function loadNestedComboContext(comboName, rootComboRow = null, globalDisabledByProvider = null) {
  const disabledSet = new Set();
  const nestedModelsMap = new Map();
  const visited = new Set();

  async function walk(name, preloadedRow, depth) {
    if (!name || typeof name !== "string" || visited.has(name) || depth > MAX_COMBO_DEPTH) return;
    visited.add(name);
    let row = preloadedRow;
    if (!row) {
      try {
        row = await getComboByName(name);
      } catch {
        row = null;
      }
    }
    if (!row || !Array.isArray(row.models)) return;
    if (Array.isArray(row.disabledModels)) {
      for (const d of row.disabledModels) {
        if (typeof d === "string" && d) disabledSet.add(d);
      }
    }
    const active = filterDisabledComboModels(row.models, row.disabledModels, globalDisabledByProvider);
    nestedModelsMap.set(name, active);
    if (depth < MAX_COMBO_DEPTH) {
      for (const member of active) {
        if (typeof member === "string" && member && !member.includes("/")) {
          await walk(member, null, depth + 1);
        }
      }
    }
  }

  await walk(comboName, rootComboRow, 0);
  return {
    disabledModels: [...disabledSet],
    nestedModelsMap,
    resolveComboMembers: (name) => nestedModelsMap.get(name) || null,
  };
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
  nestedComboModels = null,
  resolveComboMembers = null,
}) {
  const comboStrategies = settings?.comboStrategies || {};
  const entry = comboStrategies[comboName] || {};
  const comboStrategy = entry.fallbackStrategy || settings?.comboStrategy || "fallback";
  const resolver = toNestedComboResolver(nestedComboModels, resolveComboMembers);

  const { active: activeModels, filteredOut } = partitionDisabledComboModels(
    rawModels,
    comboDisabledModels,
    globalDisabledByProvider,
  );

  // Capacity adapter augmentation — also filter both combo-level and globally
  // disabled pool entries so disabling a model in the combo (or a nested combo)
  // prevents it from re-entering via the adapter or capability fallback pool.
  const rawAugmented = activeModels.length > 0
    ? augmentModelsWithCapacityAdapter(activeModels, requiredCapabilities, settings, { resolveComboMembers: resolver })
    : [];
  const augmentedModels = filterDisabledComboModels(rawAugmented, comboDisabledModels, globalDisabledByProvider);
  const adapterAdded = augmentedModels.filter((m) => !activeModels.includes(m));

  const rawCapFallbacks = getCapabilityFallbackModels(requiredCapabilities, settings);
  const capabilityFallbacks = filterDisabledComboModels(rawCapFallbacks, comboDisabledModels, globalDisabledByProvider);
  const adapterModels = [...new Set([...adapterAdded, ...capabilityFallbacks])];

  // Reorder by capability fit first, then partition transport-dead seats to the
  // back so the router strategy only spends its decision call on healthy seats.
  const reordered = requiredCapabilities?.size > 0
    ? reorderByCapabilities(augmentedModels, requiredCapabilities, null, resolver)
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
  let comboRow = null;
  let rawModels = Array.isArray(fallbackModels) ? fallbackModels : [];
  let comboDisabledModels = [];
  try {
    comboRow = await getComboByName(comboName);
    if (comboRow && Array.isArray(comboRow.models)) {
      rawModels = comboRow.models;
      comboDisabledModels = Array.isArray(comboRow.disabledModels) ? comboRow.disabledModels : [];
    }
  } catch {
    // Fail-open to caller-supplied model list
  }

  const globalDisabledByProvider = await loadGlobalDisabledSafe();
  const nestedCtx = await loadNestedComboContext(comboName, comboRow, globalDisabledByProvider);
  const mergedComboDisabled = [...new Set([...comboDisabledModels, ...nestedCtx.disabledModels])];
  const requiredCapabilities = detectRequiredCapabilities(body);
  const plan = resolveComboPlan({
    comboName,
    rawModels,
    comboDisabledModels: mergedComboDisabled,
    globalDisabledByProvider,
    requiredCapabilities,
    settings,
    resolveComboMembers: nestedCtx.resolveComboMembers,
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
    resolveComboMembers: nestedCtx.resolveComboMembers,
    onTrace: (entry) => trace.push(entry),
  });
  return withComboTraceHeaders(res, { comboName, strategy: plan.comboStrategy, picked, trace });
}
