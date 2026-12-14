import { getAdapter } from "../driver.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";

const DEFAULT_MITM_ROUTER_BASE = "http://localhost:20128";
const DEFAULT_HEADROOM_URL = process.env.HEADROOM_URL || "http://localhost:8787";

// 自动优化器的安全默认配置；具体含义见 docs/plans/OPT-001-auto-optimizer/configs.md。
export const DEFAULT_AUTO_OPTIMIZER = {
  enabled: false,
  routerModel: "",
  comboNames: [],
  applyToCombos: true,
  applyToAdapters: true,
  autoDisable: true,
  autoReorder: true,
  // 用户可编辑的确定性请求前规则；AI 建议只有经用户采纳或自动执行后才进入这里的运行时动作。
  rules: [],
  analysisIntervalMinutes: 30,
  minAnalysisIntervalSeconds: 60,
  logWindowLines: 5000,
  autoPauseSeconds: 300,
  minPauseSeconds: 60,
  maxPauseSeconds: 21600,
  failureStreakBeforePause: 2,
  // 实时 429 冷却：按供应商记录间隔与恢复时间，冷却期内跳过其所有模型。
  rateLimitCooldownEnabled: true,
  rateLimitRespectRetryAfter: true,
  rateLimitBaseSeconds: 60,
  rateLimitMaxSeconds: 86400,
  rateLimitBackoffMultiplier: 2,
  rateLimitAllowAllCoolingFallback: false,
  probeBatchSize: 3,
  probeMaxModelsPerRun: 12,
  probeTimeoutMs: 90000,
  probeStopAfterRateLimits: 2,
  historyLimit: 2000,
  summaryRetention: 50,
};

// 将数值限制在安全区间，防止旧配置或非法 API 输入造成大批量请求。
function normalizeBoundedNumber(value, fallback, min, max, integer = true) {
  // 非数字和空值统一回退到默认值。
  const numeric = Number(value);
  // 无法转换为有限数字时使用默认值。
  if (!Number.isFinite(numeric)) return fallback;
  // 整数配置按四舍五入收敛。
  const rounded = integer ? Math.round(numeric) : numeric;
  // 最终结果夹取到允许区间。
  return Math.min(max, Math.max(min, rounded));
}

// 规范化单条可配置策略，只允许声明式字段，杜绝 AI 或 API 注入可执行代码。
export function normalizeOptimizerRule(raw, index = 0) {
  // 非对象规则直接丢弃。
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  // 规则 ID 只保留安全字符；缺失时由调用方生成稳定的临时 ID。
  const id = typeof raw.id === "string" && /^[a-zA-Z0-9_-]{1,80}$/.test(raw.id) ? raw.id : `rule_${index + 1}`;
  // 调整类型限定为优先、降权、临时排除、仅观察和限流（冷却期内完全排除）。
  const action = ["prefer", "avoid", "exclude", "rateLimit"].includes(raw.action) ? raw.action : "avoid";
  // provider 字段：纯 provider 级匹配，前置策略解决限流撞墙等粗粒度故障。
  // 接受显式 provider 字符串，或从旧 schema 的 models[0] 自动提取（向后兼容）。
  let provider = "";
  if (typeof raw.provider === "string" && raw.provider.trim()) {
    provider = raw.provider.trim().toLowerCase();
  } else if (Array.isArray(raw.models) && raw.models.length && typeof raw.models[0] === "string" && raw.models[0].trim()) {
    // 从 "openai/gpt-4o" 提取 "openai"，保留旧 schema 向后兼容。
    const first = raw.models[0].trim();
    const slashIndex = first.indexOf("/");
    provider = slashIndex >= 0 ? first.slice(0, slashIndex).toLowerCase() : first.toLowerCase();
  }
  const capabilities = Array.isArray(raw.capabilities) ? [...new Set(raw.capabilities.filter((item) => typeof item === "string").map((item) => item.trim().toLowerCase()).filter(Boolean).slice(0, 20))] : [];
  // 权重是 0～100 的调整强度，优先/降权方向由 action 决定。
  const weight = normalizeBoundedNumber(raw.weight, 20, 0, 100);
  // 优先级决定规则匹配顺序，范围 0～1000，越大越先应用。
  const priority = normalizeBoundedNumber(raw.priority, 100, 0, 1000);
  // 规则依据使用固定结构，只保留摘要、方法、聚合计数和时间窗口。
  let evidence = null;
  if (raw.evidence && typeof raw.evidence === "object" && !Array.isArray(raw.evidence)) {
    // 普通文本限制长度，避免规则配置无限膨胀。
    const summary = typeof raw.evidence.summary === "string" ? raw.evidence.summary.trim().slice(0, 800) : "";
    const method = typeof raw.evidence.method === "string" ? raw.evidence.method.trim().slice(0, 800) : "";
    // 聚合计数只接受有限非负整数。
    const readCount = (value) => {
      const number = Number(value);
      return Number.isFinite(number) ? Math.max(0, Math.round(number)) : 0;
    };
    // 指标使用固定白名单，拒绝原始日志和任意嵌套字段。
    const readMetrics = (value) => {
      const source = value && typeof value === "object" && !Array.isArray(value) ? value : {};
      return Object.fromEntries([
        "totalSignals", "recentSignals", "rateLimits", "queues", "quotas", "serverErrors", "transportErrors", "authErrors", "unknownEvents",
      ].map((key) => [key, readCount(source[key])]));
    };
    // 构造可持久化的安全依据。
    evidence = {
      summary,
      method,
      metrics: readMetrics(raw.evidence.metrics),
      recent: readMetrics(raw.evidence.recent),
      lastSeen: typeof raw.evidence.lastSeen === "string" ? raw.evidence.lastSeen.slice(0, 80) : null,
      lastSignalAt: typeof raw.evidence.lastSignalAt === "string" ? raw.evidence.lastSignalAt.slice(0, 80) : null,
      maxRetryAfterSeconds: readCount(raw.evidence.maxRetryAfterSeconds),
      windowDays: readCount(raw.evidence.windowDays),
      from: typeof raw.evidence.from === "string" ? raw.evidence.from.slice(0, 20) : null,
      to: typeof raw.evidence.to === "string" ? raw.evidence.to.slice(0, 20) : null,
      generatedAt: typeof raw.evidence.generatedAt === "string" ? raw.evidence.generatedAt.slice(0, 80) : null,
    };
  }
  // 返回完整声明式规则。
  return {
    id,
    name: typeof raw.name === "string" ? raw.name.trim().slice(0, 80) : "未命名策略",
    enabled: raw.enabled !== false,
    action,
    provider,
    capabilities,
    weight,
    priority,
    source: ["manual", "ai", "rule", "history"].includes(raw.source) ? raw.source : "manual",
    reason: typeof raw.reason === "string" ? raw.reason.trim().slice(0, 500) : "",
    evidence,
    createdAt: typeof raw.createdAt === "string" ? raw.createdAt : new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

// 合并并校验自动优化器配置，保证部分更新不会覆盖其他默认项。
export function normalizeAutoOptimizer(raw) {
  // 非对象输入按空配置处理。
  const input = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  // 以默认配置为底，逐项覆盖可识别字段。
  const normalized = { ...DEFAULT_AUTO_OPTIMIZER };
  // 布尔开关只接受严格 true，避免字符串 "false" 被误判为开启。
  for (const key of ["enabled", "applyToCombos", "applyToAdapters", "autoDisable", "autoReorder", "rateLimitCooldownEnabled", "rateLimitRespectRetryAfter", "rateLimitAllowAllCoolingFallback"]) {
    // 仅当输入明确为布尔值时覆盖。
    if (typeof input[key] === "boolean") normalized[key] = input[key];
  }
  // 决策模型保存去除首尾空白的字符串。
  if (typeof input.routerModel === "string") normalized.routerModel = input.routerModel.trim();
  // 授权组合只保留非空且去重的字符串。
  if (Array.isArray(input.comboNames)) normalized.comboNames = [...new Set(input.comboNames.filter((name) => typeof name === "string" && name.trim()).map((name) => name.trim()))];
  // 规则数组整体替换，单条非法项被过滤，最多保留 100 条以防热路径无限增长。
  if (Array.isArray(input.rules)) normalized.rules = input.rules.map(normalizeOptimizerRule).filter(Boolean).slice(0, 100);
  // 分析周期限制为 1 分钟到 7 天。
  normalized.analysisIntervalMinutes = normalizeBoundedNumber(input.analysisIntervalMinutes, normalized.analysisIntervalMinutes, 1, 10080);
  // 最小手动间隔限制为 0 到 1 小时。
  normalized.minAnalysisIntervalSeconds = normalizeBoundedNumber(input.minAnalysisIntervalSeconds, normalized.minAnalysisIntervalSeconds, 0, 3600);
  // 日志读取行数限制为 100 到 20000。
  normalized.logWindowLines = normalizeBoundedNumber(input.logWindowLines, normalized.logWindowLines, 100, 20000);
  // 默认暂停时长限制为 30 秒到 6 小时。
  normalized.autoPauseSeconds = normalizeBoundedNumber(input.autoPauseSeconds, normalized.autoPauseSeconds, 30, 21600);
  // 最小暂停时长限制为 10 秒到 6 小时。
  normalized.minPauseSeconds = normalizeBoundedNumber(input.minPauseSeconds, normalized.minPauseSeconds, 10, 21600);
  // 最大暂停时长限制为 1 分钟到 30 天。
  normalized.maxPauseSeconds = normalizeBoundedNumber(input.maxPauseSeconds, normalized.maxPauseSeconds, 60, 2592000);
  // 确保最大暂停不小于最小暂停。
  normalized.maxPauseSeconds = Math.max(normalized.maxPauseSeconds, normalized.minPauseSeconds);
  // 默认暂停也必须落在最小和最大之间。
  normalized.autoPauseSeconds = Math.min(normalized.maxPauseSeconds, Math.max(normalized.minPauseSeconds, normalized.autoPauseSeconds));
  // 连续失败阈值限制为 1 到 20 次。
  normalized.failureStreakBeforePause = normalizeBoundedNumber(input.failureStreakBeforePause, normalized.failureStreakBeforePause, 1, 20);
  // 限流基础冷却限制为 1 秒到 1 小时。
  normalized.rateLimitBaseSeconds = normalizeBoundedNumber(input.rateLimitBaseSeconds, normalized.rateLimitBaseSeconds, 1, 3600);
  // 最大冷却限制为 1 秒到 30 天，并保证不小于基础冷却。
  normalized.rateLimitMaxSeconds = normalizeBoundedNumber(input.rateLimitMaxSeconds, normalized.rateLimitMaxSeconds, 1, 2592000);
  normalized.rateLimitMaxSeconds = Math.max(normalized.rateLimitMaxSeconds, normalized.rateLimitBaseSeconds);
  // 退避倍数限制为 1 到 4，避免连续限流后时间失控。
  normalized.rateLimitBackoffMultiplier = normalizeBoundedNumber(input.rateLimitBackoffMultiplier, normalized.rateLimitBackoffMultiplier, 1, 4);
  // 每批探针限制为 1 到 5 个模型。
  normalized.probeBatchSize = normalizeBoundedNumber(input.probeBatchSize, normalized.probeBatchSize, 1, 5);
  // 单次评估限制为 1 到 50 个模型。
  normalized.probeMaxModelsPerRun = normalizeBoundedNumber(input.probeMaxModelsPerRun, normalized.probeMaxModelsPerRun, 1, 50);
  // 探针超时限制为 5 秒到 5 分钟。
  normalized.probeTimeoutMs = normalizeBoundedNumber(input.probeTimeoutMs, normalized.probeTimeoutMs, 5000, 300000);
  // 连续限流停止阈值限制为 1 到 10 次。
  normalized.probeStopAfterRateLimits = normalizeBoundedNumber(input.probeStopAfterRateLimits, normalized.probeStopAfterRateLimits, 1, 10);
  // 历史统计条数限制为 100 到 10000。
  normalized.historyLimit = normalizeBoundedNumber(input.historyLimit, normalized.historyLimit, 100, 10000);
  // 摘要保留数限制为 10 到 500。
  normalized.summaryRetention = normalizeBoundedNumber(input.summaryRetention, normalized.summaryRetention, 10, 500);
  // 返回可安全持久化的完整配置。
  return normalized;
}

const DEFAULT_SETTINGS = {
  cloudEnabled: false,
  autoOptimizer: DEFAULT_AUTO_OPTIMIZER,
  tunnelEnabled: false,
  tunnelUrl: "",
  tunnelProvider: "cloudflare",
  tailscaleEnabled: false,
  tailscaleUrl: "",
  stickyRoundRobinLimit: 3,
  providerStrategies: {},
  quotaVisibility: {},
  topologyVisibility: {},
  comboCardOrder: [],
  comboStrategy: "fallback",
  // Max consecutive requests per combo member in round-robin. 0 = no cap —
  // switching is governed by comboStickyWindowMinutes alone (time-window
  // sticky, 2026-11-24: group assistants interleave requests, so a per-request
  // count switched members mid-conversation).
  comboStickyRoundRobinLimit: 0,
  // Idle window (minutes) for combo round-robin sticky: within it the same
  // member keeps answering; idle time beyond it steps the ring one member.
  comboStickyWindowMinutes: 5,
  comboStrategies: {},
  // Issue #10: global default for the per-combo "retry on empty" gate — when a
  // model answers 2xx with an empty content-filtered stream, fall through to the
  // next combo model. Off by default; per-combo comboStrategies[name].retryOnEmpty wins.
  comboRetryOnEmpty: false,
  // How many models ONE request may burn on empty answers (each replay re-bills
  // the full input context). Per-combo comboStrategies[name].retryOnEmptyLimit wins.
  comboRetryOnEmptyLimit: 2,
  capacityAdapter: {
    vision: { enabled: true, roundRobin: false, models: [] },
    pdf: { enabled: false, roundRobin: false, models: [] },
    audioInput: { enabled: true, roundRobin: false, models: [] },
    videoInput: { enabled: false, roundRobin: false, models: [] },
  },
  requireLogin: true,
  // Operator opted out of the dashboard-wide "log-in check is off" banner.
  // Only meaningful while requireLogin is false; PATCH requireLogin=true clears it.
  hideLoginOffBanner: false,
  // Settings → Security: poll the npm registry for new releases on our own.
  // Off = only explicit checks (see src/lib/updateCheck.js).
  autoUpdateCheck: true,
  requireApiKey: true,
  // Master switch for the per-key daily token caps (apiKeys.dailyTokenLimit).
  // Off = enforcement stops but every key keeps its configured value, so
  // turning it back on restores all caps as-is.
  dailyTokenLimitEnabled: true,
  // Server-side auto-compaction of oversized conversations (clients that do
  // not compact locally would otherwise hard-fail on "prompt is too long").
  // ON by default: the alternative is a request error. Ratio = share of the
  // effective context window at which older turns get summarized away.
  autoCompactEnabled: true,
  autoCompactRatio: 0.95,
  autoCompactKeepMessages: 8,
  apiKeyRotation: false, // experimental: HMAC secret rotation (invalidates all issued keys)
  tunnelDashboardAccess: true,
  authMode: "password",
  ssoType: "oidc",
  oidcIssuerUrl: "",
  oidcClientId: "",
  oidcClientSecret: "",
  oidcScopes: "openid profile email",
  oidcLoginLabel: "Sign in with OIDC",
  samlEntryPoint: "",
  samlIssuer: "urn:10router:sp",
  samlCert: "",
  samlLoginLabel: "Sign in with SAML SSO",
  samlAttributeEmail: "email",
  samlAttributeName: "name",
  enableObservability: false,
  observabilityMaxRecords: 1000,
  observabilityBatchSize: 20,
  observabilityFlushIntervalMs: 5000,
  observabilityMaxJsonSize: 5,
  outboundProxyEnabled: false,
  outboundProxyUrl: "",
  outboundNoProxy: "",
  mitmRouterBaseUrl: DEFAULT_MITM_ROUTER_BASE,
  dnsToolEnabled: {},
  rtkEnabled: true,
  headroomEnabled: false,
  headroomUrl: DEFAULT_HEADROOM_URL,
  headroomCompressUserMessages: false,
  cavemanEnabled: false,
  cavemanLevel: "full",
  ponytailEnabled: false,
  ponytailLevel: "full",
  pxpipeEnabled: false,
  pxpipeAutoInstall: true,
  pxpipeMinChars: 25000,
  pxpipeTimeoutMs: 15000,
  // Experimental: auto daily check-in for CodeBuddy CN accounts.
  codeBuddyCheckin: false,
  // Experimental: auto compensation & gift claim for CodeBuddy CN accounts.
  codeBuddyCompensation: false,
  // Daily-done memo for both passes: { [connectionId]: "YYYY-MM-DD" } (local).
  // Persisted so a restart doesn't re-verify already-done accounts; entries
  // are pruned to today on every write.
  codeBuddyDailyDone: {},
  // Daily-done memo for compensation pass: { [connectionId]: "YYYY-MM-DD" }
  codeBuddyCompensationDone: {},
  // Auto daily credit claim for Qoder & Qoder CN accounts.
  qoderCheckin: false,
  // Daily-done memo for Qoder: { [connectionId]: "YYYY-MM-DD" }
  qoderDailyDone: {},
  // Auto daily check-in for MiniMax Code subscriptions (minimax-code /
  // minimax-code-global; free-pack credits, issue #75). minimax-free is
  // intentionally NOT covered — that line's check-in lives inside CreditDaddy.
  minimaxCheckin: false,
  // Daily-done memo for MiniMax: { [connectionId]: "YYYY-MM-DD" }
  minimaxDailyDone: {},
  // Auto daily check-in for LobsterAI (有道龙虾) connections — the desktop
  // sidebar 每日积分礼 client activity (100 credits/day, status-gated).
  lobsteraiCheckin: false,
  // Daily-done memo for LobsterAI: { [connectionId]: "YYYY-MM-DD" } (UTC+8 day)
  lobsteraiDailyDone: {},
  // Provider-wide channel blocks: { [provider]: { until, lastAt, strikes } }.
  // Set when an upstream answers with a channel-scope error (e.g. CodeBuddy
  // 11128 "unapproved channel"): the failure belongs to the channel, so every
  // account of that provider is paused together instead of being walked one by
  // one (that burst is itself the signal the upstream policy reacts to).
  channelBlocks: {},
};

async function readRaw() {
  const db = await getAdapter();
  const row = db.get(`SELECT data FROM settings WHERE id = 1`);
  return row ? parseJson(row.data, {}) : {};
}

// Merge raw settings with defaults; backward-compat for missing keys
export function mergeWithDefaults(raw) {
  const merged = { ...DEFAULT_SETTINGS, ...(raw || {}) };
  for (const [key, defVal] of Object.entries(DEFAULT_SETTINGS)) {
    if (merged[key] === undefined) {
      if (
        key === "outboundProxyEnabled" &&
        typeof merged.outboundProxyUrl === "string" &&
        merged.outboundProxyUrl.trim()
      ) {
        merged[key] = true;
      } else {
        merged[key] = defVal;
      }
    }
  }
  // 自动优化器是嵌套对象，需要逐字段补齐并校验。
  merged.autoOptimizer = normalizeAutoOptimizer(merged.autoOptimizer);
  // 返回兼容旧设置的完整对象。
  return merged;
}

export async function getSettings() {
  const raw = await readRaw();
  return mergeWithDefaults(raw);
}

// Atomic read-merge-write inside transaction (prevents losing concurrent updates)
export async function updateSettings(updates) {
  const db = await getAdapter();
  let next;
  db.transaction(function () {
    const row = db.get(`SELECT data FROM settings WHERE id = 1`);
    const current = row ? parseJson(row.data, {}) : {};
    // 优化器设置按子字段合并，避免只保存一个开关时丢失其他配置。
    const optimizerPatch = Object.prototype.hasOwnProperty.call(updates, "autoOptimizer")
      ? {
        autoOptimizer: {
          ...(current.autoOptimizer || {}),
          ...(updates.autoOptimizer || {}),
          // 规则数组是完整编辑器状态，提交空数组必须能删除旧规则。
          ...(Array.isArray(updates.autoOptimizer?.rules) ? { rules: updates.autoOptimizer.rules } : {}),
        },
      }
      : {};
    next = { ...current, ...updates, ...optimizerPatch };
    db.run(
      `INSERT INTO settings(id, data) VALUES(1, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data`,
      [stringifyJson(next)],
    );
  });
  return mergeWithDefaults(next);
}

// Atomic read-modify-write inside a transaction: `mutator` receives the current
// raw settings and returns the patch to apply (or null/undefined for no-op).
// Needed when the patch depends on existing values (e.g. one key of an object
// map) — reading via getSettings() first and then passing the whole map to
// updateSettings() would overwrite concurrent writes made in between.
async function mutateSettings(mutator) {
  const db = await getAdapter();
  let next = null;
  let current = null;
  db.transaction(function () {
    const row = db.get(`SELECT data FROM settings WHERE id = 1`);
    current = row ? parseJson(row.data, {}) : {};
    const patch = mutator(current);
    if (!patch) return;
    next = { ...current, ...patch };
    db.run(
      `INSERT INTO settings(id, data) VALUES(1, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data`,
      [stringifyJson(next)],
    );
  });
  return mergeWithDefaults(next || current || {});
}

/**
 * Atomically read-modify-write one top-level settings map key inside the
 * settings transaction — for keys shaped like { [subKey]: {...} } where
 * two callers may update different subKeys concurrently (e.g. per-connection
 * check-in state). The mutator receives a shallow copy of the current map
 * and must return the next map.
 */
export async function mutateSettingsMap(key, mutator) {
  if (typeof key !== "string" || !key || typeof mutator !== "function") {
    throw new TypeError("mutateSettingsMap requires a key and mutator");
  }
  let nextValue;
  await mutateSettings((current) => {
    const map = current[key] && typeof current[key] === "object" && !Array.isArray(current[key]) ? current[key] : {};
    nextValue = mutator({ ...map });
    if (!nextValue || typeof nextValue !== "object" || Array.isArray(nextValue)) {
      throw new TypeError(`mutator for ${key} must return an object`);
    }
    return { [key]: nextValue };
  });
  return nextValue;
}

/**
 * Atomically replace ONE provider's strategy override inside the settings
 * transaction, leaving every other provider's entry untouched.
 *
 * Why this exists: the dashboard saves a strategy by GET-ing the whole
 * `providerStrategies` map, editing its own provider, and PATCH-ing the map
 * back. `updateSettings` merges top-level keys only, so that write REPLACES
 * the map — any provider added by a concurrent tab, a scheduler, or a request
 * that is not in the client's snapshot is silently dropped. Meoo's
 * 「余额优先」 vanished exactly this way (2026-11-26: PS.meoo absent from the DB
 * while the dropdown still showed 小额优先).
 *
 * `override` null/empty removes the provider's entry (back to global defaults).
 */
export async function setProviderStrategyOverride(providerId, override) {
  if (typeof providerId !== "string" || !providerId.trim()) {
    throw new TypeError("setProviderStrategyOverride requires a providerId");
  }
  return mutateSettingsMap("providerStrategies", (map) => {
    const next = { ...map };
    if (override && typeof override === "object" && !Array.isArray(override) && Object.keys(override).length > 0) {
      next[providerId] = override;
    } else {
      delete next[providerId];
    }
    return next;
  });
}

export async function isCloudEnabled() {
  const settings = await getSettings();
  return settings.cloudEnabled === true;
}

/**
 * Read the channel block for one provider (null when absent/expired).
 * A stale entry (window already over) still contributes its `strikes` for
 * escalation bookkeeping, so callers get the raw record and decide.
 */
export async function getChannelBlock(provider) {
  const settings = await getSettings();
  return settings.channelBlocks?.[provider] || null;
}

/**
 * Persist a channel block for a provider. The merge happens inside the
 * transaction (mutateSettings), so two providers tripping their breakers
 * concurrently cannot drop each other's block.
 */
export async function setChannelBlock(provider, block) {
  await mutateSettings((current) => ({
    channelBlocks: { ...(current.channelBlocks || {}), [provider]: block },
  }));
  return block;
}

/** Remove a provider's channel block (called once it has expired/succeeded). */
export async function clearChannelBlock(provider) {
  await mutateSettings((current) => {
    if (!(provider in (current.channelBlocks || {}))) return null;
    const blocks = { ...current.channelBlocks };
    delete blocks[provider];
    return { channelBlocks: blocks };
  });
  return null;
}

export async function getCloudUrl() {
  const settings = await getSettings();
  return (
    settings.cloudUrl ||
    process.env.CLOUD_URL ||
    process.env.NEXT_PUBLIC_CLOUD_URL ||
    ""
  );
}

export async function exportSettings() {
  return await readRaw();
}
