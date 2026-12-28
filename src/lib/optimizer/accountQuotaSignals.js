// 账号级额度信号提取（P2b L0/L2）：把 usage 响应归一为三个必须一起落库的字段。
import { extractConnectionBalance } from "open-sse/services/usage/balanceExtractor.js";

// 判断键是否为汇总行，汇总行不参与额度聚合。
function isAggregateKey(name) {
  // 小写匹配 total/aggregate/summary。
  const lower = String(name || "").toLowerCase();
  // 命中汇总关键字返回 true。
  return lower.includes("total") || lower.includes("aggregate") || lower.includes("summary");
}

// 展开配额行：顶层配额若带 packs 则以 packs 为准，否则使用自身。
function expandQuotaRows(usage) {
  // 输出列表。
  const rows = [];
  // 遍历 usage.quotas 键值。
  for (const [name, quota] of Object.entries(usage?.quotas || {})) {
    // 跳过空值与汇总行。
    if (!quota || typeof quota !== "object" || isAggregateKey(name)) continue;
    // packs 明细优先。
    if (Array.isArray(quota.packs) && quota.packs.length > 0) {
      // 逐个 pack 展开。
      for (const pack of quota.packs) {
        // 仅保留对象类型的 pack。
        if (pack && typeof pack === "object") rows.push(pack);
      }
    } else {
      // 无 packs 时使用顶层行。
      rows.push(quota);
    }
  }
  // 返回展开后的列表。
  return rows;
}

// 计算单个有分母包的剩余比例（0-1）；无分母返回 null。
function rowRemainingRatio(row) {
  // 储值余额不参与聚合余量。
  if (row.isCreditBalance === true) return null;
  // 读取总量。
  const total = Number(row.total);
  // 无正总量说明没有分母。
  if (!Number.isFinite(total) || total <= 0) return null;
  // 优先用显式剩余值。
  if (typeof row.remaining === "number" && Number.isFinite(row.remaining)) {
    // 夹取到 0-total 再转比例。
    return Math.min(1, Math.max(0, row.remaining / total));
  }
  // 其次用 used 推导。
  if (typeof row.used === "number" && Number.isFinite(row.used)) {
    // 剩余 = total - used。
    return Math.min(1, Math.max(0, (total - row.used) / total));
  }
  // 最后用百分比字段。
  if (typeof row.remainingPercentage === "number" && Number.isFinite(row.remainingPercentage)) {
    // 百分比转 0-1。
    return Math.min(1, Math.max(0, row.remainingPercentage / 100));
  }
  // 没有可用字段返回 null。
  return null;
}

/**
 * 从 usage 响应提取账号级额度信号（三字段必须同时写出）。
 * @param {object} usage getUsageForProvider 返回值
 * @returns {{ aggregateRemainingRatio: number|null, hasRecurringWindow: boolean, creditBalance: number|null }}
 */
export function extractAccountQuotaSignals(usage) {
  // 无 quotas 时仍返回完整三字段，保证一起落库。
  if (!usage || typeof usage !== "object" || !usage.quotas || typeof usage.quotas !== "object") {
    // 储值余额兜底读取。
    const balance = extractConnectionBalance(usage);
    // 返回完整字段（缺失用 null/false）。
    return {
      aggregateRemainingRatio: null,
      hasRecurringWindow: false,
      creditBalance: typeof balance === "number" && Number.isFinite(balance) ? balance : null,
    };
  }
  // 展开所有配额行。
  const rows = expandQuotaRows(usage);
  // 累加有分母包的剩余与总量。
  let sumRemaining = 0;
  // 累计总量。
  let sumTotal = 0;
  // 是否存在周期窗口。
  let hasRecurringWindow = false;
  // 遍历配额行。
  for (const row of rows) {
    // 任一 recurring=true 即视为存在周期窗口。
    if (row.recurring === true) hasRecurringWindow = true;
    // 排除储值余额后累计。
    if (row.isCreditBalance === true) continue;
    // 读取总量。
    const total = Number(row.total);
    // 无正总量跳过。
    if (!Number.isFinite(total) || total <= 0) continue;
    // 计算该行剩余比例。
    const ratio = rowRemainingRatio(row);
    // 没有剩余数据跳过。
    if (ratio === null) continue;
    // 按总量加权累计剩余与总量，等价于 sum(remaining)/sum(total)。
    sumRemaining += ratio * total;
    // 累计总量。
    sumTotal += total;
  }
  // 提取储值余额（单独判定，不进聚合余量）。
  const balance = extractConnectionBalance(usage);
  // 返回完整三字段。
  return {
    // 无有分母包时为 null。
    aggregateRemainingRatio: sumTotal > 0 ? sumRemaining / sumTotal : null,
    // 布尔周期窗口标记。
    hasRecurringWindow,
    // 储值余额数值或 null。
    creditBalance: typeof balance === "number" && Number.isFinite(balance) ? balance : null,
  };
}
