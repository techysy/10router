// L3 决策门控：分差足够大且无能力歧义时直接走 top1，只给决策模型喂 top-K。
export const DEFAULT_L3_MARGIN = 0.08;
export const DEFAULT_L3_TOP_K = 6;

// 将 top-K 夹取到 1-20，避免异常配置导致候选为空或 payload 过大。
function clampTopK(value) {
  // 转数值。
  const numeric = Number(value);
  // 非法值使用默认值。
  if (!Number.isFinite(numeric)) return DEFAULT_L3_TOP_K;
  // 至少保留 1 个候选。
  return Math.min(20, Math.max(1, Math.round(numeric)));
}

/**
 * 判断是否跳过决策模型调用。
 * @param {object} input
 * @param {string[]} input.candidates 未冷却首选候选（已按 L2 排序）
 * @param {Array<{model: string, score: number}>} input.diagnostics L2 评分明细
 * @param {object} input.settings autoOptimizer 设置（l3Margin / l3TopK / l3MarginGateEnabled）
 * @param {boolean} input.ambiguity 是否存在能力歧义（工具/视觉/音频/超长上下文）
 * @returns {{ skip: boolean, pick: string|null, candidates: string[], margin: number, gap: number|null, reason: string }}
 */
export function evaluateL3Gate(input = {}) {
  // 整理候选列表。
  const candidates = Array.isArray(input.candidates)
    ? input.candidates.filter((model) => typeof model === "string" && model.trim())
    : [];
  // 读取设置。
  const settings = input.settings && typeof input.settings === "object" ? input.settings : {};
  // 读取 margin，默认 0.08，可配置；先观察一周再调值。
  const margin = Number.isFinite(Number(settings.l3Margin)) ? Math.max(0, Number(settings.l3Margin)) : DEFAULT_L3_MARGIN;
  // 读取 top-K 大小，默认 6。
  const topK = clampTopK(settings.l3TopK ?? DEFAULT_L3_TOP_K);
  // 是否启用 margin 门控。
  const gateEnabled = settings.l3MarginGateEnabled !== false;
  // 读取评分明细并建立模型到分数的映射。
  const scoreByModel = new Map();
  // 遍历诊断明细。
  for (const row of Array.isArray(input.diagnostics) ? input.diagnostics : []) {
    // 仅接收有效模型与分数。
    if (row?.model && Number.isFinite(Number(row.score))) scoreByModel.set(row.model, Number(row.score));
  }
  // 只有单个候选时无需调用决策模型。
  if (candidates.length <= 1) {
    // 直接返回跳过与唯一候选。
    return { skip: true, pick: candidates[0] || null, candidates, margin, gap: null, reason: "single" };
  }
  // 读取 top1/top2 分数。
  const firstScore = scoreByModel.get(candidates[0]);
  // 读取 top2 分数。
  const secondScore = scoreByModel.get(candidates[1]);
  // 两者都有有效分数时才计算分差。
  const gap = Number.isFinite(firstScore) && Number.isFinite(secondScore)
    ? firstScore - secondScore
    : null;
  // 存在能力歧义或分数缺失时不跳过关控，继续交给决策模型。
  if (!gateEnabled || input.ambiguity === true || gap === null || gap < margin) {
    // 只喂 top-K 给决策模型，减少 payload。
    return {
      skip: false,
      pick: null,
      candidates: candidates.slice(0, Math.min(topK, candidates.length)),
      margin,
      gap,
      reason: input.ambiguity === true ? "ambiguity" : (gap === null ? "no_scores" : "decision"),
    };
  }
  // 分差达到 margin 且无歧义时直接选 top1，省掉决策调用。
  return {
    skip: true,
    pick: candidates[0],
    candidates: [candidates[0]],
    margin,
    gap,
    reason: "margin",
  };
}
