// 短窗近期劣化信号（影子模式）：进程内滚动统计每个模型近 15 分钟的请求结果，
// 计算「如果启用会改变谁先发」的对比信号，但不改变实际排序。
// 目的：与 OFM 的 routingHealth 对照，先记录、离线比较，稳定后再决定是否接入排序。
//
// 设计约束（与既有 busyness/l2 口径一致）：
// - 只保存进程内全局状态（Symbol.for 防热重载多份），不落库、不改组合。
// - 多账号模型：任一账号冷却不整体降级（这里按模型段聚合，不做账号级拆分，
//   只做供应商+模型段维度的粗粒度信号）。
// - 忽略 client 类错误（4xx 客户端错误不是上游失败）。
// - 阈值用模型自身近期基线/P50 偏移，而非全局固定 3s；样本不足时视为中性。
// - 任何异常 fail-open，未知信号为中性，绝不阻断请求。
import { normalizeRateLimitProvider } from "open-sse/services/modelRateLimitCooldown.js";

// 全局状态键，防止开发模式热重载产生多份缓冲。
const STATE_KEY = Symbol.for("10router.optimizerRecentDegradation.v1");

// 短窗：近 15 分钟（与 OFM routingHealth 的 15 分钟新鲜度一致）。
export const DEGRADATION_WINDOW_MS = 15 * 60 * 1000;
// 样本下限：不足则返回中性，避免单次抖动重排。
export const DEGRADATION_MIN_SAMPLES = 5;
// 失败率阈值：超过该比例才计入惩罚（忽略 client 错误后）。
export const DEGRADATION_FAILURE_RATIO = 0.2;
// TTFT 劣化判定：近窗 P50 相对模型自身历史 P50 的放大倍数超过该值视为劣化。
export const DEGRADATION_TTFT_SLOWDOWN_RATIO = 2.0;
// TTFT 劣化的绝对下限：即便相对翻倍，P50 低于该值也视为可接受（毫秒）。
export const DEGRADATION_TTFT_FLOOR_MS = 1500;
// 单模型事件缓冲上限，防止长跑进程无限增长。
const MAX_EVENTS = 200;
// 每个模型保留的历史基线事件上限（用于 P50 基线）。
const MAX_BASELINE = 200;

// 把数值夹取到 0-1。
function clamp01(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return 0;
  return Math.min(1, Math.max(0, numeric));
}

// 提取模型段作为键的一部分。
function modelPart(model) {
  if (typeof model !== "string") return "";
  const text = model.trim();
  if (!text) return "";
  return text.includes("/") ? text.slice(text.lastIndexOf("/") + 1) : text;
}

// 生成信号键：规范化供应商 + 模型段，与 busyness / L2 健康键一致。
export function degradationKey(model) {
  const provider = normalizeRateLimitProvider(model);
  const part = modelPart(model);
  if (!provider || !part) return "";
  return `${provider}|${part}`;
}

// 读取全局状态。
function getState() {
  if (!globalThis[STATE_KEY]) globalThis[STATE_KEY] = { records: new Map() };
  if (!(globalThis[STATE_KEY].records instanceof Map)) globalThis[STATE_KEY].records = new Map();
  return globalThis[STATE_KEY];
}

// 判断状态码是否属于客户端错误（真正的客户端请求问题，如 400 参数错 / 404 不存在）。
// 客户端错误不算上游失败。408 超时、429 限流、402 余额不足、403 权限/配额耗尽
// 都是上游账号或负载信号，必须计入失败样本，不能当客户端错误忽略。
function isClientError(status) {
  const code = Number(status);
  if (!Number.isFinite(code)) return false;
  // 只有 400/401/404/405/409/410/422 等客户端请求问题才算 client；
  // 402 余额不足、403 配额/权限、408 超时、429 限流都视为上游信号。
  if (code >= 400 && code < 500 && ![402, 403, 408, 429].includes(code)) return true;
  return false;
}

// 计算中位数（P50）；空数组返回 null。
function percentile(sortedValues, p = 0.5) {
  if (!Array.isArray(sortedValues) || sortedValues.length === 0) return null;
  const list = [...sortedValues].sort((a, b) => a - b);
  const index = (list.length - 1) * p;
  const lower = Math.floor(index);
  const upper = Math.ceil(index);
  if (lower === upper) return list[lower];
  return list[lower] + (list[upper] - list[lower]) * (index - lower);
}

// 裁剪事件窗口，只保留近窗口内事件并按上限截断。
function pruneEvents(events, nowMs) {
  const list = Array.isArray(events) ? events : [];
  const kept = list.filter((event) => event && nowMs - Number(event.at || 0) <= DEGRADATION_WINDOW_MS);
  return kept.length > MAX_EVENTS ? kept.slice(kept.length - MAX_EVENTS) : kept;
}

// 读取某键的原始记录。
function readRecord(key) {
  if (!key) return null;
  return getState().records.get(key) || null;
}

/**
 * 记录一次请求结果（成功/失败 + TTFT）。纯进程内统计，异常静默吞掉。
 * @param {string} model provider/model 或纯模型名
 * @param {{ status?: number, ok?: boolean, ttftMs?: number|null, nowMs?: number }} details
 */
export function recordRecentOutcome(model, details = {}) {
  try {
    const key = degradationKey(model);
    if (!key) return null;
    const now = Number.isFinite(Number(details.nowMs)) ? Number(details.nowMs) : Date.now();
    const status = Number.isFinite(Number(details.status)) ? Number(details.status) : null;
    // ok 显式传入时优先；否则按状态码推断（2xx 或 3xx 视为成功）。
    const ok = typeof details.ok === "boolean"
      ? details.ok
      : (status != null && status >= 200 && status < 400);
    const ttftMs = Number.isFinite(Number(details.ttftMs)) ? Number(details.ttftMs) : null;
    // 客户端错误既不算成功也不算上游失败，但仍保留样本以维持基线连续性。
    const client = status != null && isClientError(status);
    const previous = readRecord(key) || { recent: [], baseline: [] };
    const recent = pruneEvents(previous.recent, now);
    // 近窗事件：记录结果与 TTFT，成功且含 TTFT 的事件同时进基线。
    const event = { at: now, ok: client ? null : ok, client, ttftMs };
    recent.push(event);
    // 基线：仅用「非客户端错误且成功」的 TTFT 样本，代表模型正常表现。
    let baseline = Array.isArray(previous.baseline) ? previous.baseline : [];
    if (!client && ok && ttftMs != null) {
      baseline = [...baseline, { at: now, ttftMs }].slice(-MAX_BASELINE);
    }
    const record = { recent, baseline };
    getState().records.set(key, record);
    return record;
  } catch {
    return null;
  }
}

/**
 * 读取某模型当前的劣化视图（中性兜底）。纯读，不推进任何状态。
 * @param {string} model
 * @param {{ nowMs?: number }} options
 * @returns {{ key: string, samples: number, failures: number, failureRatio: number|null,
 *   ttftP50: number|null, baselineP50: number|null, ttftSlowdown: number|null,
 *   degraded: boolean, level: "low"|"degraded"|"unknown", penalty: number }}
 */
export function getRecentDegradation(model, options = {}) {
  const neutral = {
    key: degradationKey(model),
    samples: 0,
    failures: 0,
    failureRatio: null,
    ttftP50: null,
    baselineP50: null,
    ttftSlowdown: null,
    degraded: false,
    level: "unknown",
    penalty: 0,
  };
  try {
    const key = neutral.key;
    if (!key) return neutral;
    const now = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
    const record = readRecord(key);
    if (!record) return { ...neutral, key };
    const recent = pruneEvents(record.recent, now);
    // 参与失败率统计的样本：排除客户端错误，ok 字段为 null 的（客户端错误）不参与。
    const counted = recent.filter((event) => event && event.client !== true && event.ok !== null);
    const failures = recent.filter((event) => event && event.client !== true && event.ok === false).length;
    const samples = counted.length;
    // 样本不足 → 中性。
    if (samples < DEGRADATION_MIN_SAMPLES) return { ...neutral, key, samples, failures };
    // 失败率惩罚。
    const failureRatio = samples > 0 ? failures / samples : 0;
    const failurePenalty = failureRatio >= DEGRADATION_FAILURE_RATIO ? 2 : 0;
    // TTFT 劣化：近窗成功样本的 P50 vs 基线 P50。
    const recentTtft = recent
      .filter((event) => event && event.client !== true && event.ok === true && event.ttftMs != null)
      .map((event) => event.ttftMs);
    const baseline = (Array.isArray(record.baseline) ? record.baseline : [])
      .map((event) => event && event.ttftMs)
      .filter((value) => Number.isFinite(Number(value)));
    const ttftP50 = percentile(recentTtft);
    const baselineP50 = percentile(baseline);
    let ttftPenalty = 0;
    let ttftSlowdown = null;
    // 仅当近期 P50 与基线 P50 都可用，且近期样本数达标时才判定。
    if (ttftP50 != null && baselineP50 != null && recentTtft.length >= DEGRADATION_MIN_SAMPLES) {
      ttftSlowdown = baselineP50 > 0 ? ttftP50 / baselineP50 : null;
      // 相对翻倍且绝对超下限才算劣化，避免绝对延迟很低时的误判。
      if (ttftSlowdown != null && ttftSlowdown >= DEGRADATION_TTFT_SLOWDOWN_RATIO
        && ttftP50 >= DEGRADATION_TTFT_FLOOR_MS) {
        ttftPenalty = 1;
      }
    }
    const penalty = failurePenalty + ttftPenalty;
    return {
      key,
      samples,
      failures,
      failureRatio: Number(failureRatio.toFixed(4)),
      ttftP50: ttftP50 == null ? null : Math.round(ttftP50),
      baselineP50: baselineP50 == null ? null : Math.round(baselineP50),
      ttftSlowdown: ttftSlowdown == null ? null : Number(ttftSlowdown.toFixed(3)),
      degraded: penalty > 0,
      level: penalty >= 2 ? "degraded" : penalty === 1 ? "degraded" : "low",
      penalty,
    };
  } catch {
    return neutral;
  }
}

/**
 * 影子 tie-break：计算「如果劣化信号参与同档近分排序，谁会先发」。
 * 只比较不修改，返回对比描述；调用方据此记录日志/账本，不改变实际候选顺序。
 *
 * @param {string[]} models 已排序候选（provider/model）
 * @param {Array<object>} diagnostics L2 评分明细（每项含 { model, tier, score }）
 * @param {{ nowMs?: number, tieEpsilon?: number }} options
 * @returns {{ changed: boolean, shadowOrder: string[], headBefore: string|null, headAfter: string|null, rows: Array<object> }}
 */
export function shadowDegradationTieBreak(models = [], diagnostics = [], options = {}) {
  const empty = { changed: false, shadowOrder: Array.isArray(models) ? [...models] : [], headBefore: null, headAfter: null, rows: [] };
  try {
    const list = Array.isArray(models) ? models : [];
    const diag = Array.isArray(diagnostics) ? diagnostics : [];
    if (list.length < 2 || diag.length < 2) return empty;
    const now = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
    const epsilon = Number.isFinite(Number(options.tieEpsilon)) ? Number(options.tieEpsilon) : 0.02;
    // 诊断按 model 建索引。
    const byModel = new Map(diag.map((row) => [row?.model, row]));
    // 计算每个候选的劣化视图与档位/分数。
    const rows = list.map((model, index) => {
      const row = byModel.get(model) || {};
      const degradation = getRecentDegradation(model, { nowMs: now });
      return {
        model,
        index,
        tier: Number.isFinite(Number(row.tier)) ? Number(row.tier) : null,
        score: Number.isFinite(Number(row.score)) ? Number(row.score) : null,
        degradation,
      };
    });
    // 影子排序：只把「当前顺序里的劣化候选」和「后面同档近分的健康候选」对调。
    // 不能用 L2 的 score 排序当基准——SWRR/预测后置也会改顺序，那样 changed 会被误归因到劣化信号。
    const ordered = [...rows].map((row) => ({ ...row, penalty: row.degradation.penalty }));
    for (let i = 0; i < ordered.length; i += 1) {
      const current = ordered[i];
      if (!(current.penalty > 0)) continue;
      for (let j = i + 1; j < ordered.length; j += 1) {
        const other = ordered[j];
        if (other.tier !== current.tier) continue;
        if (other.penalty > 0) continue;
        if (current.score == null || other.score == null) continue;
        if (Math.abs(current.score - other.score) > epsilon) continue;
        // 同档近分且后面有未劣化候选：影子把健康候选提前（实际顺序不变）。
        ordered.splice(j, 1);
        ordered.splice(i, 0, other);
        break;
      }
    }
    const shadowOrder = ordered.map((row) => row.model);
    const changed = shadowOrder.some((model, index) => model !== list[index]);
    return {
      changed,
      shadowOrder,
      headBefore: list[0] || null,
      headAfter: shadowOrder[0] || null,
      rows: rows.map((row) => ({
        model: row.model,
        tier: row.tier,
        score: row.score,
        penalty: row.degradation.penalty,
        samples: row.degradation.samples,
        failureRatio: row.degradation.failureRatio,
        ttftSlowdown: row.degradation.ttftSlowdown,
      })),
    };
  } catch {
    return empty;
  }
}

// 读取全部记录（测试/面板用），按模型键返回视图摘要。
export function listRecentDegradation(options = {}) {
  const now = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
  const rows = [];
  for (const [key] of getState().records.entries()) {
    const record = readRecord(key);
    if (!record) continue;
    const recent = pruneEvents(record.recent, now);
    if (!recent.length) continue;
    // 用键反推模型名做展示（provider 部分原样，模型段拼回）。
    const view = { key };
    rows.push(view);
  }
  return rows;
}

// 手动清空劣化记录（测试与手动清理用）。
export function clearRecentDegradation() {
  getState().records.clear();
}
