// 按分数生成组合的候选排序纯函数：分数、供应商、模型三个列可切换升降序。
// 每个候选项都有排序值：优先显式 sortValue，其次评估 score，最后用默认分兜底。

// 没有评估分且默认评分表也未命中时的兜底分；保证排序值永远非空。
export const DEFAULT_SORT_VALUE = 60;

// 允许排序的列。
export const CANDIDATE_SORT_KEYS = ["score", "provider", "model"];

// 读取候选项的排序值，缺失或非法时返回默认分。
export function resolveSortValue(reason) {
  if (!reason || typeof reason !== "object") return DEFAULT_SORT_VALUE;
  // 预览行用 score，模型选择表用 compositeScore；两者都缺失时统一回落到默认分。
  for (const value of [reason.sortValue, reason.score, reason.compositeScore]) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value.trim()) {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return DEFAULT_SORT_VALUE;
}

// 给 UI 候选数据补非空 sortValue；候选表、排序和生成顺序共用这个字段。
export function withCandidateSortValue(candidate) {
  return { ...candidate, sortValue: resolveSortValue(candidate) };
}

// 点击同一列切换升降序，点击新列时使用该列的默认方向。
export function nextSortState(current, key) {
  const activeKey = CANDIDATE_SORT_KEYS.includes(key) ? key : "score";
  if (current?.key === activeKey) {
    return { key: activeKey, direction: current.direction === "asc" ? "desc" : "asc" };
  }
  return { key: activeKey, direction: activeKey === "score" ? "desc" : "asc" };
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
export function sortCandidateReasons(reasons, key = "score", direction = "desc", manualOrder = {}) {
  const list = Array.isArray(reasons) ? reasons : [];
  const ascending = direction === "asc";
  return list
    .map((reason, index) => ({ reason, index }))
    .sort((left, right) => {
      let compared = 0;
      if (key === "provider") {
        compared = providerLabel(left.reason).localeCompare(providerLabel(right.reason));
        if (!ascending) compared = -compared;
      } else if (key === "model") {
        compared = modelLabel(left.reason).localeCompare(modelLabel(right.reason));
        if (!ascending) compared = -compared;
      } else {
        compared = ascending
          ? resolveSortValue(left.reason) - resolveSortValue(right.reason)
          : resolveSortValue(right.reason) - resolveSortValue(left.reason);
      }
      if (compared) return compared;
      // 供应商/模型同列时，分数仍从高到低作为次级排序。
      if (key !== "score") {
        compared = resolveSortValue(right.reason) - resolveSortValue(left.reason);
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
