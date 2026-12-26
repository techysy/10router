import os from "os";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import { existsSync } from "fs";
import { cleanupProviderConnections, getSettings, updateSettings, getApiKeys } from "@/lib/localDb";
import {
  enableTunnel, enableTailscale,
  isTunnelManuallyDisabled, isTunnelReconnecting, isTailscaleReconnecting,
  getTunnelService, getTailscaleService, setTunnelUnexpectedExitCallback,
  killCloudflared, isCloudflaredRunning, ensureCloudflared,
  isTailscaleRunning, isTailscaleRunningStrict, isDaemonAlive, startFunnel,
  checkInternet,
  RESTART_COOLDOWN_MS, NETWORK_SETTLE_MS,
  WATCHDOG_INTERVAL_MS, NETWORK_CHECK_INTERVAL_MS, VIRTUAL_IFACE_REGEX,
} from "@/lib/tunnel";
import { getMitmStatus, startMitm, loadEncryptedPassword, initDbHooks, restoreToolDNS, sweepStaleDnsEntries, removeAllDNSEntriesSync } from "@/mitm/manager";
import { repairAllImportedUsageCosts } from "@/lib/db/repos/usageRepo.js";
import { isAutoUpdateCheckEnabled, syncUpdateCheckMarker } from "@/lib/updateCheck";
import { applyPasswordResetFile } from "@/lib/auth/passwordReset";
import { syncToJson as syncMitmAliasCache } from "@/lib/mitmAliasCache";
import { killAllBridges } from "@/lib/mcp/stdioSseBridge";

// Inject correct paths and DB hooks into manager.js (CJS) from ESM context
(function bootstrapMitm() {
  if (!process.env.MITM_SERVER_PATH) {
    try {
      const thisFile = fileURLToPath(import.meta.url);
      const appSrc = dirname(dirname(thisFile));
      const candidate = join(appSrc, "mitm", "server.js");
      if (existsSync(candidate)) process.env.MITM_SERVER_PATH = candidate;
    } catch { /* ignore */ }
  }
  try { initDbHooks(getSettings, updateSettings); } catch { /* ignore */ }
})();

process.setMaxListeners(20);

// Defer heavy startup work so the first HTTP request (login → dashboard) isn't
// starved by DB cleanup, cloudflared download, lsof/DNS probes and OAuth pings.
const STARTUP_DEFER_MS = 3000;

// Survive Next.js hot reload
const g = global.__appSingleton ??= {
  signalHandlersRegistered: false,
  watchdogInterval: null,
  networkMonitorInterval: null,
  lastNetworkFingerprint: null,
  lastWatchdogTick: Date.now(),
  lastOnline: null,
  mitmStartInProgress: false,
  tunnelAutoResumed: false,
  tailscaleAutoResumed: false,
};

export async function initializeApp() {
  try {
    // Register cleanup + exit-respawn callback immediately so signals and
    // unexpected cloudflared exits are handled even during the deferred window.
    if (!g.signalHandlersRegistered) {
      const cleanup = () => {
        try { removeAllDNSEntriesSync(); } catch { /* best effort */ }
        try { killAllBridges(); } catch { /* best effort */ }
        killCloudflared();
        process.exit();
      };
      process.on("SIGINT", cleanup);
      process.on("SIGTERM", cleanup);
      process.on("exit", () => { try { removeAllDNSEntriesSync(); } catch { /* ignore */ } });
      g.signalHandlersRegistered = true;
    }

    setTunnelUnexpectedExitCallback(() => {
      safeRestartTunnel("unexpected-exit").catch(() => {});
    });

    // Defer the heavy work — nothing here blocks incoming requests.
    setTimeout(() => {
      runHeavyStartup().catch((e) => console.error("[InitApp] deferred startup failed:", e.message));
    }, STARTUP_DEFER_MS);
  } catch (error) {
    console.error("[InitApp] Error:", error);
  }
}

async function runHeavyStartup() {
  await cleanupProviderConnections();
  // Price zero-cost usage rows left by older imports and by the sync plugin's
  // offline --import (which writes straight into the DB). Bounded per run and
  // resumable (watermark in _meta). Not awaited: it must never hold up the
  // tunnel / Tailscale / MITM auto-resume below.
  repairAllImportedUsageCosts().catch((e) => console.log("[InitApp] usage cost repair failed:", e.message));
  // A reset-password file left while the server was down (issue #33 recovery).
  await applyPasswordResetFile().catch((e) => console.log("[InitApp] password reset file failed:", e.message));
  const settings = await getSettings();
  // Re-derive the launcher's update-check marker from the database (it may have
  // been restored or imported since the marker was written).
  syncUpdateCheckMarker(isAutoUpdateCheckEnabled(settings));

  // Auto-resume tunnel (once per process)
  if (settings.tunnelEnabled && !g.tunnelAutoResumed) {
    g.tunnelAutoResumed = true;
    console.log("[InitApp] Tunnel was enabled, auto-resuming...");
    safeRestartTunnel("startup").catch((e) => console.log("[InitApp] Tunnel resume failed:", e.message));
  }

  // Auto-resume tailscale (once per process)
  if (settings.tailscaleEnabled && !g.tailscaleAutoResumed) {
    g.tailscaleAutoResumed = true;
    console.log("[InitApp] Tailscale was enabled, auto-resuming...");
    safeRestartTailscale("startup").catch((e) => console.log("[InitApp] Tailscale resume failed:", e.message));
  }

  if (settings.tunnelEnabled) ensureCloudflared().catch(() => {});

  // Drop hosts entries orphaned by an unclean shutdown before MITM re-claims
  // the ones it still wants — otherwise they linger forever, since nothing else
  // removes them and restoreToolDNS() only adds.
  await sweepStaleDnsEntries().catch((e) => console.log("[InitApp] stale DNS sweep failed:", e.message));

  if (settings.mitmEnabled) {
    // Sync mitmAlias DB → JSON cache so standalone MITM server can read it.
    syncMitmAliasCache().catch(() => {});
    autoStartMitm(settings);
  }

  configureTunnelMonitoring(settings);

  if (hasQuotaAutoPingEnabled(settings)) {
    import("@/shared/services/quotaAutoPing")
      .then(({ startQuotaAutoPing }) => startQuotaAutoPing())
      .catch((e) => console.log("[AutoPing] scheduler start failed:", e.message));
  }

  // 自动优化器调度始终可启动；启动时的过期恢复 Promise 一并等待，避免首个请求撞上已到期规则。
  import("@/sse/services/optimizerScheduler.js")
    .then(({ startOptimizerScheduler }) => startOptimizerScheduler()?.startupExpiry)
    .catch((e) => console.log("[Optimizer] scheduler start failed:", e.message));

  // Proactive OAuth token refresh (e.g. grok-cli ~6h TTL). Module is idempotent
  // and also started from custom-server.js when that entry is used.
  import("@/sse/services/backgroundTokenRefresh.js")
    .then(({ startBackgroundTokenRefresh }) => startBackgroundTokenRefresh())
    .catch((e) => console.log("[BackgroundTokenRefresh] scheduler start failed:", e.message));

  // Risk-controlled accounts stay parked account-wide and get one tiny recovery
  // probe per cooldown window instead of being retried by real user traffic.
  import("@/sse/services/riskControlRecovery.js")
    .then(({ startRiskControlRecovery }) => startRiskControlRecovery())
    .catch((e) => console.log("[RiskControlRecovery] scheduler start failed:", e.message));

  // Experimental CodeBuddy CN auto daily check-in / compensation, plus the
  // independent CodeBuddy International (codebuddy.ai) check-in.
  // Started when either toggle is on at boot; each scheduled fire re-reads the
  // flags and no-ops when turned off later, so no restart is needed to disable
  // it. Turning one on at runtime is handled by PATCH /api/settings.
  if (
    settings.codeBuddyCheckin === true ||
    settings.codeBuddyCompensation === true ||
    settings.codeBuddyIntlCheckin === true
  ) {
    import("@/sse/services/codebuddyCheckin.js")
      .then(({ startCodebuddyCheckin }) => startCodebuddyCheckin())
      .catch((e) => console.log("[CodeBuddyCheckin] scheduler start failed:", e.message));
  }

  // Auto daily credit claim for Qoder & Qoder CN.
  if (settings.qoderCheckin === true) {
    import("@/sse/services/qoderCheckin.js")
      .then(({ startQoderCheckin }) => startQoderCheckin())
      .catch((e) => console.log("[QoderCheckin] scheduler start failed:", e.message));
  }

  // Auto daily check-in for MiniMax Code subscriptions (issue #75).
  // minimax-free is CreditDaddy's closed loop — never swept from here.
  if (settings.minimaxCheckin === true) {
    import("@/sse/services/minimaxCheckin.js")
      .then(({ startMinimaxCheckin }) => startMinimaxCheckin())
      .catch((e) => console.log("[MinimaxCheckin] scheduler start failed:", e.message));
  }

  // Auto daily check-in for Trae CN connections (ug/checkin_credits, ported from
  // CreditDaddy traeClient). Only site=cn connections participate; the scheduler
  // no-ops when none exist or the toggle is off.
  if (settings.traeCheckin === true) {
    import("@/sse/services/traeCheckin.js")
      .then(({ startTraeCheckin }) => startTraeCheckin())
      .catch((e) => console.log("[TraeCheckin] scheduler start failed:", e.message));
  }

  // Auto daily credit claim for Meoo (login-equivalent action + ledger verdict).
  if (settings.meooCheckin === true) {
    import("@/sse/services/meooCheckin.js")
      .then(({ startMeooCheckin }) => startMeooCheckin())
      .catch((e) => console.log("[MeooCheckin] scheduler start failed:", e.message));
  }

  // AutoClaw（智谱澳龙）daily sign-in (task-center daily_signin, intl + CN cards). Opt-in.
  if (settings.autoclawCheckin === true) {
    import("@/sse/services/autoclawCheckin.js")
      .then(({ startAutoclawCheckin }) => startAutoclawCheckin())
      .catch((e) => console.log("[AutoclawCheckin] scheduler start failed:", e.message));
  }

  // QuWork daily reward auto-claim (status-gated). Account-token renewal is
  // the generic background OAuth refresh (REFRESH_HANDLERS.quwork).
  if (settings.quworkCheckin === true) {
    import("@/sse/services/quworkCheckin.js")
      .then(({ startQuworkCheckin }) => startQuworkCheckin())
      .catch((e) => console.log("[QuworkCheckin] scheduler start failed:", e.message));
  }

  // 商汤小浣熊每日积分签到（v2 prepare+claim；服务端只走无验证码直领路径）。
  if (settings.xiaohuanxiongCheckin === true) {
    import("@/sse/services/xiaohuanxiongCheckin.js")
      .then(({ startXiaohuanxiongCheckin }) => startXiaohuanxiongCheckin())
      .catch((e) => console.log("[XiaohuanxiongCheckin] scheduler start failed:", e.message));
  }

  // ZCode CN 活动奖励自动领取（无验证码直领路径；触发风控标 need_captcha）。
  if (settings.zcodeCampaignClaim === true) {
    import("@/sse/services/zcodeCampaignClaim.js")
      .then(({ startZcodeCampaignClaim }) => startZcodeCampaignClaim())
      .catch((e) => console.log("[ZcodeCampaignClaim] scheduler start failed:", e.message));
  }

  // LobsterAI（有道龙虾）每日积分礼 auto check-in (client-activity context
  // gate: claimedToday → skip). Opt-in; token renewal on 401 inside the claim.
  if (settings.lobsteraiCheckin === true) {
    import("@/sse/services/lobsteraiCheckin.js")
      .then(({ startLobsterAICheckin }) => startLobsterAICheckin())
      .catch((e) => console.log("[LobsterAICheckin] scheduler start failed:", e.message));
  }

  // Loomy 2.0 每日手动签到调度（auth/points-summary 门控，不盲领）。
  if (settings.loomyCheckin === true) {
    import("@/sse/services/loomyCheckin.js")
      .then(({ startLoomyCheckin }) => startLoomyCheckin())
      .catch((e) => console.log("[LoomyCheckin] scheduler start failed:", e.message));
  }

  // Croli 已下架（2026-11-28）：daily check-in 调度器随 registry 条目一并摘除；
  // 库里残留的 settings.croliCheckin 不再有任何消费者。

  // Auto daily check-in for Lingxi connections (daily_check_in claim, ported
  // from CreditDaddy lingxiClient). Cookie-jar connections; tasks-state gate
  // never blind-fires the claim.
  if (settings.lingxiCheckin === true) {
    import("@/sse/services/lingxiCheckin.js")
      .then(({ startLingxiCheckin }) => startLingxiCheckin())
      .catch((e) => console.log("[LingxiCheckin] scheduler start failed:", e.message));
  }

  // Daily-grant midnight reset (每日赠送积分优先 policy, 2026-11-12): reopens
  // connections auto-disabled by the drain guard in auth.js once their daily
  // grant refreshes. The scheduler self-gates per tick on providerStrategies
  // (re-read every pass), so no restart is needed when the toggle flips.
  if (Object.values(settings.providerStrategies || {}).some((o) => o?.dailyGrantFirst === true)) {
    import("@/sse/services/dailyGrantReset.js")
      .then(({ startDailyGrantReset }) => startDailyGrantReset())
      .catch((e) => console.log("[DailyGrantReset] scheduler start failed:", e.message));
  }
}

function hasQuotaAutoPingEnabled(settings) {
  return [settings?.claudeAutoPing, settings?.codexAutoPing]
    .some((config) => Object.values(config?.connections || {}).some(Boolean));
}

async function autoStartMitm(settings) {
  if (g.mitmStartInProgress) return;
  g.mitmStartInProgress = true;
  try {
    if (!settings.mitmEnabled) return;
    const mitmStatus = await getMitmStatus();
    if (mitmStatus.running) return;

    const password = await loadEncryptedPassword();
    if (!password && process.platform !== "win32") {
      console.log("[InitApp] MITM was enabled but no saved password found, skipping auto-start");
      return;
    }

    const keys = await getApiKeys();
    const activeKey = keys.find(k => k.isActive !== false);

    console.log("[InitApp] MITM was enabled, auto-starting...");
    await startMitm(activeKey?.key || "sk_10router", password);
    console.log("[InitApp] MITM auto-started");
    try {
      await restoreToolDNS(password);
      console.log("[InitApp] DNS restored from saved state");
    } catch (e) {
      console.log("[InitApp] DNS restore failed:", e.message);
    }
  } catch (err) {
    console.log("[InitApp] MITM auto-start failed:", err.message);
  } finally {
    g.mitmStartInProgress = false;
  }
}

// Cooldown only applies to repeating watchdog ticks (anti hammer-loop).
// Network/exit events are one-shot transitions → bypass to recover fast.
const FORCE_RESTART_REASONS = /^(startup|netchange|sleep|sleep\+netchange|online|unexpected-exit)$/;

// ─── Safe restart (4 guards: spawn / cooldown / alive / internet) ────────────

async function safeRestartTunnel(reason) {
  const svc = getTunnelService();
  const settings = await getSettings();
  if (!settings.tunnelEnabled) return;
  if (svc.cancelToken.cancelled) return;
  if (svc.spawnInProgress) return;

  const force = FORCE_RESTART_REASONS.test(reason);

  // Process alive = trust cloudflared (self-reconnects via --retries 99, keeps same URL).
  // Killing a live process on network change drops the tunnel and rotates the quick-tunnel URL.
  if (isCloudflaredRunning()) return;

  if (!force && Date.now() - svc.lastRestartAt < RESTART_COOLDOWN_MS) {
    console.log(`[Tunnel] degraded but cooldown active, skip (${reason})`);
    return;
  }
  if (!await checkInternet()) return;

  console.log(`[Tunnel] safeRestart (${reason}) — tunnel unreachable${force ? " [force]" : ""}`);
  try {
    await enableTunnel();
    svc.lastRestartAt = Date.now();
    console.log("[Tunnel] restart success");
  } catch (err) {
    if (!/cloudflared killed|tunnel cancelled/.test(err.message)) {
      console.log("[Tunnel] restart failed:", err.message);
    }
  }
}

async function safeRestartTailscale(reason) {
  const svc = getTailscaleService();
  const settings = await getSettings();
  if (!settings.tailscaleEnabled) return;
  if (svc.cancelToken.cancelled) return;
  if (svc.spawnInProgress) return;

  // Tailscale daemon is OS-level with built-in reconnect; trust it when running (even on netchange).
  // Startup uses strict probe — cached state is cold after process/dev reload.
  const running = reason === "startup" ? await isTailscaleRunningStrict() : isTailscaleRunning();
  if (running) return;

  // Daemon alive but funnel dropped → recover funnel only; never full-restart (preserves login/daemon).
  if (isDaemonAlive() && svc.activeLocalPort) {
    try {
      await startFunnel(svc.activeLocalPort);
      svc.lastRestartAt = Date.now();
      console.log("[Tailscale] funnel re-established (daemon alive)");
    } catch (err) {
      console.log("[Tailscale] funnel recovery failed:", err.message);
    }
    return;
  }

  const force = FORCE_RESTART_REASONS.test(reason);
  if (!force && Date.now() - svc.lastRestartAt < RESTART_COOLDOWN_MS) {
    console.log(`[Tailscale] degraded but cooldown active, skip (${reason})`);
    return;
  }
  if (!await checkInternet()) return;

  console.log(`[Tailscale] safeRestart (${reason}) — daemon not running${force ? " [force]" : ""}`);
  try {
    await enableTailscale();
    svc.lastRestartAt = Date.now();
    console.log("[Tailscale] restart success");
  } catch (err) {
    console.log("[Tailscale] restart failed:", err.message);
  }
}

// ─── Watchdog: 60s tick check both services ──────────────────────────────────

function startWatchdog() {
  if (g.watchdogInterval) return;
  g.watchdogInterval = setInterval(() => {
    safeRestartTunnel("watchdog").catch(() => {});
    safeRestartTailscale("watchdog").catch(() => {});
  }, WATCHDOG_INTERVAL_MS);
  if (g.watchdogInterval.unref) g.watchdogInterval.unref();
}

function stopWatchdog() {
  if (!g.watchdogInterval) return;
  clearInterval(g.watchdogInterval);
  g.watchdogInterval = null;
}

// ─── Network monitor: detect IPv4 fingerprint change + sleep/wake ────────────

function getNetworkFingerprint() {
  const interfaces = os.networkInterfaces();
  const active = [];
  for (const [name, addrs] of Object.entries(interfaces)) {
    if (!addrs) continue;
    if (VIRTUAL_IFACE_REGEX.test(name)) continue;
    for (const addr of addrs) {
      if (!addr.internal && addr.family === "IPv4") {
        active.push(`${name}:${addr.address}`);
      }
    }
  }
  return active.sort().join("|");
}

function startNetworkMonitor() {
  if (g.networkMonitorInterval) return;

  g.lastNetworkFingerprint = getNetworkFingerprint();
  g.lastWatchdogTick = Date.now();
  g.lastOnline = null;

  g.networkMonitorInterval = setInterval(async () => {
    try {
      const now = Date.now();
      const elapsed = now - g.lastWatchdogTick;
      g.lastWatchdogTick = now;

      const currentFingerprint = getNetworkFingerprint();
      const networkChanged = currentFingerprint !== g.lastNetworkFingerprint;
      const wasSleep = elapsed > NETWORK_CHECK_INTERVAL_MS * 6;
      if (networkChanged) g.lastNetworkFingerprint = currentFingerprint;

      // Real reachability check (TCP 1.1.1.1:443) — not just interface presence
      const online = await checkInternet();
      const wasOffline = g.lastOnline === false;
      g.lastOnline = online;

      if (!online) return; // no internet → idle, don't restart

      const onlineEdge = wasOffline; // offline → online transition
      if (!networkChanged && !wasSleep && !onlineEdge) return;

      // Wait for DHCP/DNS to settle before probing
      await new Promise((r) => setTimeout(r, NETWORK_SETTLE_MS));

      const reason = onlineEdge ? "online"
        : wasSleep && networkChanged ? "sleep+netchange"
        : wasSleep ? "sleep" : "netchange";
      safeRestartTunnel(reason).catch(() => {});
      safeRestartTailscale(reason).catch(() => {});
    } catch (err) {
      console.log("[NetworkMonitor] error:", err.message);
    }
  }, NETWORK_CHECK_INTERVAL_MS);

  if (g.networkMonitorInterval.unref) g.networkMonitorInterval.unref();
}


function stopNetworkMonitor() {
  if (!g.networkMonitorInterval) return;
  clearInterval(g.networkMonitorInterval);
  g.networkMonitorInterval = null;
  g.lastNetworkFingerprint = null;
  g.lastOnline = null;
}

export function configureTunnelMonitoring(settings) {
  if (settings?.tunnelEnabled || settings?.tailscaleEnabled) {
    startWatchdog();
    startNetworkMonitor();
    return;
  }
  stopWatchdog();
  stopNetworkMonitor();
}

export default initializeApp;
