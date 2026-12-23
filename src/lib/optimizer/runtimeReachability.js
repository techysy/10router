// 实际请求路径的可达性记录：真实调用失败时主动标记不可达，成功后恢复。
// 写入 optimizerAssessments 的 evidenceSource 为 runtime，探针结果仍为 probe。
import { createOptimizerAssessment, getLatestOptimizerAssessments } from "@/lib/db/index.js";
// 短窗近期劣化信号（影子模式）：只记录不改变排序，供离线对比。
import { recordRecentOutcome } from "./recentDegradationSignals.js";

// 同一模型、同一结论的落库节流窗口，避免高频失败请求打爆数据库。
const WRITE_THROTTLE_MS = 30000;
// 最近一次写入时间映射：key 为 model|status|errorCategory。
const lastWriteAt = new Map();
// 最近一次已知评估状态缓存：model -> status，用于成功时只恢复非 pass 的模型。
const latestStatusCache = new Map();
// 缓存过期时间。
const CACHE_TTL_MS = 30000;
// 是否已成功加载过一次缓存。
let cacheLoaded = false;
// 上一次刷新缓存的时间。
let cacheLoadedAt = 0;
// 缓存刷新中的 Promise，避免并发重复查询。
let cacheLoading = null;

// 把真实请求失败映射为可达性评估结论；返回 null 表示不属于模型不可用。
export function classifyRuntimeFailure({ status, errorText, transport = false } = {}) {
  // HTTP 状态码统一转为数字，缺失时为 0。
  const code = Number(status) || 0;
  // 错误文本转小写用于关键词匹配。
  const text = String(errorText || "").toLowerCase();
  // 429 或限流/额度文本：标记为临时限流，不直接排除出组合。
  if (code === 429 || /rate.?limit|too many requests|quota exceeded|限流|请求过于频繁|请求过快/.test(text)) {
    // 返回限流结论。
    return { status: "rate_limited", errorCategory: "rate_limited" };
  }
  // 401/403 或封禁文本：标记为不可达（账号/模型被封禁或鉴权失败）。
  if (code === 401 || code === 403 || /banned|suspended|forbidden|unauthorized|account.{0,12}disabled|封禁|停用|无权限/.test(text)) {
    // 返回封禁/鉴权失败结论。
    return { status: "fail", errorCategory: "forbidden" };
  }
  // 404 或模型不存在文本：标记为不可达。
  if (code === 404 || /model.{0,24}(not found|does not exist)|模型不存在/.test(text)) {
    // 返回模型不存在结论。
    return { status: "fail", errorCategory: "model_not_found" };
  }
  // 超时类错误（含 504 网关超时）：标记为 timeout。
  if (code === 408 || code === 504 || /timeout|timed out|超时/.test(text)) {
    // 返回超时结论。
    return { status: "timeout", errorCategory: "timeout" };
  }
  // 传输失败或 5xx 服务端错误：标记为不可达。
  if (transport || code >= 500) {
    // 区分传输故障与服务端错误。
    return { status: "fail", errorCategory: transport ? "transport" : "server_error" };
  }
  // 其他 4xx（400 可能是客户端请求本身错误，不标记模型不可用）。
  if (code >= 400 && code !== 400) {
    // 其他异常状态统一标记不可达。
    return { status: "fail", errorCategory: "request_rejected" };
  }
  // 无法判定时返回 null，不写入评估。
  return null;
}

// 异步加载最近一次评估状态到内存缓存。
function ensureLatestStatusCache(nowMs = Date.now()) {
  // 已加载且仍在有效期内直接复用。
  if (cacheLoaded && nowMs - cacheLoadedAt < CACHE_TTL_MS) return Promise.resolve();
  // 已有刷新请求时复用，避免并发查询数据库。
  if (cacheLoading) return cacheLoading;
  // 读取每个模型每种能力的最新评估。
  cacheLoading = getLatestOptimizerAssessments()
    .then((rows) => {
      // 重新填充缓存，保留 text 结论。
      latestStatusCache.clear();
      for (const row of Array.isArray(rows) ? rows : []) {
        // 只缓存文本能力的结论。
        if (row?.model && String(row.capability || "text") === "text") {
          // 记录状态字符串。
          latestStatusCache.set(row.model, String(row.status || "").toLowerCase());
        }
      }
      // 标记缓存已加载。
      cacheLoaded = true;
      // 记录刷新时间。
      cacheLoadedAt = Date.now();
    })
    .catch(() => {
      // 读取失败时短时间后重试，不影响请求。
      cacheLoaded = true;
      cacheLoadedAt = Date.now();
    })
    .finally(() => {
      // 清理刷新占位。
      cacheLoading = null;
    });
  // 返回刷新 Promise。
  return cacheLoading;
}

// 记录真实请求失败：按节流写入一条 runtime 评估。
export function recordRuntimeFailure({ model, status, errorText, transport = false, latencyMs = null, nowMs = Date.now() } = {}) {
  // 模型 ID 为空直接跳过。
  if (typeof model !== "string" || !model.trim()) return null;
  // 短窗劣化信号：失败样本计入（客户端错误会被模块内部忽略），异常不影响主路径。
  try {
    recordRecentOutcome(model, { status: Number(status) || 0, ok: false, ttftMs: Number.isFinite(Number(latencyMs)) ? Number(latencyMs) : null, nowMs });
  } catch {
    // 劣化信号记录失败忽略。
  }
  // 映射失败类型。
  const mapping = classifyRuntimeFailure({ status, errorText, transport });
  // 非模型不可用错误不记录。
  if (!mapping) return null;
  // 构造节流键。
  const key = `${model}|${mapping.status}|${mapping.errorCategory}`;
  // 读取上次写入时间。
  const lastAt = lastWriteAt.get(key);
  // 节流窗口内重复失败不重复写库（无历史记录时总是允许写入）。
  if (lastAt !== undefined && nowMs - lastAt < WRITE_THROTTLE_MS) return null;
  // 记录写入时间。
  lastWriteAt.set(key, nowMs);
  // 更新缓存中的最新状态。
  latestStatusCache.set(model, mapping.status);
  // 异步写库，失败忽略，避免影响主请求。
  return createOptimizerAssessment({
    // 评估模型为真实请求的完整模型 ID。
    model,
    // 真实请求只覆盖文本能力。
    capability: "text",
    // 结论来自失败分类。
    status: mapping.status,
    // 标记来源为实际使用。
    evidenceSource: "runtime",
    // 失败原因分类。
    errorCategory: mapping.errorCategory,
    // 记录延迟（如果上游返回了）。
    latencyMs,
    // 附带 HTTP 状态方便排查。
    evidence: { source: "usage", httpStatus: Number(status) || 0 },
    // 评估时间使用传入时间，便于测试复现。
    assessedAt: new Date(nowMs).toISOString(),
  }).catch(() => null);
}

// 记录真实请求成功：仅当该模型最近结论不是 pass 时写入 pass 用于恢复。
export function recordRuntimeSuccess({ model, latencyMs = null, nowMs = Date.now() } = {}) {
  // 模型 ID 为空直接跳过。
  if (typeof model !== "string" || !model.trim()) return Promise.resolve(null);
  // 短窗劣化信号：成功样本计入，异常不影响主路径。
  try {
    recordRecentOutcome(model, { status: 200, ok: true, ttftMs: Number.isFinite(Number(latencyMs)) ? Number(latencyMs) : null, nowMs });
  } catch {
    // 劣化信号记录失败忽略。
  }
  // 读取并刷新最新状态缓存。
  return ensureLatestStatusCache(nowMs).then(() => {
    // 读取当前缓存状态。
    const previous = latestStatusCache.get(model);
    // 已经是 pass 时不重复写库。
    if (previous === "pass") return null;
    // 只有存在非 pass 结论时才需要恢复；未知状态不写。
    if (!previous) return null;
    // 构造成功写入节流键。
    const key = `${model}|pass|`;
    // 读取上次成功写入时间。
    const lastSuccessAt = lastWriteAt.get(key);
    // 节流窗口内不重复写入。
    if (lastSuccessAt !== undefined && nowMs - lastSuccessAt < WRITE_THROTTLE_MS) return null;
    // 记录写入时间。
    lastWriteAt.set(key, nowMs);
    // 更新缓存为 pass。
    latestStatusCache.set(model, "pass");
    // 写入 pass 评估用于恢复可达状态。
    return createOptimizerAssessment({
      // 评估模型。
      model,
      // 文本能力。
      capability: "text",
      // 成功结论。
      status: "pass",
      // 来源为实际使用。
      evidenceSource: "runtime",
      // 耗时信息。
      latencyMs,
      // 附带来源标记。
      evidence: { source: "usage", recovered: true },
      // 评估时间。
      assessedAt: new Date(nowMs).toISOString(),
    }).catch(() => null);
  }).catch(() => null);
}

// 测试用：清空模块内节流与缓存。
export function resetRuntimeReachabilityState() {
  // 清空写入节流记录。
  lastWriteAt.clear();
  // 清空最新状态缓存。
  latestStatusCache.clear();
  // 重置缓存加载标记。
  cacheLoaded = false;
  // 重置缓存时间。
  cacheLoadedAt = 0;
  // 重置刷新占位。
  cacheLoading = null;
}
