// 回放验证器：在历史事件上回放候选规则，计算命中与误伤率，判定是否可上线。
import { matchRule } from "./ruleMatcher.js";

// 默认回放采样比例。
export const DEFAULT_SAMPLE_RATE = 0.05;

// 默认单次回放最多事件数。
export const DEFAULT_MAX_EVENTS = 10000;

// 默认最低命中数。
export const DEFAULT_MIN_HITS = 3;

// 默认最大误伤率。
export const DEFAULT_MAX_FALSE_POSITIVE_RATE = 0.05;

// 分级启用：根据动作给出初始状态与 TTL（exclude 类必须人工审核）。
export function gradeRuleActivation(action) {
  // exclude/excludeAll 必须人工确认。
  if (action === "exclude" || action === "excludeAll") return { status: "pending_review", ttlMs: null };
  // avoid 默认 active 但带 24h 短 TTL，随后走衰减退出。
  if (action === "avoid") return { status: "active", ttlMs: 24 * 60 * 60 * 1000 };
  // observe/cooldown 等直接 active。
  return { status: "active", ttlMs: null };
}

// 确定性采样：按步长抽样并限制最大数量，保证同一批输入结果稳定可复现。
export function sampleEvents(events = [], options = {}) {
  // 事件数组校验。
  const source = Array.isArray(events) ? events : [];
  // 采样比例（0-1）。
  const rate = Number.isFinite(options.sampleRate) ? Math.min(1, Math.max(0.0001, options.sampleRate)) : DEFAULT_SAMPLE_RATE;
  // 最大事件数。
  const maxEvents = Number.isFinite(options.maxEvents) ? Math.max(1, options.maxEvents) : DEFAULT_MAX_EVENTS;
  // 比例 >=1 时直接截断返回。
  if (rate >= 1) return source.slice(0, maxEvents);
  // 计算抽样步长。
  const stride = Math.max(1, Math.round(1 / rate));
  // 按步长抽样。
  const sampled = [];
  for (let index = 0; index < source.length; index += stride) {
    // 达到上限后停止。
    if (sampled.length >= maxEvents) break;
    // 收集样本。
    sampled.push(source[index]);
  }
  // 返回采样结果。
  return sampled;
}

// 判断一次匹配是否为误伤：事件已有类别且与规则类别不一致时视为误伤。
function isFalsePositive(rule, event) {
  // 事件没有分类信息时无法判定误伤，按命中算。
  const eventCategory = event?.category;
  if (!eventCategory || eventCategory === "unknown") return false;
  // 类别一致视为真命中。
  if (eventCategory === rule.category) return false;
  // 其余类别视为误伤。
  return true;
}

// 回放验证候选规则：返回命中数、误伤率、采样信息和是否通过。
export function verifyRuleReplay({ rule, events = [], excludeSignatures = [], excludeEventIds = [], sampleRate = DEFAULT_SAMPLE_RATE, maxEvents = DEFAULT_MAX_EVENTS, minHits = DEFAULT_MIN_HITS, maxFalsePositiveRate = DEFAULT_MAX_FALSE_POSITIVE_RATE, fullScanThreshold = 20 } = {}) {
  // 缺少规则直接拒绝。
  if (!rule) return { verdict: "reject", reason: "missing_rule" };
  // 排除用于生成该规则的样本签名（可选场景），避免过拟合。
  const excluded = new Set(excludeSignatures || []);
  // 排除用于生成该规则的少量样本事件实例，其余同签名事件仍参与回放。
  const excludedIds = new Set(excludeEventIds || []);
  // 过滤掉生成样本。
  const filtered = (Array.isArray(events) ? events : []).filter((event) => {
    // 签名级排除。
    if (event?.signature && excluded.has(event.signature)) return false;
    // 事件实例级排除。
    const eventId = event?.eventId ?? event?.entryFingerprint ?? event?.id ?? null;
    if (eventId && excludedIds.has(eventId)) return false;
    // 其余事件保留。
    return true;
  });
  // 先按采样比例跑一遍。
  const sampled = sampleEvents(filtered, { sampleRate, maxEvents });
  // 统计匹配函数。
  const countMatches = (list) => {
    // 命中与误伤计数。
    let matched = 0;
    let falsePositives = 0;
    for (const event of list) {
      // 未命中跳过。
      if (!matchRule(rule, event)) continue;
      // 命中计数加一。
      matched += 1;
      // 误伤判断累加。
      if (isFalsePositive(rule, event)) falsePositives += 1;
    }
    // 返回统计。
    return { matched, falsePositives };
  };
  // 采样统计。
  let stats = countMatches(sampled);
  let usedSample = true;
  let scanned = sampled.length;
  // 采样命中过少时回退全量继续验证。
  if (stats.matched < fullScanThreshold && sampled.length < filtered.length) {
    // 全量统计。
    stats = countMatches(filtered);
    usedSample = false;
    scanned = filtered.length;
  }
  // 误伤率（无命中时为 0）。
  const falsePositiveRate = stats.matched > 0 ? stats.falsePositives / stats.matched : 0;
  // 命中数不足直接拒绝。
  if (stats.matched < minHits) {
    return { verdict: "reject", reason: "insufficient_hits", matched: stats.matched, falsePositives: stats.falsePositives, falsePositiveRate, scanned, sampled: usedSample, totalEvents: filtered.length };
  }
  // 误伤率超标拒绝。
  if (falsePositiveRate > maxFalsePositiveRate) {
    return { verdict: "reject", reason: "false_positive_rate", matched: stats.matched, falsePositives: stats.falsePositives, falsePositiveRate, scanned, sampled: usedSample, totalEvents: filtered.length };
  }
  // 通过回放验证，返回分级启用状态。
  const grading = gradeRuleActivation(rule.action);
  return { verdict: "pass", matched: stats.matched, falsePositives: stats.falsePositives, falsePositiveRate, scanned, sampled: usedSample, totalEvents: filtered.length, ...grading };
}
