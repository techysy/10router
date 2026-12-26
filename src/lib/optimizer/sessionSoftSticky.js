// 会话级软粘性：复用宿主已算好的 routingIdentity，在同档近分时优先本会话上次成功的成员。
// 只做同档近分 tie-break——跨档、分差大、冷却/额度耗尽（已从候选剔除）都不会被它拉回。
// 状态只保存在进程内 Map（空闲 TTL + LRU 上限，复用 SESSION_ROUTING 的配置）。
import { SESSION_ROUTING } from "open-sse/config/routingStrategies.js";

// 全局 Symbol 防止热重载产生多份状态。
const STATE_KEY = Symbol.for("10router.optimizerSessionSoftSticky.v1");

// 与 L2 繁忙度 tie-break 保持一致的分差阈值。
export const SESSION_STICKY_TIE_EPSILON = 0.02;

// 读取全局状态。
function getState() {
  if (!globalThis[STATE_KEY]) globalThis[STATE_KEY] = { entries: new Map() };
  if (!(globalThis[STATE_KEY].entries instanceof Map)) globalThis[STATE_KEY].entries = new Map();
  return globalThis[STATE_KEY];
}

// 生成会话键：scope + caller + session（没有 session 时用最近的 call ref）。
// routingIdentity 里的值已经是 HMAC 哈希，不会记录原始会话 ID。
export function sessionStickyKey(identity, scope = "combo") {
  if (!identity || typeof identity !== "object") return "";
  const anchor = (typeof identity.session === "string" && identity.session)
    || (Array.isArray(identity.refs) ? identity.refs.find((ref) => typeof ref === "string" && ref) : null);
  if (!anchor) return "";
  return `${scope || "combo"}|${identity.caller || ""}|${anchor}`;
}

/**
 * 记录本会话最近一次成功的成员。任何异常都静默失败。
 * @param {{caller?: string|null, session?: string|null, refs?: string[]}|null} identity
 * @param {string} scope 组合名（或 adapter 等 sort kind）
 * @param {string} model 成功成员
 * @param {number} [nowMs]
 */
export function recordSessionStickySuccess(identity, scope, model, nowMs = Date.now()) {
  try {
    const key = sessionStickyKey(identity, scope);
    if (!key || typeof model !== "string" || !model.trim()) return false;
    const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
    const entries = getState().entries;
    // 先删再插，把该键搬到 Map 末尾（LRU）。
    entries.delete(key);
    entries.set(key, { model, at: now });
    // 超出上限时淘汰最旧的键。
    while (entries.size > SESSION_ROUTING.maxBindings) {
      entries.delete(entries.keys().next().value);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * 读取本会话上次成功的成员（只读，不刷新 LRU）。
 * @returns {string|null}
 */
export function getSessionStickyModel(identity, scope, nowMs = Date.now()) {
  try {
    const key = sessionStickyKey(identity, scope);
    if (!key) return null;
    const entries = getState().entries;
    const entry = entries.get(key);
    if (!entry) return null;
    const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
    // 空闲超过 TTL 后释放绑定。
    if (!(now - Number(entry.at || 0) <= SESSION_ROUTING.idleMs)) {
      entries.delete(key);
      return null;
    }
    return typeof entry.model === "string" ? entry.model : null;
  } catch {
    return null;
  }
}

/**
 * 对已排好序的候选应用「同档近分」软粘性：若本会话上次成功的成员在本档且与档位头名分差
 * 不超过 epsilon，则把它提到该档首位。冷却/额度耗尽的候选已被剔除，不会进入这个名单，
 * 因此自然会被打破。不修改入参，返回新数组。
 * @param {string[]} models 排序后的候选
 * @param {Array<{model:string, tier:number, score:number}>} diagnostics L2 评分明细
 * @param {{ identity?: object|null, scope?: string, nowMs?: number, tieEpsilon?: number }} options
 * @returns {{ models: string[], changed: boolean, stickyModel: string|null }}
 */
export function applySessionSoftSticky(models = [], diagnostics = [], options = {}) {
  const list = Array.isArray(models) ? models : [];
  const unchanged = { models: list, changed: false, stickyModel: null };
  try {
    const stickyModel = getSessionStickyModel(options.identity, options.scope, options.nowMs);
    if (!stickyModel) return unchanged;
    const index = list.indexOf(stickyModel);
    // 已是首位、不在候选里（被冷却/额度剔除）时都不改顺序。
    if (index <= 0) return { models: list, changed: false, stickyModel };
    const byModel = new Map((Array.isArray(diagnostics) ? diagnostics : []).map((row) => [row?.model, row]));
    const sticky = byModel.get(stickyModel);
    const head = byModel.get(list[0]);
    if (!sticky || !head) return unchanged;
    // 只能同档：跨档永远由能力档位决定，粘性无权压制更高档位。
    if (Number(sticky.tier) !== Number(head.tier)) return unchanged;
    const headScore = Number(head.score);
    const stickyScore = Number(sticky.score);
    if (!Number.isFinite(headScore) || !Number.isFinite(stickyScore)) return unchanged;
    const epsilon = Number.isFinite(Number(options.tieEpsilon)) ? Number(options.tieEpsilon) : SESSION_STICKY_TIE_EPSILON;
    // 分差大于阈值时仍按分数排序，不能靠粘性翻转。
    if (Math.abs(headScore - stickyScore) > epsilon) return unchanged;
    const next = [stickyModel, ...list.filter((model) => model !== stickyModel)];
    return { models: next, changed: true, stickyModel };
  } catch {
    return unchanged;
  }
}

// 手动清空软粘性状态（测试与手动清理用）。
export function clearSessionSoftSticky() {
  getState().entries.clear();
}
