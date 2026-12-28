// 候选排序纯函数：score/provider/model 三列可切换升降序。
// 排序值 = 综合评分（直接用）；默认按分数升序排前（低分在前），无评分模型排最后。
// 例如 60 分模型 sortValue=60，90 分模型 sortValue=90 → 60 排前面（ascending）。

// 展示默认能力分：无评估分模型的兜底展示分；仅用于 UI 展示，不作为排序位置。
export const DEFAULT_CAPABILITY_SCORE = 60;
// 向下兼容别名；历史引用点多，暂保留不破坏。
export const DEFAULT_SORT_VALUE = DEFAULT_CAPABILITY_SCORE;
// 无评分模型的排序哨兵：排在所有已评分模型之后（“已评分低分在前、无评分最后”）。
export const UNSCORED_SORT_VALUE = Number.MAX_SAFE_INTEGER;

// 允许排序的列。
export const CANDIDATE_SORT_KEYS = ["score", "provider", "model"];

// 把能力分转成排序值；使用能力分本身作为排序值（低分模型排前）。
// 无评分时返回无分哨兵，保证排在所有已评分模型之后。
export function capabilityToSortValue(score) {
  // 数字能力分直接取整返回。
  if (typeof score === "number" && Number.isFinite(score)) return Math.round(score);
  // 字符串能力分尝试解析后再返回。
  if (typeof score === "string" && score.trim()) {
    const parsed = Number(score);
    if (Number.isFinite(parsed)) return Math.round(parsed);
  }
  // 无评分 → 排最后哨兵。
  return UNSCORED_SORT_VALUE;
}

// 读取用户手动编辑的排序值；空值和非法值不覆盖默认排序值。
function readSortValueOverride(overrides, model) {
  if (!overrides || typeof overrides !== "object" || !model) return undefined;
  if (!Object.prototype.hasOwnProperty.call(overrides, model)) return undefined;
  return overrides[model];
}

// 读取候选项的排序值；默认 = 综合评分（低分模型排前）。
// 优先级：手动覆盖 → reason.sortValue → reason.score → reason.compositeScore → 无分哨兵（排最后）。
export function resolveSortValue(reason, overrides) {
  // 空 reason 直接返回无分哨兵（排在已评分模型之后）。
  if (!reason || typeof reason !== "object") return UNSCORED_SORT_VALUE;
  // 手动覆盖优先；用户输入的已经是排序值语义。
  const override = readSortValueOverride(overrides, reason.model);
  if (override != null && override !== "") {
    const num = Number(override);
    if (Number.isFinite(num)) return num;
  }
  // reason.sortValue 保留向下兼容。
  if (typeof reason.sortValue === "number" && Number.isFinite(reason.sortValue)) return reason.sortValue;
  // reason.score / compositeScore 是能力分，直接当排序值。
  const rawScore = reason.score ?? reason.compositeScore;
  return capabilityToSortValue(rawScore);
}

// 给 UI 候选数据补非空 sortValue；候选表、排序和生成顺序共用这个字段。
export function withCandidateSortValue(candidate) {
  return { ...candidate, sortValue: resolveSortValue(candidate) };
}

// 点击同一列切换升降序，点击新列时使用该列的默认方向。
// score 列默认升序（低分在前，从低到高）；文本列默认升序。
export function nextSortState(current, key) {
  const activeKey = CANDIDATE_SORT_KEYS.includes(key) ? key : "score";
  if (current?.key === activeKey) {
    return { key: activeKey, direction: current.direction === "asc" ? "desc" : "asc" };
  }
  // 所有列默认升序（score 从低到高，文本按字典序）。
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
  // 升序 = 分数小的排前（从低到高）；无分模型（哨兵）自然排最后。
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
      // 供应商/模型同列时，分数小的（低分）作为次级排序，始终升序（从低到高）。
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

// 生成预览和最终保存的统一顺序：按排序值从小到大（小=优先 → 低分模型在前），
// 与 comboSort 的“从低分到高分”及组合预览顺序保持一致；无分模型（哨兵）排最后。
// 同分保持传入名单的原始顺序。
// sortValues 是 { [model]: number }，通常由预览行的默认排序值和手动编辑值合并而成。
export function sortModelIdsBySortValue(models, sortValues = {}) {
  const list = Array.isArray(models) ? models : [];
  return list
    .map((model, index) => ({ model, index, value: resolveSortValue({ model }, sortValues) }))
    .sort((left, right) => {
      // 升序：分数小的（低分）排前；无分哨兵自然排最后。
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
// modelSortValues：{ modelId: number } 小=优先；未配置的模型按 compositeScore 正序兜底（低分在前）。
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
      // 无手动排序值时按综合分正序（低分在前，与「排序值越小越优先」语义一致）。
      const as = a.compositeScore ?? a.sortValue;
      const bs = b.compositeScore ?? b.sortValue;
      if (typeof as === "number" && typeof bs === "number" && Number.isFinite(as) && Number.isFinite(bs)) return as - bs;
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
