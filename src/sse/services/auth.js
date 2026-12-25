import { getProviderConnections, validateApiKey, updateProviderConnection, getSettings, getProxyPools, getProviderConnectionById } from "@/lib/localDb";
import { resolveConnectionProxyConfig, pickProxyPoolId } from "@/lib/network/connectionProxy";
import { formatRetryAfter, checkFallbackError, isModelLockActive, buildModelLockUpdate, getModelLockUntil, channelBlockRemainingMs, isNeedsReauthCooling, NEEDS_REAUTH_STATUS, MODEL_LOCK_ALL, MODEL_LOCK_PREFIX, extractQuotaResetMs, RISK_CONTROL_NEXT_PROBE_FIELD, RISK_CONTROL_FLAGGED_AT_FIELD, RISK_CONTROL_LAST_PROBE_AT_FIELD, RISK_CONTROL_LAST_PROBE_ERROR_FIELD, RISK_CONTROL_CLEAR_FIELDS } from "open-sse/services/accountFallback.js";
import { MAX_RATE_LIMIT_COOLDOWN_MS, MAX_QUOTA_COOLDOWN_MS, BURST_COOLDOWN_MS, RISK_CONTROL_PROBE_GRACE_MS } from "open-sse/config/errorConfig.js";
import { findResetClock } from "open-sse/utils/quotaResetTime.js";
import { computeCooldownMs, getDefaultCooldownConfig, scopeKindForCategory } from "open-sse/services/errorRouter.js";
import { resolveProviderId, FREE_PROVIDERS } from "@/shared/constants/providers.js";
import { getUsageForProvider } from "open-sse/services/usage.js";
import { extractEarliestPackageExpiry, extractDisplayPackageExpiry } from "open-sse/services/usage/expiryExtractor.js";
import { extractAccountQuotaSignals } from "@/lib/optimizer/accountQuotaSignals.js";
import { recordModelRateLimit } from "open-sse/services/modelRateLimitCooldown.js";
// 账号级停用识别与上游恢复时间解析，避免把账号停用降级为按模型 2 分钟短锁。
import { autoClassifyError, extractResetAtMs, isCapabilityMismatchError } from "open-sse/services/errorSignature.js";
import { getAccountSignalModels, markAccountAvailable, noteAccountRateLimitSignal, recordProviderAccountAvailability } from "./accountSignalScope.js";
import { extractConnectionBalance, extractDailyGrantAndPermanent } from "open-sse/services/usage/balanceExtractor.js";
import { getProviderQuotaCategory, PROVIDER_QUOTA_TYPES } from "open-sse/config/providerCategories.js";
import { selectRelayCarrier } from "open-sse/services/relaySelection.js";
import { getAntigravityQuotaCache, getAntigravityModelQuota, getAntigravityModelFamily } from "./antigravityQuota.js";
import { NEEDS_REAUTH_MESSAGE } from "./tokenRefresh.js";
import { SENSITIVE_PROVIDERS } from "./backgroundTokenRefresh.js";
import { hashApiKey } from "@/lib/db/crypto/apiKeyIdentity.js";
import { errorResponse } from "open-sse/utils/error.js";
import { HTTP_STATUS } from "open-sse/config/runtimeConfig.js";
import { SESSION_ROUND_ROBIN } from "open-sse/config/routingStrategies.js";
import { accountSessions } from "open-sse/services/sessionAffinity.js";
import { resolveRequestLocale, serverTranslate } from "@/i18n/serverTranslate.js";
import { loomyCoreTransportFromPsd } from "./loomyCoreCredential.js";
import * as log from "../utils/logger.js";

// Mutex to prevent race conditions during account selection
let selectionMutex = Promise.resolve();

// In-flight tracking for non-blocking background quota refresh
const _quotaRefreshInFlight = new Set();

const ZONE_EMOJI = {
  green: "🟩",
  yellow: "🟨",
  red: "🟥",
};

/**
 * Zone marker for the selection log.
 *
 * The colour block leads the line, standing in for the logger's ℹ️ marker, and
 * `zone=<word>` stays as the greppable token further along — the block is for
 * the eye scrolling a live tail, the word is for `grep 'zone=red'`. Emitting
 * both in the same field (zone=🟩green) duplicated the colour and read badly.
 */
function zoneMarker(conn) {
  return ZONE_EMOJI[conn?.quotaZone] || "⚪";
}

function formatTimeRemaining(isoDate) {
  if (!isoDate) return "";
  const diffMs = new Date(isoDate).getTime() - Date.now();
  if (diffMs <= 0) return "expired";
  const sec = Math.round(diffMs / 1000);
  const min = Math.floor(sec / 60);
  const hr = Math.floor(min / 60);
  const day = Math.floor(hr / 24);
  if (day >= 1) {
    const remHr = hr % 24;
    return remHr > 0 ? `${day}d ${remHr}h` : `${day}d`;
  }
  if (hr >= 1) {
    const remMin = min % 60;
    return remMin > 0 ? `${hr}h ${remMin}m` : `${hr}h`;
  }
  return `${Math.max(1, min)}m`;
}

/**
 * Concise, human-friendly quota line for selection logs.
 * Tailored by provider type so it highlights what matters without line-wrapping noise:
 *   - Pack assets (CodeBuddy, Qoder): account | pack (remaining%) | expires in
 *   - Rolling buckets (Antigravity): account | family (5h xx%, 7d xx%) | reset in
 */
function quotaTag(conn, providerId, options = {}) {
  if (!conn) return "no-account";
  const idStr = conn.id?.slice(0, 8) || "?";
  const name = conn.name || conn.email || idStr;
  const isPackAsset = ["codebuddy-cn", "codebuddy-intl", "qoder", "qoder-cn"].includes(providerId);
  const pct = (v) => (typeof v === "number" && Number.isFinite(v) ? `${v.toFixed(1)}%` : null);

  if (isPackAsset) {
    const pkg = conn.earliestPackageName || "pack";
    const rem = pct(conn.shortWindowRemaining ?? conn.earliestPackageRemaining);
    const exp = conn.earliestPackageExpiry ? formatTimeRemaining(conn.earliestPackageExpiry) : null;
    const parts = [name];
    if (rem) parts.push(`${pkg} (${rem})`);
    else parts.push(pkg);
    if (exp) parts.push(`exp in ${exp}`);
    return parts.join(" | ");
  }

  if (providerId === "antigravity") {
    const fam = options.family || (conn.earliestPackageName?.includes("claude") || conn.earliestPackageName?.includes("gpt") ? "claude_gpt" : "gemini");
    const s = pct(conn.shortWindowRemaining);
    const l = pct(conn.longWindowRemaining);
    const windows = [];
    if (s) windows.push(`5h ${s}`);
    if (l) windows.push(`7d ${l}`);
    const reset = conn.earliestPackageExpiry ? formatTimeRemaining(conn.earliestPackageExpiry) : null;
    const parts = [name, `${fam} (${windows.join(", ")})`];
    if (reset) parts.push(`reset in ${reset}`);
    return parts.join(" | ");
  }

  const parts = [name];
  if (conn.priority != null) parts.push(`prio=${conn.priority}`);
  return parts.join(" | ");
}

function mostRecentUsedCarrier(ring, exclude) {
  let best = null;
  let bestTime = -Infinity;
  for (const c of ring) {
    if (!c.lastUsedAt || c.id === exclude?.id) continue;
    const t = new Date(c.lastUsedAt).getTime();
    if (Number.isFinite(t) && t > bestTime) {
      bestTime = t;
      best = c;
    }
  }
  return best;
}

// 下一个本地 0 点（毫秒）。daily-grant 烧尽后的 retry-after 锚点 —— 每日赠送
// 按本地日历刷新（与签到/登录积分同一天界），不是 24h 滚动窗口。
export function nextMidnightMs(now = Date.now()) {
  const d = new Date(now);
  d.setHours(24, 0, 0, 0);
  return d.getTime();
}

function dailyGrantUnavailable(connections = [], model = null, excluded = new Set()) {
  const now = Date.now();
  const midnight = nextMidnightMs(now);
  let retryAt = midnight;
  // A funded sibling may simply be cooling down. Wait for all of that
  // account's applicable locks, then choose the first account that can recover.
  // The daily reset is only the fallback when no sibling recovers sooner.
  for (const c of connections) {
    if (c.isActive === false || excluded.has(c.id)) continue;
    if (Number.isFinite(c.dailyGrantRemaining) && c.dailyGrantRemaining <= 0) continue;
    const key = model ? `modelLock_${model}` : MODEL_LOCK_ALL;
    const expiries = [c[key], c[MODEL_LOCK_ALL], isNeedsReauthCooling(c) ? c.needsReauthUntil : null]
      .filter(Boolean).map((value) => new Date(value).getTime())
      .filter((time) => Number.isFinite(time) && time > now);
    if (expiries.length) retryAt = Math.min(retryAt, Math.max(...expiries));
  }
  const retryAfter = new Date(retryAt).toISOString();
  return {
    allRateLimited: true,
    retryAfter,
    retryAfterHuman: formatRetryAfter(retryAfter),
    lastError: retryAt < midnight
      ? "Available daily-grant accounts are cooling down"
      : "All daily grants drained (daily-grant-first policy)",
    lastErrorCode: 429,
  };
}

/**
 * Start delay for one background quota refresh, by queue position. The first
 * scheduled connection fires immediately; each subsequent one is pushed out so
 * a whole-stale fleet does not land on the provider consoles simultaneously —
 * same anti-burst policy as the background token refresh (12 s + jitter for
 * the Google-sensitive set, 1.5 s + 200 ms otherwise, same env knobs so
 * operators tune once). Pure and exported for tests.
 *
 * @param {string} provider
 * @param {number} scheduledIndex 0-based position among the connections this
 *   trigger is actually scheduling (skipped ones don't count)
 * @returns {number} milliseconds to wait before the upstream call
 */
export function quotaRefreshDelayMs(provider, scheduledIndex) {
  if (!Number.isInteger(scheduledIndex) || scheduledIndex <= 0) return 0;
  const baseSensitiveDelay = Number(process.env.BG_REFRESH_GOOGLE_DELAY_MS) || 12_000;
  const baseNormalDelay = Number(process.env.BG_REFRESH_DELAY_MS) || 1_500;
  const isSensitive = SENSITIVE_PROVIDERS.has(provider);
  const base = isSensitive ? baseSensitiveDelay : baseNormalDelay;
  const jitter = isSensitive ? Math.floor(Math.random() * 4000) : 200;
  return scheduledIndex * base + jitter;
}

/**
 * Background quota refresh for the earliest-expiry strategy.
 *
 * Callers skip this entirely while a channel-level breaker is active: the breaker
 * exists because the whole channel is being rejected (e.g. CodeBuddy 11128), so
 * any extra upstream call — even to the billing endpoint — works against letting
 * it clear, and the resulting timestamps would be unusable anyway. The breaker is
 * cleared by a successful chat request, so refresh resumes on its own.
 *
 * Connections are staggered (quotaRefreshDelayMs) rather than all fired at once:
 * every one of these lands on a provider's usage/console endpoint, and a fleet
 * where everything went stale at once used to mean N simultaneous upstream
 * calls per 5-minute window. The in-flight guard is taken at scheduling time,
 * so a queued (not yet fired) connection still cannot be double-scheduled.
 */
function triggerBackgroundQuotaRefresh(connections) {
  const STALE_MS = 5 * 60 * 1000; // 5 minutes stale threshold aligns with dashboard auto-refresh
  const now = Date.now();
  let scheduledIndex = 0;

  for (const conn of connections) {
    if (!conn.id || _quotaRefreshInFlight.has(conn.id)) continue;
    const checkedAt = conn.quotaCheckedAt ? new Date(conn.quotaCheckedAt).getTime() : 0;
    if (now - checkedAt < STALE_MS) continue;

    _quotaRefreshInFlight.add(conn.id);
    const delay = quotaRefreshDelayMs(conn.provider, scheduledIndex);
    scheduledIndex += 1;
    const run = async () => {
      try {
        const proxyConfig = await resolveConnectionProxyConfig(conn.providerSpecificData || {});
        const proxyOptions = {
          connectionProxyEnabled: proxyConfig.connectionProxyEnabled === true,
          connectionProxyUrl: proxyConfig.connectionProxyUrl || "",
          connectionNoProxy: proxyConfig.connectionNoProxy || "",
          vercelRelayUrl: proxyConfig.vercelRelayUrl || "",
        };
        const usage = await getUsageForProvider(conn, proxyOptions);
        const expiryInfo = extractEarliestPackageExpiry(usage);
        // The quota wall's own reading (drained-but-refilling grants included) —
        // persisted as `displayPackageExpiry` so a card's position on a paginated
        // wall matches the countdown printed on it. Relay keeps `expiryInfo`.
        const displayInfo = extractDisplayPackageExpiry(usage);

        // Family-partitioned pools (Antigravity: gemini_* / claude_gpt_*) must be
        // stored per family. A single merged reading lets the LONGEST window of
        // the other family win the "long window" slot — with claude_gpt_weekly
        // at 100% and gemini_weekly at 87%, the stored long came out 100 and the
        // Gemini row reported "long=100%" while its own card showed 87%. The
        // request path reads these columns whenever its in-memory family view
        // misses, so a contaminated column silently overrides the correct one.
        const famPatch = {};
        if (usage?.quotas && conn.provider === "antigravity") {
          for (const family of ["gemini", "claude_gpt"]) {
            const fam = extractEarliestPackageExpiry(usage, { family });
            if (!fam) continue;
            const key = family === "gemini" ? "Gemini" : "ClaudeGpt";
            famPatch[`${key}ShortWindowRemaining`] =
              typeof fam.shortRemainingPct === "number" ? fam.shortRemainingPct : null;
            famPatch[`${key}LongWindowRemaining`] =
              typeof fam.longRemainingPct === "number" ? fam.longRemainingPct : null;
            famPatch[`${key}Zone`] = fam.zone || null;
            famPatch[`${key}PackageExpiry`] = fam.expiry || null;
            famPatch[`${key}PackageName`] = fam.name || null;
          }
        }

        const parsedBalance = extractConnectionBalance(usage);
        const balancePatch = typeof parsedBalance === "number" ? { quotaBalance: parsedBalance } : {};
        // 账号级额度聚合三字段：与 quotaCheckedAt 同一路径一起落库，缺任一字段时 L0 走兜底。
        const quotaSignals = extractAccountQuotaSignals(usage);

        // #Loomy-daily-first: persist the daily-grant / permanent split so the
        // dailyGrantFirst scheduler can rank accounts without a live usage call.
        const grantPair = extractDailyGrantAndPermanent(usage);
        const grantPatch = grantPair
          ? { dailyGrantRemaining: grantPair.dailyRemaining, dailyGrantTotal: grantPair.dailyTotal, permanentBalance: grantPair.permanent }
          : {};

        await updateProviderConnection(conn.id, {
          earliestPackageExpiry: expiryInfo?.expiry || null,
          earliestPackageName: expiryInfo?.name || null,
          // Display-reading twin, persisted for the quota wall only (see
          // expiryExtractor): the wall sorts and the card header count down by
          // this, so a card's position cannot disagree with the number printed on
          // it. Relay keeps ranking on `earliestPackageExpiry`.
          displayPackageExpiry: displayInfo?.expiry || null,
          displayPackageName: displayInfo?.name || null,
          // Live remaining-percentage of the most-constrained bucket — the
          // relay red-zone signal. Undefined when the provider has no
          // percentage quota (relay then degrades to "burn until 429").
          earliestPackageRemaining:
            typeof expiryInfo?.remainingPercentage === "number" ? expiryInfo.remainingPercentage : null,
          // Fire-and-forget quota refresh stays cheap, but it must write the
          // same split the request path reads, or the relay would keep judging
          // on the stale "smallest of every bucket" number.
          shortWindowRemaining:
            typeof expiryInfo?.shortRemainingPct === "number" ? expiryInfo.shortRemainingPct : null,
          longWindowRemaining:
            typeof expiryInfo?.longRemainingPct === "number" ? expiryInfo.longRemainingPct : null,
          quotaZone: expiryInfo?.zone || null,
          shortZone: expiryInfo?.shortZone || null,
          longZone: expiryInfo?.longZone || null,
          quotaWindowSource: expiryInfo?.windowSource || null,
          quotaCheckedAt: new Date().toISOString(),
          // 三字段整体写入，不做部分落库。
          aggregateRemainingRatio: quotaSignals.aggregateRemainingRatio,
          hasRecurringWindow: quotaSignals.hasRecurringWindow,
          creditBalance: quotaSignals.creditBalance,
          ...famPatch,
          ...balancePatch,
          ...grantPatch,
        });
      } catch {
        // Non-blocking, ignore background errors
      } finally {
        _quotaRefreshInFlight.delete(conn.id);
      }
    };
    if (delay > 0) setTimeout(run, delay);
    else void run();
  }
}

/**
 * Invalidate cached package-expiry timestamps so the next account selection
 * refetches them. Called when a channel breaker lifts: the window it covered may
 * have crossed a package boundary, and the earliest-expiry ordering would
 * otherwise rank accounts on stale data (the SWR path only refreshes after
 * STALE_MS, which the breaker could easily have exceeded without noticing).
 *
 * Best-effort: failures are swallowed, the next natural refresh still applies.
 */
export async function invalidateQuotaCache(provider) {
  try {
    const connections = await getProviderConnections({ provider });
    for (const conn of connections) {
      if (!conn?.id) continue;
      await updateProviderConnection(conn.id, { quotaCheckedAt: null });
    }
  } catch {
    // best-effort — never let cache invalidation break a successful request
  }
}


const GITHUB_MONTHLY_USAGE_LIMIT = "you've reached your additional usage limit for your plan";

function githubMonthlyResetMs(status, errorText, provider) {
  if (resolveProviderId(provider) !== "github" || Number(status) !== 402) return null;
  if (!String(errorText || "").toLowerCase().includes(GITHUB_MONTHLY_USAGE_LIMIT)) return null;
  const now = new Date();
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
}

/**
 * Get provider credentials from localDb
 * Filters out unavailable accounts and returns the selected account based on strategy
 * @param {string} provider - Provider name
 * @param {Set<string>|string|null} excludeConnectionIds - Connection ID(s) to exclude (for retry with next account)
 * @param {string|null} model - Model name for per-model rate limit filtering
 */
export async function getProviderCredentials(provider, excludeConnectionIds = null, model = null, options = {}) {
  // Normalize to Set for consistent handling
  const excludeSet = excludeConnectionIds instanceof Set
    ? excludeConnectionIds
    : (excludeConnectionIds ? new Set([excludeConnectionIds]) : new Set());
  const preferredConnectionId = options?.preferredConnectionId || null;
  // 请求侧模型 id（可能带 [1m] 这类上下文标记），用于按账号勾选过滤——
  // 缺省回落到解析后的基础模型 id。
  const requestedModel = options?.requestedModel || model;
  // Acquire mutex to prevent race conditions
  const currentMutex = selectionMutex;
  let resolveMutex;
  selectionMutex = new Promise(resolve => { resolveMutex = resolve; });

  try {
    await currentMutex;

    // Resolve alias to provider ID (e.g., "kc" -> "kilocode")
    const providerId = resolveProviderId(provider);

    // Inject a virtual connection for no-auth free providers (with optional proxy pool from settings)
    // CreditDaddy 网关线（minimax-free / trae-free）在本机回环免密，局域网由 IP 白名单保护、
    // 不校验 key —— 无需建带 key 的连接。仍手动建了连接时优先走真实连接，无连接才落 noAuth 虚拟行
    const isCreditDaddyLine = providerId === "minimax-free" || providerId === "trae-free";
    const hasCdRealConnection = isCreditDaddyLine
      ? (await getProviderConnections({ provider: providerId, isActive: true })).length > 0
      : false;
    if (FREE_PROVIDERS[providerId]?.noAuth && !hasCdRealConnection) {
      const settings = await getSettings();
      // CreditDaddy 主机可配置（本机 127.0.0.1 或局域网 IP），
      // 覆盖注册表 baseUrl 的主机部分；端口固定跟 CreditDaddy daemon（47860 起）
      const cdHost = (settings.zcodeGatewayHost || '').trim();
      const virtualPsd = {};
      if (isCreditDaddyLine) {
        try {
          // 路径按线取：minimax = /gateway/minimax/v1/messages；
          // trae = /gateway/trae/v1/messages
          let gwPath = providerId === 'trae-free'
            ? (settings.traeGatewayPath || '').trim() || '/gateway/trae/v1/messages'
            : (settings.minimaxGatewayPath || '').trim() || '/gateway/minimax/v1/messages';
          const u = new URL(`http://127.0.0.1:47860${gwPath.startsWith('/') ? '' : '/'}${gwPath}`);
          u.hostname = cdHost || '127.0.0.1';
          const port = Number((settings.zcodeGatewayPort || '').trim());
          if (Number.isInteger(port) && port > 0 && port < 65536) u.port = String(port);
          virtualPsd.baseUrl = u.toString();
        } catch { /* 注册表默认兜底 */ }
      }
      const override = (settings.providerStrategies || {})[providerId] || {};
      const strategy = override.rotateStrategy || "none";
      let pickedId = override.proxyPoolId || null;
      if (strategy !== "none") {
        const allPools = await getProxyPools({ isActive: true });
        const poolIds = allPools.filter(p => p.proxyUrl).map(p => p.id);
        pickedId = pickProxyPoolId(poolIds, strategy, providerId);
      }
      const resolvedProxy = await resolveConnectionProxyConfig({ proxyPoolId: pickedId || "" });
      return {
        id: "noauth",
        connectionName: "Public",
        isActive: true,
        accessToken: "public",
        providerSpecificData: {
          ...virtualPsd,
          connectionProxyEnabled: resolvedProxy.connectionProxyEnabled,
          connectionProxyUrl: resolvedProxy.connectionProxyUrl,
          connectionNoProxy: resolvedProxy.connectionNoProxy,
          connectionProxyPoolId: resolvedProxy.proxyPoolId || null,
          vercelRelayUrl: resolvedProxy.vercelRelayUrl || "",
          strictProxy: resolvedProxy.strictProxy === true,
        },
      };
    }

    const connections = await getProviderConnections({ provider: providerId, isActive: true });
    log.debug("AUTH", `${provider} | total connections: ${connections.length}, excludeIds: ${excludeSet.size > 0 ? [...excludeSet].join(",") : "none"}, model: ${model || "any"}`);

    if (connections.length === 0) {
      // A pool disabled by the daily-grant guard is temporarily spent, not
      // missing credentials. Keep reporting its retry time on later requests.
      const settings = await getSettings();
      if (settings.providerStrategies?.[providerId]?.dailyGrantFirst === true) {
        const allConnections = await getProviderConnections({ provider: providerId });
        if (allConnections.some((c) => c.dailyGrantAutoDisabled === true)) {
          return dailyGrantUnavailable();
        }
      }
      log.warn("AUTH", `No credentials for ${provider}`);
      return null;
    }

    // Filter out model-locked and excluded connections
    const isAntigravity = providerId === "antigravity";
    const agQuotaCache = isAntigravity && model ? getAntigravityQuotaCache() : null;
    const availableConnections = connections.filter(c => {
      if (excludeSet.has(c.id)) return false;
      if (isModelLockActive(c, model)) return false;
      // Antigravity: skip if live quota exhausted for this model (family-aware lookup)
      if (isAntigravity && agQuotaCache) {
        const connQuotas = agQuotaCache.get(c.id);
        const quota = getAntigravityModelQuota(connQuotas, model) || connQuotas?.[model];
        if (quota && quota.remainingPercentage <= 0 && quota.resetAt && new Date(quota.resetAt).getTime() > Date.now()) {
          log.info("AG_QUOTA", `${c.id?.slice(0, 8) || "unknown"} | CACHE_BLOCK ${model} — skip upstream until ${quota.resetAt}`);
          return false;
        }
      }
      // Dead refresh token cooling down (needs-reauth). Timed, not permanent:
      // once the cooldown lapses the account is probed again, and a re-auth
      // clears the mark immediately — see accountFallback.isNeedsReauthCooling.
      if (isNeedsReauthCooling(c)) return false;
      // codex：账号勾选了 enabledModels 白名单时，按请求侧 id 过滤——[1m]
      // 变体与普通 id 是两个勾选位，后端会对没勾选长上下文的账号 400
      // （errorConfig 里 codex 专属规则负责换号）。
      const enabled = c.providerSpecificData?.enabledModels;
      if (providerId === "codex" && Array.isArray(enabled) && enabled.length && requestedModel && !enabled.includes(requestedModel)) return false;
      return true;
    });

    log.debug("AUTH", `${provider} | available: ${availableConnections.length}/${connections.length}`);
    connections.forEach(c => {
      const excluded = excludeSet.has(c.id);
      const locked = isModelLockActive(c, model);
      if (excluded || locked) {
        // 所请求模型的重试时间 = 模型锁与全账号锁中更晚失效的那个 —— 过期的
        // modelLock_* 字段是惰性清理的残留，不得遮蔽有效的账号级锁。
        const lockUntil = getModelLockUntil(c, model);
        log.debug("AUTH", `  → ${c.id?.slice(0, 8)} | ${excluded ? "excluded" : ""} ${locked ? `modelLocked(${model}) until ${lockUntil}` : ""}`);
      }
    });

    if (availableConnections.length === 0) {
      // Find earliest lock expiry across all connections for retry timing
      const lockedConns = connections.filter(c => isModelLockActive(c, model));
      // Same for accounts cooling after a dead refresh token — without this a
      // pool of all needs-reauth accounts fell through to the bare
      // "No active credentials" 404, which lies about what is wrong (there ARE
      // credentials; they need re-authorization, and there is a retry time).
      const reauthConns = connections.filter(c => isNeedsReauthCooling(c));
      // Antigravity lazy quota-cache resets participate in retry timing too —
      // a pool of all cache-blocked accounts must report its reset, not null.
      const agExpiries = [];
      if (isAntigravity && model && agQuotaCache) {
        connections.forEach((c) => {
          const connQuotas = agQuotaCache.get(c.id);
          const quota = getAntigravityModelQuota(connQuotas, model) || connQuotas?.[model];
          const resetAt = quota?.resetAt;
          if (resetAt && new Date(resetAt).getTime() > Date.now()) agExpiries.push(resetAt);
        });
      }
      const expiries = [
        ...lockedConns.map(c => getModelLockUntil(c, model)),
        ...reauthConns.map(c => c.needsReauthUntil),
        ...agExpiries,
      ].filter(Boolean);
      const earliest = expiries.sort()[0] || null;
      if (earliest) {
        const earliestConn = lockedConns[0] || reauthConns[0];
        const reauthOnly = lockedConns.length === 0 && reauthConns.length > 0;
        const errText = reauthOnly ? NEEDS_REAUTH_MESSAGE : earliestConn?.lastError;
        log.warn("AUTH", `${provider} | all ${connections.length} accounts ${reauthOnly ? "need re-auth" : "locked"} for ${model || "all"} (${formatRetryAfter(earliest)}) | lastError=${errText?.slice(0, 50)}`);
        return {
          allRateLimited: true,
          retryAfter: earliest,
          retryAfterHuman: formatRetryAfter(earliest),
          lastError: errText || null,
          lastErrorCode: reauthOnly ? 401 : earliestConn?.errorCode || null
        };
      }
      log.warn("AUTH", `${provider} | all ${connections.length} accounts unavailable`);
      return null;
    }

    const settings = await getSettings();
    // Per-provider strategy overrides global setting
    const providerOverride = (settings.providerStrategies || {})[providerId] || {};
    // 余额排序（小额/大额优先）在 PURE_BALANCE 供应商上是一等调度策略，
    // 必须压过全局 fallbackStrategy —— 全局 round-robin 会按 lastUsedAt 重排，
    // 把已经排好的余额序整个丢掉（用户 2026-11-26：Meoo 余额优先不生效）。
    const balanceStrategy = providerOverride.balanceStrategy || null;
    const balanceOrderingActive =
      getProviderQuotaCategory(providerId) === PROVIDER_QUOTA_TYPES.PURE_BALANCE &&
      (balanceStrategy === "lowest-first" || balanceStrategy === "highest-first");
    const strategy = balanceOrderingActive
      ? "fill-first"
      : (providerOverride.fallbackStrategy || settings.fallbackStrategy || "fill-first");
    const earliestExpiryFirst = providerOverride.earliestExpiryFirst === true;
    // #Loomy-daily-first: burn each account's daily gift (use-it-or-lose-it)
    // before touching permanent points. Rank: highest daily-grant remaining
    // first; drained-daily accounts fall to the tail ordered by permanent
    // balance ascending. Schedulable on any provider whose usage exposes the
    // daily/permanent pair (Loomy today). 声明必须在 433 行的背景刷新门之前
    // ——const TDZ 曾把它炸成 ReferenceError（CI regression 8+7 抓到）。
    const dailyGrantFirst = providerOverride.dailyGrantFirst === true;

    // Trigger non-blocking background quota checks if earliest-expiry is active and any account is missing/stale.
    // Skipped during an active channel breaker: the channel is being rejected wholesale (e.g. 11128),
    // so an extra upstream call only works against letting it clear — and a successful chat request
    // clears the breaker, after which this resumes on its own.
    const channelBlockLeftMs = channelBlockRemainingMs(settings.channelBlocks?.[providerId]);
    if (channelBlockLeftMs > 0) {
      // info, not debug: this is the one path that silently skips the refresh,
      // and a stale family column on the row is exactly what it causes.
      log.info("AUTH", `${providerId} | channel blocked (${Math.ceil(channelBlockLeftMs / 1000)}s left) — skipping quota refresh`);
    } else if (dailyGrantFirst || balanceOrderingActive || (earliestExpiryFirst && availableConnections.length > 1)) {
      // 三个快照驱动型调度都要新鲜的配额数据：新登录的账号没有持久化的
      // dailyGrantRemaining/earliestPackageExpiry/quotaBalance，不触发背景刷新就
      // 永远落在 priority 组（#Loomy-daily-first 实测：新号 5000/5000 不参与排序）。
      // 余额优先此前不在这道门里 —— 只有手动刷过配额的号才排得动，从没刷过的号
      // quotaBalance 为 null 全落 priority 尾组，且毫无日志痕迹（2026-11-26）。
      triggerBackgroundQuotaRefresh(availableConnections);
    }

    // If earliestExpiryFirst is enabled, sort available connections so that the account
    // with the nearest future package expiration date is selected first.
    const targetFamily = isAntigravity ? getAntigravityModelFamily(model) : null;
    let poolConnections = availableConnections;
    if (isAntigravity && targetFamily) {
      // Live in-memory cache first (freshest), then the per-family columns the
      // background refresh persists, and only then the merged columns. The
      // merged ones are family-agnostic: with claude_gpt_weekly at 100% and
      // gemini_weekly at 87%, the merged long came out 100 and the Gemini row
      // logged long=100% against a card reading 87%. Falling back to them is
      // still better than nothing, but they must not outrank a family-specific
      // reading.
      const key = targetFamily === "gemini" ? "Gemini" : "ClaudeGpt";
      poolConnections = availableConnections.map((c) => {
        const famExpiry = (() => {
          const connQuotas = agQuotaCache?.get(c.id);
          if (connQuotas) {
            const live = extractEarliestPackageExpiry({ quotas: connQuotas }, { family: targetFamily });
            if (live) return { ...live, source: "cache" };
          }
          const short = c[`${key}ShortWindowRemaining`];
          const long = c[`${key}LongWindowRemaining`];
          if (typeof short === "number" || typeof long === "number") {
            return {
              shortRemainingPct: short ?? null,
              longRemainingPct: long ?? null,
              zone: c[`${key}Zone`] || null,
              expiry: c[`${key}PackageExpiry`] || null,
              name: c[`${key}PackageName`] || null,
              source: "stored",
            };
          }
          return null;
        })();
        if (!famExpiry) return c;
        return {
          ...c,
          shortWindowRemaining: typeof famExpiry.shortRemainingPct === "number" ? famExpiry.shortRemainingPct : c.shortWindowRemaining,
          longWindowRemaining: typeof famExpiry.longRemainingPct === "number" ? famExpiry.longRemainingPct : c.longWindowRemaining,
          quotaZone: famExpiry.zone || c.quotaZone,
          earliestPackageExpiry: famExpiry.expiry || c.earliestPackageExpiry,
          earliestPackageName: famExpiry.name || c.earliestPackageName,
          family: targetFamily,
          familyQuotaSource: famExpiry.source,
        };
      });
    }

    let orderedConnections = poolConnections;
    const quotaCategory = getProviderQuotaCategory(providerId);
    // 排序键语义见 dailyGrantFirst 声明处（ earliestExpiryFirst 旁）。
    const isPackAssetProvider = quotaCategory === PROVIDER_QUOTA_TYPES.PACK_ASSET;
    const isPureBalanceProvider = quotaCategory === PROVIDER_QUOTA_TYPES.PURE_BALANCE;

    if (earliestExpiryFirst && poolConnections.length > 1) {
      const now = Date.now();
      // Two distinct ranking philosophies:
      //
      // 1. Rolling Bucket Providers (Antigravity/Google):
      //    A red account is spent/cooling down and sinks to the end (zoneRank = 1).
      //
      // 2. Pack Asset Providers (CodeBuddy, Qoder):
      //    An account with an expiring pack (e.g. 100 points expiring in 22h) MUST
      //    stay at the top, even if its balance is low — those points must be squeezed
      //    before they expire! Sinking it to the end would let the points rot.
      const zoneRank = (c) => (isPackAssetProvider ? 0 : (c.quotaZone === "red" ? 1 : 0));
      const expiryMs = (c) => (c.earliestPackageExpiry && new Date(c.earliestPackageExpiry).getTime() > now
        ? new Date(c.earliestPackageExpiry).getTime()
        : Infinity);

      orderedConnections = [...poolConnections].sort((a, b) => {
        const z = zoneRank(a) - zoneRank(b);
        if (z !== 0) return z;
        const timeA = expiryMs(a);
        const timeB = expiryMs(b);
        if (timeA !== timeB) return timeA - timeB;
        return (a.priority || 999) - (b.priority || 999);
      });
    } else if (isPureBalanceProvider && (balanceStrategy === "lowest-first" || balanceStrategy === "highest-first") && poolConnections.length > 1) {
      orderedConnections = [...poolConnections].sort((a, b) => {
        const balA = typeof a.quotaBalance === "number" ? a.quotaBalance : null;
        const balB = typeof b.quotaBalance === "number" ? b.quotaBalance : null;

        // A drained account (balance <= 0) is spent: it must sink to the tail in
        // BOTH directions. "Lowest balance first" is a spend-the-smallest-reward
        // rule, not "try the empty one first" — before this, a 0-balance account
        // sorted ahead of everything and every request burned a round on a
        // guaranteed upstream 403 (2026-11-26 live: `balance-lowest-first
        // selected f2b0d6e3 | balance=0`).
        const drainedA = balA !== null && balA <= 0;
        const drainedB = balB !== null && balB <= 0;
        if (drainedA !== drainedB) return drainedA ? 1 : -1;

        // Accounts without known balance sort last (but ahead of drained ones)
        if (balA !== null && balB === null) return -1;
        if (balA === null && balB !== null) return 1;
        if (balA !== null && balB !== null && balA !== balB) {
          return balanceStrategy === "lowest-first" ? balA - balB : balB - balA;
        }
        return (a.priority || 999) - (b.priority || 999);
      });
    } else if (dailyGrantFirst && poolConnections.length > 1) {
      // Daily grant first (Loomy): use-it-or-lose-it 5000/day burns before any
      // permanent point. Accounts with a live daily remaining rank by it
      // descending; drained-daily accounts tail by permanent ascending.
      // Accounts without the daily/permanent pair keep manual priority order
      // between the two groups.
      orderedConnections = [...poolConnections].sort((a, b) => {
        const da = typeof a.dailyGrantRemaining === "number" ? a.dailyGrantRemaining : null;
        const db = typeof b.dailyGrantRemaining === "number" ? b.dailyGrantRemaining : null;
        const hasA = da !== null && da > 0;
        const hasB = db !== null && db > 0;
        // Group 1: live daily grant (descending — biggest gift first)
        if (hasA && hasB && da !== db) return db - da;
        if (hasA !== hasB) return hasA ? -1 : 1;
        // Group 2: drained daily (or unknown) — permanent ascending (odd change first)
        const pa = typeof a.permanentBalance === "number" ? a.permanentBalance : null;
        const pb = typeof b.permanentBalance === "number" ? b.permanentBalance : null;
        if (pa !== null && pb !== null && pa !== pb) return pa - pb;
        return (a.priority || 999) - (b.priority || 999);
      });
    }

    // Daily-grant relay (2026-11-12, 用户拍板「单账号烧穿」)：dailyGrantFirst 的
    // 排序只决定环形优先级，选择必须走 relay —— 否则每次请求按「每日剩余最多」
    // 重排，负载被平摊到所有账号（雨露均沾），每个账号的每日 5000 都烧一半剩一半。
    // 正解 = 单点烧穿：锁住当前账号直到它的每日赠送积分烧到 0，才沿环形 step 到
    // 下一个有每日余量的账号；全部耗尽则暂停至次日。健康谓词与百分比红区
    // 无关 —— Loomy 没有 percent 窗口，「烧完」的判定就是 dailyGrantRemaining <= 0。
    // 健康数据缺失（第一次请求、快照未落）视为健康 —— 绝不因缺数据预切换，
    // 上游 429/锁定仍是兜底。
    const dailyRelayActive = dailyGrantFirst;
    const dailyRelayRing = orderedConnections;
    if (dailyRelayActive) {
      // Exhaustion is an eligibility rule, independent of pool size or the
      // preferred-account pin. Never let the last account spend permanent
      // credits after all its daily points are gone.
      const drained = orderedConnections.filter((c) =>
        Number.isFinite(c.dailyGrantRemaining) && c.dailyGrantRemaining <= 0);
      for (const c of drained) {
        await updateProviderConnection(c.id, { isActive: false, dailyGrantAutoDisabled: true });
        log.info("AUTH", `${provider} | drained account ${c.id?.slice(0, 8)} auto-disabled — reopens at midnight reset`);
      }
      const drainedIds = new Set(drained.map((c) => c.id));
      orderedConnections = orderedConnections.filter((c) => !drainedIds.has(c.id));
      if (orderedConnections.length === 0) return dailyGrantUnavailable(connections, model, excludeSet);
    }

    let connection;
    // Set once a strategy branch has already emitted its own quota line, so the
    // closing "earliest-expiry selected" line below stays a summary for the
    // branches that log nothing (pinned / round-robin / fill-first) instead of
    // repeating the same tag twice for relay and pack-asset picks.
    let quotaLogged = false;
    let commitSession;
    const sessionPlan = strategy === SESSION_ROUND_ROBIN && !dailyRelayActive && !earliestExpiryFirst
      ? accountSessions.plan(providerId, options.routingIdentity, connections.map((c) => c.id))
      : null;
    // Pin to preferred connection if specified and available
    if (preferredConnectionId) {
      connection = orderedConnections.find((c) => c.id === preferredConnectionId);
      if (connection) {
        log.info("AUTH", `${provider} | pinned to ${connection.id?.slice(0, 8)} (${connection.name || connection.email || "unnamed"})`);
      }
    }
    if (connection) {
      // skip strategy
    } else if (earliestExpiryFirst && !dailyRelayActive && orderedConnections.length > 1) {
      // Distinct scheduling philosophy per provider type:
      //
      // 1. Pack Asset Providers (CodeBuddy CN/Intl, Qoder CN/Global):
      //    Accounts hold discrete quota packs (e.g. 100 points expiring in 22h).
      //    When a pack expires, it is permanently lost. The goal is 100% strict
      //    consumption of the soonest-expiring pack right now — never lock into a
      //    single carrier via Relay (which would keep burning 30-day packs on
      //    account 1698 while a 9-day pack on 1697 expires untouched), and never
      //    pre-emptively abandon the final 5% before it expires.
      //
      // 2. Rolling Bucket Providers (Antigravity/Google):
      //    Accounts hold auto-refilling burst/weekly windows (5h/7d). Single-point
      //    dead-burn with forward-only Relay step and 5% red-zone handoff is
      //    critical here to prevent all accounts from synchronizing and draining
      //    simultaneously.
      if (isPackAssetProvider) {
        connection = orderedConnections[0];
        log.info(
          "AUTH",
          `${zoneMarker(connection)} ${provider} | ${quotaTag(connection, providerId, { family: targetFamily })} | #1-pack-first`
        );
        quotaLogged = true;
        await updateProviderConnection(connection.id, { lastUsedAt: new Date().toISOString() });
      } else {
        const relay = selectRelayCarrier(orderedConnections);
        const prevCarrier = relay.stepped ? mostRecentUsedCarrier(orderedConnections, connection) : null;
        connection = relay.connection;
        // Quota tag on every selection, handoff or not. Without it a drained
        // account is only explainable after the fact by re-reading the DB — the
        // old line printed a single `remaining=`, which is exactly the number
        // that hid the short/long split (1698 read 55% while its window was 1.6%).
        log.info("AUTH", `${zoneMarker(connection)} ${provider} | ${quotaTag(connection, providerId, { family: targetFamily })}${relay.stepped ? ` | relay handoff from ${prevCarrier?.id?.slice(0, 8) ?? "?"}` : ""}`);
        quotaLogged = true;
        if (relay.stepped) {
          log.info("AUTH", `${zoneMarker(connection)} ${provider} | relay handoff → ${connection.id?.slice(0, 8)} (${connection.name || connection.email || "unnamed"}) | remaining=${connection.earliestPackageRemaining ?? "?"}%`);
        }
        // Persist the carrier stamp — relay derives "who is carrying" from
        // lastUsedAt, the same field round-robin maintains.
        await updateProviderConnection(connection.id, { lastUsedAt: new Date().toISOString() });
      }
    } else if (dailyRelayActive) {
      // Single-point daily-grant relay: keep the current carrier until its daily
      // gift is burned to 0 (see dailyRelayActive comment above), then step
      // forward along the dailyGrantFirst ring order. The relay derives "who is
      // carrying" from lastUsedAt — same stateless mechanism as earliest-expiry.
      //
      // The exhaustion guard above already removed spent accounts, including
      // a single remaining account. Relay only chooses among eligible carriers.
      // Preserve the original ring for forward-only handoff; spent accounts
      // remain ring positions but can no longer be selected.
      const eligibleIds = new Set(orderedConnections.map((c) => c.id));
      const relay = selectRelayCarrier(dailyRelayRing, { healthOf: (c) => eligibleIds.has(c.id) });
      connection = relay.connection;
      log.info(
        "AUTH",
        `${zoneMarker(connection)} ${provider} | daily ${Number.isFinite(connection.dailyGrantRemaining) ? `${connection.dailyGrantRemaining}/${connection.dailyGrantTotal ?? "?"}` : "?"} · permanent ${connection.permanentBalance ?? "?"} | single-account burn`
      );
      quotaLogged = true;
      // Persist the carrier stamp so subsequent requests keep using this account.
      await updateProviderConnection(connection.id, { lastUsedAt: new Date().toISOString() });
    } else if (sessionPlan) {
      const eligible = new Map(orderedConnections.map((c) => [c.id, c]));
      connection = eligible.get(sessionPlan.order.find((id) => eligible.has(id)));
      if (excludeSet.size === 0) sessionPlan.advance(connection.id);
      commitSession = (ids) => sessionPlan.commit(connection.id, ids);
    } else if (strategy === "round-robin" || strategy === SESSION_ROUND_ROBIN) {
      const stickyLimit = providerOverride.stickyRoundRobinLimit || settings.stickyRoundRobinLimit || 3;

      // Sort by lastUsed (most recent first) to find current candidate
      const byRecency = [...orderedConnections].sort((a, b) => {
        if (!a.lastUsedAt && !b.lastUsedAt) return (a.priority || 999) - (b.priority || 999);
        if (!a.lastUsedAt) return 1;
        if (!b.lastUsedAt) return -1;
        return new Date(b.lastUsedAt) - new Date(a.lastUsedAt);
      });

      const current = byRecency[0];
      const currentCount = current?.consecutiveUseCount || 0;

      if (current && current.lastUsedAt && currentCount < stickyLimit) {
        // Stay with current account
        connection = current;
        // Update lastUsedAt and increment count (await to ensure persistence)
        await updateProviderConnection(connection.id, {
          lastUsedAt: new Date().toISOString(),
          consecutiveUseCount: (connection.consecutiveUseCount || 0) + 1
        });
      } else {
        // Pick the least recently used (excluding current if possible)
        const sortedByOldest = [...orderedConnections].sort((a, b) => {
          if (!a.lastUsedAt && !b.lastUsedAt) return (a.priority || 999) - (b.priority || 999);
          if (!a.lastUsedAt) return -1;
          if (!b.lastUsedAt) return 1;
          return new Date(a.lastUsedAt) - new Date(b.lastUsedAt);
        });

        connection = sortedByOldest[0];

        // Update lastUsedAt and reset count to 1 (await to ensure persistence)
        await updateProviderConnection(connection.id, {
          lastUsedAt: new Date().toISOString(),
          consecutiveUseCount: 1
        });
      }
    } else {
      // Default: fill-first (already sorted by priority or earliest-expiry)
      connection = orderedConnections[0];
    }

    // 余额优先此前一行日志都不打（只有 earliest-expiry/relay/round-robin/pinned
    // 有），用户无法自证生效，只能靠猜。与 earliest-expiry selected 同形状。
    if (balanceOrderingActive && !quotaLogged && connection) {
      const bal = typeof connection.quotaBalance === "number" ? connection.quotaBalance : null;
      const unknown = orderedConnections.filter((c) => typeof c.quotaBalance !== "number").length;
      log.info("AUTH", `${provider} | balance-${balanceStrategy} selected ${connection.id?.slice(0, 8)} (${connection.name || connection.email || "unnamed"}) | balance=${bal ?? "unknown"} | pool=${orderedConnections.length}${unknown > 0 ? ` (${unknown} unknown → priority tail)` : ""}`);
    }

    if (earliestExpiryFirst && !quotaLogged && connection?.earliestPackageExpiry) {
      log.info("AUTH", `${zoneMarker(connection)} ${provider} | earliest-expiry selected ${connection.id?.slice(0, 8)} (${connection.name || connection.email || "unnamed"}) | expires in ${formatRetryAfter(connection.earliestPackageExpiry)} (${connection.earliestPackageName || "package"}) | ${quotaTag(connection, providerId, { family: targetFamily })}`);
    }

    const resolvedProxy = await resolveConnectionProxyConfig(connection.providerSpecificData || {});

    // strictProxy 保持三态:连接上显式设置过(true/false)时透传原值;未设置时
    // undefined,让 chatCore 应用 provider 注册表里的渠道默认(Issue #76,
    // 不可直连渠道默认 strict)。这里不能沿用 resolvedProxy 的布尔强转——
    // 那会把"未设置"和"显式 false"混在一起,渠道默认永远无法生效。
    const rawConnectionStrict = connection.providerSpecificData?.strictProxy;
    const connectionStrictProxy = resolvedProxy.strictProxy === true
      ? true
      : (rawConnectionStrict === true || rawConnectionStrict === false ? rawConnectionStrict : undefined);

    // Loomy 2.0 desktop mints a short-lived Core credential from the website
    // ({session, baseUrl, expiresAt}); users/CD can paste it into the connection
    // as providerSpecificData.loomyCoreSession. 1.x sessions (the normal CD sync
    // shape) are untouched: chat keeps Bearer, models/points keep the `token:`
    // header. Only chat switches — a Core session is NOT a points credential.
    const loomyCore = providerId === "loomy"
      ? loomyCoreTransportFromPsd(connection.providerSpecificData)
      : null;

    return {
      authType: connection.authType,
      apiKey: loomyCore ? loomyCore.token : connection.apiKey,
      accessToken: loomyCore ? loomyCore.token : connection.accessToken,
      ...(loomyCore ? { runtimeTransport: loomyCore.runtimeTransport } : {}),
      refreshToken: connection.refreshToken,
      idToken: connection.idToken,
      expiresAt: connection.expiresAt,
      expiresIn: connection.expiresIn,
      lastRefreshAt: connection.lastRefreshAt,
      projectId: connection.projectId,
      connectionName: connection.displayName || connection.name || connection.email || connection.id,
      copilotToken: connection.providerSpecificData?.copilotToken,
      providerSpecificData: {
        ...(connection.providerSpecificData || {}),
        connectionProxyEnabled: resolvedProxy.connectionProxyEnabled,
        connectionProxyUrl: resolvedProxy.connectionProxyUrl,
        connectionNoProxy: resolvedProxy.connectionNoProxy,
        connectionProxyPoolId: resolvedProxy.proxyPoolId || null,
        vercelRelayUrl: resolvedProxy.vercelRelayUrl || "",
        strictProxy: connectionStrictProxy,
      },
      connectionId: connection.id,
      ...(commitSession ? { commitSession } : {}),
      // Include current status for optimization check
      testStatus: connection.testStatus,
      lastError: connection.lastError,
      // Pass full connection for clearAccountError to read modelLock_* keys
      _connection: connection
    };
  } finally {
    if (resolveMutex) resolveMutex();
  }
}

// 账号锁之外再补一条供应商级冷却：只认明确的限流/并发上限信号。
// - 429：标准限流；
// - operation_in_progress：同一操作还在跑（含 409 与部分 502 包装）；
// - solo_agent_parallel_limit / 991210 / 991502：上游并发额度占满。
// 普通 5xx 只是这一次失败，不代表供应商限流，不能整组跳过。
const PROVIDER_COOLDOWN_SIGNAL_PATTERN =
  /operation[\s_-]*in[\s_-]*progress|already[\s_-]*in[\s_-]*progress|solo_agent_parallel_limit|991210|991502/i;

// 账号级 429 汇总出的供应商冷却上限：quota 的 24h 窗口属于账号，不能原样变成
// 供应商级硬剔除。上游明确给出的供应商级信号（并发上限/操作进行中）不受此限制。
export const PROVIDER_COOLDOWN_FROM_ACCOUNT_MS = 30 * 60 * 1000;

// 突发保护（斜率限流）判定：与引擎 errorRouter 的自动分类同一入口，避免规则漂移。
function isBurstRateLimitFailure(status, errorText) {
  // 归类为 burst_rate_limit 即为突发保护。
  return autoClassifyError({ status, errorText })?.category === "burst_rate_limit";
}

/**
 * 突发保护只写一本账：供应商级短冷却（8s 起，Retry-After 封顶 15s）。
 * 与流内 200 burst 由 errorRouter 写的是同一条记录（同一个冷却表、同一套
 * burst_rate_limit 参数），因此 HTTP 429 burst 与流内 burst 在面板上看到的是
 * 同一个剩余时间。评审 P1-1 之前这里还会经 channelScope 在 channelBlocks 里
 * 另记 60s/10min，同一次失败出现两套互相矛盾的时长。
 * 冷却记录失败不影响主流程（fail-open）。
 */
async function recordBurstProviderCooldown({ provider, model, status, errorText }) {
  try {
    // 无供应商无法落账。
    if (!provider) return null;
    // 与 errorRouter 共用同一份类别参数。
    const config = getDefaultCooldownConfig("burst_rate_limit");
    // 计算基础冷却时长（无上游信号时即 8s）。
    const computed = computeCooldownMs({ category: "burst_rate_limit", extracted: {}, config });
    // 写入供应商级冷却记录。
    return recordModelRateLimit(`${provider}/${model || "*"}`, {
      enabled: true,
      status: Number(status) || 429,
      baseSeconds: config.baseSeconds,
      maxSeconds: config.maxSeconds,
      retryAfterMaxSeconds: config.retryAfterMaxSeconds,
      backoffMultiplier: config.backoffMultiplier,
      // 上游明确给了 Retry-After 时采信，但仍受 15s 封顶。
      respectRetryAfter: true,
      errorText,
      // 供应商整体剔除：突发保护对同渠道所有账号都成立。
      scope: "provider",
      scopeKind: scopeKindForCategory("burst_rate_limit"),
      // 账号层与组合层可能对同一次失败各记一次。
      dedupeMs: 5000,
      fallbackMs: computed.cooldownMs,
    });
  } catch {
    // 冷却记录永远不能影响主流程。
    return null;
  }
}

// 该失败账号之外，同供应商每个账号的可用时间：lockUntilMs 为 0 表示当前就可用。
// dormant 原因（停用/重新授权/每日赠送耗尽）与锁时长无关，等多久都不该放行。
function siblingAvailabilityEntries(connections, failingConnectionId, model) {
  // 当前时间，用于判断账号休眠原因。
  const now = Date.now();
  // 遍历同供应商的其他账号。
  return (Array.isArray(connections) ? connections : [])
    .filter((conn) => conn?.id && conn.id !== failingConnectionId)
    .map((conn) => {
      // 停用、待重新授权或每日赠送耗尽视为休眠。
      const dormant = conn.isActive === false
        || isNeedsReauthCooling(conn, now)
        || (Number.isFinite(conn.dailyGrantRemaining) && conn.dailyGrantRemaining <= 0);
      // 休眠账号无需计算锁到期时间。
      const lockUntil = dormant ? null : getModelLockUntil(conn, model);
      // 输出账号可用性快照条目。
      return {
        connectionId: conn.id,
        disabled: dormant,
        lockedUntilMs: lockUntil ? new Date(lockUntil).getTime() : 0,
      };
    });
}

/**
 * 把一次账号级失败同步到供应商冷却表。
 * - 显式供应商级信号（并发上限/操作进行中）或无模型时写 provider 级整组冷却；
 * - 裸 429 同窗口同模型两个不同账号 → 只写该模型的 modelUntil（不误伤同供应商其他模型）；
 * - 裸 429 同窗口跨模型两个账号 → 说明可能是供应商整体限流，回退 provider 级；
 * - 账号级 429 汇总出的冷却不采信上游 quota 窗口，并压到 30 分钟；
 * - dedupeMs 内同模型同状态码的重复信号不重复计数（组合层已记过一次）。
 */
async function recordProviderCooldown({ provider, connectionId, model, status, errorText, cooldownMs, resetsAtMs, accountDisabled = false }) {
  try {
    // 统一状态码。
    const numericStatus = Number(status) || 0;
    // 无供应商不记录。
    if (!provider) return null;
    // 状态码白名单：429/402/401/403/409/502/503/504 才可能触发供应商冷却。
    const isCooldownStatus = numericStatus === 429 || numericStatus === 402
      || numericStatus === 401 || numericStatus === 403 || numericStatus === 409
      || numericStatus === 502 || numericStatus === 503 || numericStatus === 504;
    // 非白名单状态直接忽略。
    if (!isCooldownStatus) return null;
    // 非 429 必须命中明确并发/限流文本信号；账号停用也视为明确信号。
    const hasSignal = accountDisabled || PROVIDER_COOLDOWN_SIGNAL_PATTERN.test(String(errorText || ""));
    // 非 429 且无信号不记录。
    if (numericStatus !== 429 && !hasSignal) return null;
    // 冷却参数位于 settings.autoOptimizer，根层同名键不生效。
    const optimizerSettings = (await getSettings())?.autoOptimizer || {};
    // 总开关关闭时不写任何冷却状态。
    if (optimizerSettings.rateLimitCooldownEnabled === false) return null;
    // 规范化供应商 ID。
    const providerId = resolveProviderId(provider) || provider;
    // 明确信号直接按供应商冷却；裸 429 需同窗口两个不同账号证明。
    const accountSignalCount = hasSignal ? 0 : noteAccountRateLimitSignal(providerId, connectionId, { model });
    // 裸 429 单账号不升级为供应商级。
    if (!hasSignal && accountSignalCount < 2) return null;
    // 是否为账号级 429 汇总。
    const accountScope = !hasSignal;
    // 窗口内信号覆盖的模型集合：仅同模型聚合才细化到模型级。
    const signalModels = accountScope ? getAccountSignalModels(providerId) : [];
    // 本次模型文本归一。
    const modelText = typeof model === "string" ? model.trim() : "";
    // 同模型聚合（且带模型信息）时只冷却该模型；跨模型/无模型回退 provider 级整组冷却。
    const modelScoped = accountScope && Boolean(modelText) && signalModels.length === 1 && signalModels[0] === modelText;
    // 读取配置的最大冷却秒数，缺省用 30 分钟。
    const configuredMaxSeconds = Number(optimizerSettings.rateLimitMaxSeconds) || PROVIDER_COOLDOWN_FROM_ACCOUNT_MS / 1000;
    // 账号级 429 汇总后的上限压到 30 分钟；账号停用允许按恢复时间最长 24 小时。
    const maxSeconds = accountDisabled
      ? Math.max(configuredMaxSeconds, 24 * 60 * 60)
      : (accountScope ? Math.min(configuredMaxSeconds, PROVIDER_COOLDOWN_FROM_ACCOUNT_MS / 1000) : configuredMaxSeconds);
    // 拿不到明确 reset 时沿用账号锁算出的时长。
    const lockFallbackMs = Number(cooldownMs) > 0 ? cooldownMs : 30000;
    // 写入冷却记录：同模型聚合写 modelUntil，其余写 provider 级整组冷却。
    return recordModelRateLimit(`${providerId}/${model || "*"}`, {
      enabled: true,
      status: numericStatus,
      // 账号停用不采信上游短 Retry-After，避免把长停用截短。
      respectRetryAfter: accountDisabled ? false : (accountScope ? false : optimizerSettings.rateLimitRespectRetryAfter !== false),
      baseSeconds: optimizerSettings.rateLimitBaseSeconds,
      maxSeconds,
      backoffMultiplier: optimizerSettings.rateLimitBackoffMultiplier,
      // 与 settingsRepo 的默认值对齐，不依赖引擎内部兜底。
      allowAllCoolingFallback: optimizerSettings.rateLimitAllowAllCoolingFallback !== false,
      errorText: accountScope ? undefined : errorText,
      // 上游绝对重置时间只在明确供应商级信号下透传；账号停用直接用账号锁时长兜底。
      explicitUntilMs: accountDisabled ? Date.now() + lockFallbackMs : (accountScope ? null : resetsAtMs),
      // 账号级信号压到 30 分钟以内。
      fallbackMs: accountScope
        ? Math.min(lockFallbackMs, PROVIDER_COOLDOWN_FROM_ACCOUNT_MS)
        : lockFallbackMs,
      // 组合层与账号锁可能对同一次 429 各记一次。
      dedupeMs: 5000,
      // 作用域：同模型账号聚合只剔该模型，其余整组剔除。
      scope: modelScoped ? "model" : "provider",
      // 账号锁信号属于账号级：同供应商其他账号可能仍然可用。
      scopeKind: "account",
      // 模型级冷却时显式指定目标模型。
      model: modelScoped ? modelText : undefined,
    });
  } catch {
    // 冷却记录永远不能影响主流程。
    return null;
  }
}

/**
 * Mark account+model as unavailable — locks modelLock_${model} in DB.
 * All errors (429, 401, 5xx, etc.) lock per model, not per account.
 * @param {string} connectionId
 * @param {number} status - HTTP status code from upstream
 * @param {string} errorText
 * @param {string|null} provider
 * @param {string|null} model - The specific model that triggered the error
 * @returns {{ shouldFallback: boolean, cooldownMs: number, channelScope: boolean, providerCooling?: boolean }}
 *   `channelScope: true` means the caller must NOT try sibling accounts — the
 *   error belongs to the channel, not to this account.
 *   `providerCooling: true` 表示突发保护已写入供应商短冷却账本（8–15s 档），
 *   调用方同样不得轮换 sibling，但**不要**再写 channelBlock（那会是第二本账）。
 * @param {object} [options] - `{ unattributed429?: boolean }`：#147 Google 伪
 *   429（WAF 身份识别类）标记。为真时本函数照常锁当前账号（裸 429 命中
 *   backoff 规则，channelScope 仍为 false），并在返回值里透传该标记——调用方
 *   据此做渠道级暂停且绝不轮换 sibling（轮换 burst 正是上游 abuse 判定的信号）。
 */
export async function markAccountUnavailable(connectionId, status, errorText, provider = null, model = null, resetsAtMs = null, options = {}) {
  if (!connectionId || connectionId === "noauth") return { shouldFallback: false, cooldownMs: 0, channelScope: false };
  const connections = await getProviderConnections({ provider });
  const conn = connections.find(c => c.id === connectionId);
  const backoffLevel = conn?.backoffLevel || 0;

  // GitHub premium-request exhaustion is account-wide until the next UTC month.
  const githubResetAtMs = githubMonthlyResetMs(status, errorText, provider);

  // Provider-specific precise cooldown (e.g. codex usage_limit_reached resets_at) overrides backoff
  let shouldFallback, cooldownMs, newBackoffLevel, channelScope = false, accountScope = false, riskControl = false;
  if (githubResetAtMs) {
    shouldFallback = true;
    cooldownMs = githubResetAtMs - Date.now();
    newBackoffLevel = 0;
  } else if (resetsAtMs && resetsAtMs > Date.now()) {
    shouldFallback = true;
    // Which ceiling applies depends on WHAT the clock is, not on where it came
    // from. A Google quota window (Antigravity's per-model 5h/7d bucket) is the
    // account's real reset and sits hours out; a generic retryAfter is a
    // per-minute hint. Both arrive here as a bare `resetsAtMs`, so capping
    // unconditionally at 30min is what made the dashboard row count down "19m"
    // while the upstream message said "Resets in 31h44m43s" — the lock expired
    // long before the quota did, and every expiry bought another wasted 429.
    // MAX_QUOTA_COOLDOWN_MS exists for exactly this case (see errorConfig.js).
    const quotaWindowMs = extractQuotaResetMs(errorText);
    const cap = quotaWindowMs !== null ? MAX_QUOTA_COOLDOWN_MS : MAX_RATE_LIMIT_COOLDOWN_MS;
    cooldownMs = Math.min(resetsAtMs - Date.now(), cap);
    newBackoffLevel = 0;
  } else if (isCapabilityMismatchError(status, errorText)) {
    // 能力不匹配（纯文本模型收到图片/PDF 等）：请求与模型不匹配，账号本身健康。
    // 不能按 404 的 account-scoped 规则锁账号，否则下一次请求仍会撞同一个模型并刷新锁。
    shouldFallback = false;
    cooldownMs = 0;
    newBackoffLevel = 0;
    channelScope = false;
  } else {
    ({ shouldFallback, cooldownMs, newBackoffLevel, channelScope, accountScope = false, riskControl = false } = checkFallbackError(status, errorText, backoffLevel, resolveProviderId(provider)));
  }
  // 账号级停用识别：统一升级为整账号锁并按上游恢复时间冷却（1 小时起，24 小时封顶）。
  const accountDisabledClass = autoClassifyError({ status, errorText });
  // 是否命中账号停用类错误。
  // 引擎 errorConfig 已明确标记 riskControl 的错误（如小浣熊 200109）走专属的
  // 账号级风控冷却 + 恢复探针语义，不能再被通用的「账号停用」分类覆盖成 1 小时。
  const accountDisabled = !riskControl && accountDisabledClass?.category === "account_disabled";
  // 命中时覆盖按状态码算出的短冷却与模型级作用域。
  if (accountDisabled) {
    // 必须切换到下一个账号/成员。
    shouldFallback = true;
    // 账号停用不是渠道级错误。
    channelScope = false;
    // 尝试从文案中解析上游给出的恢复时间。
    const resetAt = extractResetAtMs({ rawText: typeof errorText === "string" ? errorText : "" });
    // 当前时间戳。
    const now = Date.now();
    // 有未来恢复时间时按剩余时长，封顶 24 小时；无则用 1 小时兜底。
    const resetMs = resetAt > now ? Math.min(resetAt - now, 24 * 60 * 60 * 1000) : 60 * 60 * 1000;
    // 至少 1 小时，避免短信号反复重试撞停用账号。
    cooldownMs = Math.max(60 * 60 * 1000, resetMs);
    // 账号级冷却不使用退避级别。
    newBackoffLevel = 0;
  }
  // 同一次失败既锁账号，也沉淀供应商级冷却：前置过滤需要整供应商限流信号。
  // 放在 shouldFallback 早退之前：409 operation_in_progress 不算账号锁，但仍是供应商级信号。
  const providerId = provider ? (resolveProviderId(provider) || provider) : null;
  // 记录其他账号的可用性快照，供“是否还有可用 sibling”判断。
  if (providerId) {
    // 写入同供应商其他账号的可用性。
    recordProviderAccountAvailability(providerId, siblingAvailabilityEntries(connections, connectionId, model));
  }
  // 突发保护（斜率限流）：只写供应商短冷却这一本账（8s 起、Retry-After 封顶 15s），
  // 与流内 200 burst 由 errorRouter 写的是同一条记录。评审 P1-1 之前 burst 还带
  // channelScope，会额外在 channelBlocks 里记 60s/10min，同一次失败出现两套时长；
  // 这里不锁账号（burst 不是这个账号的额度/故障），也不再落 channelBlock。
  if (shouldFallback && isBurstRateLimitFailure(status, errorText)) {
    const burst = await recordBurstProviderCooldown({ provider: providerId, model, status, errorText });
    // 连接上只留解释文案，不写 modelLock_*：sibling 账号不该被这次失败连坐。
    const burstReason = typeof errorText === "string" ? errorText.slice(0, 500) : "Provider error";
    await updateProviderConnection(connectionId, {
      lastError: burstReason,
      errorCode: status,
      lastErrorAt: new Date().toISOString(),
    });
    // 冷却时长以实际落账为准，落账失败时回退到 8s 基础档。
    const burstCooldownMs = Number(burst?.cooldownMs) > 0 ? Number(burst.cooldownMs) : BURST_COOLDOWN_MS;
    log.warn("AUTH", `${providerId || provider} | burst protection cooling ${Math.round(burstCooldownMs / 1000)}s (provider ledger)`);
    if (provider && status && burstReason) {
      console.error(`❌ ${provider} [${status}]: ${burstReason}`);
    }
    return { shouldFallback: true, cooldownMs: burstCooldownMs, channelScope: false, providerCooling: true };
  }
  // 同步写入供应商级冷却；裸 429 单账号不会升级。
  await recordProviderCooldown({ provider: providerId, connectionId, model, status, errorText, cooldownMs, resetsAtMs, accountDisabled });
  if (!shouldFallback) return { shouldFallback: false, cooldownMs: 0, channelScope: false };

  // #147：Google 伪 429 标记透传。当前账号照常锁（下面走 backoff 路径），
  // 调用方据标记做渠道暂停且不得轮换 sibling。
  const unattributed = options?.unattributed429 === true;

  // Channel-scope failures are not this account's fault: do NOT lock the account
  // (the caller sets a provider-wide block instead, so a later request is not
  // rejected by a stale per-account lock the channel never justified). The error
  // is still recorded on the connection so the dashboard row can explain the
  // failure instead of looking silently broken.
  if (channelScope) {
    const reason = typeof errorText === "string" ? errorText.slice(0, 500) : "Provider error";
    await updateProviderConnection(connectionId, {
      lastError: reason,
      errorCode: status,
      lastErrorAt: new Date().toISOString(),
    });
    if (provider && status && reason) {
      console.error(`❌ ${provider} [${status}]: ${reason}`);
    }
    return { shouldFallback: true, cooldownMs, channelScope: true };
  }

  // Keep enough of the upstream text for the UI to extract reset info and verification URLs.
  // Verification URLs (e.g. Google VALIDATION_REQUIRED) can easily exceed 600 characters.
  const reason = typeof errorText === "string" ? errorText.slice(0, 1000) : "Provider error";
  // 账号停用属于整账号状态，写账号级锁而不是仅锁触发模型。
  const lockModel = githubResetAtMs || accountScope || accountDisabled ? null : model;
  const nowMs = Date.now();
  const riskUpdate = {};
  if (riskControl) {
    const probeAtMs = nowMs + cooldownMs;
    // Keep modelLock___all just past the probe due time so the background
    // probe (not an impatient user request) owns the single recovery attempt.
    cooldownMs += RISK_CONTROL_PROBE_GRACE_MS;
    riskUpdate[RISK_CONTROL_NEXT_PROBE_FIELD] = new Date(probeAtMs).toISOString();
    riskUpdate[RISK_CONTROL_FLAGGED_AT_FIELD] = conn?.[RISK_CONTROL_FLAGGED_AT_FIELD] || new Date(nowMs).toISOString();
    riskUpdate[RISK_CONTROL_LAST_PROBE_AT_FIELD] = null;
    riskUpdate[RISK_CONTROL_LAST_PROBE_ERROR_FIELD] = null;
  }
  const lockUpdate = buildModelLockUpdate(lockModel, cooldownMs);

  // The account-level testStatus is only honest for an ACCOUNT-wide lock.
  // Writing it alongside a per-model lock is what made one model's 429 paint
  // the whole connection as "unavailable" (issue #46): the quota is bucketed
  // per model and selection only ever consulted modelLock_<model>, so every
  // sibling model kept serving while the row said the account was dead.
  //
  // lastError / errorCode / lastErrorAt are still written unconditionally —
  // the row renders them (translateQuotaError, extractAccountsVerificationUrl),
  // and they are what explains WHY a model is locked. Only the boolean that
  // claims "this whole account is down" becomes conditional.
  const isAccountLock = Object.keys(lockUpdate)[0] === MODEL_LOCK_ALL;

  await updateProviderConnection(connectionId, {
    ...lockUpdate,
    ...riskUpdate,
    ...(isAccountLock ? { testStatus: "unavailable" } : {}),
    lastError: reason,
    errorCode: status,
    lastErrorAt: new Date().toISOString(),
    backoffLevel: newBackoffLevel ?? backoffLevel
  });

  const lockKey = Object.keys(lockUpdate)[0];
  const connName = conn?.displayName || conn?.name || conn?.email || connectionId.slice(0, 8);
  log.warn("AUTH", `${connName} locked ${lockKey} for ${Math.round(cooldownMs / 1000)}s [${status}]`);

  if (provider && status && reason) {
    console.error(`❌ ${provider} [${status}]: ${reason}`);
  }

  return { shouldFallback: true, cooldownMs, channelScope: false, unattributed429: unattributed };
}

/**
 * Clear account error status on successful request.
 * - Clears modelLock_${model} (the model that just succeeded)
 * - Lazy-cleans any other expired modelLock_* keys
 * - Resets error state only if no active locks remain
 * @param {string} connectionId
 * @param {object} currentConnection - credentials object (has _connection) or raw connection
 * @param {string|null} model - model that succeeded
 */
export async function clearAccountError(connectionId, currentConnection, model = null) {
  if (!connectionId || connectionId === "noauth") return;
  const conn = currentConnection._connection || currentConnection;
  // 一次真实成功证明该账号可用：刷新可用性快照，避免前置过滤把它当成永久锁死。
  markAccountAvailable(conn.provider ? (resolveProviderId(conn.provider) || conn.provider) : "", connectionId);
  const now = Date.now();
  const allLockKeys = Object.keys(conn).filter(k => k.startsWith("modelLock_"));

  if (!conn.testStatus && !conn.lastError && allLockKeys.length === 0) return;

  // Keys to clear: current model's lock + all expired locks
  const keysToClear = allLockKeys.filter(k => {
    if (model && k === `modelLock_${model}`) return true; // succeeded model
    if (model && k === "modelLock___all") return true;    // account-level lock
    const expiry = conn[k];
    return expiry && new Date(expiry).getTime() <= now;   // expired
  });

  if (keysToClear.length === 0 && conn.testStatus !== "unavailable" && !conn.lastError) return;

  // Check if any active locks remain after clearing
  const remainingActiveLocks = allLockKeys.filter(k => {
    if (keysToClear.includes(k)) return false;
    const expiry = conn[k];
    return expiry && new Date(expiry).getTime() > now;
  });

  const clearObj = Object.fromEntries(keysToClear.map(k => [k, null]));

  // Only reset error state if no active locks remain
  if (remainingActiveLocks.length === 0) {
    Object.assign(clearObj, RISK_CONTROL_CLEAR_FIELDS);
    // "needs-reauth" is not a request-scoped error: it says the refresh token is
    // dead, and one successful request on a still-valid access token does not
    // revive it. Keep the mark (and the reason text that explains it) until a
    // successful refresh / re-auth / credential test writes testStatus again —
    // those are the events that prove the credentials work.
    const keepNeedsReauth = conn.testStatus === NEEDS_REAUTH_STATUS;
    Object.assign(clearObj, keepNeedsReauth
      ? { backoffLevel: 0 }
      : {
        testStatus: "active",
        lastError: null,
        errorCode: null,
        lastErrorAt: null,
        backoffLevel: 0
      });
  }

  await updateProviderConnection(connectionId, clearObj);
}

/**
 * Extract API key from request headers
 */
export function extractApiKey(request) {
  // Check Authorization header first
  const authHeader = request.headers.get("Authorization");
  if (authHeader?.startsWith("Bearer ")) {
    return authHeader.slice(7);
  }

  // Check Anthropic x-api-key header
  const xApiKey = request.headers.get("x-api-key");
  if (xApiKey) {
    return xApiKey;
  }

  return null;
}

/**
 * Validate API key (optional - for local use can skip)
 */
export async function isValidApiKey(apiKey) {
  if (!apiKey) return false;
  return await validateApiKey(apiKey);
}

/**
 * Per-key daily token quota (the apiKeys.dailyTokenLimit column).
 *
 * Returns null to allow the request, or a ready-to-return 429 Response when the
 * key has already consumed its daily allowance (prompt+completion, reset at
 * server-local midnight — the same boundary `localStartOfDayIso()` gives the
 * dashboard "today" numbers, so quota and usage read one clock).
 *
 * Master switch: settings.dailyTokenLimitEnabled (default true). Turning it off
 * stops enforcement without touching any per-key limit value, so flipping it
 * back on restores every cap exactly as configured.
 *
 * Deliberately NOT folded into validateApiKey/dashboardGuard: the boolean
 * shape there is a frozen contract, and the quota follows the KEY, not the
 * requireApiKey setting — a key-carrying caller is metered even when the
 * gateway doesn't demand keys at all (loopback/CLI traffic carries no key and
 * lands in the unkeyed "local-no-key" usage bucket, so it is never metered —
 * by design).
 *
 * A refusal is recorded in usageHistory (status "rate_limited", 0 tokens) so
 * the dashboard Requests/logs show it — same reason accepted requests get a
 * row, a silently-dropped one is invisible to debugging. 0 tokens keeps it
 * from feeding the very counter it refuses on.
 *
 * The 429 body is localized server-side (the client i18n runtime never sees
 * an API error body): locale comes from the dashboard's `locale` cookie when
 * the caller shares the origin, else Accept-Language, else English.
 *
 * Fail-open: any lookup/aggregation error logs a warning and allows the
 * request. This is a guardrail, not authentication — a DB hiccup must not
 * take the gateway down. Overshoot is also accepted by design: usage lands
 * AFTER the upstream completes, so one in-flight request can finish over the
 * cap; the next one is refused.
 *
 * DB access is dynamic-imported on purpose: auth.js is covered by tests that
 * `vi.mock("@/lib/localDb")` with partial factories, and a new static named
 * import there would break every one of them (apiKeysRepo.js uses the same
 * precedent internally).
 */
export async function checkApiKeyDailyLimit(apiKey, { request, model } = {}) {
  if (!apiKey) return null;

  let record = null;
  let used = 0;
  try {
    const { getApiKeyByKey, sumApiKeyTokensSince, localStartOfDayIso, getSettings } = await import("@/lib/localDb");
    const settings = await getSettings();
    if (settings?.dailyTokenLimitEnabled === false) return null;
    record = await getApiKeyByKey(apiKey);
    if (!record?.dailyTokenLimit) return null;
    used = await sumApiKeyTokensSince(hashApiKey(apiKey), localStartOfDayIso());
    if (used < record.dailyTokenLimit) return null;
  } catch (e) {
    log.warn("AUTH", `Daily token limit check failed (allowing request): ${e.message}`);
    return null;
  }

  // Seconds until the next local midnight — same boundary as the SUM cutoff,
  // so the header and the actual reset moment always agree.
  const next = new Date();
  next.setHours(24, 0, 0, 0);
  const retryAfterSec = Math.max(1, Math.ceil((next.getTime() - Date.now()) / 1000));
  const h = Math.floor(retryAfterSec / 3600);
  const m = Math.floor((retryAfterSec % 3600) / 60);
  const resetStr = `${h ? `${h}h ` : ""}${m}m`;

  // Refusals land in usageHistory like every other terminal request outcome,
  // otherwise the logs show a gap exactly where the user is debugging one.
  // Zero tokens on purpose: a refusal must not consume the quota it enforces.
  // The requestDetails row feeds the dashboard Requests/Details tab and
  // self-gates on the observability setting (no-op when that is off).
  // Own try/catch: a logging failure must never swallow the 429 itself.
  try {
    const { saveRequestUsage, saveRequestDetail } = await import("@/lib/db/index.js");
    const { randomUUID } = await import("node:crypto");
    const timestamp = new Date().toISOString();
    await saveRequestUsage({
      provider: null,
      model: model || "unknown",
      tokens: { prompt_tokens: 0, completion_tokens: 0 },
      apiKey,
      endpoint: request ? (() => { try { return new URL(request.url).pathname; } catch { return null; } })() : null,
      status: "rate_limited",
      usageKey: randomUUID(),
      meta: { dailyLimitExceeded: true, limit: record.dailyTokenLimit, used },
    });
    await saveRequestDetail({
      id: `${timestamp}-${randomUUID().slice(0, 6)}-rate-limited`,
      timestamp,
      provider: null,
      model: model || "unknown",
      status: "rate_limited",
      latency: { ttft: 0, total: 0 },
      tokens: { prompt_tokens: 0, completion_tokens: 0 },
      request: { rejected: "dailyTokenLimit", keyName: record.name || "unnamed" },
      response: { error: "Daily token limit exceeded", status: HTTP_STATUS.RATE_LIMITED },
    });
  } catch (e) {
    log.warn("AUTH", `Daily limit refusal not logged: ${e.message}`);
  }

  const locale = resolveRequestLocale(request);
  const message = serverTranslate(locale, 'Daily token limit exceeded for API key "{name}" (used {used} / {limit} today). Resets in {reset}.')
    .replace("{name}", record.name || "unnamed")
    .replace("{used}", used.toLocaleString("en-US"))
    .replace("{limit}", record.dailyTokenLimit.toLocaleString("en-US"))
    .replace("{reset}", resetStr);
  return errorResponse(HTTP_STATUS.RATE_LIMITED, message, { "retry-after": String(retryAfterSec) });
}

/**
 * Check if the requested model or combo is allowed by the API key's whitelist.
 * Returns null to allow, or a 403 Response when access is denied.
 */
export async function checkApiKeyModelAccess(apiKey, modelStr) {
  if (!apiKey || !modelStr) return null;

  try {
    const { getApiKeyByKey } = await import("@/lib/localDb");
    const record = await getApiKeyByKey(apiKey);
    if (!record) return null;

    const allowedModels = record.allowedModels;
    const allowedCombos = record.allowedCombos;

    // Both whitelists absent/empty -> unrestricted access
    if ((!allowedModels || allowedModels.length === 0) && (!allowedCombos || allowedCombos.length === 0)) {
      return null;
    }

    const { getComboModels } = await import("./model.js");
    const comboModels = await getComboModels(modelStr);
    const isCombo = Boolean(comboModels && comboModels.length > 0);

    if (isCombo) {
      if (allowedCombos && allowedCombos.length > 0) {
        const comboAllowed = allowedCombos.some(
          (c) => c.toLowerCase() === modelStr.toLowerCase()
        );
        if (!comboAllowed) {
          return errorResponse(
            HTTP_STATUS.FORBIDDEN,
            `Combo "${modelStr}" is not allowed for this API key.`,
            { "x-router-error": "model_not_allowed" }
          );
        }
      }
      return null;
    }

    // Single model check
    if (allowedModels && allowedModels.length > 0) {
      const { matchPattern } = await import("open-sse/providers/pricing.js");
      const modelLower = modelStr.toLowerCase();
      const modelAllowed = allowedModels.some((allowed) => {
        const allowedLower = allowed.toLowerCase();
        if (allowedLower === modelLower) return true;
        // Support wildcards, e.g. "anthropic/*" or "*claude*"
        if (allowedLower.includes("*")) {
          return matchPattern(allowedLower, modelLower);
        }
        // Support vendor-stripped matching e.g. "openai/gpt-4o" vs "gpt-4o"
        if (modelLower.includes("/") && modelLower.split("/").pop() === allowedLower) {
          return true;
        }
        return false;
      });

      if (!modelAllowed) {
        return errorResponse(
          HTTP_STATUS.FORBIDDEN,
          `Model "${modelStr}" is not allowed for this API key.`,
          { "x-router-error": "model_not_allowed" }
        );
      }
    }

    return null;
  } catch (e) {
    log.warn("AUTH", `API key model access check failed (allowing request): ${e.message}`);
    return null;
  }
}

/**
 * Release a 429-limited connection once a fresh usage read proves its quota is
 * back (reset or bought outside 10Router). Only 429 locks are touched: 401/403,
 * needs-reauth and soft failures stay put. A new 429 landing during the read
 * wins — the lock is not clobbered by a stale usage answer.
 *
 * @param {string} connectionId
 * @param {object} usage - result of getUsageForProvider
 * @param {number} readStartedAt - ms timestamp taken before the usage read
 * @returns {Promise<boolean>} true when at least one lock was cleared
 */
const RATE_LIMIT_STATUS = 429;

// Claude's model-specific weekly windows (e.g. weekly fable (7d)). A lock on
// claude-fable-* maps to "weekly fable (7d)"; sonnet/opus/haiku map to
// "weekly sonnet (7d)" etc. when present. Returns true only when the window
// actually shows capacity — an exhausted model window must keep its lock.
function isClaudeUsageAvailable(usage, model) {
  const quotas = usage?.quotas;
  if (!quotas) return false;
  if (model == null) {
    return hasQuotaCapacity(quotas);
  }
  const lower = String(model).toLowerCase();
  const MODEL_WINDOW = {
    "fable": "weekly fable (7d)",
    "sonnet": "weekly sonnet (7d)",
    "opus": "weekly opus (7d)",
    "haiku": "weekly haiku (7d)",
  };
  for (const [fragment, windowName] of Object.entries(MODEL_WINDOW)) {
    if (lower.includes(fragment)) {
      const w = quotas[windowName];
      if (w) return getWindowRemainingPercent(w) > 0; // present: capacity decides
      // No model-specific window for this family — the general weekly window
      // covers it, not the sibling family's exhausted window.
      const general = quotas["weekly (7d)"] || quotas["session (5h)"];
      return general ? getWindowRemainingPercent(general) > 0 : hasQuotaCapacity(quotas);
    }
  }
  return hasQuotaCapacity(quotas);
}

function getWindowRemainingPercent(window) {
  if (!window || typeof window !== "object" || window.unlimited) return null;
  if (typeof window.remainingPercentage === "number") return window.remainingPercentage;
  const total = Number(window.total);
  const used = Number(window.used);
  if (total > 0 && Number.isFinite(used)) return ((total - used) / total) * 100;
  return null;
}

/** True only when at least one measured window and none is exhausted. */
function hasQuotaCapacity(quotas) {
  const measured = Object.values(quotas || {}).map(getWindowRemainingPercent).filter((v) => v !== null);
  return measured.length > 0 && measured.every((v) => v > 0);
}

// CodeBuddy CN / INTL 的 usage.quotas 是月包/积分资源包余额——它证明的是
// 「包还有钱」，不是「频率限流桶已放行」：上游 429 的窗口由服务端按模型
// 独立计（CodeBuddy INTL 转发 Google 模型原文 "usage exceeds frequency
// limit … your usage will reset at 2026-12-22 23:36:08 UTC+8"），包余额
// 与它无关。NAS 实测：usage 每 10 分钟一轮刷新，每次都「有余额」→ 把
// 20 分钟后的频率限流锁提前解掉 → 下一轮请求立刻再撞 429，全天 46 次
// `locked … 1800s [429]` + 34 次 `released 1 429 lock(s)` 的误解锁循环。
// 所以 CodeBuddy 的 429 锁只由两条放行路径释放：
//   (a) 锁自然过期（activeLocks 里没有它，走 stale 清理）；
//   (b) 上游自己说重置时间已过（lastError 里的 "will reset at …" 墙钟）。
// 其余错误（402 欠费、403 风控、401 过期）的恢复不在此函数范围内——errorCode
// 不是 429 就直接不进这段，不受影响。
const CODEBUDDY_FREQUENCY_PROVIDERS = new Set(["codebuddy-cn", "codebuddy-intl"]);

/**
 * Whether the upstream reset clock recorded on `conn.lastError` is already
 * past. CodeBuddy frequency-limit locks carry "usage will reset at 2026-12-22
 * 23:36:08 UTC+8" in their message; once that moment has passed the bucket is
 * free and the lock may be released ahead of its (capped) expiry.
 */
function isCodeBuddyResetClockPast(conn, now) {
  const resetClock = findResetClock(conn?.lastError || "");
  return resetClock !== null && resetClock.epochMs <= now;
}

/**
 * Whether the fresh usage read proves the limit behind this lock key is free.
 * Claude's model-specific weekly windows are matched by lock key; other
 * providers use their normal quota objects (Codex carries limitReached).
 */
function isLockReleasedByUsage(provider, usage, lockKey, conn = null, now = Date.now()) {
  if (provider === "codex") return usage.limitReached === false;
  if (provider === "claude") {
    const model = lockKey === MODEL_LOCK_ALL ? null : lockKey.slice(MODEL_LOCK_PREFIX.length);
    return isClaudeUsageAvailable(usage, model);
  }
  // CodeBuddy: the package balance says nothing about the frequency bucket —
  // only an already-past upstream reset clock releases the lock early.
  if (CODEBUDDY_FREQUENCY_PROVIDERS.has(provider)) {
    return isCodeBuddyResetClockPast(conn, now);
  }
  return hasQuotaCapacity(usage.quotas);
}

export async function releaseRateLimitFromUsage(connectionId, usage, readStartedAt) {
  if (!usage?.quotas || usage.message) return false;
  // Re-read: a fresh 429 may have landed while the usage call was in flight.
  const conn = await getProviderConnectionById(connectionId);
  if (!conn || Number(conn.errorCode) !== RATE_LIMIT_STATUS) return false;
  if (new Date(conn.lastErrorAt).getTime() > readStartedAt) return false;

  const now = Date.now();
  const lockKeys = Object.keys(conn).filter((k) => k.startsWith(MODEL_LOCK_PREFIX) && conn[k]);
  const activeLocks = lockKeys.filter((k) => new Date(conn[k]).getTime() > now);
  const isCodeBuddy = CODEBUDDY_FREQUENCY_PROVIDERS.has(conn.provider);
  let released;
  if (activeLocks.length) {
    released = activeLocks.filter((k) => isLockReleasedByUsage(conn.provider, usage, k, conn, now));
    if (released.length === 0) return false;
  } else {
    // Locks already expired but the 429 status stayed: clear it only when the
    // usage read actually proves capacity (CodeBuddy: only once the reset
    // clock upstream named has passed).
    if (isCodeBuddy) {
      if (!isCodeBuddyResetClockPast(conn, now)) return false;
    } else if (!isLockReleasedByUsage(conn.provider, usage, MODEL_LOCK_ALL, conn, now)) {
      return false;
    }
    released = [];
  }

  const update = Object.fromEntries(lockKeys
    .filter((k) => released.includes(k) || !activeLocks.includes(k))
    .map((k) => [k, null]));
  if (released.length === activeLocks.length) {
    Object.assign(update, { testStatus: "active", lastError: null, errorCode: null, lastErrorAt: null, backoffLevel: 0 });
  }
  await updateProviderConnection(conn.id, update);
  log.info("AUTH", `${conn.provider} | usage shows quota available, released ${released.length || "stale"} 429 lock(s) for ${conn.id?.slice(0, 8)}`);
  return true;
}

