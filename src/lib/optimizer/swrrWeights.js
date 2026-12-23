// SWRR（Smooth Weighted Round Robin）同档位内平滑分配：
// 按实时健康信号（速率余量 + 额度余量）计算候选权重，
// 在同一 L2 能力档位内做加权累积选择，健康供应商承担更多请求。
// 档位边界不越过，tier 0（兜底档）保持原序不变。
import { normalizeRateLimitProvider } from "open-sse/services/modelRateLimitCooldown.js";

// 5 分钟内成功过视为完全缓存亲和；SWRR 权重刷新不与 L2 完全同步。
// 权重最小刷新间隔：低于此间隔的重复查询直接返回缓存值，避免每请求重算快照。
const MIN_REFRESH_MS = 5000;
// 权重下限：无论多不健康，权重大于 0 以免候选被永久饿死。
const MIN_WEIGHT = 0.1;
// 权重上限：防止极端健康（双维度都接近 1）时过度集中。
const MAX_WEIGHT = 1;

// 用全局 Symbol 防止开发模式热重载产生多份状态表。
const STATE_KEY = Symbol.for("10router.swrrWeights.v1");

// 获取全局状态；首次访问时初始化。
function getState() {
  // 首次访问时初始化。
  if (!globalThis[STATE_KEY]) {
    globalThis[STATE_KEY] = {
      // 按 comboName|model 键控的 SWRR 累积状态。
      // 仅 persistent 模式（真正的跨请求平滑轮询）读写；默认 reorder 模式
      // 每请求重算一次顺序，不消耗也不推进该状态。
      acc: new Map(),
      // 按 comboName|model 键控的权重缓存，带 lastUpdateAt。
      weights: new Map(),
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

// 生成 comboName + model 的唯一键。
function comboModelKey(comboName, model) {
  // 组合名缺失时用默认值，保证仍可键控。
  const combo = comboName || "__default__";
  // 返回组合名加模型的组合键。
  return `${combo}|${model}`;
}

// 读取供应商额度剩余比例；信号缺失、不新鲜或超出 [0,1] 范围时返回 null。
function readQuotaRatio(model, quotaSignals, nowMs) {
  // 无额度信号视为该维度不参与加权。
  if (!quotaSignals) return null;
  // 规范化供应商键。
  const provider = normalizeRateLimitProvider(model);
  // 从 Map 或普通对象中读取供应商信号。
  const signal = quotaSignals instanceof Map ? quotaSignals.get(provider) : quotaSignals?.[provider];
  // 信号缺失时跳过该维度。
  if (!signal) return null;
  // quotaRemaining 必须是有效数字。
  if (typeof signal.quotaRemaining !== "number" || !Number.isFinite(signal.quotaRemaining)) return null;
  // 夹取到 [0,1] 范围。
  return Math.max(0, Math.min(1, signal.quotaRemaining));
}

// 计算单一模型的实时权重；缺维度跳过，全部缺失时给 1 视为等权。
// freeModels 中的模型跳过 quota 维度（免费 = 额度永远充足）。
export function computeModelWeight(model, { quotaSignals, headroomSnapshot, freeModels } = {}, nowMs) {
  // 收集可用的维度值。
  const dims = [];
  // 免费模型跳过 quota 维度（额度永远充足，只看速率余量）。
  const isFree = Array.isArray(freeModels) && freeModels.includes(model);
  // 额度维度：免费模型跳过，否则按正常规则读取。
  const quotaRatio = isFree ? null : readQuotaRatio(model, quotaSignals, nowMs);
  // 额度维度非空时加入。
  if (quotaRatio !== null) dims.push(quotaRatio);
  // 速率余量维度：从 snapshot 读取 headroomRatio。
  const headroomRatio = headroomSnapshot?.headroomRatio;
  if (typeof headroomRatio === "number" && Number.isFinite(headroomRatio)) dims.push(Math.max(0, Math.min(1, headroomRatio)));
  // 无可用维度时视为完全健康（等权分配）。免费模型且无速率余量时返回 1。
  if (!dims.length) return 1;
  // 取所有可用维度的最小值：最短板决定权重。
  const raw = Math.min(...dims);
  // 夹取到 [MIN_WEIGHT, MAX_WEIGHT]，避免饿死或过度集中。
  return Math.max(MIN_WEIGHT, Math.min(MAX_WEIGHT, raw));
}

// 读取模型当前权重；未过期时返回缓存值，过期时重算。
function getOrRefreshWeight(model, options, nowMs) {
  // 读取状态。
  const state = getState();
  // 构造缓存键。
  const cacheKey = comboModelKey(options.comboName || "__default__", model);
  // 当前时间。
  const now = toNowMs(nowMs);
  // 尝试读取缓存条目。
  const cached = state.weights.get(cacheKey);
  // 缓存有效且未过期时直接返回，不重算快照。
  if (cached && now - cached.lastUpdateAt < MIN_REFRESH_MS) {
    return cached.weight;
  }
  // 重新计算权重。
  const weight = computeModelWeight(model, options, now);
  // 写入缓存，记录刷新时间。
  state.weights.set(cacheKey, { weight, lastUpdateAt: now });
  // 返回新权重。
  return weight;
}

// Smooth Weighted Round Robin：对同档位内候选做加权累积选择。
// 算法：每次迭代把当前累积权重最大的候选选中，然后给它的累积权重减去总权重，
// 这样权重大的候选被选中频率更高但不会连续垄断。
function swrrSelect(models, weights) {
  // 候选数量。
  const count = models.length;
  // 全量候选的总权重，供累积推进使用。
  const total = weights.reduce((sum, w) => sum + w, 0);
  // 初始化每个候选的累积权重为 0。
  const acc = new Array(count).fill(0);
  // 已选中的索引集合。
  const picked = new Set();
  // 最终排序结果。
  const result = new Array(count);
  // 逐个挑选位置：每次找累积权重最大的候选（权重大的涨得快，先被选中）。
  for (let pos = 0; pos < count; pos += 1) {
    // 当前累积权重最大的候选索引。
    let bestIdx = -1;
    // 最大累积权重值（初始负无穷，保证首次比较必更新）。
    let bestAcc = -Infinity;
    // 遍历所有未选候选，找出累积权重最大者。
    for (let i = 0; i < count; i += 1) {
      // 已选过的跳过。
      if (picked.has(i)) continue;
      // 累加当前累积权重与自身权重（SWRR 核心：权重大的候选累积值涨得快）。
      acc[i] += weights[i];
      // 累积值更大意味着"更饱/更优先"，应该被优先选中。
      if (acc[i] > bestAcc) {
        bestAcc = acc[i];
        bestIdx = i;
      }
    }
    // 选中累积权重最大的候选。
    picked.add(bestIdx);
    // 记录到最终排序。
    result[pos] = models[bestIdx];
    // 给它的累积权重减去总权重，让下轮机会让给其他候选。
    acc[bestIdx] -= total;
  }
  // 返回 SWRR 重排后的顺序。
  return result;
}

// 经典 SWRR 只选一个“下一个该用的候选”：所有候选累加自身权重，取最大者，
// 再给它减去总权重。持久化这个 acc 数组即可让多次请求按权重比例轮流选首位。
// 注意：不要在一次请求里把整组都选完——那会让 acc 在组内被抵消，跨请求退化。
function swrrPickHead(weights, initialAcc) {
  const count = weights.length;
  const total = weights.reduce((sum, w) => sum + w, 0);
  const acc = Array.isArray(initialAcc) && initialAcc.length === count
    ? initialAcc.slice()
    : new Array(count).fill(0);
  let bestIdx = 0;
  for (let i = 0; i < count; i += 1) {
    acc[i] += weights[i];
    if (acc[i] > acc[bestIdx]) bestIdx = i;
  }
  acc[bestIdx] -= total;
  return { index: bestIdx, acc };
}

// 累积状态的键：组合 + 档位 + 排序无关的成员集合。顺序变化（L2 重排）
// 不应重置累积；成员增减才视为新一轮，避免把旧成员的欠账算到新集合上。
function persistentAccKey(comboName, tier, models) {
  return `${comboName || "__default__"}|t${tier}|${[...models].sort().join(",")}`;
}

// 读取某个键的跨请求累积权重（按成员名存储，不依赖当前顺序）。
function readPersistentAcc(state, key) {
  const entry = state.acc.get(key);
  return entry && entry.byModel && typeof entry.byModel === "object" ? entry.byModel : null;
}

// 回写 persistent 模式的累积权重，并限制状态规模，避免候选集频繁变化时无限增长。
function writePersistentAcc(state, key, models, acc) {
  const byModel = {};
  for (let i = 0; i < models.length; i += 1) byModel[models[i]] = acc[i];
  state.acc.set(key, { byModel });
  // 超过上限时淘汰最旧的键（Map 保持插入顺序）。
  while (state.acc.size > 1000 && state.acc.keys().next().value !== key) {
    state.acc.delete(state.acc.keys().next().value);
  }
}

// 主入口：对同档位内候选应用 SWRR 重排。
// 不越过档位边界，tier 0 保持原序。
// @param {string[]} models 候选列表（已按 L2 tier 分组排序）
// @param {Array<{model:string, tier:number}>} diagnostics L2 评分明细（含 tier）
// @param {object} context { comboName, nowMs, quotaSignals, headroomFn, persistent, peek }
//   peek=true 时只读预览：计算顺序但不写回累积权重，不消耗状态。
//   persistent=true 时启用真正的跨请求平滑加权轮询（累积权重按 comboName 延续），
//   false/缺省时保持每请求一次性重排（reorder）语义：权重决定同档位内的先后，
//   但不跨请求分摊流量。
// @returns {string[]} SWRR 重排后的候选列表
export function applySwrr(models = [], diagnostics = [], context = {}) {
  // 空列表直接返回。
  if (!Array.isArray(models) || models.length <= 1) return models;
  // diagnostics 必须与 models 长度一致，否则跳过。
  if (diagnostics.length !== models.length) return models;
  // 按 tier 分组：同档位才做 SWRR，不同档位保持相对顺序。
  const tiers = new Map();
  // 逐个候选按 tier 归档。
  for (let i = 0; i < models.length; i += 1) {
    // 读取 tier。
    const tier = diagnostics[i]?.tier ?? 0;
    // 构造 tier 组。
    if (!tiers.has(tier)) tiers.set(tier, []);
    // 记录候选与其原始索引（保持同档位内稳定性，SWRR 退化为等权时回退原序）。
    tiers.get(tier).push({ model: models[i], origIndex: i });
  }
  // 档位列表按从高到低排列（高档位在前）。
  const sortedTiers = [...tiers.keys()].sort((a, b) => b - a);
  // 当前时间戳。
  const nowMs = toNowMs(context.nowMs);
  // 构建快照查询函数：按模型读取速率余量比例。
  // context.headroomFn 是宿主层注入的 (model) => snapshot。
  const snapshotFn = typeof context.headroomFn === "function" ? context.headroomFn : null;
  // 是否启用跨请求持久化平滑轮询。
  const persistent = context.persistent === true;
  // 仅在 persistent 模式读写累积表。
  const state = persistent ? getState() : null;
  // 最终重排结果。
  const result = [];
  // 逐个档位处理。
  for (const tier of sortedTiers) {
    // 当前档位内的候选（含原始索引）。
    const tierGroup = tiers.get(tier);
    // tier 0（兜底档）保持 L2 原序不变。
    if (tier <= 0 || tierGroup.length <= 1) {
      // 按原始索引排序后取 model。
      tierGroup.sort((a, b) => a.origIndex - b.origIndex);
      for (const entry of tierGroup) result.push(entry.model);
      // 继续下一档。
      continue;
    }
    // 档位内的模型数组。
    const tierModels = tierGroup.map((e) => e.model);
    // 为每个候选计算当前权重。
    const weights = tierModels.map((model) => {
      // 构造快照上下文。
      const headroomSnapshot = snapshotFn ? snapshotFn(model, nowMs) : null;
      // 读取或刷新权重。
      return getOrRefreshWeight(model, { ...context, headroomSnapshot }, nowMs);
    });
    // 所有权重相等时直接按原序返回，跳过 SWRR 累积计算（优化）。
    const allEqual = weights.length > 0 && weights.every((w) => Math.abs(w - weights[0]) < 0.001);
    if (allEqual) {
      // 等权时保持 L2 原始顺序。
      tierGroup.sort((a, b) => a.origIndex - b.origIndex);
      for (const entry of tierGroup) result.push(entry.model);
      // 继续下一档。
      continue;
    }
    // 计算本档位内的最终顺序。
    let swrrOrdered;
    if (persistent) {
      // 跨请求平滑轮询只决定“首位”：延续上次的累积权重，选出一个后回写；
      // 其余候选保持 L2 的稳定顺序作为回退链（避免组内全排序抵消累积）。
      const accKey = persistentAccKey(context.comboName, tier, tierModels);
      const previousByModel = readPersistentAcc(state, accKey);
      // 把按成员名保存的累积值映射回当前 tierModels 顺序。
      const initialAcc = tierModels.map((model) => Number(previousByModel?.[model]) || 0);
      const picked = swrrPickHead(weights, initialAcc);
      // peek 预览只读：沿用当前累积值计算顺序，但不推进跨请求累积（不消耗状态）。
      if (context.peek !== true) writePersistentAcc(state, accKey, tierModels, picked.acc);
      swrrOrdered = [
        tierModels[picked.index],
        ...tierModels.filter((_, index) => index !== picked.index),
      ];
    } else {
      // 默认 reorder 模式：每请求确定性重排（不跨请求分摊流量，语义见函数注释）。
      swrrOrdered = swrrSelect(tierModels, weights);
    }
    // 追加到结果。
    for (const model of swrrOrdered) result.push(model);
  }
  // 返回 SWRR 重排后的完整候选列表。
  return result;
}

// 诊断信息：返回权重缓存的只读快照，供日志与 trace 使用。
export function snapshotWeights(comboName) {
  // 读取状态。
  const state = getState();
  // 构造前缀键。
  const prefix = comboName ? `${comboName}|` : null;
  // 构造结果对象。
  const result = {};
  // 遍历缓存表，过滤出目标组合的条目。
  for (const [key, entry] of state.weights) {
    // 指定组合时按前缀过滤。
    if (prefix && !key.startsWith(prefix)) continue;
    // 去掉 comboName| 前缀，保留模型 ID 作为键。
    const model = prefix ? key.slice(prefix.length) : key;
    // 写入结果。
    result[model] = { weight: entry.weight, lastUpdateAt: entry.lastUpdateAt };
  }
  // 返回快照。
  return result;
}

// 清理全部状态，供测试隔离使用。
export function reset() {
  // 读取状态。
  const state = getState();
  // 清空累积权重表。
  state.acc.clear();
  // 清空权重缓存表。
  state.weights.clear();
}
