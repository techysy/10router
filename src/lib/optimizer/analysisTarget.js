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

// 组合成员是否可用：组合自身禁用、全局禁用或当前不可路由都记为跳过。
function memberUsable(member, combo, availableModels, isDisabled) {
  if (!member || typeof member !== "string") return false;
  if (Array.isArray(combo?.disabledModels) && combo.disabledModels.includes(member)) return false;
  if (availableModels && !availableModels.has(member)) return false;
  if (typeof isDisabled === "function" && isDisabled(member)) return false;
  return true;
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
        continue;
      }
      expandMembers({ combo: nested, combosByName, availableModels, isDisabled, depth: depth + 1, seen, out, stats });
      continue;
    }
    stats.total += 1;
    if (!memberUsable(id, combo, availableModels, isDisabled)) {
      stats.skipped += 1;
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
  const stats = { total: 0, skipped: 0, expandedNested: false };
  expandMembers({ combo, combosByName, availableModels, isDisabled, depth: 0, seen: new Set(), out, stats });
  const capped = out.slice(0, maxCandidates);
  if (out.length > capped.length) stats.skipped += out.length - capped.length;
  if (!capped.length) return { ok: false, reason: "combo_no_usable_members", candidates: [], combo, skipped: stats.skipped, expandedNested: stats.expandedNested };
  return {
    ok: true,
    candidates: capped,
    combo,
    comboUpdatedAt: combo.updatedAt || null,
    skipped: stats.skipped,
    expandedNested: stats.expandedNested,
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
export function resolveAnalysisTarget({ analysisModel, combos = [], availableModels, isDisabled, maxCandidates = ANALYSIS_MAX_CANDIDATES } = {}) {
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
    const expanded = expandComboToCandidates({ comboName, combos, availableModels, isDisabled, maxCandidates });
    if (!expanded.ok) return { ok: false, error: expanded.reason, comboName };
    return {
      ok: true,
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
