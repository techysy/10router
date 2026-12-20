// 首字节预算：单次尝试等待上游响应头的上限。
// 上游排队（实测 qd 63s / qdc 61s）会把整个请求预算耗尽，这里按可配置预算中止该次尝试，
// 首字节到达即清除计时，后续流式转发不受影响。
export const DEFAULT_FIRST_BYTE_TIMEOUT_MS = 30000;
export const MIN_FIRST_BYTE_TIMEOUT_MS = 5000;
export const MAX_FIRST_BYTE_TIMEOUT_MS = 120000;
export const DEFAULT_FIRST_BYTE_COOLDOWN_SECONDS = 15;
export const MIN_FIRST_BYTE_COOLDOWN_SECONDS = 5;
export const MAX_FIRST_BYTE_COOLDOWN_SECONDS = 300;

// 将数值夹取到允许区间；非法值回退默认值。
function clampNumber(value, fallback, min, max) {
  // 空值与空串视为未配置。
  if (value === null || value === undefined || value === "") return fallback;
  // 转换输入数字。
  const numeric = Number(value);
  // 非有限数字一律使用默认值。
  if (!Number.isFinite(numeric)) return fallback;
  // 四舍五入并夹取到区间。
  return Math.min(max, Math.max(min, Math.round(numeric)));
}

// 规范化首字节超时（毫秒）：默认 30s，范围 5s~120s。
export function clampFirstByteTimeoutMs(value) {
  return clampNumber(value, DEFAULT_FIRST_BYTE_TIMEOUT_MS, MIN_FIRST_BYTE_TIMEOUT_MS, MAX_FIRST_BYTE_TIMEOUT_MS);
}

// 规范化首字节超时后的模型级短冷却（秒）：默认 15s，范围 5s~300s。
export function clampFirstByteCooldownSeconds(value) {
  return clampNumber(value, DEFAULT_FIRST_BYTE_COOLDOWN_SECONDS, MIN_FIRST_BYTE_COOLDOWN_SECONDS, MAX_FIRST_BYTE_COOLDOWN_SECONDS);
}

// 从自动优化器配置解析首字节预算；缺省或越界都会被夹取。
export function resolveFirstByteBudget(autoOptimizer = null) {
  // 非对象配置按空配置处理。
  const source = autoOptimizer && typeof autoOptimizer === "object" ? autoOptimizer : {};
  // 返回超时与冷却时长（毫秒）。
  return {
    timeoutMs: clampFirstByteTimeoutMs(source.firstByteTimeoutMs),
    cooldownMs: clampFirstByteCooldownSeconds(source.firstByteTimeoutCooldownSeconds) * 1000,
  };
}

// 等待 task 的首字节：先完成者胜出，超时返回 timedOut 标记。
// task 之后的 rejection 会被这里的 settled 包装吸收，不会变成 unhandledRejection。
export async function waitForFirstByte(task, options = {}) {
  // 预算同样夹取，避免调用方传入异常值。
  const timeoutMs = clampFirstByteTimeoutMs(options.timeoutMs);
  // 记录开始时间，用于日志中的等待时长。
  const startedAt = Date.now();
  // 超时标记，区分“任务恰好返回同样结构”的情况。
  const timeoutMarker = Symbol("first-byte-timeout");
  // 计时器句柄。
  let timer = null;
  // 超时 promise：到点后以标记结束。
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => resolve(timeoutMarker), timeoutMs);
    // Node 环境下不因该计时器阻止进程退出。
    if (typeof timer?.unref === "function") timer.unref();
  });
  // 把任务结果包装成永不 reject 的结构，超时后到达的异常也不会逃逸。
  const settled = Promise.resolve(task).then(
    (value) => ({ ok: true, value }),
    (error) => ({ ok: false, error }),
  );
  try {
    // 先完成者胜出。
    const outcome = await Promise.race([settled, timeoutPromise]);
    // 超时：返回等待时长与预算，由调用方中止该次尝试。
    if (outcome === timeoutMarker) {
      return { timedOut: true, waitedMs: Date.now() - startedAt, timeoutMs };
    }
    // 任务失败：把原始异常抛回调用方，保持既有错误处理路径。
    if (!outcome.ok) throw outcome.error;
    // 正常返回：首字节已到达，计时在 finally 中清除。
    return { timedOut: false, response: outcome.value, waitedMs: Date.now() - startedAt, timeoutMs };
  } finally {
    // 无论成功、失败或超时都清除计时器，避免泄漏。
    if (timer) clearTimeout(timer);
  }
}
