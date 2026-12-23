// 额度节奏信号（影子模式）：模型级额度窗口解析，作为同档近分的 tie-break 参考。
// 与 providerQuotaSignals 的供应商级聚合互补：这里把「最近的存活额度窗口」落到
// 模型/账号维度，计算「剩余 vs 重置节奏」，只记录不改变实际排序。
//
// 设计约束：
// - 复用引擎的 quotaTiming 纯函数（earliestExpiryBucket / quotaCountdownAt），
//   不重复实现日期判定，避免路由与展示对「何时重置」口径漂移。
// - 只读连接行，不落库、不改组合；任何异常 fail-open，未知信号为中性。
// - 只做同档近分 tie-break，绝不跨档压制（跨档排序由 L2 的能力档位负责）。
import { normalizeRateLimitProvider } from "open-sse/services/modelRateLimitCooldown.js";
import { earliestExpiryBucket, quotaCountdownAt, hasLiveRemaining } from "open-sse/utils/quotaTiming.js";
import { isRecurringQuotaRow, isStoredValueRow, isSummaryRow } from "@/shared/utils/quotaRows.js";

// 节奏观察窗口：只关心 72 小时内会重置/到期的窗口，更远的窗口节奏不参与 tie-break。
const PACE_HORIZON_MS = 72 * 60 * 60 * 1000;

// 把数值夹取到 0-1。
function clamp01(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return 0;
  return Math.min(1, Math.max(0, numeric));
}

// 提取模型段。
function modelPart(model) {
  if (typeof model !== "string") return "";
  const text = model.trim();
  if (!text) return "";
  return text.includes("/") ? text.slice(text.lastIndexOf("/") + 1) : text;
}

// 行的剩余比例（0-1）；无分母返回 null。
function rowRemainingRatio(row) {
  if (row?.unlimited === true) return 1;
  const total = Number(row?.totalNum ?? row?.total ?? 0);
  if (!(total > 0)) return null;
  // 依次读取 remainingNum / remaining / used 推导，与 percentOf 口径一致。
  const remaining = Number.isFinite(Number(row?.remainingNum))
    ? Number(row.remainingNum)
    : Number.isFinite(Number(row?.remaining))
      ? Number(row.remaining)
      : Math.max(0, total - Number(row?.used || 0));
  return clamp01(remaining / total);
}

// 把连接行展开为配额行列表（packs 优先，与 accountQuotaSignals 口径一致）。
function expandRows(connection) {
  const rows = [];
  for (const quota of Object.values(connection?.quotas || {})) {
    if (!quota || typeof quota !== "object") continue;
    if (Array.isArray(quota.packs) && quota.packs.length > 0) {
      for (const pack of quota.packs) if (pack && typeof pack === "object") rows.push(pack);
    } else {
      rows.push(quota);
    }
  }
  return rows;
}

// 行的「节奏窗口」是否参与判定：周期窗口或会重置的存活窗口，且日期在观察窗口内。
// 复用 quotaTiming 的日期守卫，叠加宿主层的行语义（排除储值池与汇总行）。
function isPaceWindow(row, nowMs) {
  if (!row || typeof row !== "object") return false;
  // 储值余额与汇总行没有「重置节奏」。
  if (isStoredValueRow(row) || isSummaryRow(row)) return false;
  const countdown = quotaCountdownAt(row, nowMs);
  if (countdown === null) return false;
  // 只关心观察窗口内会重置/到期的窗口。
  if (countdown - nowMs > PACE_HORIZON_MS) return false;
  // 无存活额度但会重置的周期窗口仍参与节奏（即将回满）。
  return hasLiveRemaining(row) || isRecurringQuotaRow(row);
}

/**
 * 计算单模型的额度节奏信号。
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
    // 收集每个账号「最近的重置窗口」。
    let bestCountdown = null;
    let bestRemaining = null;
    let bestWindowKind = null;
    for (const conn of rows) {
      const quotaRows = expandRows(conn);
      const windows = quotaRows.filter((row) => isPaceWindow(row, nowMs));
      const nearest = earliestExpiryBucket(windows, { now: nowMs });
      if (!nearest) continue;
      // 该账号最近的存活窗口的剩余比例。
      const ratio = rowRemainingRatio(nearest.row);
      if (ratio === null) continue;
      // 多账号：取「最早重置」作为该模型的整体节奏（与 provider 级 expiryUrgency 一致）。
      if (bestCountdown === null || nearest.time < bestCountdown) {
        bestCountdown = nearest.time;
        bestRemaining = ratio;
        // 周期窗口会回满（recurring），一次性包/储值余额只会用尽（pack）。
        bestWindowKind = isRecurringQuotaRow(nearest.row) ? "recurring" : "pack";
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
