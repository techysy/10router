// 前置过滤解释（prefilter trace）：把一次请求的候选裁剪、冷却与最终去向汇总成一段中文摘要。
// 只新增 `[PREFILTER]` 日志行，不修改 logger 与控制台缓冲的既有格式。
// 状态仅保存在进程内，供日志、单测和 OPTIMIZER/PREFILTER 控制台行读取；
// 目前没有对外 HTTP 路由，需要时只能从控制台日志或进程内读取。

// 用全局 Symbol 防止开发模式热重载产生多份 trace 表。
const STATE_KEY = Symbol.for("10router.prefilterTrace.v1");

// 环形缓冲上限：只保留最近若干条请求，避免长期运行占用内存。
export const MAX_PREFILTER_TRACES = 50;

// 未完成的 trace 超过该时长后不再展示，避免被丢弃的请求长期占用名额。
const OPEN_TRACE_TTL_MS = 10 * 60 * 1000;

// 允许通过 record 直接赋值的标量字段。
// 注意：数组/对象字段（quotaExhausted、l2、prediction、deferredDetail 等）不走本白名单，
// 而是在 record 里单独赋值并做浅拷贝/undefined 判断，避免语义混淆。
const SCALAR_FIELDS = [
  "comboName",
  "kind",
  "candidateCount",
  "availableCount",
  "primary",
  "next",
  "firstTry",
  "cooling",
  "deferred",
  "allCooling",
  "fallbackAllowed",
  "accountLockFallback",
  "filterEnabled",
  "finalModel",
  "finalStatus",
  "headroomFallback",
];

// 获取全局状态；traces 按时间升序保存，byId 用于 O(1) 精确定位。
function getState() {
  if (!globalThis[STATE_KEY]) globalThis[STATE_KEY] = { traces: [], byId: new Map(), seq: 0 };
  return globalThis[STATE_KEY];
}

// 生成短 id：序号 + 随机后缀，既能排序又足够区分并发请求。
function createTraceId(seq) {
  const suffix = Math.random().toString(36).slice(2, 6);
  return `p${seq.toString(36)}${suffix}`;
}

// 开启一条 trace，返回后续 record/finish 使用的 id。
export function beginTrace(input = {}) {
  const state = getState();
  state.seq += 1;
  const trace = {
    id: createTraceId(state.seq),
    startedAt: Date.now(),
    endedAt: null,
    comboName: input.comboName || null,
    kind: input.kind || null,
    candidateCount: 0,
    availableCount: 0,
    primary: [],
    next: [],
    // 轮换/能力排序后的真实第一尝试；与 primary[0]（L2 首选）不同时摘要会显式标注。
    firstTry: null,
    cooling: [],
    deferred: [],
    allCooling: false,
    fallbackAllowed: false,
    filterEnabled: null,
    attempts: [],
    skipped: [],
    // 额度耗尽与兜底标记：数组/布尔字段，初始化为空值保持结构稳定。
    quotaExhausted: [],
    quotaFallback: false,
    // 速率余量全部不足时的 fail-open 兜底标记。
    headroomFallback: false,
    // 账号锁剔除后无候选时的 fail-open 标记。
    accountLockFallback: false,
    // 后置候选的结构化原因明细，deferred 仍保持字符串数组兼容既有格式化。
    deferredDetail: [],
    outcome: "open",
    finalModel: null,
    finalStatus: null,
  };
  state.traces.push(trace);
  state.byId.set(trace.id, trace);
  // 超过上限时丢弃最旧的一条，并清掉索引。
  while (state.traces.length > MAX_PREFILTER_TRACES) {
    const dropped = state.traces.shift();
    state.byId.delete(dropped.id);
  }
  return trace.id;
}

// 按 id 读取 trace；不存在时返回 null，调用方无需额外判空逻辑。
export function getTrace(id) {
  if (!id) return null;
  return getState().byId.get(id) || null;
}

// 写入一次决策结果；attempt/skip 为追加语义，其余字段为覆盖语义。
export function record(id, patch = {}) {
  const trace = getTrace(id);
  // 未知 id（例如并发清理后）静默忽略，绝不影响主流程。
  if (!trace) return null;
  // 标量字段只在显式传入时覆盖，避免把已有计数清空。
  for (const field of SCALAR_FIELDS) {
    if (patch[field] !== undefined) trace[field] = patch[field];
  }
  // 单次尝试与单次跳过都按发生顺序追加。
  if (patch.attempt) trace.attempts.push({ ...patch.attempt });
  if (patch.skip) trace.skipped.push({ ...patch.skip });
  // 决策阶段会一次性给出整批被跳过的成员，这里支持数组覆盖写入，
  // 避免调用方为每个模型单独调用一次 record。
  if (Array.isArray(patch.skipped)) trace.skipped = patch.skipped.map((item) => ({ ...item }));
  // 额度耗尽模型列表：数组浅拷贝，避免调用方后续修改污染已记录的 trace。
  if (patch.quotaExhausted !== undefined) {
    trace.quotaExhausted = Array.isArray(patch.quotaExhausted) ? [...patch.quotaExhausted] : patch.quotaExhausted;
  }
  // 额度兜底标记：布尔值，仅在显式传入时覆盖。
  if (patch.quotaFallback !== undefined) trace.quotaFallback = patch.quotaFallback;
  // L2 排序明细对象：仅在显式传入时覆盖，避免被后续 record 清空。
  if (patch.l2 !== undefined) trace.l2 = patch.l2;
  // 限流预测明细对象：仅在显式传入时覆盖。
  if (patch.prediction !== undefined) trace.prediction = patch.prediction;
  // 后置候选原因明细：数组浅拷贝，deferred 仍保持字符串数组以兼容既有格式化逻辑。
  if (Array.isArray(patch.deferredDetail)) trace.deferredDetail = patch.deferredDetail.map((item) => ({ ...item }));
  return trace;
}

// 修正最近一次尝试的字段（例如 200 业务错误被识别后改写为真实失败状态）。
export function updateLastAttempt(id, patch = {}) {
  // 读取 trace。
  const trace = getTrace(id);
  // 没有尝试记录时忽略。
  if (!trace || !Array.isArray(trace.attempts) || !trace.attempts.length) return null;
  // 更新最后一次尝试。
  Object.assign(trace.attempts[trace.attempts.length - 1], patch);
  // 返回更新后的 trace。
  return trace;
}

// 结束一条 trace；重复调用是幂等的，只有第一次会写结果并输出日志。
export function finishTrace(id, patch = {}, log = null) {
  const trace = getTrace(id);
  if (!trace) return null;
  // 已经结束时不再改动，避免 router 降级后二次进入组合导致重复摘要。
  if (trace.endedAt) return null;
  for (const field of SCALAR_FIELDS) {
    if (patch[field] !== undefined) trace[field] = patch[field];
  }
  if (patch.outcome) trace.outcome = patch.outcome;
  trace.endedAt = Date.now();
  // 传了 log 才输出，便于运行时（无 logger）只记录不打印。
  if (log) emitTrace(trace, log);
  return trace;
}

// 输出摘要：正常级别只输出一行，完整候选名单单独走 debug。
export function emitTrace(trace, log) {
  if (!trace || !log) return null;
  const summary = formatTrace(trace);
  if (!summary) return null;
  // 整段作为一个字符串交给 log.info，保留 `[PREFILTER]` 标签且不改变原格式。
  log.info("PREFILTER", summary);
  // 完整候选名单只在 debug 级别输出，避免正常日志被长列表淹没。
  const full = formatCandidateList(trace);
  if (full && typeof log.debug === "function") log.debug("PREFILTER", full);
  return summary;
}

// 补零到两位，保证时间固定宽度。
function pad2(value) {
  return String(value).padStart(2, "0");
}

// 把毫秒时间格式化为 HH:MM:SS，使用服务器本地时区。
export function formatClock(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value)) return "-";
  const date = new Date(value);
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

// 汇总冷却条目：一个供应商一行，列出共享冷却的模型与原因。
function formatCooling(cooling = []) {
  return cooling
    .map((entry) => {
      const models = Array.isArray(entry.models) ? entry.models.filter(Boolean) : [];
      // 没有模型列表时退回供应商名，保证仍能看出被跳过的是谁。
      const names = models.length ? models.join("、") : entry.provider || "未知供应商";
      const clock = formatClock(entry.expiresAt);
      // 有 HTTP 状态就展示状态码；没有状态码（规则恢复/预测写入，status=0）时展示类别，
      // 让“为什么冷却这么久”能直接对到类别（例如 quota_exhausted / transport）。
      const reason = entry.lastStatus || (entry.lastCategory ? `规则:${entry.lastCategory}` : entry.source || 429);
      return `${names} 到 ${clock}（${reason}）`;
    })
    .filter(Boolean)
    .join(" | ");
}

// 生成“结果”段的自然语言描述，覆盖成功、换成员、失败和快速失败。
function formatOutcome(trace) {
  const attempts = trace.attempts || [];
  const finalModel = trace.finalModel || attempts[attempts.length - 1]?.model || "未知模型";
  if (trace.outcome === "served") {
    // 第一个成员就成功时不需要“切换”叙述。
    if (attempts.length <= 1) return `第 1 个模型 ${finalModel} 成功（${trace.finalStatus ?? 200}）`;
    const firstFailure = attempts[0];
    return `第 1 个模型 ${firstFailure.model} 失败（${firstFailure.status ?? "?"}），切到第 ${attempts.length} 个 ${finalModel}，成功`;
  }
  if (trace.outcome === "failed_through") {
    return `第 ${attempts.length || 1} 个模型 ${finalModel} 失败（${trace.finalStatus ?? "?"}），账号层判定不切换，直接返回`;
  }
  if (trace.outcome === "unavailable") {
    const count = attempts.length;
    if (!count) return `没有可请求的成员，返回 ${trace.finalStatus ?? 503}`;
    return `全部 ${count} 个成员失败，返回 ${trace.finalStatus ?? 503}`;
  }
  if (trace.outcome === "fast_fail") {
    return `全冷却且未启用兜底，直接返回 429（未请求上游）`;
  }
  if (trace.outcome === "decided") {
    return `已决定 ${(trace.primary || []).length} 个首选，未进入组合循环`;
  }
  // open：请求没有走到组合循环（例如 fusion 面板），保留待查状态。
  return "未完成（请求未经过组合循环）";
}

// 摘要截断上限：超过后在行内只展示前若干项并标注总数，完整明细走 debug。
const SUMMARY_COOLING_LIMIT = 3;
const SUMMARY_SKIPPED_LIMIT = 3;
const SUMMARY_ATTEMPT_LIMIT = 4;

// 生成单行摘要：字段之间用“；”分隔，整段可直接复制粘贴。
// 字段名保持中文，冷却/跳过为空时也保留字段，避免读者以为漏打。
// 不包含时间戳与级别，前缀由 logger 统一添加。
export function formatTrace(trace) {
  if (!trace) return "";
  const head = [`req=${trace.id}`];
  if (trace.comboName) head.push(`combo=${trace.comboName}`);
  if (trace.kind) head.push(`kind=${trace.kind}`);
  // 过滤未授权时明确标注，避免读者误以为冷却没有生效是 bug。
  if (trace.filterEnabled === false) head.push("filter=off");
  const parts = [];
  // 候选规模：输入 → 实际可用；全冷却兜底时补一句显式说明。
  const fallbackNote = trace.allCooling && trace.fallbackAllowed ? "（全部冷却，fail-open 恢复原顺序）" : "";
  parts.push(`模型：${trace.candidateCount || 0} 个候选 → ${trace.availableCount || 0} 个可用${fallbackNote}`);
  // 冷却摘要：只展示前 3 个供应商，其余用总数概括，避免每行日志刷屏。
  const coolingEntries = Array.isArray(trace.cooling) ? trace.cooling : [];
  const coolingBrief = formatCooling(coolingEntries.slice(0, SUMMARY_COOLING_LIMIT));
  const coolingMore = coolingEntries.length > SUMMARY_COOLING_LIMIT ? ` 等共 ${coolingEntries.length} 组` : "";
  parts.push(`冷却：${coolingBrief ? `${coolingBrief}${coolingMore}` : "无"}`);
  // 首选与备选：优先 primary，缺失时退回完整顺序里的下一个可用成员。
  const primary = trace.primary || [];
  const first = primary[0];
  const second = primary[1] || (trace.next || [])[0];
  parts.push(`首选：${first || "无"}`);
  parts.push(`备选：${second || "无"}`);
  // L2 首选与轮换/能力排序后的真实第一尝试不同时显式标注，避免摘要与实际尝试对不上。
  if (trace.firstTry && trace.firstTry !== first) parts.push(`实际首选：${trace.firstTry}`);
  // 被冷却跳过的成员只展示前 3 个，其余给出总数。
  const skippedAll = (trace.skipped || []).map((skip) => `${skip.model}（${skip.reason || "冷却中"}）`);
  const skippedBrief = skippedAll.slice(0, SUMMARY_SKIPPED_LIMIT).join("、");
  const skippedMore = skippedAll.length > SUMMARY_SKIPPED_LIMIT ? ` 等共 ${skippedAll.length} 个` : "";
  parts.push(`跳过：${skippedBrief ? `${skippedBrief}${skippedMore}` : "无"}`);
  // 尝试：只列前 4 次返回码，其余给出总数。
  const attemptsAll = (trace.attempts || []).map((attempt, index) => `第 ${index + 1} 次 ${attempt.model} → ${attempt.status ?? "?"}`);
  const attemptsBrief = attemptsAll.slice(0, SUMMARY_ATTEMPT_LIMIT).join("、");
  const attemptsMore = attemptsAll.length > SUMMARY_ATTEMPT_LIMIT ? ` 等共 ${attemptsAll.length} 次` : "";
  parts.push(`尝试：${attemptsBrief ? `${attemptsBrief}${attemptsMore}` : "无"}`);
  // 结果始终输出，便于一眼判断这次请求最终落在哪个模型。
  parts.push(`结果：${formatOutcome(trace)}`);
  return `${head.join(" ")} ${parts.join("；")}`;
}

// 生成完整候选名单与冷却明细，仅在 debug 级别输出。
export function formatCandidateList(trace) {
  if (!trace) return "";
  const parts = [];
  if ((trace.primary || []).length) parts.push(`首选=${trace.primary.join(",")}`);
  if ((trace.next || []).length) parts.push(`后续=${trace.next.join(",")}`);
  if ((trace.deferred || []).length) parts.push(`降权=${trace.deferred.join(",")}`);
  const cooled = (trace.cooling || []).flatMap((entry) => entry.models || []);
  if (cooled.length) parts.push(`冷却=${cooled.join(",")}`);
  // 完整冷却明细与跳过名单。
  const coolingFull = formatCooling(trace.cooling || []);
  if (coolingFull) parts.push(`冷却明细=${coolingFull}`);
  const skipped = (trace.skipped || []).map((skip) => `${skip.model}(${skip.reason || "冷却中"})`);
  if (skipped.length) parts.push(`跳过=${skipped.join(",")}`);
  return parts.join(" | ");
}

// 返回最近 N 条 trace（新→旧），并清理超时未完成的条目。
export function getRecentTraces(limit = 20) {
  const state = getState();
  const safeLimit = Math.max(1, Math.min(MAX_PREFILTER_TRACES, Number(limit) || 20));
  const now = Date.now();
  // 清理长时间未完成的 trace，避免 fusion 等未接线的路径长期占用名额。
  state.traces = state.traces.filter((trace) => trace.endedAt || now - trace.startedAt < OPEN_TRACE_TTL_MS);
  state.byId = new Map(state.traces.map((trace) => [trace.id, trace]));
  // 返回副本，调用方修改不会污染内部状态。
  return state.traces.slice(-safeLimit).reverse().map((trace) => ({ ...trace }));
}

// 供测试与运维清空全部 trace。
export function clearTraces() {
  const state = getState();
  state.traces = [];
  state.byId = new Map();
}
