import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { getSettings, updateSettings, setProviderStrategyOverride, setComboStrategyOverride } from "@/lib/localDb";
import { applyOutboundProxyEnv } from "@/lib/network/outboundProxy";
import { resetComboRotation } from "open-sse/services/combo.js";
import { accountSessions } from "open-sse/services/sessionAffinity.js";
import bcrypt from "bcryptjs";
import { isAutoUpdateCheckEnabled, syncUpdateCheckMarker } from "@/lib/updateCheck";
import { hasOwnDashboardCredential, setDashboardAuthCookie } from "@/lib/auth/dashboardSession";

export const dynamic = "force-dynamic";
export const revalidate = 0;

const SETTINGS_RESPONSE_HEADERS = {
  "Cache-Control": "no-store"
};

// Secrets must never be mass-assigned from request body (CWE-915)
const PROTECTED_SETTING_KEYS = ["password", "mitmSudoEncrypted"];

export async function GET() {
  try {
    const settings = await getSettings();
    const { password, oidcClientSecret, ...safeSettings } = settings;
    safeSettings.oidcConfigured = !!(safeSettings.oidcIssuerUrl && safeSettings.oidcClientId && oidcClientSecret);
    
    const enableRequestLogs = process.env.ENABLE_REQUEST_LOGS === "true";
    const enableTranslator = process.env.ENABLE_TRANSLATOR === "true";
    // Effective state of the 11128 redacted shape diagnostic: the settings
    // toggle OR the legacy env var (so the UI can show "on via env" when the
    // toggle itself is off).
    const debugCbRequestShapeEnv = process.env.DEBUG_CB_REQUEST_SHAPE === "1"
      || process.env.DEBUG_CB_REQUEST_SHAPE === "true";

    return NextResponse.json({
      ...safeSettings,
      enableRequestLogs,
      enableTranslator,
      debugCbRequestShapeEnv,
      hasPassword: !!password
    }, { headers: SETTINGS_RESPONSE_HEADERS });
  } catch (error) {
    console.log("Error getting settings:", error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

export async function PATCH(request) {
  try {
    const body = await request.json();

    // Strip protected secrets before any internal handling sets them
    for (const key of PROTECTED_SETTING_KEYS) delete body[key];

    // Hiding the login-off banner is a decision about THIS off-period. Turning the
    // check back on forgets it, so a later switch-off warns again.
    if (body.requireLogin === true) body.hideLoginOffBanner = false;

    // Validate promptTokenHardLimit: null resets to auto (model window / 200k floor),
    // 0 disables, and positive safe integers set an explicit cap.
    if (Object.prototype.hasOwnProperty.call(body, "promptTokenHardLimit")) {
      const limit = body.promptTokenHardLimit;
      if (limit !== null && (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 0)) {
        return NextResponse.json(
          { error: "promptTokenHardLimit must be a non-negative integer or null", code: "INVALID_PROMPT_TOKEN_HARD_LIMIT" },
          { status: 400 },
        );
      }
    }

    // An empty / whitespace-only password is never valid (issue #33). Checked on
    // the key's presence, not its truthiness: `if (body.newPassword)` used to let
    // "" slip through silently while the rest of the request still applied.
    const settingPassword = Object.prototype.hasOwnProperty.call(body, "newPassword");
    if (settingPassword && (typeof body.newPassword !== "string" || !body.newPassword.trim())) {
      return NextResponse.json({ error: "Password cannot be empty", code: "PASSWORD_EMPTY" }, { status: 400 });
    }

    // Turning the log-in check on needs a credential the operator actually knows:
    // a stored password (existing or set in this same request) or SSO. The
    // bootstrap INITIAL_PASSWORD does not count — on fnOS it is generated at
    // install time into a file the user never sees, and enabling the check on it
    // alone locked people out with every password rejected (issue #33).
    if (body.requireLogin === true && !settingPassword) {
      const current = await getSettings();
      if (!hasOwnDashboardCredential({ ...current, ...body })) {
        return NextResponse.json(
          { error: "Set a dashboard password before turning on the log-in check.", code: "PASSWORD_REQUIRED" },
          { status: 400 },
        );
      }
    }

    // If updating password, hash it
    if (settingPassword) {
      const settings = await getSettings();
      const currentHash = settings.password;

      // Verify current password if it exists
      if (currentHash) {
        if (!body.currentPassword) {
          return NextResponse.json({ error: "Current password required" }, { status: 400 });
        }
        const isValid = await bcrypt.compare(body.currentPassword, currentHash);
        if (!isValid) {
          return NextResponse.json({ error: "Invalid current password" }, { status: 401 });
        }
      } else {
        // First time setting a password: there is no stored hash to compare
        // against. Reaching this branch already required passing the guard,
        // which admits only authenticated clients — or, when nothing is
        // configured at all, the loopback operator (see
        // dashboardGuard.isAuthenticated). No literal fallback belongs here: the
        // old code also accepted the hardcoded "123456", which is exactly what
        // let a remote caller on a fresh 0.0.0.0 install take the dashboard over
        // (issue #9).
      }

      const salt = await bcrypt.genSalt(10);
      body.password = await bcrypt.hash(body.newPassword, salt);
      delete body.newPassword;
      delete body.currentPassword;
    }

    if (Object.prototype.hasOwnProperty.call(body, "oidcClientSecret")) {
      if (!body.oidcClientSecret || !String(body.oidcClientSecret).trim()) {
        delete body.oidcClientSecret;
      }
    }

    // Per-provider strategy saves must never replace the whole map.
    //
    // Every dashboard caller builds its patch by GET-ing providerStrategies,
    // editing its own provider, and PATCH-ing the map back — and updateSettings
    // merges TOP-LEVEL keys only, so that write overwrites every other
    // provider's entry with the client's (possibly stale, possibly concurrent)
    // snapshot. This is how Meoo's 「余额优先」 disappeared from the DB while the
    // dropdown still displayed it (2026-11-26). `providerStrategyPatch` carries
    // ONE provider's override and is merged inside the settings transaction;
    // an empty/null override removes that provider's entry.
    const strategyPatch = body.providerStrategyPatch;
    delete body.providerStrategyPatch;
    if (strategyPatch && typeof strategyPatch === "object" && !Array.isArray(strategyPatch)) {
      for (const [pid, override] of Object.entries(strategyPatch)) {
        await setProviderStrategyOverride(pid, override);
      }
    }

    // Mirror providerStrategyPatch for combos so concurrent strategy/router edits
    // on different combos never overwrite each other via full-map PATCH.
    const comboStrategyPatch = body.comboStrategyPatch;
    delete body.comboStrategyPatch;
    const patchedComboNames = [];
    if (comboStrategyPatch && typeof comboStrategyPatch === "object" && !Array.isArray(comboStrategyPatch)) {
      for (const [comboName, override] of Object.entries(comboStrategyPatch)) {
        await setComboStrategyOverride(comboName, override);
        patchedComboNames.push(comboName);
      }
    }

    const settings = await updateSettings(body);
    if ("fallbackStrategy" in body || "providerStrategies" in body) accountSessions.reset();
    else if (strategyPatch && typeof strategyPatch === "object" && !Array.isArray(strategyPatch)) {
      for (const providerId of Object.keys(strategyPatch)) accountSessions.reset(providerId);
    }

    // The CLI launcher checks for updates before the server exists; it reads a
    // marker file, not the database.
    if (Object.prototype.hasOwnProperty.call(body, "autoUpdateCheck")) {
      syncUpdateCheckMarker(isAutoUpdateCheckEnabled(settings));
    }

    // Apply outbound proxy settings immediately (no restart required)
    if (
      Object.prototype.hasOwnProperty.call(body, "outboundProxyEnabled") ||
      Object.prototype.hasOwnProperty.call(body, "outboundProxyUrl") ||
      Object.prototype.hasOwnProperty.call(body, "outboundNoProxy")
    ) {
      applyOutboundProxyEnv(settings);
    }

    // Invalidate combo rotation state when strategy settings change
    if (
      Object.prototype.hasOwnProperty.call(body, "comboStrategy") ||
      Object.prototype.hasOwnProperty.call(body, "comboStickyRoundRobinLimit") ||
      Object.prototype.hasOwnProperty.call(body, "comboStickyWindowMinutes") ||
      Object.prototype.hasOwnProperty.call(body, "comboStrategies")
    ) {
      resetComboRotation();
    } else if (patchedComboNames.length > 0) {
      for (const name of patchedComboNames) resetComboRotation(name);
    }

    if (
      Object.prototype.hasOwnProperty.call(body, "claudeAutoPing") ||
      Object.prototype.hasOwnProperty.call(body, "codexAutoPing")
    ) {
      // Keep the scheduler absent when no account opted in; load its provider graph only on demand.
      import("@/shared/services/quotaAutoPing")
        .then(({ configureQuotaAutoPing }) => {
          configureQuotaAutoPing(settings);
        })
        .catch((error) => console.warn("[AutoPing] settings update failed:", error.message));
    }

    // Experimental CodeBuddy CN auto check-in / compensation: when any toggle flips on at
    // runtime, (re)start the scheduler. It re-reads the flags on every fire, so
    // turning it off later needs no extra wiring. Module is idempotent.
    if (
      (Object.prototype.hasOwnProperty.call(body, "codeBuddyCheckin") && settings.codeBuddyCheckin === true) ||
      (Object.prototype.hasOwnProperty.call(body, "codeBuddyCompensation") && settings.codeBuddyCompensation === true) ||
      (Object.prototype.hasOwnProperty.call(body, "codeBuddyIntlCheckin") && settings.codeBuddyIntlCheckin === true)
    ) {
      import("@/sse/services/codebuddyCheckin.js")
        .then(({ startCodebuddyCheckin }) => startCodebuddyCheckin())
        .catch((error) => console.warn("[CodeBuddyCheckin] start failed:", error.message));
    }

    // Auto daily credit claim for Qoder & Qoder CN
    if (Object.prototype.hasOwnProperty.call(body, "qoderCheckin")) {
      if (settings.qoderCheckin === true) {
        import("@/sse/services/qoderCheckin.js")
          .then(({ startQoderCheckin }) => startQoderCheckin())
          .catch((error) => console.warn("[QoderCheckin] start failed:", error.message));
      } else {
        import("@/sse/services/qoderCheckin.js")
          .then(({ stopQoderCheckin }) => stopQoderCheckin())
          .catch((error) => console.warn("[QoderCheckin] stop failed:", error.message));
      }
    }

    // Auto daily check-in for MiniMax Code subscriptions (issue #75)
    if (Object.prototype.hasOwnProperty.call(body, "minimaxCheckin")) {
      if (settings.minimaxCheckin === true) {
        import("@/sse/services/minimaxCheckin.js")
          .then(({ startMinimaxCheckin }) => startMinimaxCheckin())
          .catch((error) => console.warn("[MinimaxCheckin] start failed:", error.message));
      } else {
        import("@/sse/services/minimaxCheckin.js")
          .then(({ stopMinimaxCheckin }) => stopMinimaxCheckin())
          .catch((error) => console.warn("[MinimaxCheckin] stop failed:", error.message));
      }
    }

    // Auto daily check-in for Trae CN connections (ug/checkin_credits)
    if (Object.prototype.hasOwnProperty.call(body, "traeCheckin")) {
      if (settings.traeCheckin === true) {
        import("@/sse/services/traeCheckin.js")
          .then(({ startTraeCheckin }) => startTraeCheckin())
          .catch((error) => console.warn("[TraeCheckin] start failed:", error.message));
      } else {
        import("@/sse/services/traeCheckin.js")
          .then(({ stopTraeCheckin }) => stopTraeCheckin())
          .catch((error) => console.warn("[TraeCheckin] stop failed:", error.message));
      }
    }

    // Auto daily check-in for AutoClaw（智谱澳龙，intl + CN; task-center daily_signin）
    if (Object.prototype.hasOwnProperty.call(body, "autoclawCheckin")) {
      if (settings.autoclawCheckin === true) {
        import("@/sse/services/autoclawCheckin.js")
          .then(({ startAutoclawCheckin }) => startAutoclawCheckin())
          .catch((error) => console.warn("[AutoclawCheckin] start failed:", error.message));
      } else {
        import("@/sse/services/autoclawCheckin.js")
          .then(({ stopAutoclawCheckin }) => stopAutoclawCheckin())
          .catch((error) => console.warn("[AutoclawCheckin] stop failed:", error.message));
      }
    }

    // Auto daily credit claim for Meoo (login-equivalent action + ledger verdict)
    if (Object.prototype.hasOwnProperty.call(body, "meooCheckin")) {
      if (settings.meooCheckin === true) {
        import("@/sse/services/meooCheckin.js")
          .then(({ startMeooCheckin }) => startMeooCheckin())
          .catch((error) => console.warn("[MeooCheckin] start failed:", error.message));
      } else {
        import("@/sse/services/meooCheckin.js")
          .then(({ stopMeooCheckin }) => stopMeooCheckin())
          .catch((error) => console.warn("[MeooCheckin] stop failed:", error.message));
      }
    }

    // Auto daily check-in for Lingxi connections (daily_check_in claim)
    if (Object.prototype.hasOwnProperty.call(body, "lingxiCheckin")) {
      if (settings.lingxiCheckin === true) {
        import("@/sse/services/lingxiCheckin.js")
          .then(({ startLingxiCheckin }) => startLingxiCheckin())
          .catch((error) => console.warn("[LingxiCheckin] start failed:", error.message));
      } else {
        import("@/sse/services/lingxiCheckin.js")
          .then(({ stopLingxiCheckin }) => stopLingxiCheckin())
          .catch((error) => console.warn("[LingxiCheckin] stop failed:", error.message));
      }
    }

    // QuWork daily reward auto-claim (status-gated, never blind-claims).
    if (Object.prototype.hasOwnProperty.call(body, "lobsteraiCheckin")) {
      if (settings.lobsteraiCheckin === true) {
        import("@/sse/services/lobsteraiCheckin.js")
          .then(({ startLobsterAICheckin }) => startLobsterAICheckin())
          .catch((error) => console.warn("[LobsterAICheckin] start failed:", error.message));
      } else {
        import("@/sse/services/lobsteraiCheckin.js")
          .then(({ stopLobsterAICheckin }) => stopLobsterAICheckin())
          .catch((error) => console.warn("[LobsterAICheckin] stop failed:", error.message));
      }
    }
    if (Object.prototype.hasOwnProperty.call(body, "quworkCheckin")) {
      if (settings.quworkCheckin === true) {
        import("@/sse/services/quworkCheckin.js")
          .then(({ startQuworkCheckin }) => startQuworkCheckin())
          .catch((error) => console.warn("[QuworkCheckin] start failed:", error.message));
      } else {
        import("@/sse/services/quworkCheckin.js")
          .then(({ stopQuworkCheckin }) => stopQuworkCheckin())
          .catch((error) => console.warn("[QuworkCheckin] stop failed:", error.message));
      }
    }
    if (Object.prototype.hasOwnProperty.call(body, "xiaohuanxiongCheckin")) {
      if (settings.xiaohuanxiongCheckin === true) {
        import("@/sse/services/xiaohuanxiongCheckin.js")
          .then(({ startXiaohuanxiongCheckin }) => startXiaohuanxiongCheckin())
          .catch((error) => console.warn("[XiaohuanxiongCheckin] start failed:", error.message));
      } else {
        import("@/sse/services/xiaohuanxiongCheckin.js")
          .then(({ stopXiaohuanxiongCheckin }) => stopXiaohuanxiongCheckin())
          .catch((error) => console.warn("[XiaohuanxiongCheckin] stop failed:", error.message));
      }
    }

    if (Object.prototype.hasOwnProperty.call(body, "phanthycodeCheckin")) {
      import("@/sse/services/phanthycodeCheckin.js")
        .then(({ startPhanthyCodeCheckin, stopPhanthyCodeCheckin }) => {
          if (settings.phanthycodeCheckin === true) startPhanthyCodeCheckin();
          else stopPhanthyCodeCheckin();
        })
        .catch((error) => console.warn("[PhanthyCodeCheckin] scheduler update failed:", error.message));
    }

    if (Object.prototype.hasOwnProperty.call(body, "loomyCheckin")) {
      if (settings.loomyCheckin === true) {
        import("@/sse/services/loomyCheckin.js")
          .then(({ startLoomyCheckin }) => startLoomyCheckin())
          .catch((error) => console.warn("[LoomyCheckin] start failed:", error.message));
      } else {
        import("@/sse/services/loomyCheckin.js")
          .then(({ stopLoomyCheckin }) => stopLoomyCheckin())
          .catch((error) => console.warn("[LoomyCheckin] stop failed:", error.message));
      }
    }

    // Daily-grant midnight reset (每日赠送积分优先 policy). Keyed off the
    // providerStrategies patch: any change that leaves at least one provider
    // with dailyGrantFirst=true starts the scheduler, none stops it. An
    // immediate boot pass rolls back any drain that happened before the toggle
    // was on.
    if (Object.prototype.hasOwnProperty.call(body, "providerStrategies") || strategyPatch) {
      const grantOn = Object.values(settings.providerStrategies || {}).some((o) => o?.dailyGrantFirst === true);
      import("@/sse/services/dailyGrantReset.js")
        .then(({ startDailyGrantReset, stopDailyGrantReset }) => {
          if (grantOn) startDailyGrantReset();
          else stopDailyGrantReset();
        })
        .catch((error) => console.warn("[DailyGrantReset] toggle failed:", error.message));
    }

    const { password, oidcClientSecret, ...safeSettings } = settings;
    safeSettings.oidcConfigured = !!(safeSettings.oidcIssuerUrl && safeSettings.oidcClientId && oidcClientSecret);
    // Establishing protection used to kick the operator straight to the login
    // page: they were admitted by loopback trust or open access (no auth
    // cookie), and the moment a password exists / requireLogin turns on the
    // guard demands one. The caller already passed every check this route
    // enforces (authenticated session, current-password verify when a hash
    // existed), so hand them a session instead of locking them out of the
    // change they just made (设置→安全 开启「需要登录」被踢出).
    if (settingPassword || body.requireLogin === true) {
      const cookieStore = await cookies();
      await setDashboardAuthCookie(cookieStore, request);
    }
    return NextResponse.json(safeSettings, { headers: SETTINGS_RESPONSE_HEADERS });
  } catch (error) {
    console.log("Error updating settings:", error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
