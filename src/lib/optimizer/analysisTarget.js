// 分析目标：把“具体模型或文本组合”收敛成一条具体模型候选链。
// 组合只作为配置入口，运行时永远只把具体模型 ID 发给本机聊天入口。
import REGISTRY from "open-sse/providers/registry/index.js";

// 候选链上限：与 fallbackOrder 的历史上限一致。
export const ANALYSIS_MAX_CANDIDATES = 5;

// 分析预算默认值：单次 20s、整轮 45s、最多 3 次、每次输出 1200 tokens。
export const ANALYSIS_BUDGET_DEFAULTS = Object.freeze({
  timeoutMs: 20000,
  totalTimeoutMs: 45000,
  maxAttempts: 3,
  maxOutputTokens: 1200,
});

// 文本/通用组合的显式 kind；其余非空 kind 都是媒体或专用组合。
const TEXT_COMBO_KINDS = new Set(["llm", "text", "chat", "combo"]);

// 在注册表里按 id/alias 查供应商条目。
function findProviderEntry(providerId) {
  const pid = typeof providerId === "string" ? providerId.trim().toLowerCase() : "";
  if (!pid || pid === "__global__") return null;
  return REGISTRY.find((entry) => entry.id === pid || entry.alias === pid || (entry.aliases && entry.aliases.includes(pid))) || null;
}

// 供应商主能力完全不含 llm 时视为媒体供应商；未知供应商按通用处理，避免误藏用户组合。
function providerIsMediaOnly(providerId) {
  const entry = findProviderEntry(providerId);
  const kinds = Array.isArray(entry?.serviceKinds) ? entry.serviceKinds : [];
  if (!kinds.length) return false;
  return !kinds.includes("llm");
}

// 判断组合能否作为分析目标：有显式 kind 时以 kind 为准，没有标记时按成员供应商主能力判断。
export function isTextCombo(combo) {
  const kind = typeof combo?.kind === "string" ? combo.kind.trim().toLowerCase() : "";
  if (kind) return TEXT_COMBO_KINDS.has(kind);
  const providers = [...new Set((combo?.models || []).map((model) => String(model).split("/")[0]).filter(Boolean))];
  if (!providers.length) return true;
  return providers.some((provider) => !providerIsMediaOnly(provider));
}

// 组合成员被跳过时的原因；空字符串表示可用。
function memberSkipReason(member, combo, availableModels, isDisabled) {
  if (!member || typeof member !== "string") return "invalid";
  if (Array.isArray(combo?.disabledModels) && combo.disabledModels.includes(member)) return "combo_disabled";
  if (availableModels && !availableModels.has(member)) return "not_routable";
  if (typeof isDisabled === "function" && isDisabled(member)) return "disabled";
  return "";
}

// 递归展开组合为具体模型；最多 2 层嵌套，循环引用直接跳过。
function expandMembers({ combo, combosByName, availableModels, isDisabled, depth, seen, out, stats }) {
  if (!combo || depth > 2) return;
  if (seen.has(combo.name)) return;
  seen.add(combo.name);
  for (const member of combo.models || []) {
    const id = typeof member === "string" ? member.trim() : "";
    if (!id) continue;
    const nested = combosByName.get(id);
    if (nested) {
      stats.expandedNested = true;
      if (!isTextCombo(nested)) {
        stats.skipped += 1;
        stats.skippedMembers.push({ model: id, reason: "nested_not_text" });
        continue;
      }
      expandMembers({ combo: nested, combosByName, availableModels, isDisabled, depth: depth + 1, seen, out, stats });
      continue;
    }
    stats.total += 1;
    const skipReason = memberSkipReason(id, combo, availableModels, isDisabled);
    if (skipReason) {
      stats.skipped += 1;
      stats.skippedMembers.push({ model: id, reason: skipReason });
      continue;
    }
    if (!out.includes(id)) out.push(id);
  }
  seen.delete(combo.name);
}

// 把组合展开成候选链；返回失败原因供 API/UI 直接提示。
export function expandComboToCandidates({ comboName, combos = [], availableModels, isDisabled, maxCandidates = ANALYSIS_MAX_CANDIDATES } = {}) {
  const name = typeof comboName === "string" ? comboName.trim() : "";
  if (!name) return { ok: false, reason: "combo_name_required", candidates: [] };
  const combosByName = new Map((combos || []).filter((combo) => combo?.name).map((combo) => [combo.name, combo]));
  const combo = combosByName.get(name);
  if (!combo) return { ok: false, reason: "combo_not_found", candidates: [] };
  if (!isTextCombo(combo)) return { ok: false, reason: "combo_not_text", candidates: [] };
  const out = [];
  const stats = { total: 0, skipped: 0, skippedMembers: [], expandedNested: false };
  expandMembers({ combo, combosByName, availableModels, isDisabled, depth: 0, seen: new Set(), out, stats });
  const capped = out.slice(0, maxCandidates);
  // 超过候选上限的成员单独计数：不能并入 skipped，否则会把上限截断误报成禁用/不可路由。
  const truncated = out.length - capped.length;
  if (!capped.length) return { ok: false, reason: "combo_no_usable_members", candidates: [], combo, skipped: stats.skipped, skippedMembers: stats.skippedMembers, truncated: 0, expandedNested: stats.expandedNested };
  return {
    ok: true,
    candidates: capped,
    combo,
    comboUpdatedAt: combo.updatedAt || null,
    skipped: stats.skipped,
    skippedMembers: stats.skippedMembers,
    truncated,
    expandedNested: stats.expandedNested,
  };
}

// 读取上一次保存的组合候选链；来源不是同名组合、链首为空时返回 null。
function savedComboChain({ previous, comboName, combosByName, maxCandidates }) {
  if (!previous || typeof previous !== "object") return null;
  const previousSource = previous.source && typeof previous.source === "object" ? previous.source : null;
  if (previousSource?.type !== "combo") return null;
  const previousComboName = String(previousSource.comboName || "").trim();
  if (previousComboName !== comboName) return null;
  const previousModel = typeof previous.model === "string" ? previous.model.trim() : "";
  // 旧配置把组合名写在 model 里时没有可复用的具体模型链，交给组合展开。
  if (!previousModel || combosByName.has(previousModel)) return null;
  const previousFallback = Array.isArray(previous.fallbackOrder)
    ? [...new Set(previous.fallbackOrder.filter((item) => typeof item === "string" && item.trim()).map((item) => item.trim()))]
      .filter((item) => item !== previousModel)
      .slice(0, maxCandidates - 1)
    : [];
  return {
    model: previousModel,
    fallbackOrder: previousFallback,
    source: {
      type: "combo",
      comboName,
      comboUpdatedAt: typeof previousSource.comboUpdatedAt === "string" && previousSource.comboUpdatedAt ? previousSource.comboUpdatedAt : null,
    },
  };
}

// 组合成员变化检测：给页面提示“已更新/已删除”，不静默改链。
export function describeComboSource({ source, combos = [] } = {}) {
  if (!source || source.type !== "combo") return { status: "none", combo: null };
  const combo = (combos || []).find((item) => item?.name === source.comboName) || null;
  if (!combo) return { status: "deleted", combo: null };
  if (source.comboUpdatedAt && combo.updatedAt && source.comboUpdatedAt !== combo.updatedAt) return { status: "changed", combo };
  return { status: "ok", combo };
}

// 保存时解析分析目标：组合展开成具体模型链，单模型保持原样。
export function resolveAnalysisTarget({ analysisModel, previousAnalysisModel, combos = [], availableModels, isDisabled, maxCandidates = ANALYSIS_MAX_CANDIDATES } = {}) {
  const input = analysisModel && typeof analysisModel === "object" ? analysisModel : {};
  const model = typeof input.model === "string" ? input.model.trim() : "";
  const fallbackOrder = Array.isArray(input.fallbackOrder)
    ? [...new Set(input.fallbackOrder.filter((item) => typeof item === "string" && item.trim()).map((item) => item.trim()))]
    : [];
  const source = input.source && typeof input.source === "object" ? input.source : null;
  // 组合来源优先；旧配置里直接把组合名写在 model 里时也按组合展开。
  const combosByName = new Map((combos || []).filter((combo) => combo?.name).map((combo) => [combo.name, combo]));
  const comboName = source?.type === "combo"
    ? String(source.comboName || "").trim()
    : (combosByName.has(model) ? model : "");
  // 保留用户填写的预算字段，规范化交给设置仓储。
  const budgets = {
    timeoutMs: input.timeoutMs,
    totalTimeoutMs: input.totalTimeoutMs,
    maxAttempts: input.maxAttempts,
    maxOutputTokens: input.maxOutputTokens,
  };
  if (comboName) {
    const combo = combosByName.get(comboName);
    if (!combo) return { ok: false, error: "combo_not_found", comboName };
    // 已保存过同名组合链时：除非本次保存来自“同步最新成员”，否则原样保留旧链。
    const saved = savedComboChain({ previous: previousAnalysisModel, comboName, combosByName, maxCandidates });
    if (saved) {
      const snapshotMatches = !!(source?.comboUpdatedAt && combo.updatedAt && source.comboUpdatedAt === combo.updatedAt);
      const sameChain = model === saved.model
        && fallbackOrder.length === saved.fallbackOrder.length
        && fallbackOrder.every((item, index) => item === saved.fallbackOrder[index]);
      // 无关设置保存（快照仍是旧版本）或本次没有改链：保留旧链与旧版本快照，只更新预算。
      if (!snapshotMatches || sameChain) {
        return { ok: true, outdated: !snapshotMatches, analysisModel: { ...saved, ...budgets } };
      }
      // combo 没改但用户手动调了链顺序（拖拽排序）：尊重用户顺序，只刷新快照时间。
      if (snapshotMatches) {
        const savedSet = new Set([saved.model, ...saved.fallbackOrder]);
        const userSet = new Set([model, ...fallbackOrder]);
        const sameMembers = savedSet.size === userSet.size && [...savedSet].every((item) => userSet.has(item));
        if (sameMembers) {
          return {
            ok: true,
            outdated: false,
            analysisModel: {
              model: model || saved.model,
              fallbackOrder: fallbackOrder.length ? fallbackOrder : saved.fallbackOrder,
              source: { type: "combo", comboName, comboUpdatedAt: combo.updatedAt || null },
              ...budgets,
            },
          };
        }
      }
    }
    const expanded = expandComboToCandidates({ comboName, combos, availableModels, isDisabled, maxCandidates });
    if (!expanded.ok) return { ok: false, error: expanded.reason, comboName };
    return {
      ok: true,
      outdated: false,
      analysisModel: {
        model: expanded.candidates[0],
        fallbackOrder: expanded.candidates.slice(1),
        source: { type: "combo", comboName, comboUpdatedAt: expanded.comboUpdatedAt },
        ...budgets,
      },
      skipped: expanded.skipped,
      expandedNested: expanded.expandedNested,
    };
  }
  // 单模型：主模型 + 用户手填的备用链（去重、去主模型、最多 5 个）。
  // 组合切回单模型时前端已清空残留链，这里只保留用户显式填写的备用链。
  return {
    ok: true,
    analysisModel: {
      model,
      fallbackOrder: fallbackOrder.filter((item) => item !== model).slice(0, maxCandidates - 1),
      source: { type: "model" },
      ...budgets,
    },
  };
}
