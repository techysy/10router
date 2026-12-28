// 速率余量短窗口：按画像里的 rpm / concurrency 限制维护进程内计数。
// 只读判断（peek）不消耗名额；真正发请求前用 tryAcquire 原子占用，结束后 release 释放并发。
// 不写冷却、不写数据库、不持久化；多实例下各自计数不共享。
import { normalizeRateLimitProvider } from "open-sse/services/modelRateLimitCooldown.js";
import { normalizeProfileKey } from "@/lib/optimizer/limitProfileStore.js";

// 用全局 Symbol 防止开发模式热重载产生多份计数表。
const STATE_KEY = Symbol.for("10router.rateHeadroom.v1");

// 获取全局状态；windows 存 rpm 时间戳数组，inflight 存并发计数。
function getState() {
  // 首次访问时初始化。
  if (!globalThis[STATE_KEY]) {
    globalThis[STATE_KEY] = {
      resolveLimits: () => [],
      windows: new Map(),
      inflight: new Map(),
      seq: 0,
    };
  }
  // 返回唯一状态对象。
  return globalThis[STATE_KEY];
}

// 统一时间输入为毫秒时间戳。
function toNowMs(nowMs) {
  // 合法数字直接使用。
  if (Number.isFinite(Number(nowMs)) && Number(nowMs) > 0) return Number(nowMs);
  // 否则回退真实时间。
  return Date.now();
}

// 裁剪窗口内已过期的时间戳。
function pruneWindow(times, nowMs, windowMs) {
  // 过期截止点。
  const cutoff = nowMs - windowMs;
  // 找到第一个仍在窗口内的位置。
  let index = 0;
  // 逐个跳过过期时间戳。
  while (index < times.length && times[index] <= cutoff) index += 1;
  // 有过期项时一次性删除。
  if (index > 0) times.splice(0, index);
  // 返回裁剪后的数组。
  return times;
}

// 限制计数桶：provider 级共享供应商桶，模型级覆盖使用独立模型桶。
function bucketFor(model, limit) {
  // 模型级画像用规范化后的完整模型键。
  if (limit.layer === "model") return normalizeProfileKey(model) || normalizeRateLimitProvider(model);
  // 其余情况（含无 layer 的旧数据）按供应商共享。
  return normalizeRateLimitProvider(model);
}

// rpm 窗口存储键：同一供应商不同窗口配置分开计数。
function rpmKey(bucket, windowMs) {
  // 拼接固定前缀、桶与窗口长度。
  return `rpm|${bucket}|${windowMs}`;
}

// 并发计数存储键。
function concKey(bucket) {
  // 拼接固定前缀与桶。
  return `conc|${bucket}`;
}

// 读取模型适用的限制列表；解析函数缺失或抛错时视为无限制。
function resolveLimits(model) {
  // 读取当前状态。
  const state = getState();
  // 非函数按无限制处理。
  if (typeof state.resolveLimits !== "function") return [];
  // 调用宿主注入的解析函数。
  const list = state.resolveLimits(model);
  // 只接受数组。
  return Array.isArray(list) ? list : [];
}

// 计算单条限制的当前占用与上限；仅读取并清理过期窗口。
function inspectLimit(state, model, limit, nowMs) {
  // 计算桶键。
  const bucket = bucketFor(model, limit);
  // 上限至少为 1。
  const cap = Math.max(1, Math.floor(Number(limit.value) || 0));
  // rpm 维度按滑动窗口统计。
  if (limit.metric === "rpm") {
    // 窗口存储键。
    const key = rpmKey(bucket, limit.windowMs);
    // 读取现有时间戳，不存在时用空数组。
    const times = state.windows.get(key) || [];
    // 清理过期时间戳。
    pruneWindow(times, nowMs, limit.windowMs);
    // 清理后仍有数据时写回；全空时删除避免表膨胀。
    if (times.length) state.windows.set(key, times);
    else state.windows.delete(key);
    // 已用次数。
    const used = times.length;
    // 达到或超过上限即视为余量不足。
    if (used >= cap) {
      // 最早时间戳决定何时释放窗口名额。
      const earliest = times[0];
      // 重试等待 = 最早时间戳 + 窗口 - 当前时间，不能为负。
      const retryAfterMs = earliest != null ? Math.max(0, earliest + limit.windowMs - nowMs) : null;
      // 返回命中结果。
      return { ok: false, metric: "rpm", used, cap, retryAfterMs: retryAfterMs || null, bucket, key };
    }
    // 未满时返回可用结果。
    return { ok: true, metric: "rpm", used, cap, retryAfterMs: null, bucket, key };
  }
  // concurrency 维度按在途计数统计。
  if (limit.metric === "concurrency") {
    // 计数键。
    const key = concKey(bucket);
    // 当前在途数。
    const used = state.inflight.get(key) || 0;
    // 达到或超过上限即视为余量不足。
    if (used >= cap) {
      // 并发等待时间未知，返回 null。
      return { ok: false, metric: "concurrency", used, cap, retryAfterMs: null, bucket, key };
    }
    // 未满时返回可用结果。
    return { ok: true, metric: "concurrency", used, cap, retryAfterMs: null, bucket, key };
  }
  // 未知维度直接跳过。
  return null;
}

// 只读检查：不消耗任何名额。
export function peek(model, nowMs) {
  // 统一当前时间。
  const now = toNowMs(nowMs);
  // 读取限制列表。
  const limits = resolveLimits(model);
  // 无限制直接放行。
  if (!limits.length) return { ok: true, metric: null, used: 0, cap: 0, retryAfterMs: null, bucket: null };
  // 读取状态。
  const state = getState();
  // 逐条检查限制，任一不足即返回瓶颈信息。
  for (const limit of limits) {
    // 检查单条限制。
    const result = inspectLimit(state, model, limit, now);
    // 跳过未知维度。
    if (!result) continue;
    // 命中瓶颈时返回失败明细。
    if (!result.ok) return { ok: false, metric: result.metric, used: result.used, cap: result.cap, retryAfterMs: result.retryAfterMs, bucket: result.bucket };
  }
  // 全部通过。
  return { ok: true, metric: null, used: 0, cap: 0, retryAfterMs: null, bucket: null };
}

// 原子占用：先检查全部限制，全部通过才提交计数；任一失败不产生副作用。
export function tryAcquire(model, nowMs) {
  // 统一当前时间。
  const now = toNowMs(nowMs);
  // 读取限制列表。
  const limits = resolveLimits(model);
  // 无限制时返回空 token，release(null) 为 no-op。
  if (!limits.length) return { ok: true, token: null, reason: null, metric: null, used: 0, cap: 0, retryAfterMs: null };
  // 读取状态。
  const state = getState();
  // 暂存待提交的检查结果，确保原子性。
  const checks = [];
  // 第一阶段：只检查，不修改计数。
  for (const limit of limits) {
    // 检查单条限制。
    const result = inspectLimit(state, model, limit, now);
    // 跳过未知维度。
    if (!result) continue;
    // 任一限制不通过时立即返回，不提交任何计数。
    if (!result.ok) return { ok: false, token: null, reason: "rate_headroom_low", metric: result.metric, used: result.used, cap: result.cap, retryAfterMs: result.retryAfterMs };
    // 暂存通过的限制，供第二阶段提交。
    checks.push({ limit, result });
  }
  // 第二阶段：全部通过后一次性提交计数。
  // 生成递增的占用令牌 id。
  const id = (state.seq || 0) + 1;
  // 保存序列号。
  state.seq = id;
  // 构造令牌，记录需要释放的并发键。
  const token = { id, model, rpmKeys: [], concurrencyKeys: [], now, released: false };
  // 提交限制。
  for (const check of checks) {
    // 分解检查结果。
    const { limit, result } = check;
    // rpm 记录本次请求时间戳。
    if (limit.metric === "rpm") {
      // 读取时间戳数组。
      const times = state.windows.get(result.key) || [];
      // 追加本次时间戳。
      times.push(now);
      // 写回窗口。
      state.windows.set(result.key, times);
      // 记录到令牌，便于审计。
      token.rpmKeys.push(result.key);
    } else if (limit.metric === "concurrency") {
      // 并发计数加一。
      const current = state.inflight.get(result.key) || 0;
      // 写回新并发数。
      state.inflight.set(result.key, current + 1);
      // 记录到令牌，释放时只递减本次占用。
      token.concurrencyKeys.push(result.key);
    }
  }
  // 返回成功与令牌。
  return { ok: true, token, reason: null, metric: null, used: 0, cap: 0, retryAfterMs: null };
}

// 释放：只递减并发计数；rpm 计数不释放；同一 token 重复调用幂等。
export function release(token) {
  // 空 token 或已释放时不做任何事。
  if (!token || token.released) return;
  // 标记已释放，防止重复递减。
  token.released = true;
  // 读取状态。
  const state = getState();
  // 逐个递减并发键。
  for (const key of token.concurrencyKeys || []) {
    // 读取当前在途数。
    const current = state.inflight.get(key) || 0;
    // 归零时删除键，避免表膨胀。
    if (current <= 1) state.inflight.delete(key);
    else state.inflight.set(key, current - 1);
  }
}

// 只读快照：第 5 步权重使用的计数与余量比例。
export function snapshot(model, nowMs) {
  // 统一当前时间。
  const now = toNowMs(nowMs);
  // 读取限制列表。
  const limits = resolveLimits(model);
  // 读取状态。
  const state = getState();
  // 找到第一条 rpm 限制。
  const rpmLimit = limits.find((limit) => limit.metric === "rpm");
  // 找到第一条并发限制。
  const concLimit = limits.find((limit) => limit.metric === "concurrency");
  // rpm 基础快照。
  let rpm = { used: 0, cap: 0 };
  // 计算余量比例，无有效 rpm 限制时固定为 null。
  let headroomRatio = null;
  // 有 rpm 限制时读取当前占用。
  if (rpmLimit) {
    // 检查窗口占用。
    const result = inspectLimit(state, model, rpmLimit, now);
    // 有结果时填充。
    if (result) {
      // 保存占用与上限。
      rpm = { used: result.used, cap: result.cap };
      // cap 有效时计算剩余比例（cap - used）/ cap，夹取到 0~1。
      headroomRatio = result.cap > 0 ? Math.max(0, Math.min(1, (result.cap - result.used) / result.cap)) : null;
    }
  }
  // 并发基础快照。
  let concurrency = { used: 0, cap: 0 };
  // 有并发限制时读取当前占用。
  if (concLimit) {
    // 检查并发占用。
    const result = inspectLimit(state, model, concLimit, now);
    // 有结果时填充。
    if (result) concurrency = { used: result.used, cap: result.cap };
  }
  // 返回只读快照。
  return { rpm, concurrency, headroomRatio };
}

// 配置限制来源；resolveLimits(model) 返回带 layer 的限制数组。
export function configure(options = {}) {
  // 读取状态。
  const state = getState();
  // 传入函数才更新，否则视为无限制。
  state.resolveLimits = typeof options?.resolveLimits === "function" ? options.resolveLimits : () => [];
}

// 清理全部计数与配置，供测试隔离使用。
export function reset() {
  // 读取状态。
  const state = getState();
  // 清空 rpm 窗口。
  state.windows.clear();
  // 清空并发计数。
  state.inflight.clear();
  // 恢复默认无限制解析。
  state.resolveLimits = () => [];
  // 重置令牌序列。
  state.seq = 0;
}
