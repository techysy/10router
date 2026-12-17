// 从按天归档日志生成可解释、可编辑的声明式策略建议。
import fs from "node:fs/promises";
import path from "node:path";
import { parseLogSnapshot } from "./logParser.js";
// 供应商别名归一化：日志 id 与组合 uiAlias 必须落到同一条供应商策略。
import { canonicalProviderId, canonicalModelIdentity } from "./providerAliases.js";

// 单个日志文件最多读取的字节数：繁忙实例的单日日志可达数百 MB，
// 与 LLM 转发共用事件循环时必须限量，避免一次面板点击阻塞在途 SSE。
const MAX_LOG_BYTES_PER_FILE = 5 * 1024 * 1024;

// 2～5 秒的账号锁属于瞬时繁忙：按窗口内次数判断，而不是按单次锁定时长。
const SHORT_LOCK_MAX_SECONDS = 5;

// 可以作为路由调整依据的明确错误类别；unknown 不参与降权。
const SIGNAL_CATEGORIES = Object.freeze([
  "short_rate_limit",
  "queue",
  "quota_exhausted",
  "server_error",
  "transport",
  "auth_or_forbidden",
]);

// 证据中允许保存的数值字段，避免把日志原文或账号信息带入规则。
export const HISTORY_METRIC_KEYS = Object.freeze([
  "totalSignals",
  "recentSignals",
  "rateLimits",
  "queues",
  "quotas",
  "serverErrors",
  "transportErrors",
  "authErrors",
  "unknownEvents",
  "shortLocks",
]);

// 将对象模型成员或字符串成员统一转换为模型键。
function comboModelKey(entry) {
  // 字符串形式是当前组合最常见的成员格式。
  if (typeof entry === "string") return entry.trim();
  // 对象形式可能直接包含 model 或 id。
  if (!entry || typeof entry !== "object") return "";
  // 优先读取 model 字段，其次读取 id。
  const model = String(entry.model || entry.id || "").trim();
  // 没有模型名时无法分析。
  if (!model) return "";
  // 有 provider 且模型名尚未带斜杠时补全。
  if (entry.provider && !model.includes("/")) return `${entry.provider}/${model}`;
  // 返回模型键。
  return model;
}

// 从当前组合成员建立「裸模型名 -> 供应商集合」索引。
// 账号级锁日志只有 modelLock_<裸模型名>、没有 provider；只有该模型在当前组合里
// 唯一归属一个供应商时才允许反查，避免把同名模型记到别的供应商头上。
function buildModelProviderIndex(combos) {
  // 裸模型名用小写作为键，与日志中的模型大小写无关。
  const index = new Map();
  // 遍历所有组合成员。
  for (const combo of combos) {
    // 没有成员数组的组合不参与反查。
    for (const entry of Array.isArray(combo?.models) ? combo.models : []) {
      // 成员统一转成 provider/model 形式。
      const key = comboModelKey(entry);
      // 定位分隔符，裸模型名不参与反查。
      const slash = key.indexOf("/");
      // 缺少 provider 或模型时跳过。
      if (slash <= 0) continue;
      // 供应商按别名归一化，模型名统一小写。
      const provider = canonicalProviderId(key.slice(0, slash));
      const model = key.slice(slash + 1).trim().toLowerCase();
      // 任一侧为空时跳过。
      if (!provider || !model) continue;
      // 记录该模型名出现过的供应商。
      const providers = index.get(model) || new Set();
      providers.add(provider);
      index.set(model, providers);
    }
  }
  // 返回反查索引。
  return index;
}

// 安全累加普通计数对象。
function increment(map, key, amount = 1) {
  // 空键不进入统计。
  if (!key) return;
  // 首次出现时初始化。
  map[key] = (map[key] || 0) + amount;
}

// 创建跨天聚合桶，只保留安全统计字段。
function createHistoryBucket(key, provider, model) {
  return {
    key,
    provider,
    model,
    count: 0,
    categoryCounts: {},
    statuses: {},
    signatures: {},
    categoryMinutes: {},
    globalCount: 0,
    accountsLockedCount: 0,
    // 窗口内 2～5 秒的瞬时短锁次数与分钟分布，单独作为指标。
    shortLockCount: 0,
    shortLockMinutes: {},
    maxRetryAfterSeconds: null,
    firstSeen: null,
    lastSeen: null,
    lastSignalAt: null,
  };
}

// 将一天的解析结果转换为跨天桶，并直接从事件构建类别分钟统计。
// minTimestampMinute：小时窗口的截止分钟（"YYYY-MM-DDTHH:mm"）；传入时只统计
// 该分钟之后且带明确时间的事件，用于"最近 1/2/4/8/12 小时"的短窗口分析。
function addParsedDay(modelMap, parsed, minTimestampMinute = null, modelProviderIndex = null) {
  // 只遍历去重、合并后的事件，避免聚合桶和事件重复计数。
  for (const event of parsed.events) {
    // 短窗口模式下：没有时间戳或早于截止分钟的事件一律不计入，防止旧数据混入。
    if (minTimestampMinute && (!event.timestamp || String(event.timestamp).slice(0, 16) < minTimestampMinute)) continue;
    // 账号级短锁只带裸模型名：按当前组合的唯一归属补齐供应商。
    // 同名模型在组合里属于多个供应商时不猜，仍按无法归属处理。
    let key = event.key;
    let provider = event.provider;
    if (!provider && event.model) {
      // 读取该模型在组合里出现过的供应商集合。
      const providers = modelProviderIndex?.get(String(event.model).toLowerCase());
      // 恰好一个供应商时才反查，并补出完整模型键。
      if (providers?.size === 1) {
        provider = [...providers][0];
        key = `${provider}/${event.model}`;
      }
    }
    // 没有模型键的供应商级事件（如 ❌ loomy [429]）归入以供应商为键的桶，供后续按组合成员映射。
    if (!key) key = provider || null;
    // 供应商也缺失时无法归属，跳过。
    if (!key || !provider) continue;
    // 供应商级事件的模型名留空，由 buildHistoryStrategy 按组合成员补齐。
    if (!event.model && !key.startsWith("provider:")) key = `provider:${provider}`;
    // 获取或创建跨天桶。
    const target = modelMap.get(key) || createHistoryBucket(key, provider, event.model);
    // 总事件数和类别数直接由事件累加。
    target.count += 1;
    increment(target.categoryCounts, event.category);
    increment(target.statuses, event.status == null ? "" : String(event.status));
    increment(target.signatures, event.messageSignature || `${event.category}:unknown`);
    // 只有明确时间戳才按 UTC 分钟记录，供最近窗口筛选。
    if (event.timestamp) {
      target.categoryMinutes[event.category] ||= {};
      increment(target.categoryMinutes[event.category], String(event.timestamp).slice(0, 16));
    }
    // 2～5 秒账号锁属于瞬时繁忙，按次数单独累计，不依赖单次时长阈值。
    const lockSeconds = Number(event.retryAfterSeconds);
    if (event.category === "short_rate_limit" && Number.isFinite(lockSeconds) && lockSeconds > 0 && lockSeconds <= SHORT_LOCK_MAX_SECONDS) {
      target.shortLockCount += 1;
      if (event.timestamp) increment(target.shortLockMinutes, String(event.timestamp).slice(0, 16));
    }
    // 累加全局队列和账号锁定事件。
    if (event.global) target.globalCount += 1;
    if (event.accountsLocked) target.accountsLockedCount += 1;
    // 保留最大重试等待时间。
    if (event.retryAfterSeconds != null) target.maxRetryAfterSeconds = Math.max(target.maxRetryAfterSeconds || 0, event.retryAfterSeconds);
    // 仅用明确时间更新最早和最近事件时间。
    if (event.timestamp) {
      if (!target.firstSeen || event.timestamp < target.firstSeen) target.firstSeen = event.timestamp;
      if (!target.lastSeen || event.timestamp > target.lastSeen) target.lastSeen = event.timestamp;
      // 单独记录最后一次明确异常，unknown 不能让用户误以为故障刚刚发生。
      if (SIGNAL_CATEGORIES.includes(event.category) && (!target.lastSignalAt || event.timestamp > target.lastSignalAt)) target.lastSignalAt = event.timestamp;
    }
    // 写回映射；账号锁反查出的键也必须写回，否则只有裸模型名的事件会互相覆盖。
    modelMap.set(key, target);
  }
}

// 计算某个类别在截止分钟之后的事件数。
function recentCategoryCount(bucket, category, cutoffMinute) {
  // 没有分钟表或截止时间时返回零。
  if (!cutoffMinute) return 0;
  // 读取类别分钟计数。
  const minutes = bucket.categoryMinutes?.[category] || {};
  // 累加不早于截止分钟的记录。
  return Object.entries(minutes).reduce((sum, [minute, count]) => sum + (minute >= cutoffMinute ? count : 0), 0);
}

// 计算一份分钟分布在截止分钟之后的总数（短锁等独立指标复用）。
function recentMinuteCount(minutes, cutoffMinute) {
  // 没有分钟表或截止时间时返回零。
  if (!cutoffMinute) return 0;
  // 累加不早于截止分钟的记录。
  return Object.entries(minutes || {}).reduce((sum, [minute, count]) => sum + (minute >= cutoffMinute ? count : 0), 0);
}

// 根据信号数量给出适合新手的动作和强度。
// options: { hours: number|null, days: number } —— 窗口类型，用于区分"全量历史规则"的适用场景
function chooseRecommendation(metrics, recent, options = {}) {
  // 额度耗尽优先建议降权，不直接永久排除。
  if (recent.quotas > 0) {
    return { action: "avoid", weight: 70, confidence: "high", category: "quota_exhausted", title: "额度或周期配额耗尽" };
  }
  // 授权问题更适合先检查账号，而不是盲目降低路由权重。
  if (recent.authErrors >= 3 && recent.authErrors > recent.rateLimits + recent.queues + recent.serverErrors) {
    return { action: "observe", weight: 20, confidence: "medium", category: "auth_or_forbidden", title: "授权或账号验证失败较多" };
  }
  // 传输错误可能来自本机网络或代理，只观察并提示排查。
  if (recent.transportErrors >= 3 && recent.transportErrors > recent.rateLimits + recent.queues + recent.serverErrors) {
    return { action: "observe", weight: 20, confidence: "medium", category: "transport", title: "网络连接或超时错误较多" };
  }
  // 窗口内反复出现 2～5 秒短锁：属于瞬时繁忙，按次数统计而不是按单次时长。
  // 单次短锁不生成策略，达到阈值才提示，避免把偶发抖动当成故障。
  if (recent.shortLocks >= 3) {
    return {
      action: "avoid",
      weight: recent.shortLocks >= 20 ? 50 : 35,
      confidence: "medium",
      category: "short_rate_limit",
      title: "近期频繁短时繁忙（2～5 秒锁）",
    };
  }
  // 最近仍有限流、排队或模型锁时生成降权建议。
  if (recent.rateLimits + recent.queues >= 3) {
    const count = recent.rateLimits + recent.queues;
    const weight = count >= 100 ? 70 : count >= 20 ? 50 : 35;
    return { action: "avoid", weight, confidence: count >= 20 ? "high" : "medium", category: "short_rate_limit", title: "近期限流、排队或账号锁定较多" };
  }
  // 服务端 5xx 近期集中出现时也建议适度降权。
  if (recent.serverErrors >= 3) {
    const weight = recent.serverErrors >= 100 ? 50 : 30;
    return { action: "avoid", weight, confidence: recent.serverErrors >= 20 ? "high" : "medium", category: "server_error", title: "供应商服务端错误较多" };
  }
  // 历史上有明确异常但最近 24 小时未复现，只生成观察建议。
  // 评审 P2-6：此规则基于"全量历史 totalSignals"，在 hours 模式下用户只选了最近 N 小时窗口，
  // 不应该因为几天前的老数据触发"历史未复现"。只有 days 模式（覆盖至少一天以上）才启用。
  if (!options.hours && metrics.totalSignals >= 8 && recent.totalSignals === 0) {
    return { action: "observe", weight: 20, confidence: "low", category: "historical", title: "早些时候有异常，最近未复现" };
  }
  // 证据不足时不生成策略。
  return null;
}

// 将聚合模型和组合关系转换为策略建议。
export function buildHistoryStrategy(options = {}) {
  // 模型统计可以由扫描器或测试注入。
  const models = Array.isArray(options.models) ? options.models : [];
  // 组合列表用于限制候选范围和展示影响面。
  const combos = Array.isArray(options.combos) ? options.combos : [];
  // 建立模型到组合名称的映射，同一模型在多个组合中只生成一条建议。
  const memberships = new Map();
  // 遍历所有组合及其成员。
  for (const combo of combos) {
    // 读取组合名称。
    const comboName = String(combo.name || "").trim();
    // 没有名称无法生成精确作用域。
    if (!comboName || !Array.isArray(combo.models)) continue;
    // 遍历成员并去重。
    for (const entry of combo.models) {
      const model = comboModelKey(entry);
      if (!model) continue;
      const names = memberships.get(model) || [];
      if (!names.includes(comboName)) names.push(comboName);
      memberships.set(model, names);
    }
  }
  // 建立完整模型键索引。
  const modelByKey = new Map(models.map((item) => [item.key, item]));
  // 建立供应商别名归一化索引，日志 qoder-cn 与组合 qdc 视为同一模型。
  const canonicalByModel = new Map();
  for (const item of models) {
    const identity = canonicalModelIdentity(item.key);
    if (identity.name) canonicalByModel.set(`${identity.provider}|${identity.name.toLowerCase()}`, item);
  }
  // 近期窗口的基准锚定：recent 指标是"从扫描时间往回 N 小时"，
  // 完全由 generatedAt 决定，不让归档时间戳（停更/时区漂移/未来残留）干扰。
  // 归档时间戳只影响事件是否进桶，不影响 recent 窗口锚点。
  const generatedMilliseconds = Date.parse(options.generatedAt || "");
  const newestAt = Number.isFinite(generatedMilliseconds)
    ? options.generatedAt
    : models.reduce((latest, item) => {
        if (item.lastSeen && (!latest || item.lastSeen > latest)) return item.lastSeen;
        return latest;
      }, null);
  // 近期窗口大小：小时级分析由 scanHistoryStrategy 传入对应窗口，天级保持 24 小时口径。
  const recentWindowMs = Number(options.recentWindowMs) > 0 ? Number(options.recentWindowMs) : 24 * 60 * 60 * 1000;
  // 近期窗口的中文名称，用于摘要和方法说明。
  const recentWindowLabel = options.recentWindowLabel || "最近 24 小时";
  // 计算近期窗口的截止时间。
  const newestMilliseconds = newestAt ? Date.parse(newestAt) : NaN;
  const cutoff = Number.isFinite(newestMilliseconds) ? new Date(newestMilliseconds - recentWindowMs).toISOString() : null;
  const cutoffMinute = cutoff ? cutoff.slice(0, 16) : null;
  // 保存按供应商聚合后的候选；同一供应商的多个模型必须合并成一条策略。
  const providerMap = new Map();
  // 保存所有建议。
  const recommendations = [];
  // 保存证据不足的当前组合模型数量。
  let noActionCount = 0;

  // 逐个组合成员定位日志桶，并聚合到供应商维度。
  for (const [model, comboNames] of memberships) {
    // 优先精确匹配 provider/model。
    let bucket = modelByKey.get(model);
    // 精确键不一致时按供应商别名 + 模型名归一化匹配。
    if (!bucket) {
      const identity = canonicalModelIdentity(model);
      if (identity.name) bucket = canonicalByModel.get(`${identity.provider}|${identity.name.toLowerCase()}`);
    }
    // 对裸模型名只在唯一匹配时补全，避免猜测供应商。
    if (!bucket && !model.includes("/")) {
      const matches = models.filter((item) => item.key.endsWith(`/${model}`));
      if (matches.length === 1) bucket = matches[0];
    }
    // 模型桶缺失时退回供应商级桶：❌ loomy [429] 这类只带供应商的 429 也要进入该供应商的证据。
    if (!bucket && model.includes("/")) {
      // 供应商级桶以 provider:<id> 为键，供应商按别名归一化。
      const providerKey = `provider:${canonicalProviderId(model.slice(0, model.indexOf("/")))}`;
      // 存在供应商级桶时直接使用。
      if (modelByKey.has(providerKey)) bucket = modelByKey.get(providerKey);
    }
    // 没有日志时不生成建议。
    if (!bucket) {
      noActionCount += 1;
      continue;
    }
    // 供应商 ID 归一化，保证 qoder-cn/qdc 之类的别名落到同一条策略。
    const rawProvider = bucket.provider || (model.includes("/") ? model.slice(0, model.indexOf("/")) : model);
    const provider = canonicalProviderId(rawProvider) || rawProvider;
    // 获取或创建供应商聚合桶。
    const target = providerMap.get(provider) || {
      provider,
      models: [],
      comboNames: [],
      categories: {},
      categoryMinutes: {},
      shortLockCount: 0,
      shortLockMinutes: {},
      lastSeen: null,
      lastSignalAt: null,
      maxRetryAfterSeconds: null,
    };
    // 累加该模型的所有明确类别计数。
    for (const [category, count] of Object.entries(bucket.categoryCounts || bucket.categories || {})) {
      increment(target.categories, category, Number(count) || 0);
    }
    // 合并分钟级分布，供最近 24 小时窗口使用。
    for (const [category, minutes] of Object.entries(bucket.categoryMinutes || {})) {
      target.categoryMinutes[category] ||= {};
      for (const [minute, count] of Object.entries(minutes || {})) increment(target.categoryMinutes[category], minute, Number(count) || 0);
    }
    // 合并短锁次数及其分钟分布，按供应商统计而不是按单次锁定时长。
    target.shortLockCount += Number(bucket.shortLockCount) || 0;
    for (const [minute, count] of Object.entries(bucket.shortLockMinutes || {})) {
      increment(target.shortLockMinutes, minute, Number(count) || 0);
    }
    // 保留最近事件时间、最近异常时间和最大重试等待时间。
    if (bucket.lastSeen && (!target.lastSeen || bucket.lastSeen > target.lastSeen)) target.lastSeen = bucket.lastSeen;
    if (bucket.lastSignalAt && (!target.lastSignalAt || bucket.lastSignalAt > target.lastSignalAt)) target.lastSignalAt = bucket.lastSignalAt;
    if (bucket.maxRetryAfterSeconds != null) target.maxRetryAfterSeconds = Math.max(target.maxRetryAfterSeconds || 0, bucket.maxRetryAfterSeconds);
    // 记录成员模型（使用日志中的真实模型键）与涉及组合，合并不丢失信息。
    const evidenceModel = bucket.key || model;
    if (!target.models.includes(evidenceModel)) target.models.push(evidenceModel);
    for (const name of comboNames) if (!target.comboNames.includes(name)) target.comboNames.push(name);
    // 写回聚合映射。
    providerMap.set(provider, target);
  }

  // 逐个供应商生成一条策略建议。
  for (const [provider, aggregate] of providerMap) {
    const comboNames = aggregate.comboNames;
    // 读取聚合后的类别计数。
    const categories = aggregate.categories;
    // 汇总所选日志窗口内的明确信号。
    const metrics = {
      totalSignals: 0,
      recentSignals: 0,
      rateLimits: Number(categories.short_rate_limit) || 0,
      queues: Number(categories.queue) || 0,
      quotas: Number(categories.quota_exhausted) || 0,
      serverErrors: Number(categories.server_error) || 0,
      transportErrors: Number(categories.transport) || 0,
      authErrors: Number(categories.auth_or_forbidden) || 0,
      unknownEvents: Number(categories.unknown) || 0,
      // 窗口内 2～5 秒瞬时短锁次数，独立于长限流指标。
      shortLocks: aggregate.shortLockCount,
    };
    // 计算各类别最近 24 小时数量，分钟表已按供应商合并。
    const recent = {
      rateLimits: recentCategoryCount({ categoryMinutes: aggregate.categoryMinutes }, "short_rate_limit", cutoffMinute),
      queues: recentCategoryCount({ categoryMinutes: aggregate.categoryMinutes }, "queue", cutoffMinute),
      quotas: recentCategoryCount({ categoryMinutes: aggregate.categoryMinutes }, "quota_exhausted", cutoffMinute),
      serverErrors: recentCategoryCount({ categoryMinutes: aggregate.categoryMinutes }, "server_error", cutoffMinute),
      transportErrors: recentCategoryCount({ categoryMinutes: aggregate.categoryMinutes }, "transport", cutoffMinute),
      authErrors: recentCategoryCount({ categoryMinutes: aggregate.categoryMinutes }, "auth_or_forbidden", cutoffMinute),
      // 短锁同样按次数统计窗口内分布。
      shortLocks: recentMinuteCount(aggregate.shortLockMinutes, cutoffMinute),
    };
    // 总信号只包含明确类别，unknown 单独展示。
    metrics.totalSignals = SIGNAL_CATEGORIES.reduce((sum, category) => {
      const key = category === "short_rate_limit" ? "rateLimits" : category === "server_error" ? "serverErrors" : category === "auth_or_forbidden" ? "authErrors" : category === "quota_exhausted" ? "quotas" : category === "transport" ? "transportErrors" : category;
      return sum + (metrics[key] || 0);
    }, 0);
    // 近期信号采用同一口径。
    metrics.recentSignals = SIGNAL_CATEGORIES.reduce((sum, category) => {
      const key = category === "short_rate_limit" ? "rateLimits" : category === "server_error" ? "serverErrors" : category === "auth_or_forbidden" ? "authErrors" : category === "quota_exhausted" ? "quotas" : category === "transport" ? "transportErrors" : category;
      return sum + (recent[key] || 0);
    }, 0);
    // 近期汇总也保存总信号数，便于规则卡片直接展示。
    recent.totalSignals = metrics.recentSignals;
    recent.recentSignals = metrics.recentSignals;
    // 选择动作；证据不足时不生成策略。
    // 把窗口类型传进去，hours 模式不触发"历史未复现"全量规则。
    const choice = chooseRecommendation(metrics, recent, { hours: options.hours, days: options.days });
    if (!choice) {
      noActionCount += aggregate.models.length;
      continue;
    }
    // 生成通俗的证据摘要，明确这是供应商级日志信号而不是成功率。
    const summary = `供应商 ${provider} 的所选日志中有 ${metrics.rateLimits} 次限流、${metrics.queues} 次排队/锁定、${metrics.quotas} 次额度异常、${metrics.serverErrors} 次服务端错误；${recentWindowLabel}（以最后一条可识别日志为基准）有 ${metrics.recentSignals} 次明确异常信号。共覆盖该供应商 ${aggregate.models.length} 个模型，策略对该供应商全部模型生效。${choice.action === "observe" ? "建议先观察或检查网络、账号状态，不直接改变排序。" : "建议在有其他可用模型时降低该供应商的优先级；全部候选不可用时仍会保留兜底。"}`;
    // 生成保存到规则中的方法说明。
    const method = `按供应商聚合当前组合成员的明确错误类别；普通 unknown 日志不参与降权。阈值：近期限流/排队至少 3 次，窗口内 2～5 秒短锁至少 3 次，或服务端错误至少 3 次；历史异常未复现只观察。窗口：${options.from || "未知"} 至 ${options.to || "未知"}。`;
    // 构造可编辑的供应商级规则草稿，默认停用，由用户确认后保存启用。
    const rule = {
      name: `${choice.action === "observe" ? "观察" : "降权"} · ${provider}`.slice(0, 80),
      enabled: false,
      action: choice.action,
      provider,
      capabilities: [],
      weight: choice.weight,
      priority: 100,
      source: "history",
      reason: summary,
      evidence: {
        summary,
        method,
        metrics,
        recent,
        combos: comboNames,
        models: aggregate.models,
        lastSeen: aggregate.lastSeen || null,
        lastSignalAt: aggregate.lastSignalAt || null,
        maxRetryAfterSeconds: aggregate.maxRetryAfterSeconds || null,
        windowDays: Number(options.days) || null,
        windowHours: Number(options.windowHours) || null,
        recentWindowLabel,
        from: options.from || null,
        to: options.to || null,
        generatedAt: options.generatedAt || null,
      },
    };
    // 加入建议列表；model 字段固定为供应商 id，保证同一供应商只有一条。
    recommendations.push({
      id: `history_${recommendations.length + 1}`,
      model: provider,
      provider,
      models: aggregate.models,
      modelCount: aggregate.models.length,
      comboNames,
      confidence: choice.confidence,
      category: choice.category,
      title: choice.title,
      summary,
      metrics,
      recent,
      lastSeen: aggregate.lastSeen || null,
      lastSignalAt: aggregate.lastSignalAt || null,
      maxRetryAfterSeconds: aggregate.maxRetryAfterSeconds || null,
      defaultSelected: choice.action === "avoid" && choice.confidence !== "low",
      rule,
    });
  }

  // 按近期信号和总信号排序，问题更明显的供应商排在前面。
  recommendations.sort((left, right) => right.metrics.recentSignals - left.metrics.recentSignals || right.metrics.totalSignals - left.metrics.totalSignals);
  // 排序后重新分配稳定展示 ID。
  recommendations.forEach((item, index) => { item.id = `history_${index + 1}`; });
  // 汇总所有 unknown 行数。
  const unknownEvents = models.reduce((sum, item) => sum + (Number(item.categoryCounts?.unknown) || 0), 0);
  // 生成整体分析摘要；数量口径为“供应商”，与供应商级策略一致。
  // 主摘要：小时窗口显示小时数，天级窗口显示日志日数，二者只取其一。
  const scannedRange = options.windowHours ? `最近 ${options.windowHours} 小时` : `${options.files?.length || 0} 个日志日`;
  const summary = `已扫描 ${scannedRange}、${options.totalLines || 0} 行日志，覆盖 ${memberships.size} 个当前组合模型、${providerMap.size} 个供应商，生成 ${recommendations.length} 条供应商级可调整建议。带模型身份的 unknown 事件 ${unknownEvents} 次未作为降权依据；现有用量记录只有 ok/success 状态，因此本报告不计算成功率。`;
  // 返回可展示、可采纳的完整结果。
  return {
    summary,
    from: options.from || null,
    to: options.to || null,
    days: Number(options.days) || null,
    hours: Number(options.windowHours) || null,
    recentWindowLabel,
    generatedAt: options.generatedAt || null,
    newestLogAt: newestAt,
    recentWindowStart: cutoff,
    totalLines: options.totalLines || 0,
    eventCount: options.eventCount || 0,
    unknownEvents,
    comboModelCount: memberships.size,
    providerCount: providerMap.size,
    noActionCount,
    recommendations,
    method: [
      "同一供应商的多个模型日志会合并成一条供应商级策略，不再一个模型一条规则。",
      "只分析当前组合中的模型，不会从日志里挑选无关供应商。",
      "限流、排队、额度、服务端、网络和授权分别计数；unknown 不参与降权。",
      `“${recentWindowLabel}”以本窗口最后一条可识别日志为基准，不依赖电脑当前时间。`,
      "建议加入后默认停用；可以逐条修改动作、强度和生效组合，保存后才进入路由。",
    ],
  };
}

// 为实时缓冲区中无 ISO 前缀的日志行合成带时区时间：按 generatedAt 的本地日期 + [HH:mm:ss]。
// 合成时间晚于 generatedAt 时视为前一天，避免跨午夜时把时间算到未来。
export function stampLiveLogLines(lines, generatedAt) {
  // 没有生成时间时无法合成，原样返回。
  if (!generatedAt) return lines;
  // 记录最大可接受时间，超过它的行按前一天处理。
  const base = Date.parse(generatedAt);
  // 生成时间非法时原样返回。
  if (!Number.isFinite(base)) return lines;
  // 取生成时间的本地年月日作为日期基准。
  const now = new Date(base);
  // 记录合成后的结果。
  const stamped = [];
  // 遍历所有行，只处理带 [HH:mm:ss] 的行。
  for (const line of lines) {
    // 非字符串行原样保留。
    if (typeof line !== "string") { stamped.push(line); continue; }
    // 已有 ISO 日期前缀的行不再合成。
    if (/^\d{4}-\d{2}-\d{2}T/.test(line)) { stamped.push(line); continue; }
    // 匹配行首或行内的 [HH:mm:ss]。
    const match = line.match(/\[(\d{2}):(\d{2}):(\d{2})\]/);
    // 没有时分秒的行原样保留，这类行在小时窗口下不会被计入。
    if (!match) { stamped.push(line); continue; }
    // 合成时间：基准日期 + 匹配到的时分秒。
    const candidate = new Date(now.getFullYear(), now.getMonth(), now.getDate(), Number(match[1]), Number(match[2]), Number(match[3]));
    // 合成时间晚于生成时间时，视为前一天的同名时间。
    if (candidate.getTime() > base) candidate.setTime(candidate.getTime() - 24 * 60 * 60 * 1000);
    // 将 ISO 时间戳插到行首，交给 parseLogSnapshot 的 ISO 识别。
    stamped.push(candidate.toISOString() + " " + line);
  }
  // 返回合成后的行集合。
  return stamped;
}

// 读取单个日志文件，超过上限时只读开头部分（统计口径仍是“已读取的文本”）。
async function readLogFileBounded(filePath, maxBytes) {
  // 先取大小，避免为超大文件分配整块缓冲。
  const stats = await fs.stat(filePath);
  // 小文件直接整份读取，保持与同步实现一致的行为。
  if (stats.size <= maxBytes) return fs.readFile(filePath, "utf8");
  // 大文件只读到上限，避免把整份归档放进内存。
  const handle = await fs.open(filePath, "r");
  try {
    const buffer = Buffer.allocUnsafe(maxBytes);
    const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    await handle.close();
  }
}

// 让出事件循环，避免多日日志的连续同步解析把在途流卡在同一轮循环里。
function yieldToEventLoop() {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

// 读取最近 N 个有归档文件的日志日（或最近 N 小时的事件），逐日解析且不删除任何日志。
export async function scanHistoryStrategy(options = {}) {
  // 日志目录由调用方注入，默认使用项目数据目录由路由层传入。
  const logDir = options.logDir;
  // 小时级窗口：1～12 小时；与 days 同时传入时以小时窗口为准。
  const hours = options.hours != null && Number(options.hours) > 0
    ? Math.max(1, Math.min(12, Number(options.hours)))
    : null;
  // 最多读取最近 14 个日志日，防止误传超大范围导致长时间阻塞。
  const days = Math.max(1, Math.min(14, Number(options.days) || 3));
  // 组合数据用于限定候选范围。
  const combos = Array.isArray(options.combos) ? options.combos : [];
  // 保存目录中的可用日志文件。
  let fileNames = [];
  try {
    // 只匹配按天归档文件，忽略其他文件。
    fileNames = (await fs.readdir(logDir)).filter((name) => /^app-\d{4}-\d{2}-\d{2}\.log$/.test(name)).sort();
  } catch (error) {
    // 目录不存在时返回空报告，而不是让页面报错。
    if (error?.code === "ENOENT") fileNames = [];
    else throw error;
  }
  // 小时窗口最多跨 2 个自然日（12 小时 + 本地日切），读最近 2 个归档足够覆盖。
  const selectedFiles = hours ? fileNames.slice(-2) : fileNames.slice(-days);
  // 跨天模型聚合。
  const modelMap = new Map();
  // 账号级锁日志没有 provider，按当前组合成员的唯一归属反查。
  const modelProviderIndex = buildModelProviderIndex(combos);
  // 累计扫描行数和可识别事件数。
  let totalLines = 0;
  let eventCount = 0;
  // 生成时间由调用方注入，便于测试；实时行合成日期也以它为基准。
  const generatedAt = options.generatedAt || new Date().toISOString();
  // 小时窗口的截止分钟仍保留用于日志/展示，但不再作为归档预过滤条件：
  // 归档文件按天滚动、跨窗口滞后时，预过滤会把整个归档筛空；
  // 真正的"最近 N 小时"指标由 buildHistoryStrategy 的 recentWindowMs 计算 recentSignals。
  const baseTime = Date.parse(generatedAt);
  const cutoffMinute = hours && Number.isFinite(baseTime)
    ? new Date(baseTime - hours * 60 * 60 * 1000).toISOString().slice(0, 16)
    : null;
  // 单文件读取上限可由调用方收紧（测试/受限部署），默认 5MB。
  const maxBytesPerFile = Math.max(1024, Number(options.maxBytesPerFile) || MAX_LOG_BYTES_PER_FILE);
  // 逐个日志日读取，避免一次把整周原文留在内存中。
  for (const name of selectedFiles) {
    // 读取当天日志；归档只用于分析，不会被修改；异步读取不阻塞事件循环。
    const text = await readLogFileBounded(path.join(logDir, name), maxBytesPerFile);
    // 使用现有解析器，保持分类口径一致；无明确时间的旧行不参与近期窗口。
    const parsed = parseLogSnapshot(text, {
      nowIso: options.generatedAt || new Date().toISOString(),
      explicitTimestampsOnly: true,
    });
    // 累加统计。
    totalLines += parsed.stats.totalLines || 0;
    eventCount += parsed.stats.eventCount || 0;
    // 合并当天模型数据；小时窗口不预过滤，recentSignals 由 buildHistoryStrategy 按 recentWindowMs 计算。
    addParsedDay(modelMap, parsed, null, modelProviderIndex);
    // 解析本身是同步的，读完一天就让出一次事件循环，避免连续多日解析占满主线程。
    await yieldToEventLoop();
  }
  // 实时缓冲行：归档只在 custom-server 模式下写入，dev 模式或归档滞后时近期事件只存在于内存中。
  const liveLines = Array.isArray(options.liveLines) ? options.liveLines : [];
  // 有实时行时先合成 ISO 时间，再交给同一解析器，保证分类口径一致。
  if (liveLines.length) {
    // 生成时间作为合成日期的基准。
    const liveParsed = parseLogSnapshot(stampLiveLogLines(liveLines, generatedAt).join("\n"), {
      nowIso: generatedAt,
      explicitTimestampsOnly: true,
    });
    // 累加统计。
    totalLines += liveParsed.stats.totalLines || 0;
    eventCount += liveParsed.stats.eventCount || 0;
    // 合并实时事件；实时缓冲按合成时间计算，小时窗口不预过滤。
    addParsedDay(modelMap, liveParsed, null, modelProviderIndex);
  }
  // 将模型映射转为数组。
  const models = [...modelMap.values()];
  // 提取文件日期作为展示窗口。
  const dates = selectedFiles.map((name) => name.match(/app-(\d{4}-\d{2}-\d{2})\.log/)?.[1]).filter(Boolean);
  // 生成策略结果；小时窗口下近期统计与扫描窗口保持同一口径。
  return buildHistoryStrategy({
    models,
    combos,
    days: hours ? null : days,
    windowHours: hours,
    recentWindowMs: hours ? hours * 60 * 60 * 1000 : null,
    recentWindowLabel: hours ? `最近 ${hours} 小时` : "最近 24 小时",
    files: selectedFiles,
    totalLines,
    eventCount,
    from: dates[0] || null,
    to: dates[dates.length - 1] || null,
    generatedAt,
  });
}
