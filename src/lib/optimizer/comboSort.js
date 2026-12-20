// 候选排序纯函数：score/provider/model 三列可切换升降序。
// 排序值 = 100 - 能力分，小 = 优先（符合直觉正序，数字越小排越前）。
// 例如 90 分模型 sortValue=10，60 分模型 sortValue=40 → 10 排前面。

// 默认能力分：无评估分模型的 fallback 分；保证排序值永远非空。
// 注意：这是能力分，不是排序值。对应排序值 = 100 - DEFAULT_CAPABILITY_SCORE。
export const DEFAULT_CAPABILITY_SCORE = 60;
// 向下兼容别名；历史引用点多，暂保留不破坏。
export const DEFAULT_SORT_VALUE = DEFAULT_CAPABILITY_SCORE;

// 允许排序的列。
export const CANDIDATE_SORT_KEYS = ["score", "provider", "model"];

// 把能力分转成排序值（小=优先）；缺失时用默认能力分兜底。
export function capabilityToSortValue(score) {
  // 数字能力分直接转 100 - score，保留整数。
  if (typeof score === "number" && Number.isFinite(score)) return Math.round(100 - score);
  // 字符串能力分尝试解析后再转换。
  if (typeof score === "string" && score.trim()) {
    const parsed = Number(score);
    if (Number.isFinite(parsed)) return Math.round(100 - parsed);
  }
  // 默认能力分 60 → 排序值 40。
  return 100 - DEFAULT_CAPABILITY_SCORE;
}

// 读取用户手动编辑的排序值；空值和非法值不覆盖默认排序值。
function readSortValueOverride(overrides, model) {
  if (!overrides || typeof overrides !== "object" || !model) return undefined;
  if (!Object.prototype.hasOwnProperty.call(overrides, model)) return undefined;
  return overrides[model];
}

// 读取候选项的排序值（小=优先）。
// 优先级：手动覆盖 → reason.sortValue（后端已按 100 - score 计算）→ reason.score → reason.compositeScore → 默认。
export function resolveSortValue(reason, overrides) {
  // 空 reason 直接返回默认排序值 40。
  if (!reason || typeof reason !== "object") return 100 - DEFAULT_CAPABILITY_SCORE;
  // 手动覆盖优先；用户输入的已经是排序值语义。
  const override = readSortValueOverride(overrides, reason.model);
  if (override != null && override !== "") {
    const num = Number(override);
    if (Number.isFinite(num)) return num;
  }
  // reason.sortValue 由后端 evaluateCandidate 计算，已是 100 - score 语义。
  if (typeof reason.sortValue === "number" && Number.isFinite(reason.sortValue)) return reason.sortValue;
  // reason.score / compositeScore 是能力分，要转成排序值。
  const rawScore = reason.score ?? reason.compositeScore;
  return capabilityToSortValue(rawScore);
}

// 给 UI 候选数据补非空 sortValue；候选表、排序和生成顺序共用这个字段。
export function withCandidateSortValue(candidate) {
  return { ...candidate, sortValue: resolveSortValue(candidate) };
}

// 点击同一列切换升降序，点击新列时使用该列的默认方向。
// score 列默认升序（小=优先 → 好的模型排前，直觉正序）。
export function nextSortState(current, key) {
  const activeKey = CANDIDATE_SORT_KEYS.includes(key) ? key : "score";
  if (current?.key === activeKey) {
    return { key: activeKey, direction: current.direction === "asc" ? "desc" : "asc" };
  }
  // score 默认升序（排序值小=好=前）；文本列默认升序。
  return { key: activeKey, direction: "asc" };
}

// 模型标识用于最终兜底排序。
function modelLabel(reason) {
  return String(reason?.model || "");
}

// 供应商标识缺失时从模型名推导。
function providerLabel(reason) {
  return String(reason?.provider || modelLabel(reason).split("/")[0] || "");
}

// 手动序号只作为同分/同列时的次要比对，避免覆盖用户选择的排序方向。
function manualOrderValue(reason, manualOrder) {
  const raw = manualOrder?.[reason?.model];
  if (raw === "" || raw == null) return Number.MAX_SAFE_INTEGER;
  const value = Number(raw);
  return Number.isFinite(value) ? value : Number.MAX_SAFE_INTEGER;
}

// 返回排序后的新数组，不修改入参；同值时按手动序号和原索引保持稳定。
// sortValueOverrides 用于预览中用户手动编辑的排序值，优先于候选自身评分。
export function sortCandidateReasons(reasons, key = "score", direction = "asc", manualOrder = {}, sortValueOverrides = null) {
  const list = Array.isArray(reasons) ? reasons : [];
  // 升序 = 小的排前 = sortValue 小（好模型）在前。
  const ascending = direction === "asc";
  return list
    .map((reason, index) => ({ reason, index }))
    .sort((left, right) => {
      let compared = 0;
      // 文本列：按供应商或模型名字典序，direction 决定升降。
      if (key === "provider") {
        compared = providerLabel(left.reason).localeCompare(providerLabel(right.reason));
        if (!ascending) compared = -compared;
      } else if (key === "model") {
        compared = modelLabel(left.reason).localeCompare(modelLabel(right.reason));
        if (!ascending) compared = -compared;
      } else {
        // score 列：ascending=true 时升序（小=前），direction 语义直接对齐。
        compared = ascending
          ? resolveSortValue(left.reason, sortValueOverrides) - resolveSortValue(right.reason, sortValueOverrides)
          : resolveSortValue(right.reason, sortValueOverrides) - resolveSortValue(left.reason, sortValueOverrides);
      }
      if (compared) return compared;
      // 供应商/模型同列时，排序值小（好模型）作为次级排序，始终升序。
      if (key !== "score") {
        compared = resolveSortValue(left.reason, sortValueOverrides) - resolveSortValue(right.reason, sortValueOverrides);
        if (compared) return compared;
      }
      // 手动序号只在同分时生效，序号小者在前。
      compared = manualOrderValue(left.reason, manualOrder) - manualOrderValue(right.reason, manualOrder);
      if (compared) return compared;
      // 原索引保证同分稳定；最后用模型名兜底，避免展示顺序随输入抖动。
      compared = left.index - right.index;
      if (compared) return compared;
      return modelLabel(left.reason).localeCompare(modelLabel(right.reason));
    })
    .map((entry) => entry.reason);
}

// 生成预览和最终保存的统一顺序：按排序值从小到大（小=优先），同分保持传入名单的原始顺序。
// sortValues 是 { [model]: number }，通常由预览行的默认排序值和手动编辑值合并而成。
export function sortModelIdsBySortValue(models, sortValues = {}) {
  const list = Array.isArray(models) ? models : [];
  return list
    .map((model, index) => ({ model, index, value: resolveSortValue({ model }, sortValues) }))
    .sort((left, right) => {
      // 升序：排序值小（好模型）排前。
      const compared = left.value - right.value;
      if (compared) return compared;
      // 同分保持原始输入顺序稳定。
      return left.index - right.index;
    })
    .map((entry) => entry.model);
}

// 按供应商排序值组间 + 模型排序值组内的统一排序。
// 用于可达性探针 / 适配器默认模型 / 组合生成预览三处消费端对齐排序口径。
// providerOrder：{ providerId: number } 小=优先；未配置的供应商按字典序兜底。
// modelSortValues：{ modelId: number } 小=优先；未配置的模型按 compositeScore 兜底。
export function sortModelsByProviderAndSortValue(models, providerOrder = {}, modelSortValues = {}) {
  if (!Array.isArray(models)) return [];
  // 先按 provider 分组。
  const groups = new Map();
  for (const model of models) {
    const provider = model.provider || String(model.id).split("/")[0];
    if (!groups.has(provider)) groups.set(provider, []);
    groups.get(provider).push(model);
  }
  // 组内排序：手动设置优先 → 未设置时 compositeScore 兜底 → 字典序最终兜底。
  for (const group of groups.values()) {
    group.sort((a, b) => {
      const av = modelSortValues[a.id];
      const bv = modelSortValues[b.id];
      const an = av != null && av !== "" && Number.isFinite(Number(av)) ? Number(av) : null;
      const bn = bv != null && bv !== "" && Number.isFinite(Number(bv)) ? Number(bv) : null;
      if (an != null && bn != null) return an - bn;
      if (an != null) return -1;
      if (bn != null) return 1;
      const as = a.compositeScore ?? a.sortValue;
      const bs = b.compositeScore ?? b.sortValue;
      if (typeof as === "number" && typeof bs === "number" && Number.isFinite(as) && Number.isFinite(bs)) return bs - as;
      return String(a.id).localeCompare(String(b.id));
    });
  }
  // 组间排序：providerOrder 小=优先 → 未设置时字典序兜底。
  const providers = [...groups.keys()].sort((pa, pb) => {
    const oa = providerOrder[pa];
    const ob = providerOrder[pb];
    const an = oa != null && oa !== "" && Number.isFinite(Number(oa)) ? Number(oa) : null;
    const bn = ob != null && ob !== "" && Number.isFinite(Number(ob)) ? Number(ob) : null;
    if (an != null && bn != null) return an - bn;
    if (an != null) return -1;
    if (bn != null) return 1;
    return pa.localeCompare(pb);
  });
  // 展平返回。
  const result = [];
  for (const provider of providers) result.push(...groups.get(provider));
  return result;
}

// 供应商排序后的组键数组（给组间拖拽 / 渲染组标题用）。
export function orderedProviderKeys(models, providerOrder = {}) {
  if (!Array.isArray(models)) return [];
  const providers = new Set();
  for (const model of models) {
    const p = model.provider || String(model.id).split("/")[0];
    providers.add(p);
  }
  return [...providers].sort((pa, pb) => {
    const oa = providerOrder[pa];
    const ob = providerOrder[pb];
    const an = oa != null && oa !== "" && Number.isFinite(Number(oa)) ? Number(oa) : null;
    const bn = ob != null && ob !== "" && Number.isFinite(Number(ob)) ? Number(ob) : null;
    if (an != null && bn != null) return an - bn;
    if (an != null) return -1;
    if (bn != null) return 1;
    return pa.localeCompare(pb);
  });
}
