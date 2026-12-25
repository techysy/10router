import { getAdapter } from "../driver.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";

const DEFAULT_MITM_ROUTER_BASE = "http://localhost:20128";
const DEFAULT_HEADROOM_URL = process.env.HEADROOM_URL || "http://localhost:8787";

const DEFAULT_SETTINGS = {
  cloudEnabled: false,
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
  // Experimental: auto campaign-reward claim for ZCode CN accounts (no-CAPTCHA
  // direct path only; captcha-gated claims are marked need_captcha for manual
  // completion in the official ZCode client or CreditDaddy).
  zcodeCampaignClaim: false,
  // Daily-done memo for ZCode CN campaign pass: { [connectionId]: "YYYY-MM-DD" }
  zcodeCampaignDone: {},
  // Experimental: auto daily check-in for CodeBuddy International accounts
  // (codebuddy.ai / workbuddy.ai). Independent from the CN toggle — the two
  // sides run separate campaigns on separate credit pools.
  codeBuddyIntlCheckin: false,
  // Daily-done memo for the intl pass: { [connectionId]: "YYYY-MM-DD" }
  codeBuddyIntlDailyDone: {},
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
  // Auto daily check-in for Loomy 2.0 connections (status-gated via
  // auth/points-summary → daily-check-in).
  loomyCheckin: false,
  // Daily-done memo for Loomy: { [connectionId]: "YYYY-MM-DD" } (UTC+8 day)
  loomyDailyDone: {},
  // Provider-wide channel blocks: { [provider]: { until, lastAt, strikes } }.
  // Set when an upstream answers with a channel-scope error (e.g. CodeBuddy
  // 11128 "unapproved channel"): the failure belongs to the channel, so every
  // account of that provider is paused together instead of being walked one by
  // one (that burst is itself the signal the upstream policy reacts to).
  channelBlocks: {},
  // Experimental: redacted CodeBuddy 11128 request-shape diagnostic log (see
  // open-sse/utils/cbRequestShape.js). Off by default; env DEBUG_CB_REQUEST_SHAPE=1
  // also enables it. Hot-switchable from the Experimental page (no restart).
  debugCbRequestShape: false,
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
    next = { ...current, ...updates };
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

/**
 * Atomically replace ONE combo's strategy override inside the settings
 * transaction, leaving every other combo's entry untouched (mirrors
 * setProviderStrategyOverride so concurrent dashboard edits never clobber).
 * Pass null / empty object to delete the entry (back to global default).
 */
export async function setComboStrategyOverride(comboName, override) {
  if (typeof comboName !== "string" || !comboName.trim()) {
    throw new TypeError("setComboStrategyOverride requires a comboName");
  }
  return mutateSettingsMap("comboStrategies", (map) => {
    const next = { ...map };
    if (override && typeof override === "object" && !Array.isArray(override) && Object.keys(override).length > 0) {
      next[comboName] = override;
    } else {
      delete next[comboName];
    }
    return next;
  });
}

/**
 * Atomically rename a combo's key in settings.comboStrategies when the combo
 * itself is renamed (prevents losing routerModel / fusion / sticky overrides).
 */
export async function renameComboStrategyKey(oldName, newName) {
  if (!oldName || !newName || oldName === newName) return null;
  return mutateSettingsMap("comboStrategies", (map) => {
    if (!Object.prototype.hasOwnProperty.call(map, oldName)) return map;
    const next = { ...map };
    if (!Object.prototype.hasOwnProperty.call(next, newName)) {
      next[newName] = next[oldName];
    }
    delete next[oldName];
    return next;
  });
}

/**
 * Remove a deleted combo's id from settings.comboCardOrder (prevents stale ids).
 */
export async function removeComboFromCardOrder(comboId) {
  if (!comboId) return null;
  return mutateSettings((current) => {
    const order = Array.isArray(current.comboCardOrder) ? current.comboCardOrder : [];
    const next = order.filter((id) => id !== comboId);
    if (next.length === order.length) return null;
    return { comboCardOrder: next };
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
