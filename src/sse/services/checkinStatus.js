// Unified daily check-in status ledger & snapshot builder.
//
// Why this exists: each scheduler historically only persisted a
// `settings.*DailyDone` map (`{ connId: "YYYY-MM-DD" }`), which tells you
// "done today" and nothing else — no failure reason, no credits earned, no
// timestamp, no `no-activity` or `need_captcha` distinction. Only 3 of the 10
// modules (QuWork, LobsterAI, Xiaohuanxiong) kept per-connection outcome rows.
//
// This module adds a single compact `settings.checkinLastResults` map
// (`{ [itemKey]: { [connId]: { day, status, claimedAmount, message, at } } }`)
// written once per tick (fail-open, serialized in-process, zero credentials)
// and merges it with legacy `*DailyDone` / `*LastClaim` fields so existing
// installs show accurate status immediately on upgrade.

import { isNeedsReauthCooling } from "open-sse/services/accountFallback.js";
import { maskPhoneAccount } from "../../shared/utils/maskPhone.js";

const BEIJING_OFFSET_MS = 8 * 3600 * 1000;
const MAX_MESSAGE_LEN = 160;
const MAX_RESULT_AGE_DAYS = 14;

export function localDayKey(nowMs = Date.now()) {
  const d = new Date(nowMs);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function beijingDayKey(nowMs = Date.now()) {
  return new Date(nowMs + BEIJING_OFFSET_MS).toISOString().slice(0, 10);
}

// Qoder 业务日以每天 10:00 (UTC+8) 为界，对齐 CreditDaddy DAY_REFRESH_HOUR_UTC8.qoder = 10。
export function qoderDayKey(nowMs = Date.now()) {
  return new Date(nowMs + (8 - 10) * 3600 * 1000).toISOString().slice(0, 10);
}

/**
 * Metadata for every check-in / credit-claim automation shown on the
 * Experimental page (daily cards + CodeBuddy CN compensation standalone).
 */
export const CHECKIN_ITEMS = [
  {
    key: "minimax",
    label: "MiniMax Code",
    settingKey: "minimaxCheckin",
    doneKey: "minimaxDailyDone",
    providers: ["minimax-code", "minimax-code-global"],
    slice: "sign-in",
    dayKey: localDayKey,
  },
  {
    key: "trae",
    label: "Trae CN",
    settingKey: "traeCheckin",
    doneKey: "traeDailyDone",
    providers: ["trae-cn", "trae"],
    slice: "sign-in",
    dayKey: localDayKey,
  },
  {
    key: "autoclaw",
    label: "AutoClaw",
    settingKey: "autoclawCheckin",
    doneKey: "autoclawDailyDone",
    providers: ["autoclaw", "autoclaw-cn"],
    slice: "sign-in",
    dayKey: beijingDayKey,
  },
  {
    key: "lingxi",
    label: "Lingxi",
    settingKey: "lingxiCheckin",
    doneKey: "lingxiDailyDone",
    providers: ["lingxi"],
    slice: "sign-in",
    dayKey: localDayKey,
  },
  {
    key: "quwork",
    label: "QuWork",
    settingKey: "quworkCheckin",
    doneKey: "quworkDailyDone",
    providers: ["quwork"],
    slice: "sign-in",
    dayKey: beijingDayKey,
    legacyPsdKey: "quworkLastClaim",
  },
  {
    key: "lobsterai",
    label: "LobsterAI",
    settingKey: "lobsteraiCheckin",
    doneKey: "lobsteraiDailyDone",
    providers: ["lobsterai"],
    slice: "sign-in",
    dayKey: beijingDayKey,
    legacyPsdKey: "lobsteraiLastCheckin",
  },
  {
    key: "codebuddy-cn",
    label: "CodeBuddy CN",
    settingKey: "codeBuddyCheckin",
    doneKey: "codeBuddyDailyDone",
    providers: ["codebuddy-cn"],
    slice: "sign-in",
    dayKey: localDayKey,
  },
  {
    key: "codebuddy-intl",
    label: "CodeBuddy Intl",
    settingKey: "codeBuddyIntlCheckin",
    doneKey: "codeBuddyIntlDailyDone",
    providers: ["codebuddy-intl"],
    slice: "sign-in",
    dayKey: localDayKey,
  },
  {
    key: "meoo",
    label: "Meoo",
    settingKey: "meooCheckin",
    doneKey: "meooDailyDone",
    providers: ["meoo"],
    slice: "granted",
    dayKey: beijingDayKey,
  },
  {
    key: "qoder",
    label: "Qoder",
    settingKey: "qoderCheckin",
    doneKey: "qoderDailyDone",
    providers: ["qoder", "qoder-cn"],
    slice: "sign-in",
    dayKey: qoderDayKey,
  },
  {
    key: "xiaohuanxiong",
    label: "Xiaohuanxiong",
    settingKey: "xiaohuanxiongCheckin",
    doneKey: "xiaohuanxiongDailyDone",
    providers: ["xiaohuanxiong"],
    slice: "sign-in",
    dayKey: beijingDayKey,
    legacyPsdKey: "xiaohuanxiongLastClaim",
  },
  {
    key: "loomy",
    label: "Loomy",
    settingKey: "loomyCheckin",
    doneKey: "loomyDailyDone",
    providers: ["loomy"],
    slice: "sign-in",
    dayKey: beijingDayKey,
    legacyPsdKey: "loomyLastClaim",
  },
  {
    key: "phanthycode",
    label: "PhanthyCode",
    settingKey: "phanthycodeCheckin",
    preserveDailyGrant: true,
    providers: ["phanthycode"],
    slice: "sign-in",
    dayKey: beijingDayKey,
  },
  {
    key: "codebuddy-cn-compensation",
    label: "CodeBuddy CN compensation",
    settingKey: "codeBuddyCompensation",
    doneKey: "codeBuddyCompensationDone",
    providers: ["codebuddy-cn"],
    slice: "standalone",
    dayKey: localDayKey,
  },
];

export const CHECKIN_ITEM_MAP = new Map(CHECKIN_ITEMS.map((item) => [item.key, item]));

export function normalizeCheckinStatus(raw) {
  const s = String(raw || "").toLowerCase().trim();
  if (s === "checked-in" || s === "claimed") return "checked-in";
  if (s === "already" || s === "done") return "already";
  if (s === "no-activity" || s === "unavailable" || s === "none") return "no-activity";
  if (s === "need_captcha" || s === "captcha_unavailable") return "need_captcha";
  if (s === "wechat_required") return "wechat_required";
  return "failed";
}

function sanitizeMessage(msg) {
  if (msg == null) return "";
  const clean = String(msg).replace(/\s+/g, " ").trim();
  return clean.length > MAX_MESSAGE_LEN ? `${clean.slice(0, MAX_MESSAGE_LEN - 1)}…` : clean;
}

function pruneOldEntries(map, nowMs = Date.now()) {
  const cutoffMs = nowMs - MAX_RESULT_AGE_DAYS * 86400 * 1000;
  const out = {};
  for (const [itemKey, byConn] of Object.entries(map || {})) {
    if (!byConn || typeof byConn !== "object" || Array.isArray(byConn)) continue;
    const kept = {};
    for (const [connId, entry] of Object.entries(byConn)) {
      if (!entry || typeof entry !== "object") continue;
      const atMs = Date.parse(entry.at || "");
      if (Number.isFinite(atMs) && atMs < cutoffMs) continue;
      kept[connId] = entry;
    }
    if (Object.keys(kept).length > 0) out[itemKey] = kept;
  }
  return out;
}

// Serialize writes so two schedulers ticking together don't clobber each other's
// entries inside `settings.checkinLastResults`.
let writeChain = Promise.resolve();

/**
 * Persist a batch of per-connection results for one check-in item.
 * Fail-open: never throws, never stores credentials.
 *
 * @param {string} itemKey
 * @param {Record<string, {status?:string, outcome?:string, claimedAmount?:number, message?:string, error?:string, day?:string, at?:string}>} updates
 * @param {number} [nowMs]
 */
export async function recordCheckinResults(itemKey, updates, nowMs = Date.now()) {
  const item = CHECKIN_ITEM_MAP.get(itemKey);
  if (!item || !updates || typeof updates !== "object") return false;
  const entries = Object.entries(updates).filter(([id, val]) => id && val && typeof val === "object");
  if (entries.length === 0) return false;

  const task = async () => {
    try {
      const { getSettings, updateSettings } = await import("../../lib/localDb.js");
      const settings = (await getSettings()) || {};
      const current =
        settings.checkinLastResults && typeof settings.checkinLastResults === "object" && !Array.isArray(settings.checkinLastResults)
          ? settings.checkinLastResults
          : {};
      const pruned = pruneOldEntries(current, nowMs);
      const bucket = { ...(pruned[itemKey] || {}) };
      const today = item.dayKey(nowMs);
      const nowIso = new Date(nowMs).toISOString();

      let changed = false;
      for (const [connId, raw] of entries) {
        const status = normalizeCheckinStatus(raw.status ?? raw.outcome);
        const day = typeof raw.day === "string" && raw.day ? raw.day : today;
        // Quota reads can observe the same grant as the scheduler. Keep the
        // original amount and timestamp even on a later retry or failed read.
        const previous = bucket[connId];
        if (item.preserveDailyGrant && previous) {
          if (previous.day > day) continue;
          if (previous.day === day) {
            if (previous.status === "checked-in") continue;
            if (previous.status === "already" && status !== "checked-in") continue;
          }
        }
        changed = true;
        const amount = Number(raw.claimedAmount ?? raw.creditsGranted ?? raw.points ?? raw.delta ?? 0);
        bucket[connId] = {
          day,
          status,
          claimedAmount: Number.isFinite(amount) && amount > 0 ? amount : 0,
          message: sanitizeMessage(raw.message || raw.error || ""),
          at: typeof raw.at === "string" && raw.at ? raw.at : nowIso,
        };
      }

      if (!changed) return true;
      pruned[itemKey] = bucket;
      await updateSettings({ checkinLastResults: pruned });
      return true;
    } catch {
      return false;
    }
  };

  const next = writeChain.then(task, task);
  writeChain = next.catch(() => {});
  return next;
}

function accountDisplayName(conn) {
  const raw = conn.name || conn.displayName || conn.email || `${String(conn.id || "?").slice(0, 8)}…`;
  return maskPhoneAccount(String(raw));
}

function pickLatestRecord(item, conn, savedBucket, legacyEntry) {
  const saved = savedBucket && typeof savedBucket[conn.id] === "object" ? savedBucket[conn.id] : null;
  if (!legacyEntry) return saved;
  if (!saved) {
    return {
      day: legacyEntry.day || "",
      status: normalizeCheckinStatus(legacyEntry.outcome ?? legacyEntry.status),
      claimedAmount: Number(legacyEntry.creditsGranted ?? legacyEntry.points ?? 0) || 0,
      message: sanitizeMessage(legacyEntry.message || ""),
      at: legacyEntry.at || null,
    };
  }
  const savedMs = Date.parse(saved.at || "");
  const legacyMs = Date.parse(legacyEntry.at || "");
  if (Number.isFinite(legacyMs) && (!Number.isFinite(savedMs) || legacyMs > savedMs)) {
    return {
      day: legacyEntry.day || saved.day,
      status: normalizeCheckinStatus(legacyEntry.outcome ?? legacyEntry.status),
      claimedAmount: Number(legacyEntry.creditsGranted ?? legacyEntry.points ?? 0) || 0,
      message: sanitizeMessage(legacyEntry.message || ""),
      at: legacyEntry.at || null,
    };
  }
  return saved;
}

/**
 * Pure snapshot builder — safe for unit tests and API responses (never returns
 * tokens, cookies, API keys, or raw providerSpecificData).
 */
export function buildCheckinStatusSnapshot({
  settings = {},
  connections = [],
  eligiblePredicates = {},
  nowMs = Date.now(),
} = {}) {
  const allConns = Array.isArray(connections) ? connections : [];
  const lastResultsRoot =
    settings?.checkinLastResults && typeof settings.checkinLastResults === "object" && !Array.isArray(settings.checkinLastResults)
      ? settings.checkinLastResults
      : {};

  const items = CHECKIN_ITEMS.map((item) => {
    const today = item.dayKey(nowMs);
    const enabled = settings?.[item.settingKey] === true;
    const doneRaw = item.doneKey && settings?.[item.doneKey];
    const doneMap = doneRaw && typeof doneRaw === "object" && !Array.isArray(doneRaw) ? doneRaw : {};
    const savedBucket = lastResultsRoot[item.key];
    const predicate = eligiblePredicates[item.key];

    const matching = allConns.filter((c) => {
      if (!c) return false;
      if (typeof predicate === "function") return predicate(c);
      return item.providers.includes(c.provider) && !c.external;
    });

    // If a connection is eligible except for needs-reauth cooling, still show
    // it under "cooling" so the user sees why it isn't claiming instead of it
    // silently disappearing from the dashboard.
    const coolingExtra = typeof predicate === "function"
      ? allConns.filter((c) => {
          if (!c || !item.providers.includes(c.provider) || c.external) return false;
          if (!isNeedsReauthCooling(c, nowMs) || matching.some((m) => m.id === c.id)) return false;
          return true;
        })
      : [];

    const combined = [...matching, ...coolingExtra];

    const counts = {
      total: combined.length,
      disabled: 0,
      checkedIn: 0,
      already: 0,
      pending: 0,
      failed: 0,
      needCaptcha: 0,
      noActivity: 0,
      wechatRequired: 0,
      cooling: 0,
    };

    let claimedToday = 0;
    let lastRunAt = null;

    const accounts = combined.map((conn) => {
      const isDisabled = conn.isActive === false;
      const cooling = isNeedsReauthCooling(conn, nowMs);
      const legacy = item.legacyPsdKey ? conn.providerSpecificData?.[item.legacyPsdKey] : null;
      const record = pickLatestRecord(item, conn, savedBucket, legacy);

      if (record?.at && (!lastRunAt || Date.parse(record.at) > Date.parse(lastRunAt))) {
        lastRunAt = record.at;
      }

      let status = "pending";
      let amount = 0;
      let message = "";
      let at = record?.at || null;
      const recordIsToday = record?.day === today;
      const xhxClaim =
        item.key === "xiaohuanxiong" ? conn.providerSpecificData?.xiaohuanxiongClaimState : null;
      const xhxClaimToday = Boolean(xhxClaim && xhxClaim.businessDate === today && xhxClaim.status);

      if (cooling) {
        status = "cooling";
        message = conn.lastError ? sanitizeMessage(conn.lastError) : "";
        counts.cooling += 1;
      } else if (recordIsToday) {
        status = record.status;
        amount = Number(record.claimedAmount) || 0;
        message = record.message || "";
        // 小浣熊以上游 setting_info 权威状态为准：官网手动领过后直接翻正为已领
        if (xhxClaimToday && xhxClaim.status === "claimed" && status !== "checked-in" && status !== "already") {
          status = "already";
          message = "今日积分已领取";
          at = xhxClaim.at || at;
        }
        // Loomy 资格限制/风控拒绝不属于凭证失效或接口报错，降为中性态避免长期误报红警
        if (item.key === "loomy" && status === "failed" && /暂不满足领取条件/.test(message)) {
          status = "no-activity";
        }
      } else if (xhxClaimToday && xhxClaim.status === "claimed") {
        status = "already";
        message = "今日积分已领取";
        at = xhxClaim.at || at;
      } else if (item.key !== "xiaohuanxiong" && doneMap[conn.id] === today) {
        // 小浣熊不单独采信 doneMap（旧版曾把 need_captcha 写入 xiaohuanxiongDailyDone）
        status = "already";
      }

      if (!cooling) {
        if (status === "checked-in") {
          counts.checkedIn += 1;
          claimedToday += amount;
        } else if (status === "already") {
          counts.already += 1;
        } else if (status === "failed") {
          counts.failed += 1;
        } else if (status === "need_captcha") {
          counts.needCaptcha += 1;
        } else if (status === "no-activity") {
          counts.noActivity += 1;
        } else if (status === "wechat_required") {
          counts.wechatRequired += 1;
        } else {
          counts.pending += 1;
        }
      }

      if (isDisabled) counts.disabled += 1;

      return {
        id: conn.id,
        name: accountDisplayName(conn),
        provider: conn.provider,
        isActive: !isDisabled,
        needsReauthCooling: cooling,
        status,
        claimedAmount: amount,
        message,
        at,
        lastDay: record?.day || null,
        lastStatus: record && !recordIsToday ? record.status : null,
      };
    });

    // Sort attention-needing rows first, then pending, then completed.
    const ORDER = {
      failed: 0,
      need_captcha: 1,
      cooling: 2,
      wechat_required: 3,
      pending: 4,
      "no-activity": 5,
      "checked-in": 6,
      already: 7,
    };
    accounts.sort((a, b) => (ORDER[a.status] ?? 9) - (ORDER[b.status] ?? 9) || a.name.localeCompare(b.name));

    return {
      key: item.key,
      label: item.label,
      settingKey: item.settingKey,
      slice: item.slice,
      providers: item.providers,
      enabled,
      today,
      counts,
      claimedToday,
      lastRunAt,
      accounts,
    };
  });

  // Top summary counts the daily cards; KPI totals count enabled automations
  // only so auto-off channels (e.g. stopped trae/qoder) do not inflate pending
  // or failure alerts. Auto-off account count is exposed separately.
  const dailyItems = items.filter((i) => i.slice !== "standalone");
  const enabledDailyItems = dailyItems.filter((i) => i.enabled);
  const autoOffAccounts = dailyItems
    .filter((i) => !i.enabled)
    .reduce((sum, it) => sum + (it.counts.total || 0), 0);
  let lastRunAt = null;
  const summary = {
    totalItems: dailyItems.length,
    enabledItems: enabledDailyItems.length,
    autoOffAccounts,
    totalAccounts: 0,
    disabledAccounts: 0,
    checkedIn: 0,
    already: 0,
    pending: 0,
    failed: 0,
    needCaptcha: 0,
    noActivity: 0,
    wechatRequired: 0,
    cooling: 0,
    totalClaimedToday: 0,
    lastRunAt: null,
  };

  for (const it of dailyItems) {
    if (it.lastRunAt && (!lastRunAt || Date.parse(it.lastRunAt) > Date.parse(lastRunAt))) {
      lastRunAt = it.lastRunAt;
    }
    if (!it.enabled) continue;
    summary.totalAccounts += it.counts.total;
    summary.disabledAccounts += it.counts.disabled;
    summary.checkedIn += it.counts.checkedIn;
    summary.already += it.counts.already;
    summary.pending += it.counts.pending;
    summary.failed += it.counts.failed;
    summary.needCaptcha += it.counts.needCaptcha;
    summary.noActivity += it.counts.noActivity;
    summary.wechatRequired += it.counts.wechatRequired;
    summary.cooling += it.counts.cooling;
    summary.totalClaimedToday += it.claimedToday;
  }
  summary.lastRunAt = lastRunAt;

  return {
    generatedAt: new Date(nowMs).toISOString(),
    summary,
    items,
  };
}

/**
 * Load live settings + connections and produce the full status snapshot using
 * each scheduler's real eligibility predicate.
 */
export async function getCheckinStatusSnapshot(nowMs = Date.now()) {
  const [
    { getSettings, getProviderConnections },
    minimaxMod,
    traeMod,
    autoclawMod,
    lingxiMod,
    quworkMod,
    lobsteraiMod,
    codebuddyMod,
    meooMod,
    qoderMod,
    xhxMod,
    loomyMod,
    phanthycodeMod,
  ] = await Promise.all([
    import("../../lib/localDb.js"),
    import("./minimaxCheckin.js"),
    import("./traeCheckin.js"),
    import("./autoclawCheckin.js"),
    import("./lingxiCheckin.js"),
    import("./quworkCheckin.js"),
    import("./lobsteraiCheckin.js"),
    import("./codebuddyCheckin.js"),
    import("./meooCheckin.js"),
    import("./qoderCheckin.js"),
    import("./xiaohuanxiongCheckin.js"),
    import("./loomyCheckin.js"),
    import("./phanthycodeCheckin.js"),
  ]);

  const [settings, connections] = await Promise.all([
    getSettings().catch(() => ({})),
    getProviderConnections().catch(() => []),
  ]);

  const eligiblePredicates = {
    minimax: minimaxMod.isEligibleMinimaxConnection,
    trae: traeMod.isEligibleTraeConnection,
    autoclaw: autoclawMod.isEligibleAutoclawConnection,
    lingxi: lingxiMod.isEligibleLingxiConnection,
    quwork: quworkMod.isEligibleQuworkConnection,
    lobsterai: lobsteraiMod.isEligibleLobsterAIConnection,
    "codebuddy-cn": codebuddyMod.isEligibleCbcnConnection,
    "codebuddy-intl": codebuddyMod.isEligibleCbIntlConnection,
    meoo: meooMod.isEligibleMeooConnection,
    qoder: qoderMod.isEligibleQoderConnection,
    xiaohuanxiong: xhxMod.isEligibleXiaohuanxiongConnection,
    loomy: loomyMod.isEligibleLoomyConnection,
    phanthycode: phanthycodeMod.isEligiblePhanthyCodeConnection,
    "codebuddy-cn-compensation": codebuddyMod.isEligibleCbcnConnection,
  };

  return buildCheckinStatusSnapshot({ settings, connections, eligiblePredicates, nowMs });
}
