// 额度节奏信号（影子模式）：模型级额度窗口解析，作为同档近分的 tie-break 参考。
// 与 providerQuotaSignals 的供应商级聚合互补：这里把「最近的存活额度窗口」落到
// 模型/账号维度，计算「剩余 vs 重置节奏」，只记录不改变实际排序。
//
// 数据来源：连接行上持久化的账号级额度聚合字段（quotaCheckedAt 同一次刷新写入）——
//   aggregateRemainingRatio / hasRecurringWindow / creditBalance / earliestPackageExpiry。
// 连接行本身不携带原始 quotas 明细（那是 usage 响应，仅存活在请求期内存里），
// 所以这里复用与 providerQuotaSignals / swrrWeights / l2Ranking 完全一致的
// 持久化聚合口径，避免再造一套拿不到数据的字段。
//
// 设计约束：
// - 只读连接行，不落库、不改组合；任何异常 fail-open，未知信号为中性。
// - 只做同档近分 tie-break，绝不跨档压制（跨档排序由 L2 的能力档位负责）。
import { normalizeRateLimitProvider } from "open-sse/services/modelRateLimitCooldown.js";

// 节奏观察窗口：只关心 72 小时内会重置/到期的窗口，更远的窗口节奏不参与 tie-break。
const PACE_HORIZON_MS = 72 * 60 * 60 * 1000;

// 把数值夹取到 0-1。
function clamp01(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return 0;
  return Math.min(1, Math.max(0, numeric));
}

/**
 * 计算单模型的额度节奏信号（基于持久化的账号级额度聚合字段）。
 * @param {string} model provider/model
 * @param {Array<object>} connections 该供应商的连接行（可能多账号）
 * @param {{ nowMs?: number }} options
 * @returns {{ remaining: number|null, pace: number|null, resetsInMs: number|null,
 *   windowKind: "recurring"|"pack"|null, accounts: number, level: "unknown"|"rich"|"balanced"|"draining" }}
 */
export function computeQuotaPace(model, connections = [], options = {}) {
  const neutral = {
    remaining: null,
    pace: null,
    resetsInMs: null,
    windowKind: null,
    accounts: 0,
    level: "unknown",
  };
  try {
    const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
    const provider = normalizeRateLimitProvider(model);
    if (!provider) return neutral;
    // 只取该供应商的启用账号。
    const rows = (Array.isArray(connections) ? connections : [])
      .filter((conn) => conn && conn.isActive !== false && normalizeRateLimitProvider(conn.provider) === provider);
    if (!rows.length) return neutral;
    // 收集每个账号「最近的到期/重置窗口」。多账号取「最早到期」作为整体节奏
    // （与 provider 级 expiryUrgency 口径一致），但节奏高低用该账号的剩余比例。
    let bestCountdown = null;
    let bestRemaining = null;
    let bestWindowKind = null;
    for (const conn of rows) {
      // 到期时间必须存在且未来（过去到期的包对节奏无意义，等下一轮刷新归零）。
      const expiryMs = conn.earliestPackageExpiry ? new Date(conn.earliestPackageExpiry).getTime() : NaN;
      if (!Number.isFinite(expiryMs) || expiryMs <= nowMs) continue;
      // 只关心观察窗口内会到期/重置的窗口。
      if (expiryMs - nowMs > PACE_HORIZON_MS) continue;
      // 剩余比例：聚合余量优先；无聚合但有储值余额时视为接近满额（只影响节奏不精确折算）。
      let ratio;
      if (typeof conn.aggregateRemainingRatio === "number" && Number.isFinite(conn.aggregateRemainingRatio)) {
        ratio = clamp01(conn.aggregateRemainingRatio);
      } else if (Number(conn.creditBalance) > 0) {
        ratio = 1;
      } else {
        continue;
      }
      if (bestCountdown === null || expiryMs < bestCountdown) {
        bestCountdown = expiryMs;
        bestRemaining = ratio;
        // 周期窗口会回满（recurring），一次性包/储值余额只会用尽（pack）。
        bestWindowKind = conn.hasRecurringWindow === true ? "recurring" : "pack";
      }
    }
    if (bestCountdown === null) return { ...neutral, accounts: rows.length };
    const resetsInMs = Math.max(0, bestCountdown - nowMs);
    // 节奏 = 剩余比例 / (1 + 距重置的相对时长)。相对时长按 72h 观察窗口归一。
    // 剩余多且即将重置 → 节奏高（先用，反正快回满）；剩余少且很久才重置 → 节奏低（省着用）。
    const timeFactor = clamp01(resetsInMs / PACE_HORIZON_MS);
    const pace = clamp01(bestRemaining / (1 + timeFactor));
    const level = pace >= 0.6 ? "rich" : pace >= 0.25 ? "balanced" : "draining";
    return {
      remaining: Number(bestRemaining.toFixed(4)),
      pace: Number(pace.toFixed(4)),
      resetsInMs,
      windowKind: bestWindowKind,
      accounts: rows.length,
      level,
    };
  } catch {
    return neutral;
  }
}

/**
 * 影子 tie-break：计算「若额度节奏参与同档近分排序，谁会先发」，只比较不修改。
 * @param {string[]} models 已排序候选
 * @param {Array<object>} diagnostics L2 评分明细（含 { model, tier, score }）
 * @param {{ connections?: Array<object>, nowMs?: number, tieEpsilon?: number }} options
 * @returns {{ changed: boolean, shadowOrder: string[], headBefore: string|null, headAfter: string|null, rows: Array<object> }}
 */
export function shadowQuotaPaceTieBreak(models = [], diagnostics = [], options = {}) {
  const empty = { changed: false, shadowOrder: Array.isArray(models) ? [...models] : [], headBefore: null, headAfter: null, rows: [] };
  try {
    const list = Array.isArray(models) ? models : [];
    const diag = Array.isArray(diagnostics) ? diagnostics : [];
    if (list.length < 2 || diag.length < 2) return empty;
    const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
    const epsilon = Number.isFinite(Number(options.tieEpsilon)) ? Number(options.tieEpsilon) : 0.02;
    const byModel = new Map(diag.map((row) => [row?.model, row]));
    const rows = list.map((model, index) => {
      const row = byModel.get(model) || {};
      const pace = computeQuotaPace(model, options.connections, { nowMs });
      return {
        model,
        index,
        tier: Number.isFinite(Number(row.tier)) ? Number(row.tier) : null,
        score: Number.isFinite(Number(row.score)) ? Number(row.score) : null,
        pace,
      };
    });
    // 影子排序：只把「当前顺序里节奏较低的候选」和后面同档近分、节奏更高的候选对调。
    // 不能重新按 score 排序——SWRR/预测已改过顺序，那样 changed 会被误归因到额度节奏。
    const ordered = [...rows];
    for (let i = 0; i < ordered.length; i += 1) {
      const current = ordered[i];
      if (current.pace.pace === null) continue;
      for (let j = i + 1; j < ordered.length; j += 1) {
        const other = ordered[j];
        if (other.tier !== current.tier) continue;
        if (other.pace.pace === null) continue;
        if (other.pace.pace <= current.pace.pace) continue;
        if (current.score == null || other.score == null) continue;
        if (Math.abs(current.score - other.score) > epsilon) continue;
        // 同档近分且后面有节奏更高的候选：影子把它提前（实际顺序不变）。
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
        remaining: row.pace.remaining,
        pace: row.pace.pace,
        resetsInMs: row.pace.resetsInMs,
        windowKind: row.pace.windowKind,
        level: row.pace.level,
      })),
    };
  } catch {
    return empty;
  }
}
