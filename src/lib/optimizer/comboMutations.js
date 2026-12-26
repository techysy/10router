// 组合自动修改与三方撤销的纯函数，不直接访问数据库。

// 比较两个值是否按 JSON 语义相等。
function equalValue(left, right) {
  // 使用稳定序列化比较数组和对象。
  return JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
}

// 对模型列表去重并保留原顺序，同时拒绝空模型名。
export function normalizeModelList(models) {
  // 非数组不能作为组合成员。
  if (!Array.isArray(models)) return [];
  // 使用集合去重。
  const seen = new Set();
  // 保存合法模型。
  const result = [];
  // 逐项清理。
  for (const model of models) {
    // 只接受非空字符串。
    if (typeof model !== "string" || !model.trim()) continue;
    // 去除首尾空白。
    const normalized = model.trim();
    // 已存在的模型不重复加入。
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(normalized);
  }
  // 返回规范化列表。
  return result;
}

// 应用一个已校验的组合建议，返回新组合和变更字段。
export function planComboMutation(combo, suggestion, options = {}) {
  // 没有组合或模型列表时拒绝。
  if (!combo || !Array.isArray(combo.models)) return { ok: false, error: "combo_not_found" };
  // 授权组合名称集合由调用方传入。
  const allowedCombos = options.allowedCombos instanceof Set ? options.allowedCombos : null;
  // 非授权组合禁止写入。
  if (allowedCombos && !allowedCombos.has(combo.name)) return { ok: false, error: "combo_not_authorized" };
  // 保存原模型和手动禁用列表。
  const beforeModels = normalizeModelList(combo.models);
  const beforeDisabled = normalizeModelList(combo.disabledModels);
  // 复制为可编辑数组。
  let models = [...beforeModels];
  let disabledModels = [...beforeDisabled];
  // 记录变更字段。
  const changedFields = [];
  // 暂停建议只生成独立动作，不写入手动禁用，避免破坏最终兜底。
  if (suggestion.type === "pause_model") {
    // 确认模型是当前组合成员或候选池成员。
    if (!beforeModels.includes(suggestion.model) && !(options.extraCandidates || []).includes(suggestion.model)) {
      return { ok: false, error: "model_not_in_combo" };
    }
    // 标记为仅调度器暂停，不修改组合字段。
    return { ok: true, changedFields: [], next: { models, disabledModels }, before: { models: beforeModels, disabledModels: beforeDisabled } };
  }
  // 重排建议把目标模型移到最前，其他成员保持相对顺序。
  if (suggestion.type === "reorder_model") {
    // 目标必须是现有成员。
    if (!models.includes(suggestion.model)) return { ok: false, error: "model_not_in_combo" };
    // 生成目标优先的新顺序。
    models = [suggestion.model, ...models.filter((model) => model !== suggestion.model)];
    if (!equalValue(models, beforeModels)) changedFields.push("models");
  } else if (suggestion.type === "add_model") {
    // 新模型必须在允许模型集合中。
    const allowedModels = options.allowedModels instanceof Set ? options.allowedModels : null;
    if (allowedModels && !allowedModels.has(suggestion.model)) return { ok: false, error: "model_out_of_scope" };
    // 已存在时无需重复添加。
    if (!models.includes(suggestion.model)) {
      models.push(suggestion.model);
      changedFields.push("models");
    }
  } else if (suggestion.type === "disable_combo_member") {
    // 该动作只用于用户明确授权的组合级停用；默认暂停不走这里。
    if (!models.includes(suggestion.model)) return { ok: false, error: "model_not_in_combo" };
    if (!disabledModels.includes(suggestion.model)) {
      disabledModels.push(suggestion.model);
      changedFields.push("disabledModels");
    }
  } else if (suggestion.type !== "none") {
    // 未登记动作一律拒绝。
    return { ok: false, error: "unsupported_action" };
  }
  // 返回修改计划和完整前后快照。
  return {
    ok: true,
    changedFields,
    before: { models: beforeModels, disabledModels: beforeDisabled },
    next: { models, disabledModels },
  };
}

// 计算三方合并撤销：基线为动作前，撤销目标为动作后，当前值为用户最新值。
export function planComboUndo(beforeSnapshot, afterSnapshot, currentCombo) {
  // 缺少任一快照时不能安全撤销。
  if (!beforeSnapshot || !afterSnapshot || !currentCombo) return { ok: false, error: "snapshot_missing" };
  // 保存合并后的模型和禁用列表。
  const merged = {};
  // 保存发生冲突的字段。
  const conflicts = [];
  // 保存实际可恢复字段。
  const restoredFields = [];
  // 逐字段处理 models 和 disabledModels。
  for (const field of ["models", "disabledModels"]) {
    // 动作前的值。
    const before = beforeSnapshot[field];
    // 动作后的值。
    const after = afterSnapshot[field];
    // 当前值。
    const current = currentCombo[field];
    // 当前值与动作后相同，说明用户没有再改，可以恢复动作前。
    if (equalValue(current, after)) {
      merged[field] = before;
      if (!equalValue(before, after)) restoredFields.push(field);
      continue;
    }
    // 当前值已经等于动作前，说明用户自行恢复，无需写入。
    if (equalValue(current, before)) {
      merged[field] = current;
      continue;
    }
    // 用户修改了同一字段，不能静默覆盖。
    conflicts.push({ field, before, after, current });
  }
  // 有冲突时返回差异，不生成覆盖计划。
  if (conflicts.length) return { ok: false, error: "undo_conflict", conflicts };
  // 返回可安全写入的当前组合值。
  return { ok: true, restoredFields, next: { ...currentCombo, ...merged } };
}
