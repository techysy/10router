// 请求前优化策略纯函数：只调整候选顺序和首选集合，不执行数据库或网络访问。
// 引擎层独立规范化模型键，避免 open-sse 反向依赖 src。
import { canonicalProviderId, canonicalModelIdentity, modelMatchesReference } from "./optimizerProviderAliases.js";
function normalizeModelKey(value) {
  // 非字符串值不参与匹配。
  if (typeof value !== "string") return "";
  // 去掉空白，保持供应商和模型原有大小写。
  return value.trim().replace(/\s+/g, "");
}

// 从模型键提取供应商 id："openai/gpt-4o" → "openai"；没有 "/" 时整体作为 provider。
function extractProvider(modelKey) {
  if (!modelKey) return "";
  const slashIndex = modelKey.indexOf("/");
  return slashIndex >= 0 ? modelKey.slice(0, slashIndex).toLowerCase() : modelKey.toLowerCase();
}

// 将时间值安全转换为毫秒时间戳。
function timeValue(value) {
  // 空值视为没有到期时间。
  if (!value) return null;
  // 解析 ISO 时间或数字时间戳。
  const timestamp = typeof value === "number" ? value : Date.parse(value);
  // 非法时间返回 null。
  return Number.isFinite(timestamp) ? timestamp : null;
}

// 判断动作在当前时刻是否仍然有效。
function isActionActive(action, nowMs) {
  // 非 active 状态不参与排除。
  if (!action || action.status !== "active") return false;
  // 有到期时间且已经过期则不参与。
  const expires = timeValue(action.expiresAt);
  if (expires !== null && expires <= nowMs) return false;
  // 尚未开始的动作也不参与。
  const starts = timeValue(action.startsAt);
  if (starts !== null && starts > nowMs) return false;
  // 其他活动动作有效。
  return true;
}

// 判断动作是否属于当前组合或适配器调用，防止授权组合的限流状态波及其他入口。
function actionMatchesContext(action, context = {}) {
  // 纯函数未提供调用上下文时保持兼容；真实聊天始终传 kind。
  if (!context.kind && !context.comboName) return true;
  // 混合候选中的追加模型属于适配器，而不是原组合成员。
  const isAdapter = context.kind === "adapter" || context.adapterModelKeys?.has(normalizeModelKey(action.model));
  // 组合未授权时，原组合成员不接受任何 AI 组合动作。
  if (!isAdapter && context.comboAuthorized === false) return false;
  // 组合动作必须精确匹配授权组合名，且不能作用于追加的适配器模型。
  if (action.comboName || action.scope === "combo") {
    return context.kind === "combo" && !isAdapter && action.comboName === context.comboName;
  }
  // 适配器动作只影响独立适配器或组合中追加的适配器候选。
  if (action.scope === "adapter") return Boolean(isAdapter);
  // 未声明作用域的旧记录只用于适配器候选，避免隐式影响其他组合。
  return Boolean(isAdapter) && (!action.scope || action.scope === "optimizer" || action.scope === "global");
}

// 限流规则的生效窗口：手动时长按配置起点计算，0 时长改用运行时按实时信号注入的截止时间。
// 没有可证明的窗口时返回 null，规则不排除候选，避免把供应商永久锁死。
function rateLimitWindow(rule, nowMs) {
  // 手动时长优先。
  const seconds = Number(rule.cooldownSeconds);
  if (Number.isFinite(seconds) && seconds > 0) {
    // 起点优先使用配置的窗口起点，其次规则创建时间。
    const start = timeValue(rule.cooldownStartedAt) ?? timeValue(rule.createdAt);
    // 没有起点就无法计算到期时间。
    if (start === null) return null;
    // 返回可核对的手动窗口。
    return { expiresAt: start + seconds * 1000, seconds, source: "manual" };
  }
  // 自动模式只接受运行时根据 Retry-After、基础退避和倍数算出的截止时间。
  const until = timeValue(rule.activeRateLimitUntil);
  // 没有实时限流信号时不排除。
  if (until === null) return null;
  // 返回自动窗口，剩余秒数只用于解释。
  return { expiresAt: until, seconds: Math.max(0, Math.round((until - nowMs) / 1000)), source: rule.rateLimitSource || "auto" };
}

// 判断用户规则是否匹配当前候选、能力和调用入口。
function ruleMatches(rule, model, context) {
  // 只读取显式 provider；旧 models 字段和具体模型 ID 不参与规则匹配。
  const targetProvider = typeof rule.provider === "string" ? rule.provider.trim().toLowerCase() : "";
  // provider 为空表示该规则未配置目标，不匹配任何候选。
  if (!targetProvider) return false;
  // 纯 provider 级匹配：提取候选供应商 id 与 targetProvider 对比。
  if (canonicalProviderId(extractProvider(model)) !== canonicalProviderId(targetProvider)) return false;
  // 统一能力名的大小写、下划线和驼峰差异，例如 audioInput 与 audio_input。
  const normalizeCapability = (value) => String(value || "").toLowerCase().replace(/[\s_-]+/g, "");
  // 能力列表为空表示所有请求类型；否则必须匹配已识别的请求能力。
  if (Array.isArray(rule.capabilities) && rule.capabilities.length) {
    // 当前请求能力使用同一规范化函数。
    const target = normalizeCapability(context.targetCapability || "text");
    // 任一能力分组匹配即可。
    if (!rule.capabilities.some((capability) => normalizeCapability(capability) === target)) return false;
  }
  // 其他情况匹配。
  return true;
}

// 构造模型到活动限流动作的映射。
export function buildActionMap(actions = [], now = Date.now(), context = {}) {
  // 统一当前时间。
  const nowMs = timeValue(now) || Date.now();
  // 保存每个模型的有效动作；读取时同时支持 provider 别名和供应商级动作。
  const byModel = new Map();
  // 遍历动作。
  for (const action of actions) {
    // 关闭自动暂停后，已有暂停记录也立即退出决策。
    if (context.autoDisable === false && action.type === "pause_model") continue;
    // 适配器优化关闭时，纯适配器和组合内追加的适配器候选都不接受适配器动作。
    const actionIsAdapter = context.kind === "adapter" || context.adapterModelKeys?.has(normalizeModelKey(action.model));
    if (context.applyToAdapters === false && actionIsAdapter && action.scope !== "combo") continue;
    // 动作只在其授权范围内生效。
    if (!actionMatchesContext(action, context)) continue;
    // 只处理暂停和降权类动作。
    if (!["pause_model", "reorder_model", "add_model"].includes(action.type)) continue;
    // 过期或已撤销动作跳过。
    if (!isActionActive(action, nowMs)) continue;
    // 规范化模型键。
    const model = normalizeModelKey(action.model);
    if (!model) continue;
    // 以规范化身份建立索引，供应商级动作使用 provider 作为键。
    const identity = canonicalModelIdentity(model);
    const actionKey = identity.name ? identity.id : identity.provider;
    if (!actionKey) continue;
    // 获取或创建模型动作列表。
    const list = byModel.get(actionKey) || [];
    list.push(action);
    byModel.set(actionKey, list);
  }
  // 返回映射。
  return byModel;
}

// 读取候选命中的原始模型、规范模型和供应商级动作，并按动作 ID 去重。
function getActionsForModel(actionMap, model) {
  // 先计算候选的规范 provider 与模型名。
  const identity = canonicalModelIdentity(model);
  // 同一动作可能被原始键和规范键同时命中，使用 Map 保持唯一。
  const uniqueActions = new Map();
  // 依次检查原始完整 ID、规范完整 ID 和供应商级键。
  for (const key of new Set([model, identity.name ? identity.id : "", identity.provider])) {
    // 空键不参与查询。
    if (!key) continue;
    // 遍历该键下的活动动作。
    for (const action of actionMap.get(key) || []) {
      // 优先使用持久化 ID，没有 ID 时使用对象本身作为去重键。
      const dedupeKey = action.id || action;
      // 只保留第一次出现的动作，避免重复计分。
      if (!uniqueActions.has(dedupeKey)) uniqueActions.set(dedupeKey, action);
    }
  }
  // 返回去重后的动作列表。
  return [...uniqueActions.values()];
}

// 根据评估记录构造模型健康摘要；无数据时保持 null 而不是低分。
export function buildAssessmentMap(assessments = []) {
  // 保存每个模型的最新能力状态。
  const byModel = new Map();
  // 按评估时间从旧到新排序，确保新记录覆盖旧记录。
  const sorted = [...assessments].sort((a, b) => Date.parse(a.assessedAt || 0) - Date.parse(b.assessedAt || 0));
  // 遍历评估。
  for (const assessment of sorted) {
    // 规范化模型键。
    const model = normalizeModelKey(assessment.model);
    if (!model) continue;
    // 获取或创建摘要。
    const summary = byModel.get(model) || { capabilities: {}, latencyMs: null, failures: 0, passes: 0 };
    // 保存该能力的最新状态和证据来源。
    summary.capabilities[assessment.capability] = {
      status: assessment.status,
      source: assessment.evidenceSource,
      latencyMs: assessment.latencyMs,
      at: assessment.assessedAt,
    };
    // 统计明确失败，但限流和超时不与“不支持”混为一谈。
    if (assessment.status === "fail" || assessment.status === "unsupported") summary.failures += 1;
    if (assessment.status === "pass") summary.passes += 1;
    // 记录最近一次成功探针延迟。
    if (assessment.status === "pass" && Number.isFinite(assessment.latencyMs)) summary.latencyMs = assessment.latencyMs;
    byModel.set(model, summary);
  }
  // 返回模型健康映射。
  return byModel;
}

// 计算单个模型的稳定排序分，分数越低越优先；无证据不加分也不减分。
function scoreCandidate(model, context) {
  // 用户规则对排序的调整分，负数优先、正数降权。
  let ruleAdjustment = 0;
  // 记录命中的规则，供决策解释返回给面板和路由卡片。
  const matchedRules = [];
  // 同模型只让优先级最高的一条 prefer/avoid 调整顺序，避免多条规则无限叠加。
  let weightedRuleApplied = false;
  // 逐条匹配声明式规则；规则已按 priority 降序排列。
  for (const rule of context.rules || []) {
    // 不匹配当前模型/能力/入口的规则跳过。
    if (!ruleMatches(rule, model, context)) continue;
    // 记录规则 ID 和名称。
    matchedRules.push({ id: rule.id, name: rule.name, action: rule.action });
    // 排除和观察不占用唯一天平名额。
    if (rule.action === "exclude" || rule.action === "observe") continue;
    // 已有更高优先级的 prefer/avoid 生效时，后续仅保留命中说明。
    if (weightedRuleApplied) continue;
    // 优先规则减分，回避规则加分；权重范围由设置规范化保证。
    if (rule.action === "prefer") ruleAdjustment -= Math.max(0, Number(rule.weight) || 0);
    if (rule.action === "avoid") ruleAdjustment += Math.max(0, Number(rule.weight) || 0);
    // 标记本候选的方向性规则已确定。
    weightedRuleApplied = true;
  }
  // 原始索引用于稳定排序。
  const originalIndex = context.index;
  // 活动动作使模型明显后置，但不删除兜底资格。
  // 同时读取精确模型动作、规范化身份动作和供应商级动作。
  const actions = getActionsForModel(context.actionMap, model);
  const paused = actions.some((action) => action.type === "pause_model");
  // 暂停模型获得大罚分。
  const pausePenalty = paused ? 10000 : 0;
  // AI 重排的 priority 是 0～100 的提前强度，缺省 20；只轻微提权，不能越过暂停的大罚分。
  const reorder = actions.find((action) => action.type === "reorder_model");
  const rawPriority = Number(reorder?.evidence?.priority);
  const priority = Number.isFinite(rawPriority) ? Math.max(0, Math.min(100, rawPriority)) : 20;
  const reorderAdjustment = reorder ? -priority : 0;
  // 已实测能力通过的模型获得小幅优先。
  const assessment = context.assessmentMap.get(model);
  const capabilityStatus = assessment?.capabilities?.[context.targetCapability];
  const capabilityBonus = capabilityStatus?.status === "pass" && capabilityStatus.source === "probe" ? -80 : 0;
  // 明确失败的能力后置，但不永久排除，因为探针可能只是协议不兼容。
  const capabilityPenalty = capabilityStatus?.status === "fail" || capabilityStatus?.status === "unsupported" ? 120 : 0;
  // 近期流量成功率只在样本存在时参与，无数据保持中性。
  // 未授权入口不使用流量健康分；纯函数未传授权标记时保持兼容。
  const traffic = context.trafficEnabled === false ? null : context.trafficMap.get(model);
  const successRate = traffic && Number(traffic.requests) > 0 ? Number(traffic.successes || 0) / Number(traffic.requests) : null;
  const healthPenalty = successRate !== null && successRate < 0.7 ? Math.round((0.7 - successRate) * 300) : 0;
  // 延迟只在有成功样本时作为轻微因素，避免跨供应商直接比较绝对速度造成偏置。
  const latencyPenalty = assessment?.latencyMs ? Math.min(40, assessment.latencyMs / 500) : 0;
  // 原始顺序是最后的稳定排序依据，权重很小。
  // 返回总分和独立的用户规则分，便于关闭 AI 重排时只保留用户配置。
  return {
    score: pausePenalty + reorderAdjustment + ruleAdjustment + capabilityBonus + capabilityPenalty + healthPenalty + latencyPenalty + originalIndex * 0.001,
    ruleAdjustment,
    matchedRules,
  };
}

// 应用优化策略，返回首选和完整兜底候选。
export function applyOptimizerPolicy(candidates, options = {}) {
  // 未启用或候选不是数组时完全透传。
  if (!options.enabled || !Array.isArray(candidates) || candidates.length === 0) {
    return { models: candidates, primary: candidates, fallback: candidates, excluded: [], changed: false, reason: "disabled" };
  }
  // 当前时间用于到期判断。
  const now = options.now || new Date().toISOString();
  // 限流窗口和到期比较统一使用毫秒时间戳。
  const nowMs = timeValue(now) || Date.now();
  // 构造动作和健康映射。
  const actionMap = buildActionMap(options.actions || [], now, {
    kind: options.kind,
    comboName: options.comboName,
    autoDisable: options.autoDisable,
    applyToAdapters: options.applyToAdapters,
    comboAuthorized: options.comboAuthorized,
    adapterModelKeys: new Set((options.adapterModels || []).map((model) => normalizeModelKey(model)).filter(Boolean)),
  });
  const assessmentMap = buildAssessmentMap(options.assessments || []);
  const trafficMap = options.trafficMap instanceof Map ? options.trafficMap : new Map();
  // 用户规则独立于 AI 总开关和自动重排开关。
  const rules = [...(options.rules || [])]
    .filter((rule) => rule && rule.enabled !== false)
    .sort((left, right) => Number(right.priority || 0) - Number(left.priority || 0));
  // 去重但保留第一次出现的位置，防止重复调用导致重复 fallback。
  const unique = [];
  const seen = new Set();
  for (const candidate of candidates) {
    const key = normalizeModelKey(candidate);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    unique.push(candidate);
  }
  // 去重后为空时透传原输入，避免异常模型格式导致空候选。
  if (!unique.length) return { models: candidates, primary: candidates, fallback: candidates, excluded: [], changed: false, reason: "empty_unique" };
  // 预先规范化追加适配器集合，避免在每个候选循环中重复构造。
  const adapterModelKeys = new Set((options.adapterModels || []).map((model) => normalizeModelKey(model)).filter(Boolean));
  // 为每个候选计算排序上下文。
  const ranked = unique.map((candidate, index) => {
    const model = normalizeModelKey(candidate);
    // 追加适配器候选在开关关闭时完全不使用评估加分/罚分。
    const isAdapter = options.kind === "adapter" || (options.kind === "combo" && adapterModelKeys.has(model));
    // 任一来源未授权时，对应候选也不能使用评估分数。
    const skipAssessment = (isAdapter && options.applyToAdapters === false) || (!isAdapter && options.comboAuthorized === false);
    const context = {
      index,
      actionMap,
      assessmentMap: skipAssessment ? new Map() : assessmentMap,
      trafficMap,
      trafficEnabled: isAdapter ? options.applyToAdapters !== false : options.comboAuthorized !== false,
      targetCapability: options.targetCapability || "text",
      rules,
      kind: options.kind,
      comboName: options.comboName,
      adapterModelKeys,
      comboAuthorized: options.comboAuthorized,
      applyToAdapters: options.applyToAdapters,
    };
    // 决策结果与排序使用同一组别名/供应商级动作。
    const actions = getActionsForModel(actionMap, model);
    // 计算分数和命中的用户规则。
    const scored = scoreCandidate(model, context);
    // 用户显式排除（首选排除，fallback 里还留着）。
    const excludedByRule = rules.some((rule) => rule.action === "exclude" && ruleMatches(rule, model, context));
    // 完全排除是独立动作：只要规则启用就同时移出首选和兜底，不随时间恢复。
    const excludeAllByRule = rules.some((rule) => rule.action === "excludeAll" && ruleMatches(rule, model, context));
    // 限流是按时长的临时排除：只有窗口尚未到期才移出首选和兜底，到期自动恢复。
    const rateLimitHit = rules
      .filter((rule) => rule.action === "rateLimit" && ruleMatches(rule, model, context))
      .map((rule) => rateLimitWindow(rule, nowMs))
      .filter((window) => window && window.expiresAt > nowMs);
    // 任一未到期的限流窗口都视为命中。
    const rateLimitExcludedByRule = rateLimitHit.length > 0;
    // 两种排除都不进入 fallback；限流窗口到期后该标记自动消失。
    const fullyExcludedByRule = excludeAllByRule || rateLimitExcludedByRule;
    return {
      candidate,
      model,
      index,
      score: scored.score,
      ruleAdjustment: scored.ruleAdjustment,
      matchedRules: scored.matchedRules,
      paused: actions.some((action) => action.type === "pause_model"),
      excludedByRule,
      fullyExcludedByRule,
      excludeAllByRule,
      rateLimitExcludedByRule,
      // 最早的自动恢复时间，供日志和面板解释“到期自动恢复”。
      rateLimitUntil: rateLimitHit.length ? Math.min(...rateLimitHit.map((window) => window.expiresAt)) : null,
      reasons: [...actions.map((action) => action.reason), ...scored.matchedRules.map((rule) => `${rule.name}: ${rule.action}`)].filter(Boolean),
    };
  });
  // 按分数稳定排序；分数相同时保持原始顺序。
  const ordered = [...ranked].sort((a, b) => a.score - b.score || a.index - b.index);
  // AI 自动重排关闭时只按用户规则分排序，健康和评估分不参与。
  const ruleOrdered = [...ranked].sort((a, b) => a.ruleAdjustment - b.ruleAdjustment || a.index - b.index);
  // 完全排除或限流窗口未到期的候选，连 fallback 尾部都不进。
  const fullyExcludedItems = ranked.filter((item) => item.fullyExcludedByRule);
  const rankedForReorder = ranked.filter((item) => !item.fullyExcludedByRule);
  // 临时暂停和用户排除不删除候选，但在有可用候选时统一后置到 fallback 尾部。
  const isAvailable = (item) => !item.paused && !item.excludedByRule;
  // 选择本次使用的基础顺序（已排除限流规则强制排除项）。
  const baseOrdered = (options.autoReorder === false ? ruleOrdered : ordered).filter((item) => !item.fullyExcludedByRule);
  // 可用和冷却候选分别保持基础顺序。
  const available = baseOrdered.filter(isAvailable);
  const cooling = baseOrdered.filter((item) => !isAvailable(item));
  // 全部候选被暂停或排除时恢复完整顺序并显式标记兜底。
  const allCooling = available.length === 0;
  // 有可用候选时把冷却/排除项放在完整 fallback 尾部，普通循环也不会先调用它们。
  const reordered = available.length ? [...available, ...cooling] : baseOrdered;
  // 路由器首选集合不包含冷却/排除项；全部不可用时才恢复完整候选。
  const primaryRanked = available.length ? available : reordered;
  const primary = primaryRanked.map((item) => item.candidate);
  // 完整顺序始终包含所有唯一候选，保证首选失败后可继续 fallback（但完全排除或限流窗口内的不在此列）。
  const models = reordered.map((item) => item.candidate);
  // 生成排除/后置原因供日志和决策卡使用；限流项附带自动恢复时间。
  const excluded = ranked.filter((item) => item.paused || item.excludedByRule || item.fullyExcludedByRule).map((item) => ({
    model: item.model,
    paused: item.paused,
    excludedByRule: item.excludedByRule,
    fullyExcludedByRule: item.fullyExcludedByRule,
    excludeAllByRule: item.excludeAllByRule,
    rateLimitExcludedByRule: item.rateLimitExcludedByRule,
    rateLimitUntil: item.rateLimitUntil ? new Date(item.rateLimitUntil).toISOString() : null,
    reasons: item.reasons,
  }));
  // 判断顺序是否真正变化。
  const changed = models.some((model, index) => model !== unique[index]) || primary.length !== models.length;
  // 汇总本次请求命中的规则（含 observe），供面板展示“命中次数/最近命中”证据。
  const hitRules = [];
  // 同一个规则可能在多个候选上命中，只保留一条记录并附带命中的模型。
  const ruleMatchIndex = new Map();
  for (const item of ranked) {
    for (const rule of item.matchedRules || []) {
      const existing = ruleMatchIndex.get(rule.id);
      if (existing) {
        if (!existing.models.includes(item.model)) existing.models.push(item.model);
        continue;
      }
      const record = { id: rule.id, name: rule.name, action: rule.action, models: [item.model] };
      ruleMatchIndex.set(rule.id, record);
      hitRules.push(record);
    }
  }
  // 返回路由结果。
  return {
    models,
    primary,
    fallback: models,
    excluded,
    allCooling,
    changed,
    reason: allCooling ? "all_candidates_cooling_restore_original" : changed ? "optimized" : "unchanged",
    assessments: assessmentMap,
    ruleMatches: hitRules,
  };
}
