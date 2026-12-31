// Ensure proxyFetch is loaded to patch globalThis.fetch
import "open-sse/index.js";

import {
  fetchMeooIdentity,
  fetchMeooPoints,
  getMeooControlKey,
} from "open-sse/services/meooAk.js";
import { refreshAndUpdateCredentials } from "../route.js";

const REREAD_DELAY_MS = 2000;
const REREAD_ATTEMPTS = 3; // first re-read + up to 2 retries

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Same credential priority as the usage handler: OAuth access token
// first, then the stored control key. Never logged, never returned.
function pickCredential(connection) {
  if (typeof connection?.accessToken === "string" && connection.accessToken.trim()) {
    return connection.accessToken.trim();
  }
  return getMeooControlKey(connection || {});
}

/**
 * Core claim routine, shared by the HTTP route and the auto-claim scheduler
 * (sse/services/meooCheckin.js): baseline ledger read → login-equivalent
 * action → re-read with settle retries → ledger-delta verdict.
 *
 * @param {object} connection - a meoo provider connection row (fresh from DB)
 * @param {object|null} proxyOptions
 * @returns {Promise<{claimed:boolean, delta:number, balance:number|null, message:string}>}
 */
export async function claimMeooDailyPoints(connection, proxyOptions = null) {
  let credential = pickCredential(connection);
  if (!credential) {
    return {
      claimed: false,
      delta: 0,
      balance: null,
      message:
        "当前连接没有可用的 Meoo 控制面凭证（OAuth 登录或粘贴的控制面 Key），无法触发每日登录积分。",
    };
  }

  // ① Baseline ledger read — the delta is measured across the action.
  let before;
  try {
    before = await fetchMeooPoints(credential, { proxyOptions });
  } catch (error) {
    return {
      claimed: false,
      delta: 0,
      balance: null,
      message: `读取积分账面失败：${error.message}`,
    };
  }
  if (!before || typeof before.totalGranted !== "number") {
    return {
      claimed: false,
      delta: 0,
      balance: typeof before?.availableBalance === "number" ? before.availableBalance : null,
      message: "Meoo 未返回积分账面数据，无法核验领取结果。",
    };
  }

  // ② Login-equivalent action.
  if (connection.refreshToken) {
    // OAuth: force one refresh. Best effort — a failed refresh leaves
    // the stored credential in place and the re-read below arbitrates.
    try {
      ({ connection } = await refreshAndUpdateCredentials(connection, true, proxyOptions));
      credential = pickCredential(connection) || credential;
    } catch {
      // Keep the pre-refresh credential; the ledger delta decides.
    }
  } else {
    // Paste-key: one authenticated identity read with the control key.
    // Best effort — a scoped key may refuse identity; the re-read
    // below arbitrates either way.
    try {
      await fetchMeooIdentity(credential, { proxyOptions });
    } catch {
      // Identity is the trigger touch, not the verdict.
    }
  }

  // ③ Re-read the ledger, retrying briefly while a grant settles.
  let after = before;
  for (let attempt = 0; attempt < REREAD_ATTEMPTS; attempt++) {
    if (attempt > 0) await sleep(REREAD_DELAY_MS);
    try {
      after = await fetchMeooPoints(credential, { proxyOptions });
    } catch {
      break;
    }
    if (typeof after?.totalGranted === "number" && after.totalGranted > before.totalGranted) {
      break;
    }
  }

  // ④ Verdict from the ledger, not from the action's apparent success.
  const delta =
    typeof after?.totalGranted === "number" ? after.totalGranted - before.totalGranted : 0;
  const balance =
    typeof after?.availableBalance === "number"
      ? after.availableBalance
      : before.availableBalance;

  if (delta > 0) {
    return {
      claimed: true,
      delta,
      balance,
      message: `已领取每日登录积分 +${delta}`,
    };
  }
  return {
    claimed: false,
    delta: 0,
    balance,
    message: "今日可能已领取，或该权益需在 meoo.com 网页登录触发",
  };
}

/**
 * POST /api/usage/[connectionId]/meoo-daily-claim — 2026-12-31 已随 Meoo 下架停用。
 * 保留路由返回 410，避免旧页面或脚本静默打向上游；claimMeooDailyPoints 导出保留以兼容既有单测与工具引用。
 */
export async function POST() {
  return Response.json(
    {
      claimed: false,
      delta: 0,
      balance: null,
      outcome: "delisted",
      message: "Meoo 已下架，每日签到不再发放积分且内置签到已停用。",
    },
    { status: 410 },
  );
}

