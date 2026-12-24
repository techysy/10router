// 账号级信号的作用域：判断一次失败到底属于「这个账号」还是「整个供应商」。
// 只保存进程内状态，不读写数据库，账号层写入、请求前置过滤读取，避免热路径 DB IO。
// - 429 聚合窗口：同一供应商在窗口内被两个不同账号各撞一次，才升级为供应商级限流；
// - 账号可用性快照：记录其他账号各自的锁到期时间，供前置过滤判断「是否还有别的账号可用」。

// 全局 Symbol 防止开发热重载产生多份状态。
const STATE_KEY = Symbol.for("10router.accountSignalScope.v1");

// 429 聚合窗口：窗口太短会让「多账号同时限流」永远凑不齐，太长会把先后两次
// 无关的限流误判成供应商级。默认 60 秒，可用 OPTIMIZER_ACCOUNT_SIGNAL_WINDOW_MS 覆盖。
export const DEFAULT_ACCOUNT_SIGNAL_WINDOW_MS = 60_000;

// 可用性快照的最长信任时间：快照只在账号层失败/恢复时刷新，过期后回退到
// 「整组剔除」的保守行为。取值与账号级 429 推导出的供应商冷却上限（30 分钟）一致。
export const DEFAULT_AVAILABILITY_MAX_AGE_MS = 30 * 60 * 1000;

// 读取正整数配置，非法值回退默认值。
function positiveNumber(value, fallback) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? numeric : fallback;
}

// 获取全局状态；signals 为 provider → (connectionId → 最近信号时间)。
function getState() {
  if (!globalThis[STATE_KEY]) {
    globalThis[STATE_KEY] = { signals: new Map(), availability: new Map() };
  }
  return globalThis[STATE_KEY];
}

// 规范化供应商键：去掉首尾空白并转小写，保证写入侧与读取侧使用同一份状态。
function normalizeKey(provider) {
  return typeof provider === "string" ? provider.trim().toLowerCase() : "";
}

/**
 * 登记一次账号级限流信号，返回窗口内出现过信号的不同账号数。
 * 调用方只有在计数 ≥ 2 时才应把冷却升级到供应商维度。
 * @param {string} provider 供应商正式 ID
 * @param {string} connectionId 本次失败账号
 * @param {{ now?: number, windowMs?: number, model?: string }} [options]
 * @returns {number} 窗口内不同账号数（无法登记时为 0）
 */
export function noteAccountRateLimitSignal(provider, connectionId, options = {}) {
  const key = normalizeKey(provider);
  if (!key || !connectionId) return 0;
  const now = positiveNumber(options.now, Date.now());
  const windowMs = positiveNumber(options.windowMs, positiveNumber(process.env.OPTIMIZER_ACCOUNT_SIGNAL_WINDOW_MS, DEFAULT_ACCOUNT_SIGNAL_WINDOW_MS));
  // 记录本次信号对应的模型，用于区分同模型限流与跨模型（供应商整体）限流。
  const model = typeof options.model === "string" ? options.model.trim() : "";
  const state = getState();
  let window = state.signals.get(key);
  if (!window) {
    window = new Map();
    state.signals.set(key, window);
  }
  // 过期信号不参与计数，顺便限制内存增长。
  for (const [id, entry] of window) {
    // 兼容旧格式（直接存时间戳）。
    const at = typeof entry === "number" ? entry : entry?.at;
    if (!(now - at <= windowMs)) window.delete(id);
  }
  window.set(connectionId, { at: now, model });
  return window.size;
}

/**
 * 读取窗口内不同账号信号覆盖的模型集合（去重、仅保留非空模型）。
 * 返回长度 1 表示所有信号都指向同一个模型，可细化到模型级冷却；多于 1 个或含空模型时按供应商级处理。
 * @param {string} provider 供应商正式 ID
 * @param {{ now?: number, windowMs?: number }} [options]
 * @returns {string[]} 窗口内出现过的模型列表
 */
export function getAccountSignalModels(provider, options = {}) {
  const key = normalizeKey(provider);
  if (!key) return [];
  const now = positiveNumber(options.now, Date.now());
  const windowMs = positiveNumber(options.windowMs, positiveNumber(process.env.OPTIMIZER_ACCOUNT_SIGNAL_WINDOW_MS, DEFAULT_ACCOUNT_SIGNAL_WINDOW_MS));
  const window = getState().signals.get(key);
  if (!window) return [];
  const models = new Set();
  for (const entry of window.values()) {
    // 兼容旧格式（直接存时间戳，无模型信息）。
    if (typeof entry === "number") continue;
    if (!(now - entry?.at <= windowMs)) continue;
    if (entry.model) models.add(entry.model);
  }
  return [...models];
}

/**
 * 覆盖写入该供应商其他账号的可用性快照。
 * entries[].lockedUntilMs 为 0 表示当前就可用；disabled 表示等多久都不该放行
 * （账号停用、等待重新授权、每日赠送耗尽）。
 * @param {string} provider
 * @param {Array<{ connectionId: string, disabled?: boolean, lockedUntilMs?: number }>} entries
 * @param {{ now?: number }} [options]
 */
export function recordProviderAccountAvailability(provider, entries = [], options = {}) {
  const key = normalizeKey(provider);
  if (!key) return null;
  const now = positiveNumber(options.now, Date.now());
  const snapshot = {
    checkedAt: now,
    accounts: (Array.isArray(entries) ? entries : [])
      .filter((entry) => entry && entry.connectionId)
      .map((entry) => ({
        connectionId: entry.connectionId,
        disabled: entry.disabled === true,
        lockedUntilMs: positiveNumber(entry.lockedUntilMs, 0),
      })),
  };
  getState().availability.set(key, snapshot);
  return snapshot;
}

/**
 * 判断该供应商是否还有别的账号可用：有就不该整组剔除。
 * 没有快照或快照过期时返回 false，保持原有「按供应商剔除」的保守行为。
 */
export function hasUsableSiblingAccount(provider, options = {}) {
  const key = normalizeKey(provider);
  if (!key) return false;
  const snapshot = getState().availability.get(key);
  if (!snapshot) return false;
  const now = positiveNumber(options.now, Date.now());
  const maxAgeMs = positiveNumber(options.maxAgeMs, DEFAULT_AVAILABILITY_MAX_AGE_MS);
  if (now - snapshot.checkedAt > maxAgeMs) return false;
  return snapshot.accounts.some((account) => !account.disabled && account.lockedUntilMs <= now);
}

/**
 * 某个账号成功恢复时把它重新标记为可用，避免快照把它一直当作锁死。
 * 只更新已存在的快照，不会为没有失败记录的供应商凭空创建条目。
 */
export function markAccountAvailable(provider, connectionId, options = {}) {
  const key = normalizeKey(provider);
  if (!key || !connectionId) return null;
  const snapshot = getState().availability.get(key);
  if (!snapshot) return null;
  const account = snapshot.accounts.find((entry) => entry.connectionId === connectionId);
  if (account) {
    account.disabled = false;
    account.lockedUntilMs = 0;
  } else {
    snapshot.accounts.push({ connectionId, disabled: false, lockedUntilMs: 0 });
  }
  snapshot.checkedAt = positiveNumber(options.now, Date.now());
  return snapshot;
}

// 测试用：清空全部进程内信号与快照。
export function resetAccountSignalScope() {
  getState().signals.clear();
  getState().availability.clear();
}
