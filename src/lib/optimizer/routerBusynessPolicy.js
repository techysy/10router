// 繁忙度路由边界：高繁忙候选只在与稳定候选能力等价时才从 router 决策集合中剔除。
// 繁忙度尚未证明有收益，不能因为“忙”把唯一能读本次请求媒体/工具的模型剔掉。
import { modelSatisfiesCapabilities } from "open-sse/services/capacityAdapter.js";

// 把请求所需能力整理成逐项校验列表；工具调用单独由调用方标记。
export function buildBusynessCapabilityRequirements(requiredCapabilities = [], hasTools = false) {
  // 媒体能力来自 detectRequiredCapabilities，工具能力按请求体是否有 tools 判断。
  const requirements = new Set();
  // 逐个写入非空能力名。
  for (const capability of requiredCapabilities || []) {
    if (typeof capability === "string" && capability.trim()) requirements.add(capability.trim());
  }
  // 有工具时要求 tools 能力，避免把唯一支持工具调用的模型后置。
  if (hasTools) requirements.add("tools");
  // 返回稳定顺序。
  return [...requirements];
}

/**
 * 从 router 候选里剔除高繁忙模型，但保留能力覆盖所必需的候选。
 * 规则：
 * 1. 没有稳定候选时保持原集合（全部繁忙不剔除）。
 * 2. 没有能力要求时维持旧行为：有稳定候选就剔除高繁忙模型。
 * 3. 有能力要求时，逐项检查稳定候选；某项能力没有任何稳定候选可用，
 *    就保留所有高繁忙但支持该项能力的模型，避免唯一可用模型被剔掉。
 * @param {object} options { candidates, highBusyModels, requiredCapabilities, hasTools, supportsCapability }
 * @returns {{ candidates: string[], keptBusy: string[], reason: string }}
 */
export function selectRouterCandidates(options = {}) {
  // 候选保持调用方顺序。
  const candidates = Array.isArray(options.candidates) ? options.candidates : [];
  // 高繁忙集合支持 Set 与数组。
  const highBusy = options.highBusyModels instanceof Set
    ? options.highBusyModels
    : new Set(Array.isArray(options.highBusyModels) ? options.highBusyModels : []);
  // 没有高繁忙候选时原样返回。
  if (!highBusy.size) return { candidates, keptBusy: [], reason: "no_busy" };
  // 稳定候选（不在高繁忙集合内）。
  const stable = candidates.filter((model) => !highBusy.has(model));
  // 全部候选都繁忙时不做剔除。
  if (!stable.length) return { candidates, keptBusy: [...highBusy], reason: "all_busy" };
  // 能力判断默认走真实能力表；测试可注入以固定数据。
  const supports = typeof options.supportsCapability === "function"
    ? options.supportsCapability
    : modelSatisfiesCapabilities;
  // 本次请求的能力要求。
  const requirements = buildBusynessCapabilityRequirements(options.requiredCapabilities, options.hasTools);
  // 没有能力要求时按旧行为剔除高繁忙候选。
  if (!requirements.length) {
    return {
      candidates: stable,
      keptBusy: [],
      reason: "stable_only",
    };
  }
  // 需要保留的高繁忙候选：它们覆盖了稳定候选中无人覆盖的能力。
  const keptBusy = new Set();
  // 先检查“完整能力集”：稳定候选可能分别覆盖不同能力，但没有一个能单独服务整个请求。
  const stableSatisfiesAll = stable.some((model) => supports(model, requirements));
  // 稳定候选无人完整覆盖时，保留所有能完整覆盖的高繁忙候选。
  if (!stableSatisfiesAll) {
    for (const model of candidates) {
      if (highBusy.has(model) && supports(model, requirements)) keptBusy.add(model);
    }
  }
  // 逐项能力检查稳定候选的覆盖情况。
  for (const capability of requirements) {
    // 稳定候选里是否已经有人支持该项能力。
    const coveredByStable = stable.some((model) => supports(model, [capability]));
    // 已覆盖时不需要为该项保留高繁忙模型。
    if (coveredByStable) continue;
    // 稳定候选无人覆盖：保留所有支持该项能力的高繁忙模型。
    for (const model of candidates) {
      if (highBusy.has(model) && supports(model, [capability])) keptBusy.add(model);
    }
  }
  // 按原顺序输出：稳定候选 + 能力必需的高繁忙候选。
  const filtered = candidates.filter((model) => !highBusy.has(model) || keptBusy.has(model));
  // 返回结果与原因，供日志解释。
  return {
    candidates: filtered,
    keptBusy: [...keptBusy],
    reason: keptBusy.size ? "capability_preserved" : "stable_only",
  };
}
