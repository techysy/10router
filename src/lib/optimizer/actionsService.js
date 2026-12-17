// 将已校验建议转换为仅在请求前生效、可到期和可撤销的运行时动作。
import { getCombos } from "@/lib/db/repos/combosRepo.js";
import {
  createOptimizerAction,
  getOptimizerActionById,
  listOptimizerActions,
  listOptimizerUserOverrides,
  updateOptimizerAction,
} from "@/lib/db/repos/optimizerRepo.js";
import { refreshOptimizerRuntime } from "@/sse/services/optimizerRuntime.js";
import { getSuggestionEventKey, isMatchingUserOverride } from "./runtimeActions.js";
// 日志里的 provider id 可能与组合中的 uiAlias 不同，展开授权目标时必须归一化。
import { modelMatchesReference } from "./providerAliases.js";

// 将秒数转换为动作到期时间。
function expiryIso(seconds, now = Date.now()) {
  // 非正数表示长期有效，但仍可手动结束。
  if (!Number.isFinite(Number(seconds)) || Number(seconds) <= 0) return null;
  // 返回 ISO 时间。
  return new Date(now + Number(seconds) * 1000).toISOString();
}

// 执行一批建议；整个过程只写优化器动作表，不调用组合更新。
export async function applyOptimizerSuggestions(suggestions = [], options = {}) {
  // 注入仓储用于测试，生产使用真实数据库。
  const repos = options.repos || { getCombos, createOptimizerAction, listOptimizerUserOverrides, updateOptimizerAction };
  // 注入运行时刷新函数。
  const refresh = options.refreshOptimizerRuntime || refreshOptimizerRuntime;
  // 读取用户覆盖；旧测试未提供时按空集合处理。
  const overrides = repos.listOptimizerUserOverrides ? await repos.listOptimizerUserOverrides() : [];
  // 读取组合仅用于验证授权和展开作用域，不保存其快照。
  const combos = await repos.getCombos();
  // 按名称建立授权组合映射。
  const comboByName = new Map(combos.map((combo) => [combo.name, combo]));
  // 读取初始授权集合。
  let allowedCombos = new Set(options.settings?.comboNames || []);
  // 暂停和重排都属于模型级建议，需要展开到包含该模型的授权组合和适配器。
  const scopedSuggestions = suggestions.flatMap((suggestion) => {
    // 已指定组合或不支持自动执行的建议保留原作用域，由后续校验拒绝。
    if (suggestion.comboName || !["pause_model", "reorder_model"].includes(suggestion.type)) return [suggestion];
    // 找出包含该模型的授权组合。
    const matches = options.settings?.applyToCombos === false
      ? []
      : combos.filter((item) => allowedCombos.has(item.name)
        && (item.models || []).some((model) => modelMatchesReference(suggestion.model, model)));
    // 每个组合生成独立运行时动作。
    const targets = matches.map((combo) => ({ ...suggestion, comboId: combo.id, comboName: combo.name, scope: "combo" }));
    // 适配器开启时增加独立适配器作用域。
    if (options.settings?.applyToAdapters !== false) targets.push({ ...suggestion, scope: "adapter" });
    // 没有目标时保留建议，由后续授权检查返回明确原因。
    return targets.length ? targets : [{ ...suggestion, scope: "none" }];
  });
  // 保存逐项执行结果。
  const results = [];
  // 逐个处理建议，单项失败不影响其他项。
  for (const suggestion of scopedSuggestions) {
    try {
      // 每个动作前重读最新设置，确保分析期间撤权立即生效。
      const latestSettings = options.getLatestSettings ? await options.getLatestSettings() : options.settings;
      // 总开关关闭后停止本批新动作；手动显式申请应用时不受总开关限制。
      if (latestSettings?.enabled === false && options.apply !== true) {
        results.push({ ok: false, model: suggestion.model, type: suggestion.type, error: "optimizer_disabled_during_analysis" });
        continue;
      }
      // 更新最新授权集合。
      allowedCombos = new Set(latestSettings?.comboNames || []);
      // 适配器和组合入口分别检查。
      if (suggestion.scope === "adapter" && latestSettings?.applyToAdapters === false) {
        results.push({ ok: false, model: suggestion.model, type: suggestion.type, error: "adapter_optimization_disabled" });
        continue;
      }
      // 组合建议必须命中最新授权集合。
      if (suggestion.comboName && (!allowedCombos.has(suggestion.comboName) || !comboByName.has(suggestion.comboName))) {
        results.push({ ok: false, model: suggestion.model, type: suggestion.type, error: "combo_not_authorized" });
        continue;
      }
      // 组合总开关关闭时不创建组合动作。
      if (suggestion.comboName && latestSettings?.applyToCombos === false) {
        results.push({ ok: false, model: suggestion.model, type: suggestion.type, error: "combo_optimization_disabled" });
        continue;
      }
      // 没有合法目标时不创建全局动作。
      if (suggestion.scope === "none") {
        results.push({ ok: false, model: suggestion.model, type: suggestion.type, error: "no_authorized_target" });
        continue;
      }
      // 自动暂停和重排分别受独立开关控制。
      if (suggestion.type === "pause_model" && latestSettings?.autoDisable === false) {
        results.push({ ok: false, model: suggestion.model, type: suggestion.type, error: "auto_disable_disabled" });
        continue;
      }
      // 自动重排只影响本次请求顺序，不修改组合模型数组。
      if (suggestion.type === "reorder_model" && latestSettings?.autoReorder === false) {
        results.push({ ok: false, model: suggestion.model, type: suggestion.type, error: "auto_reorder_disabled" });
        continue;
      }
      // 新增模型只能走用户明确确认的工作台生成流程。
      if (suggestion.type === "add_model") {
        results.push({ ok: false, model: suggestion.model, type: suggestion.type, error: "add_model_requires_explicit_generation" });
        continue;
      }
      // 只接受已登记的运行时动作类型。
      if (!["pause_model", "reorder_model"].includes(suggestion.type)) {
        results.push({ ok: false, model: suggestion.model, type: suggestion.type, error: "unsupported_action" });
        continue;
      }
      // 同一事件被用户提前恢复或撤销后不再重复应用。
      const eventKey = getSuggestionEventKey(suggestion, options.runId);
      // 无可信事件身份的建议不执行，防止误杀和伪造。
      if (!eventKey) {
        results.push({ ok: false, model: suggestion.model, type: suggestion.type, error: "no_trusted_event_identity" });
        continue;
      }
      if (isMatchingUserOverride(overrides, { ...suggestion, eventKey })) {
        results.push({ ok: false, model: suggestion.model, type: suggestion.type, error: "user_override" });
        continue;
      }
      // 幂等键包含运行、事件、类型、模型和精确作用域。
      const idempotencyKey = `${options.runId || "manual"}|${eventKey}|${suggestion.type}|${suggestion.model}|${suggestion.comboName || suggestion.scope || "global"}`;
      // 开始时间允许测试注入。
      const startsAt = options.now || new Date().toISOString();
      // 暂停优先使用建议时长，重排使用默认策略时长；所有 AI 动作都必须有期限。
      const requestedSeconds = suggestion.type === "pause_model"
        ? Number(suggestion.durationSeconds) || Number(latestSettings?.autoPauseSeconds) || 300
        : Number(latestSettings?.autoPauseSeconds) || 300;
      // 服务端再次夹取时长，不能只依赖 AI 输出或分析器的前置校验。
      const minSeconds = Math.max(1, Number(latestSettings?.minPauseSeconds) || 60);
      const maxSeconds = Math.max(minSeconds, Number(latestSettings?.maxPauseSeconds) || 21600);
      const seconds = Math.min(maxSeconds, Math.max(minSeconds, requestedSeconds));
      const expiresAt = expiryIso(seconds, Date.parse(startsAt) || Date.now());
      // 优先级允许显式 0，只有缺失或非有限数字才使用默认 20。
      const rawPriority = suggestion.priority ?? suggestion.evidence?.priority;
      const numericPriority = Number(rawPriority);
      const actionPriority = Number.isFinite(numericPriority) ? Math.max(0, Math.min(100, numericPriority)) : 20;
      // 创建或复用运行时动作；前后快照保持为空，证明不会写回组合。
      const action = await repos.createOptimizerAction({
        runId: options.runId || null,
        idempotencyKey,
        type: suggestion.type,
        scope: suggestion.comboName ? "combo" : suggestion.scope || "optimizer",
        comboId: suggestion.comboId || comboByName.get(suggestion.comboName)?.id || null,
        comboName: suggestion.comboName || null,
        model: suggestion.model,
        reason: suggestion.reason || null,
        evidence: { ...(suggestion.evidence || {}), eventKey, source: suggestion.source || "rule", priority: actionPriority, capability: suggestion.capability || null },
        beforeSnapshot: null,
        afterSnapshot: null,
        status: "active",
        startsAt,
        expiresAt,
      });
      // 返回创建结果，重复执行由幂等键识别。
      results.push({ ok: true, actionId: action.id, model: suggestion.model, type: suggestion.type, comboName: suggestion.comboName || null, expiresAt, duplicate: action.created === false });
    } catch (error) {
      // 单项异常不影响其他建议。
      results.push({ ok: false, model: suggestion.model, type: suggestion.type, error: error?.message || "action_failed" });
    }
  }
  // 刷新时重新读取数据库设置，不能继续使用 AI 分析开始前的旧授权快照。
  await refresh({ force: true });
  // 返回执行汇总。
  return { results, applied: results.filter((item) => item.ok).length };
}

// 为结束的动作记录同事件用户覆盖，防止新运行重复应用同一故障。
async function recordOverride(action, source, repos) {
  // 没有模型或事件身份时无法安全匹配。
  if (!action?.model) return null;
  // 计算原动作事件键。
  const eventKey = action.evidence?.eventKey || `legacy:${action.idempotencyKey}`;
  // 覆盖范围继承原动作。
  const scope = action.scope || (action.comboName ? "combo" : "optimizer");
  // 固定幂等键保证重复结束不会产生多条覆盖。
  return repos.createOptimizerAction({
    runId: action.runId || null,
    idempotencyKey: `user_override|${scope}|${action.comboName || "global"}|${action.model}|${eventKey}`,
    type: "user_override",
    scope,
    comboId: action.comboId || null,
    comboName: action.comboName || null,
    model: action.model,
    reason: source === "undo" ? "用户撤销优化动作" : "用户提前恢复模型",
    evidence: { eventKey, source, supersedesActionId: action.id },
    beforeSnapshot: null,
    afterSnapshot: null,
    // 新状态机：覆盖记录使用 active + user 命名空间，通过 type=user_override 区分。
    status: "active",
    namespace: "user",
    startsAt: new Date().toISOString(),
    expiresAt: null,
  });
}

// 提前恢复一个活动动作；只结束内存策略状态，不修改组合。
export async function releaseOptimizerAction(actionId, options = {}) {
  // 注入仓储或使用生产仓储。
  const repos = options.repos || { getOptimizerActionById, createOptimizerAction, updateOptimizerAction };
  const refresh = options.refreshOptimizerRuntime || refreshOptimizerRuntime;
  // 查询动作。
  const action = await repos.getOptimizerActionById(actionId);
  // 不存在时返回 404。
  if (!action) return { ok: false, status: 404, error: "动作不存在" };
  // 已结束（含新状态机 archived）时保持幂等成功。
  if (["undone", "released", "expired", "overridden", "archived"].includes(action.status)) return { ok: true, action, alreadyFinished: true };
  // 标记为 released，使其立即退出请求策略。
  const updated = await repos.updateOptimizerAction(actionId, { status: "released", undoneAt: new Date().toISOString(), undoResult: { mode: "release", configChanged: false } });
  // 记录同事件覆盖。
  await recordOverride(action, "release", repos);
  // 刷新运行时并读取最新设置。
  await refresh({ force: true });
  // 返回成功结果。
  return { ok: true, action: updated, configChanged: false };
}

// 撤销动作与提前恢复在运行时模型下等价，均不回滚组合配置。
export async function undoOptimizerAction(actionId, options = {}) {
  // 注入仓储或使用生产仓储。
  const repos = options.repos || { getOptimizerActionById, createOptimizerAction, updateOptimizerAction };
  const refresh = options.refreshOptimizerRuntime || refreshOptimizerRuntime;
  // 查询动作。
  const action = await repos.getOptimizerActionById(actionId);
  // 不存在时返回 404。
  if (!action) return { ok: false, status: 404, error: "动作不存在" };
  // 已撤销时幂等返回。
  if (action.status === "undone") return { ok: true, action, alreadyUndone: true, configChanged: false };
  // 标记撤销完成。
  const updated = await repos.updateOptimizerAction(actionId, { status: "undone", undoneAt: new Date().toISOString(), undoResult: { mode: "undo", configChanged: false } });
  // 记录同事件覆盖。
  await recordOverride(action, "undo", repos);
  // 刷新运行时并读取最新设置。
  await refresh({ force: true });
  // 返回成功结果，不存在组合字段冲突。
  return { ok: true, action: updated, restoredFields: [], conflicts: [], configChanged: false };
}

// 撤销一次运行产生的全部运行时动作。
export async function undoOptimizerRun(runId, options = {}) {
  // 合并默认仓储和测试/调用方注入，避免只注入列表时逐项撤销缺少查询或更新方法。
  const repos = { getOptimizerActionById, createOptimizerAction, updateOptimizerAction, listOptimizerActions, ...(options.repos || {}) };
  // 将合并后的依赖继续传给单动作撤销。
  const undoOptions = { ...options, repos };
  // 每页最多 500 条，持续翻页直到取完，避免大 run 只撤销前 500 条。
  const pageSize = 500;
  // 偏移量随完整页面递增。
  let offset = 0;
  // 先收集待撤销动作，避免分页期间新增的 user_override 改变 OFFSET 结果。
  const actions = [];
  // 循环读取每一页，直到返回不足一页。
  while (true) {
    // 查询当前页；此阶段不写动作表，稳定排序下不会发生页位移。
    const page = await repos.listOptimizerActions({ runId, limit: pageSize, offset });
    // 空页或异常缺失都结束分页。
    if (!Array.isArray(page) || page.length === 0) break;
    // 用户覆盖是审计记录，不是需要撤销的优化动作。
    actions.push(...page.filter((action) => action.type !== "user_override"));
    // 不足一页说明已经到末页。
    if (page.length < pageSize) break;
    // 前进到下一页。
    offset += pageSize;
  }
  // 保存逐项结果。
  const results = [];
  // 收集完成后才写入撤销状态和覆盖记录，不再影响前面的分页集合。
  for (const action of actions) {
    const result = await undoOptimizerAction(action.id, undoOptions);
    results.push({ actionId: action.id, ...result });
  }
  // 返回汇总；运行时模型不会产生组合冲突。
  return { results, conflicts: [], configChanged: false };
}
