// 首字节预算：单次尝试等待上游响应头的上限。
// 上游排队（实测 qd 63s / qdc 61s）会把整个请求预算耗尽，这里按可配置预算中止该次尝试，
// 首字节到达即清除计时，后续流式转发不受影响。
export const DEFAULT_FIRST_BYTE_TIMEOUT_MS = 30000;
export const MIN_FIRST_BYTE_TIMEOUT_MS = 5000;
export const MAX_FIRST_BYTE_TIMEOUT_MS = 120000;
export const DEFAULT_FIRST_BYTE_COOLDOWN_SECONDS = 15;
export const MIN_FIRST_BYTE_COOLDOWN_SECONDS = 5;
export const MAX_FIRST_BYTE_COOLDOWN_SECONDS = 300;
// 降级链路上的非首选尝试：上游已经用一次超时证明自己在排队，后续尝试不再各等满
// 30s（pw5l3u 实测 4 个候选各等 30s，92s 还没拿到首字节）。12s 足够覆盖正常首包，
// 又能在“排队中”的供应商上快速止损。
export const DEFAULT_FIRST_BYTE_RETRY_TIMEOUT_MS = 12000;
export const MIN_FIRST_BYTE_RETRY_TIMEOUT_MS = 3000;
export const MAX_FIRST_BYTE_RETRY_TIMEOUT_MS = 60000;
// 同一供应商连续首字节超时：第 2 次起升级为供应商级冷却并递增，避免“每个模型各 15s、
// 下一个请求立刻又踩同一个排队供应商”。15s 基准 → 60s / 120s / 240s，封顶 300s。
const FIRST_BYTE_PROVIDER_BASE_MULTIPLIER = 4;
const FIRST_BYTE_MAX_PROVIDER_COOLDOWN_MS = 300 * 1000;
// 连续计数不再是“连续”的判定：超过该时长没有新的首字节超时，下一次重新从第 1 次算起。
export const FIRST_BYTE_STRIKE_WINDOW_MS = 5 * 60 * 1000;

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

// 规范化非首选尝试的首字节超时（毫秒）：默认 12s，范围 3s~60s。
export function clampFirstByteRetryTimeoutMs(value) {
  return clampNumber(value, DEFAULT_FIRST_BYTE_RETRY_TIMEOUT_MS, MIN_FIRST_BYTE_RETRY_TIMEOUT_MS, MAX_FIRST_BYTE_RETRY_TIMEOUT_MS);
}

// 规范化首字节超时后的模型级短冷却（秒）：默认 15s，范围 5s~300s。
export function clampFirstByteCooldownSeconds(value) {
  return clampNumber(value, DEFAULT_FIRST_BYTE_COOLDOWN_SECONDS, MIN_FIRST_BYTE_COOLDOWN_SECONDS, MAX_FIRST_BYTE_COOLDOWN_SECONDS);
}

// 从自动优化器配置解析首字节预算；缺省或越界都会被夹取。
export function resolveFirstByteBudget(autoOptimizer = null) {
  // 非对象配置按空配置处理。
  const source = autoOptimizer && typeof autoOptimizer === "object" ? autoOptimizer : {};
  // 首选尝试预算。
  const timeoutMs = clampFirstByteTimeoutMs(source.firstByteTimeoutMs);
  // 非首选尝试预算不能大于首选预算，否则“更短预算”失效。
  const retryTimeoutMs = Math.min(clampFirstByteRetryTimeoutMs(source.firstByteRetryTimeoutMs), timeoutMs);
  // 返回超时与冷却时长（毫秒）。
  return {
    timeoutMs,
    retryTimeoutMs,
    cooldownMs: clampFirstByteCooldownSeconds(source.firstByteTimeoutCooldownSeconds) * 1000,
  };
}

// 请求体越大，上游排队/序列化耗时越长；固定 12s 会把“慢但可用”的供应商误判为排队。
// 每 100KB 追加 1s，最多追加 30s；首选与降级尝试同步放大，且降级预算不超过首选预算。
export const FIRST_BYTE_SIZE_STEP_BYTES = 100_000;
export const FIRST_BYTE_SIZE_STEP_MS = 1000;
export const FIRST_BYTE_SIZE_MAX_EXTRA_MS = 30_000;

// 按请求体字节数放大首字节预算；非法/空 body 保持原预算。
export function scaleFirstByteBudgetForBody(budget, bodyBytes) {
  // 非对象预算按默认值兜底，避免调用方传空。
  const base = budget && typeof budget === "object" ? budget : resolveFirstByteBudget();
  // 非有限/负数按 0 处理。
  const bytes = Number.isFinite(Number(bodyBytes)) ? Math.max(0, Number(bodyBytes)) : 0;
  // 按 100KB 阶梯计算追加时长。
  const extraMs = Math.min(
    FIRST_BYTE_SIZE_MAX_EXTRA_MS,
    Math.floor(bytes / FIRST_BYTE_SIZE_STEP_BYTES) * FIRST_BYTE_SIZE_STEP_MS,
  );
  // 没有额外时长时原样返回，避免无谓对象分配。
  if (extraMs <= 0) return base;
  // 首选预算先夹取到上限。
  const timeoutMs = Math.min(MAX_FIRST_BYTE_TIMEOUT_MS, (Number(base.timeoutMs) || DEFAULT_FIRST_BYTE_TIMEOUT_MS) + extraMs);
  // 降级预算同样放大，但不得超过首选预算。
  const retryTimeoutMs = Math.min(
    timeoutMs,
    (Number(base.retryTimeoutMs) || DEFAULT_FIRST_BYTE_RETRY_TIMEOUT_MS) + extraMs,
  );
  // 返回放大后的预算，其余字段保持不变。
  return { ...base, timeoutMs, retryTimeoutMs };
}

// 决策阶段已经消耗的耗时应从本次首字节预算中扣除，避免“决策慢 + 首字节等满”叠加。
export const MIN_FIRST_BYTE_BUDGET_AFTER_DECISION_MS = 1000;

// 从首字节预算中扣除决策耗时，并保留至少 1s 的保底预算避免直接 0ms 超时。
export function deductDecisionElapsedMs(timeoutMs, decisionElapsedMs) {
  // 规范化原始预算，非法值回退默认。
  const base = Number.isFinite(Number(timeoutMs)) ? Number(timeoutMs) : DEFAULT_FIRST_BYTE_TIMEOUT_MS;
  // 规范化决策耗时，负数或非法值按 0 处理。
  const elapsed = Math.max(0, Number.isFinite(Number(decisionElapsedMs)) ? Number(decisionElapsedMs) : 0);
  // 扣除后不低于保底预算。
  return Math.max(MIN_FIRST_BYTE_BUDGET_AFTER_DECISION_MS, base - elapsed);
}

// 连续首字节超时的进程内计数：key 为规范化供应商 ID。
// 只用于“同一供应商连续超时”的升级判定，持久化没有意义（重启后从第 1 次重新观测）。
const STRIKE_STATE_KEY = Symbol.for("10router.firstByteStrikes.v1");
// 模型级最近首字节超时时间：跨请求保留，用于“该模型刚排队过，首尝试也用短预算”。
const MODEL_STRIKE_STATE_KEY = Symbol.for("10router.firstByteModelStrikes.v1");

function strikeState() {
  if (!globalThis[STRIKE_STATE_KEY]) globalThis[STRIKE_STATE_KEY] = new Map();
  return globalThis[STRIKE_STATE_KEY];
}

function modelStrikeState() {
  if (!globalThis[MODEL_STRIKE_STATE_KEY]) globalThis[MODEL_STRIKE_STATE_KEY] = new Map();
  return globalThis[MODEL_STRIKE_STATE_KEY];
}

// 规范化供应商键。
function strikeKey(provider) {
  return typeof provider === "string" ? provider.trim().toLowerCase() : "";
}

// 读取该供应商当前连续超时次数（过期视为 0）。
export function getFirstByteStrikes(provider, options = {}) {
  const key = strikeKey(provider);
  if (!key) return 0;
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const record = strikeState().get(key);
  if (!record || nowMs - record.at > FIRST_BYTE_STRIKE_WINDOW_MS) return 0;
  return Math.max(0, Number(record.strikes) || 0);
}

// 最近首字节超时的记忆窗口：10 分钟内同一个模型/供应商超时过，下一次请求的首尝试
// 也按“可能仍在排队”处理，直接用更短预算（12s），而不是再花 30s 验证一次。
export const FIRST_BYTE_RECENT_WINDOW_MS = 10 * 60 * 1000;

// 记录一次首字节超时并返回本次应写的冷却。
// - 第 1 次：只做模型级短冷却（15s 基准），不动供应商，避免一次抖动就整组剔除；
// - 第 2 次起：升级为供应商级冷却 base × 4 × 2^(strikes-2)（60s / 120s / 240s，封顶 300s），
//   模型级冷却同步按 2^(strikes-1) 递增（30s / 60s / 120s，封顶 300s）。
// 同时记录模型级“最近超时”时间，供下一次请求的首尝试预算判定使用。
// @returns {{ strikes: number, scope: "model"|"provider", modelCooldownMs: number, providerCooldownMs: number }}
export function recordFirstByteTimeout(provider, options = {}) {
  const key = strikeKey(provider);
  const baseMs = Math.max(1000, Number(options.baseCooldownMs) || DEFAULT_FIRST_BYTE_COOLDOWN_SECONDS * 1000);
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const state = strikeState();
  const previous = state.get(key);
  const continuous = previous && nowMs - previous.at <= FIRST_BYTE_STRIKE_WINDOW_MS;
  const strikes = continuous ? previous.strikes + 1 : 1;
  state.set(key, { strikes, at: nowMs });
  // 模型级最近超时时间：同名模型跨请求复用，用于首尝试短预算。
  const modelKey = strikeKey(options.model);
  if (modelKey) modelStrikeState().set(modelKey, { at: nowMs });
  // 模型级冷却随连续次数翻倍。
  const modelCooldownMs = Math.min(FIRST_BYTE_MAX_PROVIDER_COOLDOWN_MS, baseMs * 2 ** (strikes - 1));
  // 第 2 次起才升级到供应商级。
  const providerCooldownMs = strikes >= 2
    ? Math.min(FIRST_BYTE_MAX_PROVIDER_COOLDOWN_MS, baseMs * FIRST_BYTE_PROVIDER_BASE_MULTIPLIER * 2 ** (strikes - 2))
    : 0;
  return { strikes, scope: providerCooldownMs > 0 ? "provider" : "model", modelCooldownMs, providerCooldownMs };
}

// 该模型或同供应商是否在窗口内发生过首字节超时（跨请求的记忆）。
export function hasRecentFirstByteTimeout({ provider = "", model = "", nowMs = Date.now(), windowMs = FIRST_BYTE_RECENT_WINDOW_MS } = {}) {
  const providerRecord = strikeState().get(strikeKey(provider));
  if (providerRecord && nowMs - providerRecord.at <= windowMs) return true;
  const modelRecord = modelStrikeState().get(strikeKey(model));
  return Boolean(modelRecord && nowMs - modelRecord.at <= windowMs);
}

// 上游真正回了字节（任何 HTTP 状态）就清空连续计数：供应商已经不在排队态。
// 传 model 时只清该模型的最近超时记忆，同供应商其它超时过的模型仍然保留信号。
export function clearFirstByteStrikes(provider, model = "") {
  const key = strikeKey(provider);
  if (key) strikeState().delete(key);
  const modelKey = strikeKey(model);
  if (modelKey) modelStrikeState().delete(modelKey);
}

// 测试用：清空全部连续计数与最近超时记忆。
export function resetFirstByteStrikes() {
  strikeState().clear();
  modelStrikeState().clear();
}


// 等待 task 的首字节：先完成者胜出，超时返回 timedOut 标记。
// task 之后的 rejection 会被这里的 settled 包装吸收，不会变成 unhandledRejection。
export async function waitForFirstByte(task, options = {}) {
  // 预算同样夹取，避免调用方传入异常值；下界放到 1s，兼容更短的非首选预算（3s 起）。
  const timeoutMs = clampNumber(options.timeoutMs, DEFAULT_FIRST_BYTE_TIMEOUT_MS, 1000, MAX_FIRST_BYTE_TIMEOUT_MS);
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
      // 通知调用方中止底层上游请求，避免超时后仍继续消耗连接与配额。
      try {
        options.onTimeout?.();
      } catch {
        // 中止回调失败不应改变超时结果。
      }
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
