// 模型繁忙度：宿主层滚动统计，记录限流/冷却/探针繁忙信号并为路由与组合生成提供慢变量。
// 只保存在进程内全局状态，与实时冷却表同生命周期，不修改组合或数据库配置。
import { normalizeRateLimitProvider, listProviderRateLimits } from "open-sse/services/modelRateLimitCooldown.js";

// 使用全局 Symbol 防止开发模式热重载产生多份繁忙度表。
const STATE_KEY = Symbol.for("10router.optimizerModelBusyness.v1");

// 短窗口：近 1 小时限流次数与冷却占比。
export const BUSYNESS_SHORT_WINDOW_MS = 60 * 60 * 1000;

// 长窗口：近 24 小时滚动统计。
export const BUSYNESS_WINDOW_MS = 24 * 60 * 60 * 1000;

// 繁忙分半衰期：2 小时无新增繁忙信号后权重减半。
export const BUSYNESS_HALF_LIFE_MS = 2 * 60 * 60 * 1000;

// 繁忙度调参常量，集中管理便于解释与测试。
export const BUSYNESS_TUNING = Object.freeze({
  // 每次繁忙信号的基础增量。
  baseIncrement: 0.3,
  // 冷却时长带来的最大增量。
  cooldownIncrement: 0.45,
  // 折算冷却增量的基准时长（30 分钟以上给满增量）。
  cooldownScaleMs: 30 * 60 * 1000,
  // 探针繁忙信号的附加增量。
  probeIncrement: 0.15,
  // 单次成功对繁忙分的衰减系数。
  successDecayFactor: 0.5,
  // 繁忙分封顶。
  maxScore: 1,
  // 高档繁忙阈值：达到后进入高繁忙桶，仅在同能力档内做 tie-breaker，不跨档降级。
  highThreshold: 0.6,
  // 中档繁忙阈值：达到后在同档内参与健康分降权。
  mediumThreshold: 0.3,
  // L2 健康因子的最大繁忙惩罚比例：0.3 保证同档内可微调，但不足以抵消更高能力档。
  // 繁忙度本身尚未证明有收益，跨档压制已从 L2 排序中移除。
  healthPenaltyRatio: 0.3,
  // 组合生成排序值惩罚：高档繁忙加 20（相当于降一档），中档加 8。
  sortPenaltyHigh: 20,
  sortPenaltyMedium: 8,
});

// 获取全局繁忙度状态。
function getState() {
  // 首次访问时初始化记录表。
  if (!globalThis[STATE_KEY]) globalThis[STATE_KEY] = { records: new Map() };
  // 返回唯一状态对象。
  return globalThis[STATE_KEY];
}

// 把数值夹取到 0 到 1。
function clamp01(value) {
  // 转数字。
  const numeric = Number(value);
  // 非法值返回 0。
  if (!Number.isFinite(numeric)) return 0;
  // 夹取范围。
  return Math.min(1, Math.max(0, numeric));
}

// 提取模型段，作为键的一部分。
export function busynessModelPart(model) {
  // 非字符串返回空串。
  if (typeof model !== "string") return "";
  // 去除首尾空白。
  const text = model.trim();
  // 空值返回空串。
  if (!text) return "";
  // 取斜杠后的模型段。
  return text.includes("/") ? text.slice(text.lastIndexOf("/") + 1) : text;
}

// 生成繁忙度键：规范化供应商 + 模型段，与 L2 健康键保持一致。
export function busynessKey(model) {
  // 规范化供应商；无法识别时返回空键。
  const provider = normalizeRateLimitProvider(model);
  // 提取模型段。
  const part = busynessModelPart(model);
  // 缺少任一字段时不生成键。
  if (!provider || !part) return "";
  // 拼接键。
  return `${provider}|${part}`;
}

// 读取键对应的原始记录。
function readRecord(key) {
  // 空键返回 null。
  if (!key) return null;
  // 从全局表读取。
  return getState().records.get(key) || null;
}

// 按半衰期衰减分数，纯函数便于测试。
export function decayBusyScore(score, elapsedMs) {
  // 非法或非正分数按 0。
  if (!Number.isFinite(Number(score)) || Number(score) <= 0) return 0;
  // 非法或负耗时按 0。
  const elapsed = Number.isFinite(Number(elapsedMs)) && Number(elapsedMs) > 0 ? Number(elapsedMs) : 0;
  // 未经过时间时直接返回。
  if (!elapsed) return clamp01(score);
  // 按半衰期指数衰减。
  return clamp01(Number(score) * Math.pow(0.5, elapsed / BUSYNESS_HALF_LIFE_MS));
}

// 裁剪超过 24 小时窗口的事件并按上限截断。
function pruneEvents(events, nowMs) {
  // 非数组按空数组。
  const list = Array.isArray(events) ? events : [];
  // 只保留窗口内事件。
  const kept = list.filter((event) => event && nowMs - Number(event.at || 0) <= BUSYNESS_WINDOW_MS);
  // 最多保留最近 100 条，防止长跑进程无限增长。
  return kept.length > 100 ? kept.slice(kept.length - 100) : kept;
}

// 读取当前时刻的完整繁忙度视图。
function computeView(entry, nowMs) {
  // 浮点时间统一为毫秒。
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  // 无记录返回中性结果。
  if (!entry) {
    return {
      score: 0,
      level: "low",
      count1h: 0,
      count24h: 0,
      cooldownMs1h: 0,
      cooldownRatio1h: 0,
      lastBusyAt: null,
      lastSuccessAt: null,
      lastCategory: null,
      lastStatus: null,
    };
  }
  // 衰减到当前时刻。
  const score = decayBusyScore(entry.score, now - Number(entry.scoreAt || 0));
  // 裁剪后的事件列表。
  const events = pruneEvents(entry.events, now);
  // 统计近 1 小时事件。
  const recent = events.filter((event) => now - Number(event.at || 0) <= BUSYNESS_SHORT_WINDOW_MS);
  // 近 1 小时限流次数。
  const count1h = recent.length;
  // 近 24 小时限流次数。
  const count24h = events.length;
  // 近 1 小时累计冷却时长毫秒。
  const cooldownMs1h = recent.reduce((sum, event) => sum + Math.max(0, Number(event.cooldownMs) || 0), 0);
  // 冷却时长占比（封顶 1）。
  const cooldownRatio1h = clamp01(cooldownMs1h / BUSYNESS_SHORT_WINDOW_MS);
  // 按阈值判定级别。
  const level = score >= BUSYNESS_TUNING.highThreshold ? "high" : score >= BUSYNESS_TUNING.mediumThreshold ? "medium" : "low";
  // 返回只读视图。
  return {
    score: Number(score.toFixed(4)),
    level,
    count1h,
    count24h,
    cooldownMs1h,
    cooldownRatio1h: Number(cooldownRatio1h.toFixed(4)),
    lastBusyAt: entry.lastBusyAt || null,
    lastSuccessAt: entry.lastSuccessAt || null,
    lastCategory: entry.lastCategory || null,
    lastStatus: entry.lastStatus ?? null,
  };
}

// 记录一次繁忙信号（限流、规则冷却、探针限流/超时等）。
export function recordModelBusy(model, details = {}) {
  // 生成键；无法识别模型时跳过。
  const key = busynessKey(model);
  // 无键不记录。
  if (!key) return null;
  // 当前时间。
  const now = Number.isFinite(Number(details.nowMs)) ? Number(details.nowMs) : Date.now();
  // 读取已有记录。
  const previous = readRecord(key) || {};
  // 衰减后的基础分。
  const decayed = decayBusyScore(previous.score, now - Number(previous.scoreAt || 0));
  // 冷却时长转数值。
  const cooldownMs = Math.max(0, Number(details.cooldownMs) || 0);
  // 冷却带来的增量。
  const cooldownPart = clamp01(cooldownMs / BUSYNESS_TUNING.cooldownScaleMs) * BUSYNESS_TUNING.cooldownIncrement;
  // 探针繁忙信号的附加增量。
  const probePart = details.source === "probe" ? BUSYNESS_TUNING.probeIncrement : 0;
  // 本次增量合计。
  const increment = BUSYNESS_TUNING.baseIncrement + cooldownPart + probePart;
  // 合并后的繁忙分。
  const nextScore = Math.min(BUSYNESS_TUNING.maxScore, clamp01(decayed + increment));
  // 追加事件。
  const events = pruneEvents([
    ...(Array.isArray(previous.events) ? previous.events : []),
    {
      at: now,
      cooldownMs,
      category: details.category || null,
      status: details.status ?? null,
      source: details.source || "cooldown",
    },
  ], now);
  // 构造新记录。
  const record = {
    score: nextScore,
    scoreAt: now,
    events,
    lastBusyAt: now,
    lastSuccessAt: previous.lastSuccessAt || null,
    lastCategory: details.category || previous.lastCategory || null,
    lastStatus: details.status ?? previous.lastStatus ?? null,
  };
  // 写回全局状态。
  getState().records.set(key, record);
  // 返回当前视图。
  return computeView(record, now);
}

// 记录一次成功响应：繁忙分按系数衰减并更新最近成功时间。
export function recordModelSuccess(model, details = {}) {
  // 生成键。
  const key = busynessKey(model);
  // 无键不记录。
  if (!key) return null;
  // 当前时间。
  const now = Number.isFinite(Number(details.nowMs)) ? Number(details.nowMs) : Date.now();
  // 读取已有记录；没有繁忙记录时不新建，避免为每个正常模型膨胀表。
  const previous = readRecord(key);
  // 无记录直接返回空。
  if (!previous) return null;
  // 先衰减再乘以成功衰减系数。
  const decayed = decayBusyScore(previous.score, now - Number(previous.scoreAt || 0));
  // 成功后的繁忙分。
  const nextScore = clamp01(decayed * BUSYNESS_TUNING.successDecayFactor);
  // 写回记录，保留事件用于计数展示。
  const record = {
    ...previous,
    score: nextScore,
    scoreAt: now,
    lastSuccessAt: now,
  };
  // 写回全局状态。
  getState().records.set(key, record);
  // 返回当前视图。
  return computeView(record, now);
}

// 读取单个模型的繁忙度视图；可选合并当前活跃冷却信号。
export function getModelBusyness(model, options = {}) {
  // 生成键。
  const key = busynessKey(model);
  // 当前时间。
  const now = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
  // 读取记录视图。
  const view = computeView(key ? readRecord(key) : null, now);
  // 未要求合并冷却信号时直接返回。
  if (!options.includeCooldown) return view;
  // 合并调用方传入或实时冷却表中的活跃窗口。
  const cooling = resolveActiveCooldownForModel(model, options.records, now);
  // 无活跃冷却直接返回。
  if (!cooling) return view;
  // 冷却中视为最高繁忙并延长最后繁忙时间。
  return {
    ...view,
    score: 1,
    level: "high",
    cooling: true,
    coolingUntil: cooling.expiresAt,
    cooldownMs1h: Math.max(view.cooldownMs1h, Math.max(0, cooling.expiresAt - now)),
    cooldownRatio1h: Math.max(view.cooldownRatio1h, clamp01(Math.max(0, cooling.expiresAt - now) / BUSYNESS_SHORT_WINDOW_MS)),
  };
}

// 从冷却记录列表中查找某个模型当前是否处于冷却窗口。
function resolveActiveCooldownForModel(model, records, nowMs) {
  // 冷却记录列表优先由调用方传入，否则读取实时表。
  const rows = Array.isArray(records) ? records : listProviderRateLimits({ now: nowMs });
  // 规范化供应商与模型段。
  const provider = normalizeRateLimitProvider(model);
  // 提取模型段。
  const part = busynessModelPart(model);
  // 无供应商时无法匹配。
  if (!provider) return null;
  // 逐个查找匹配供应商记录。
  for (const record of rows || []) {
    // 忽略空记录。
    if (!record) continue;
    // 供应商必须一致。
    if (normalizeRateLimitProvider(record.provider || "") !== provider) continue;
    // provider 级窗口活跃时覆盖全部模型。
    if (Number(record.expiresAt) > nowMs) return { expiresAt: Number(record.expiresAt), scope: "provider" };
    // 检查模型级窗口。
    const modelUntil = record.modelUntil && typeof record.modelUntil === "object" ? record.modelUntil : {};
    // 遍历未到期模型窗口。
    for (const [modelKey, until] of Object.entries(modelUntil)) {
      // 键格式为 provider/modelPart，按模型段匹配。
      if (busynessModelPart(modelKey) === part && Number(until) > nowMs) return { expiresAt: Number(until), scope: "model" };
    }
  }
  // 未处于冷却返回 null。
  return null;
}

// 批量构建模型 → 繁忙度视图的 Map，供路由、组合生成与界面共用。
export function buildBusynessMap(models = [], options = {}) {
  // 当前时间。
  const now = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
  // 是否需要合并冷却信号，默认合并。
  const includeCooldown = options.includeCooldown !== false;
  // 预先读取一次冷却记录避免重复扫描。
  const records = includeCooldown ? (Array.isArray(options.records) ? options.records : listProviderRateLimits({ now })) : [];
  // 结果映射。
  const map = new Map();
  // 逐个模型计算。
  for (const model of models || []) {
    // 忽略非字符串。
    if (typeof model !== "string" || !model.trim()) continue;
    // 写入视图。
    map.set(model, getModelBusyness(model, { nowMs: now, includeCooldown, records }));
  }
  // 返回映射。
  return map;
}

// 读取全部繁忙度记录（供 API 与面板展示）。
export function listModelBusyness(options = {}) {
  // 当前时间。
  const now = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
  // 构建结果数组。
  const rows = [];
  // 遍历全局记录。
  for (const [key, entry] of getState().records.entries()) {
    // 计算视图。
    const view = computeView(entry, now);
    // 跳过已完全衰减且无近期事件的记录。
    if (view.score <= 0 && view.count24h === 0) continue;
    // 写入行数据。
    rows.push({ key, ...view });
  }
  // 再次合并当前活跃冷却记录，避免刚重启后列表为空。
  if (options.includeCooldown !== false) {
    // 读取实时冷却记录。
    const records = Array.isArray(options.records) ? options.records : listProviderRateLimits({ now });
    // 逐个活跃供应商记录补充到结果，键为 provider|modelPart。
    for (const record of records || []) {
      // 跳过非活跃记录。
      if (!record) continue;
      // provider 级活跃窗口。
      if (Number(record.expiresAt) > now) {
        // 拼接键。
        const key = `${normalizeRateLimitProvider(record.provider || "")}|${busynessModelPart(record.lastModel || "")}`;
        // 已存在则提升为高繁忙。
        const existing = rows.find((row) => row.key === key);
        // 更新或补充。
        if (existing) {
          existing.score = 1;
          existing.level = "high";
          existing.cooling = true;
        } else {
          rows.push({ key, ...computeView(null, now), score: 1, level: "high", cooling: true, lastBusyAt: record.lastRateLimitAt || now, lastCategory: record.lastCategory || null });
        }
      }
      // 模型级窗口逐个补充。
      for (const [modelKey, until] of Object.entries(record.modelUntil || {})) {
        // 跳过已到期条目。
        if (!(Number(until) > now)) continue;
        // 模型级键与记录键格式一致。
        const existing = rows.find((row) => row.key === modelKey);
        // 更新或补充。
        if (existing) {
          existing.cooling = true;
        } else {
          rows.push({ key: modelKey, ...computeView(null, now), score: 1, level: "high", cooling: true, lastBusyAt: record.lastRateLimitAt || now, lastCategory: record.lastCategory || null });
        }
      }
    }
  }
  // 按繁忙分从高到低排序后返回。
  return rows.sort((left, right) => Number(right.score || 0) - Number(left.score || 0));
}

// 手动清空繁忙度记录；传 all 或不传清空全部，传供应商时清空其下全部模型，传完整模型时只清该模型。
export function clearModelBusyness(modelOrProvider = null) {
  // 状态记录表。
  const records = getState().records;
  // 全部清空。
  if (!modelOrProvider || modelOrProvider === "all") {
    records.clear();
    return { cleared: "all" };
  }
  // 尝试按完整模型键删除。
  const key = busynessKey(modelOrProvider);
  // 存在对应键时只删该模型。
  if (key && records.delete(key)) return { cleared: key };
  // 否则按供应商前缀批量删除。
  const provider = normalizeRateLimitProvider(modelOrProvider);
  // 统计删除数量。
  let count = 0;
  // 遍历删除同供应商记录。
  for (const existingKey of [...records.keys()]) {
    // 前缀匹配。
    if (existingKey.startsWith(`${provider}|`)) {
      records.delete(existingKey);
      count += 1;
    }
  }
  // 返回清理结果。
  return { cleared: provider || modelOrProvider, count };
}
