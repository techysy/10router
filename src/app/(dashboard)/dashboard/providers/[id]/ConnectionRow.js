"use client";

import { useState, useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { getStatusVariant as getConnectionStatusVariant } from "@/shared/utils/connectionStatus";
import { classifyConnectionCooldown, sameConnectionCooldown } from "@/shared/utils/connectionCooldown";
import { hasCdSyncBadge, isCdSyncedConnection, cdSyncBadgeTitleKey } from "@/shared/utils/cdSyncBadge";
import { maskPhoneAccount } from "@/shared/utils/maskPhone";
import { translate } from "@/i18n/runtime";
import { extractAccountsVerificationUrl, extractRealnameVerificationUrl } from "@/shared/utils/validationUrl";
import { translateQuotaError } from "@/shared/utils/quotaError";
import { connectionCountdown } from "@/shared/utils/quotaRows";
import { useCopyToClipboard } from "@/shared/hooks/useCopyToClipboard";
import PropTypes from "prop-types";
import { Badge, Toggle, Tooltip } from "@/shared/components";
import CooldownTimer from "./CooldownTimer";
import QuworkAccountModal from "../components/QuworkAccountModal";

function formatExpiry(iso) {
  if (!iso) return "";
  const diffMs = new Date(iso).getTime() - Date.now();
  if (diffMs <= 0) return translate("expired");
  const hours = Math.floor(diffMs / (1000 * 60 * 60));
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  // A multi-day wait must not collapse to "1d" — "1d 17h" is what the user is
  // actually deciding about. Exact multiples stay bare ("2d", never "2d 0h").
  if (days < 30) return hours % 24 ? `${days}d ${hours % 24}h` : `${days}d`;
  return new Date(iso).toLocaleDateString();
}

export default function ConnectionRow({ connection, proxyPools, isOAuth, isFirst, isLast, onMoveUp, onMoveDown, onToggleActive, onUpdateProxy, onEdit, onDelete, oneByOneStatus = null, autoPing = null, onReauth = null, reauthIcon = "qr_code_2", reauthTitle = null, reauthLabel = null, onSlotLogin = null, cookieSlot = 1 }) {
  const [showProxyDropdown, setShowProxyDropdown] = useState(false);
  const [updatingProxy, setUpdatingProxy] = useState(false);
  const proxyDropdownRef = useRef(null);
  const proxyBtnRef = useRef(null);
  const [proxyDropdownStyle, setProxyDropdownStyle] = useState(null);

  const proxyPoolMap = new Map((proxyPools || []).map((pool) => [pool.id, pool]));
  // 与额度页同一口径的「最早到期/重置」（见 quotaRows.connectionCountdown）：
  // 路由列刻意剔除会回血的耗尽月包，这里读展示列，两处徽标才说同一个日期。
  const countdown = connectionCountdown(connection);
  const boundProxyPoolId = connection.providerSpecificData?.proxyPoolId || null;
  const boundProxyPool = boundProxyPoolId ? proxyPoolMap.get(boundProxyPoolId) : null;
  const hasLegacyProxy = connection.providerSpecificData?.connectionProxyEnabled === true && !!connection.providerSpecificData?.connectionProxyUrl;
  const hasAnyProxy = !!boundProxyPoolId || hasLegacyProxy;
  // CreditDaddy 同步来源标记（旗标判定与白名单在 cdSyncBadge 单一事实源，
  // 与配额页同名徽章共享）
  const isCdSynced = isCdSyncedConnection(connection);
  // issue #90 phase 3: same truth table as the engine's privacyEnabledFor
  const privacyOn =
    connection.providerSpecificData?.privacy === true ||
    connection.providerSpecificData?.privacy?.enabled === true;
  const proxyDisplayText = boundProxyPool
    ? `Pool: ${boundProxyPool.name}`
    : boundProxyPoolId
      ? `Pool: ${boundProxyPoolId} (inactive/missing)`
      : hasLegacyProxy
        ? `Legacy: ${connection.providerSpecificData?.connectionProxyUrl}`
        : "";
  // Mirrors the quota page: the bolt opens the schedule modal instead of
  // flipping the reactive flag, so its label reports what is actually on.
  const autoPingModes = [];
  if (autoPing?.reactiveOn) autoPingModes.push("on reset");
  if (autoPing?.scheduleOn) autoPingModes.push(`Scheduled (${autoPing.scheduleSummary || "active"})`);
  const autoPingTooltip = autoPingModes.length > 0
    ? `Auto-ping active: ${autoPingModes.join(" + ")}. Click to configure.`
    : autoPing?.provider === "codex"
      ? "Auto-starts the next 5h Codex window after reset or on schedule. Click to configure."
      : "Auto-starts a new window on quota reset or fixed schedule. Click to configure.";

  let maskedProxyUrl = "";
  if (boundProxyPool?.proxyUrl || connection.providerSpecificData?.connectionProxyUrl) {
    const rawProxyUrl = boundProxyPool?.proxyUrl || connection.providerSpecificData?.connectionProxyUrl;
    try {
      const parsed = new URL(rawProxyUrl);
      maskedProxyUrl = `${parsed.protocol}//${parsed.hostname}${parsed.port ? `:${parsed.port}` : ""}`;
    } catch {
      maskedProxyUrl = rawProxyUrl;
    }
  }

  const noProxyText = boundProxyPool?.noProxy || connection.providerSpecificData?.connectionNoProxy || "";

  let proxyBadgeVariant = "default";
  if (boundProxyPool?.isActive === true) {
    proxyBadgeVariant = "success";
  } else if (boundProxyPoolId || hasLegacyProxy) {
    proxyBadgeVariant = "error";
  }

  // Render via portal + fixed positioning so ancestor overflow (scrollable
  // connections list) can't clip the dropdown
  const toggleProxyDropdown = () => {
    if (showProxyDropdown) {
      setShowProxyDropdown(false);
      return;
    }
    const rect = proxyBtnRef.current?.getBoundingClientRect();
    if (!rect) {
      setShowProxyDropdown(true);
      return;
    }
    const estimatedHeight = ((proxyPools?.length || 0) + 1) * 34 + 8;
    const spaceBelow = window.innerHeight - rect.bottom;
    const flipUp = spaceBelow < estimatedHeight && rect.top > spaceBelow;
    setProxyDropdownStyle({
      position: "fixed",
      right: window.innerWidth - rect.right,
      ...(flipUp
        ? { bottom: window.innerHeight - rect.top + 4, maxHeight: Math.max(rect.top - 8, 120) }
        : { top: rect.bottom + 4, maxHeight: Math.max(spaceBelow - 8, 120) }),
    });
    setShowProxyDropdown(true);
  };

  // Close dropdown when clicking outside, scrolling, or resizing
  useEffect(() => {
    if (!showProxyDropdown) return;
    const handleClick = (e) => {
      if (
        proxyDropdownRef.current?.contains(e.target) ||
        proxyBtnRef.current?.contains(e.target)
      ) return;
      setShowProxyDropdown(false);
    };
    const close = () => setShowProxyDropdown(false);
    document.addEventListener("mousedown", handleClick);
    window.addEventListener("resize", close);
    document.addEventListener("scroll", close, true);
    return () => {
      document.removeEventListener("mousedown", handleClick);
      window.removeEventListener("resize", close);
      document.removeEventListener("scroll", close, true);
    };
  }, [showProxyDropdown]);

  const handleSelectProxy = async (poolId) => {
    setUpdatingProxy(true);
    try {
      await onUpdateProxy(poolId === "__none__" ? null : poolId);
    } finally {
      setUpdatingProxy(false);
      setShowProxyDropdown(false);
    }
  };

  const rowAuthType = connection.authType || (isOAuth ? "oauth" : "apikey");
  const isOAuthConnection = rowAuthType === "oauth";
  const isCookieConnection = rowAuthType === "cookie";
  // Label by WHAT CREDENTIALS THE ROW ACTUALLY HOLDS, not by which flow wrote
  // it last. Since the three-card split a session can only live on the Desktop
  // card, so the both-halves shape only occurs there (session + a manually
  // added sk- key). The cloud card's rows hold a key alone — an older build
  // folded the machine's Desktop session into them, which is what made that
  // card advertise "Desktop Session"; migration 005 removed those fields.
  //   session + key → two badges: "Desktop Session" + "Browser sign-in"
  //   session only  → "Desktop Session"
  //   key only      → "Browser sign-in" (oauth) / "API Key" (manual paste)
  const authMethod = connection.providerSpecificData?.authMethod;
  // The providers API strips tokens, so capability flags come from the server
  // (hasAccessToken / hasDesktopSession); the raw-token heuristics remain as a
  // fallback for callers that still hold the full row.
  const rawToken = typeof connection.accessToken === "string" ? connection.accessToken : "";
  const hasSession =
    connection.hasDesktopSession ?? Boolean(connection.providerSpecificData?.mimoPassToken);
  const hasRealKey =
    connection.hasAccessToken ??
    (rawToken.length > 0 && !rawToken.startsWith("mimo-desktop-session"));
  const isDesktopSession = authMethod === "desktop-session" || (hasSession && !hasRealKey);
  const isSessionPlusKey = hasSession && hasRealKey;
  const isBrowserOAuth = !isSessionPlusKey && !isDesktopSession && authMethod === "oauth";
  // Row icon: desktop session wins when present, then browser sign-in, then key.
  const authIcon = hasSession
    ? "computer"
    : isBrowserOAuth
      ? "login"
      : isCookieConnection
        ? "cookie"
        : isOAuthConnection
          ? "lock"
          : "key";
  // One badge per credential held — no icons inside badges (the row icon
  // already carries that meaning).
  const authLabel = isDesktopSession || isSessionPlusKey
    ? translate("Desktop Session")
    : isBrowserOAuth
      ? translate("Browser sign-in")
      : isOAuthConnection
        ? "OAuth"
        : isCookieConnection
          ? "Cookie"
          : "API Key";
  const secondaryAuthLabel = isSessionPlusKey ? translate("Browser sign-in") : null;
  // TeleAgent 两条凭据必须分开显示：聊天 SSO JWT 与门户 operationToken 是
  // 两种身份。门户 token 永不展示原文；旧行标记 needs-reauth。
  const isTeleagent = connection.provider === "teleagent";
  const hasTeleagentSso = connection.hasTeleagentSso
    ?? (rawToken.length > 0 && connection.teleagentLegacyPortalAsChat !== true);
  const hasTeleagentPortal = connection.hasTeleagentPortal ?? false;
  const teleagentLegacy = connection.teleagentLegacyPortalAsChat === true;
  // Multi-account readability: MiMo rows otherwise read as a bare
  // "6786673@xiaomi" address. Prefer an explicit name, then the Xiaomi account
  // id in a friendlier shape, then whatever identity the row carries.
  const xiaomiUid =
    connection.providerSpecificData?.mimoUserId || connection.providerSpecificData?.uid || null;
  const isXiaomi = connection.provider === "xiaomi-mimo" || connection.provider === "xiaomi-tokenplan";
  const xiaomiDisplayName = isXiaomi && xiaomiUid ? `MiMo ${xiaomiUid}` : null;

  const rawName = connection.name?.trim();
  const rawEmail = connection.email?.trim();
  const rawDisplay = connection.displayName?.trim();
  const hasCustomName = Boolean(rawName && rawName !== rawEmail && (!rawDisplay || rawName !== rawDisplay));

  // 手机号形态账号（zcode-cn 的 131…@phone.local）显示打码；比较/判断仍用原文。
  const displayName = maskPhoneAccount(rawName)
    || xiaomiDisplayName
    || maskPhoneAccount(rawEmail)
    || maskPhoneAccount(rawDisplay)
    || (isOAuthConnection ? "OAuth Account" : isCookieConnection ? "Cookie Account" : "API Key");

  const secondaryDisplayName = hasCustomName
    ? null
    : rawName && rawEmail && rawName !== rawEmail
      ? maskPhoneAccount(rawEmail)
      : xiaomiDisplayName && rawEmail && rawEmail !== xiaomiDisplayName
        ? maskPhoneAccount(rawEmail)
        : rawName && rawDisplay && rawName !== rawDisplay
          ? maskPhoneAccount(rawDisplay)
          : null;

  // Single source of truth for the cooldown reading (issue #46). This used to
  // be recomputed twice in this file with two different filters: the value fed
  // the countdown chip sorted lock STRINGS with no expiry check, while the
  // boolean compared against Date.now() — so the chip could show a lock that had
  // already lapsed while the badge said the account was fine. One helper, one
  // answer, and the model names survive for the message below.
  //
  // Lazy initializer classifies ONCE for the first paint, so a connection that
  // mounts already-unavailable doesn't flash green for a frame before the
  // effect corrects it. The 1s interval below owns every later tick; the tick
  // bails out via sameConnectionCooldown because classification returns a fresh
  // object each call, and identity comparison would re-render a locked row
  // every second even though nothing visible changed (the countdown ticks on
  // CooldownTimer's own clock).
  const [cooldown, setCooldown] = useState(() => classifyConnectionCooldown(connection));

  useEffect(() => {
    const checkCooldown = () => {
      setCooldown((prev) => {
        const next = classifyConnectionCooldown(connection);
        return sameConnectionCooldown(prev, next) ? prev : next;
      });
    };

    checkCooldown();
    const hasAnyLock = Object.keys(connection).some((k) => k.startsWith("modelLock_") && connection[k]);
    const interval = hasAnyLock ? setInterval(checkCooldown, 1000) : null;
    return () => {
      if (interval) clearInterval(interval);
    };
  }, [connection]);

  const { state: effectiveStatus, earliestUntil: modelLockUntil } = cooldown;
  // Only a live lock shows a countdown. "partial" means some models are
  // cooling; "unavailable" means the whole account is.
  const isCooldown = effectiveStatus === "partial" || effectiveStatus === "unavailable";
  // "partial" is a new state (#46); every other status is already a word a user
  // can read, so only the new one needs a label. "needs-reauth" (dead refresh
  // token) is the second: the raw token would render as "needs-reauth".
  const statusLabel = effectiveStatus === "needs-reauth"
    ? translate("Needs re-auth")
    : effectiveStatus === "partial" ? translate("Partial") : effectiveStatus;

  // Google VALIDATION_REQUIRED errors surface their "Verify your account" URL in
  // the message text — render it as a jump link instead of a dead red string.
  // Real-name (实名) gates (StepFun CN) carry a face-verification URL instead;
  // same user need, different page, so fall back to it with its own link text.
  const verificationUrl = connection.isActive !== false
    ? extractAccountsVerificationUrl(connection.lastError)
    : null;
  const realnameUrl = connection.isActive !== false && !verificationUrl
    ? extractRealnameVerificationUrl(connection.lastError)
    : null;
  const gateUrl = verificationUrl || realnameUrl;
  const { copied, copy } = useCopyToClipboard();

  // Meoo 每日登录积分：与配额卡（ProviderLimits）同一颗按钮的逻辑——
  // 无领取接口，服务端做一次登录等价动作后以账面差值核验（claimed 才算
  // 领到）。状态留在行内（一行一个连接），结果在本行信息列行内展示。
  // 渲染条件与配额卡对齐：meoo 且非 external 行。
  const [meooClaiming, setMeooClaiming] = useState(false);
  const [meooClaimResult, setMeooClaimResult] = useState(null);
  const showMeooDailyClaim = connection.provider === "meoo" && !connection.external;

  const handleMeooDailyClaim = async () => {
    if (meooClaiming) return;
    setMeooClaiming(true);
    try {
      const response = await fetch(`/api/usage/${connection.id}/meoo-daily-claim`, { method: "POST" });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(result.error || result.message || "领取失败，请稍后重试");
      }
      setMeooClaimResult(result);
    } catch (error) {
      setMeooClaimResult({ claimed: false, balance: null, message: error.message || "领取失败，请稍后重试" });
    } finally {
      setMeooClaiming(false);
    }
  };

  // 商汤小浣熊每日积分签到：两步 prepare + claim，需滑块验证码时弹独立窗口
  // （/api/oauth/xiaohuanxiong/captcha），postMessage 回传 param 后带 claimToken 重试。
  const [xhxClaiming, setXhxClaiming] = useState(false);
  const [xhxClaimResult, setXhxClaimResult] = useState(null);
  const xhxPendingRef = useRef(null);
  const showXhxDailyClaim = connection.provider === "xiaohuanxiong" && !connection.external;

  const doXhxClaim = async (captchaParam = "", claimToken = null) => {
    const response = await fetch(`/api/usage/${connection.id}/xiaohuanxiong-daily-claim`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ captchaParam, claimToken }),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || result.message || "领取失败，请稍后重试");
    return result;
  };

  useEffect(() => {
    const onMessage = (event) => {
      if (event.origin !== window.location.origin) return;
      const d = event.data;
      if (!d || d.type !== "xhx-captcha" || typeof d.token !== "string") return;
      const pending = xhxPendingRef.current;
      if (!pending) return;
      xhxPendingRef.current = null;
      doXhxClaim(d.token, pending.claimToken)
        .then(setXhxClaimResult)
        .catch((error) => setXhxClaimResult({ claimed: false, outcome: "failed", points: 0, balance: null, message: error.message || "领取失败" }))
        .finally(() => setXhxClaiming(false));
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  });

  const handleXhxDailyClaim = async () => {
    if (xhxClaiming) return;
    setXhxClaiming(true);
    setXhxClaimResult(null);
    try {
      const result = await doXhxClaim();
      if (result.outcome === "need_captcha" && result.claimToken) {
        // 服务端无法静默过滑块：弹独立验证窗，等 postMessage 回来再带 claimToken 重试
        xhxPendingRef.current = { claimToken: result.claimToken };
        window.open("/api/oauth/xiaohuanxiong/captcha", "xhx-captcha", "width=460,height=600,noopener=false");
        setXhxClaimResult({ claimed: false, outcome: "need_captcha", points: 0, balance: null, message: "请在弹出的窗口中完成滑块验证，验证后自动继续领取" });
        return;
      }
      setXhxClaimResult(result);
      setXhxClaiming(false);
    } catch (error) {
      setXhxClaimResult({ claimed: false, outcome: "failed", points: 0, balance: null, message: error.message || "领取失败，请稍后重试" });
      setXhxClaiming(false);
    }
  };

  // QuWork 每日签到积分：状态门控（status → can_claim 才 claim），与实验功能页
  // 的自动签到（quworkCheckin 调度器，默认关闭）同一份实现。仅有账号 token 的连接可签到。
  const [quworkClaiming, setQuworkClaiming] = useState(false);
  const [quworkClaimResult, setQuworkClaimResult] = useState(null);
  const showQuworkDailyClaim = connection.provider === "quwork" && !connection.external;

  // QuWork 账号弹窗：微信绑定 / 邀请码·兑换码 / 我的邀请码（仅有账号 token 的连接）。
  const [showQuworkAccount, setShowQuworkAccount] = useState(false);
  const showQuworkAccountBtn = showQuworkDailyClaim && connection.providerSpecificData?.quworkTokenOnly !== true;
  const quworkPsd = connection.provider === "quwork" ? connection.providerSpecificData || {} : {};
  const quworkAccountBits = connection.provider === "quwork" && typeof quworkPsd.quworkWechatBound === "boolean"
    ? [
      quworkPsd.quworkWechatBound ? "微信已绑定" : "微信未绑定",
      quworkPsd.quworkAffCode ? `我的邀请码 ${quworkPsd.quworkAffCode}` : "",
      quworkPsd.quworkInviterId ? `邀请人 ${quworkPsd.quworkInviterId}` : "",
    ].filter(Boolean)
    : [];

  const handleQuworkDailyClaim = async () => {
    if (quworkClaiming) return;
    setQuworkClaiming(true);
    try {
      const response = await fetch(`/api/usage/${connection.id}/quwork-daily-claim`, { method: "POST" });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error || result.message || "领取失败，请稍后重试");
      setQuworkClaimResult(result);
    } catch (error) {
      setQuworkClaimResult({ claimed: false, balance: null, message: error.message || "领取失败，请稍后重试" });
    } finally {
      setQuworkClaiming(false);
    }
  };

  // LobsterAI（有道龙虾）每日积分礼 + 邀请有礼。签到与实验功能页的自动签到
  // （lobsteraiCheckin 调度器，默认关闭）同一份实现：先查 claimedToday 再签。
  // 邀请按钮生成/读取邀请码并把门户同款邀请文案复制到剪贴板。
  const showLobsterAI = connection.provider === "lobsterai" && !connection.external;
  const [lobsterCheckingIn, setLobsterCheckingIn] = useState(false);
  const [lobsterInviting, setLobsterInviting] = useState(false);
  const [lobsterResult, setLobsterResult] = useState(null);

  const handleLobsterCheckin = async () => {
    if (lobsterCheckingIn) return;
    setLobsterCheckingIn(true);
    try {
      const response = await fetch(`/api/usage/${connection.id}/lobsterai-checkin`, { method: "POST" });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error || result.message || "签到失败，请稍后重试");
      setLobsterResult({ ok: result.claimed === true || result.outcome === "already", message: result.message });
    } catch (error) {
      setLobsterResult({ ok: false, message: error.message || "签到失败，请稍后重试" });
    } finally {
      setLobsterCheckingIn(false);
    }
  };

  const handleLobsterInvite = async () => {
    if (lobsterInviting) return;
    setLobsterInviting(true);
    try {
      const response = await fetch(`/api/usage/${connection.id}/lobsterai-invite`, { method: "POST" });
      const result = await response.json().catch(() => ({}));
      if (!response.ok || result.success === false) throw new Error(result.error || "读取邀请信息失败");
      let copied = false;
      if (result.share?.text && typeof navigator !== "undefined" && navigator.clipboard) {
        try {
          await navigator.clipboard.writeText(result.share.text);
          copied = true;
        } catch { /* clipboard may be blocked on http */ }
      }
      const progress = result.nextThreshold ? `${result.invitedCount}/${result.nextThreshold}` : String(result.invitedCount);
      setLobsterResult({
        ok: true,
        message: [
          result.code ? `邀请码 ${result.code}` : "未能生成邀请码",
          `已邀请 ${progress} 人（第${result.currentStage}阶段${result.nextReward ? `，达成奖 ${result.nextReward} 积分` : ""}）`,
          `累计邀请奖励 ${result.totalRewardCredits} 积分`,
          copied ? "邀请文案已复制" : "",
        ].filter(Boolean).join(" · "),
      });
    } catch (error) {
      setLobsterResult({ ok: false, message: error.message || "读取邀请信息失败" });
    } finally {
      setLobsterInviting(false);
    }
  };

  // Lingxi 每日签到（每日灵点领取）：手动触发与自动调度走同一协议
  // （任务状态门控，绝不盲打 claim）。渲染条件与配额卡对齐：lingxi 且非 external 行。
  const [lingxiCheckingIn, setLingxiCheckingIn] = useState(false);
  const [lingxiCheckinResult, setLingxiCheckinResult] = useState(null);
  const showLingxiCheckin = connection.provider === "lingxi" && !connection.external;

  const handleLingxiCheckin = async () => {
    if (lingxiCheckingIn) return;
    setLingxiCheckingIn(true);
    try {
      const response = await fetch(`/api/usage/${connection.id}/lingxi-checkin`, { method: "POST" });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(result.error || result.message || "签到失败，请稍后重试");
      }
      setLingxiCheckinResult(result);
    } catch (error) {
      setLingxiCheckinResult({ claimed: false, message: error.message || "签到失败，请稍后重试" });
    } finally {
      setLingxiCheckingIn(false);
    }
  };

  // TeleAgent 门户手动签到（operationToken / Cookie）：服务端先查 checkDayTask，
  // 未签才调 checkTask，领完复查；重复点击由服务端幂等门控 + in-flight 锁兜住。
  const [teleagentCheckingIn, setTeleagentCheckingIn] = useState(false);
  const [teleagentCheckinResult, setTeleagentCheckinResult] = useState(null);
  const showTeleagentCheckin = connection.provider === "teleagent" && !connection.external;

  const handleTeleagentCheckin = async () => {
    if (teleagentCheckingIn) return;
    setTeleagentCheckingIn(true);
    try {
      const response = await fetch(`/api/usage/${connection.id}/teleagent-checkin`, { method: "POST" });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(result.error || result.message || "签到失败，请稍后重试");
      }
      setTeleagentCheckinResult(result);
    } catch (error) {
      setTeleagentCheckinResult({ status: "failed", claimed: false, message: error.message || "签到失败，请稍后重试" });
    } finally {
      setTeleagentCheckingIn(false);
    }
  };

  const getStatusVariant = () => getConnectionStatusVariant(connection.isActive, effectiveStatus);

  const getOneByOneVariant = () => {
    if (!oneByOneStatus) return "default";
    if (oneByOneStatus.state === "success") return "success";
    if (oneByOneStatus.state === "failed") return "error";
    if (oneByOneStatus.state === "testing") return "primary";
    return "default";
  };

  const getOneByOneLabel = () => {
    if (!oneByOneStatus) return null;
    if (oneByOneStatus.state === "queued") return translate("queued");
    if (oneByOneStatus.state === "testing") return translate("testing");
    if (oneByOneStatus.state === "success") return translate("success");
    if (oneByOneStatus.state === "failed") return oneByOneStatus.error ? `${translate("failed")}: ${oneByOneStatus.error}` : translate("failed");
    return null;
  };

  return (
    <div className={`group flex min-w-0 flex-col gap-3 rounded-lg p-2 transition-colors hover:bg-black/[0.02] dark:hover:bg-white/[0.02] sm:flex-row sm:items-center sm:justify-between ${connection.isActive === false ? "opacity-60" : ""}`}>
      <div className="flex min-w-0 flex-1 items-start gap-2 sm:items-center sm:gap-3">
        {/* Priority arrows */}
        <div className="flex shrink-0 flex-col">
          <button
            onClick={onMoveUp}
            disabled={isFirst}
            className={`p-0.5 rounded ${isFirst ? "text-text-muted/30 cursor-not-allowed" : "hover:bg-sidebar text-text-muted hover:text-primary"}`}
          >
            <span className="material-symbols-outlined text-sm">keyboard_arrow_up</span>
          </button>
          <button
            onClick={onMoveDown}
            disabled={isLast}
            className={`p-0.5 rounded ${isLast ? "text-text-muted/30 cursor-not-allowed" : "hover:bg-sidebar text-text-muted hover:text-primary"}`}
          >
            <span className="material-symbols-outlined text-sm">keyboard_arrow_down</span>
          </button>
        </div>
        <span className="material-symbols-outlined shrink-0 text-base text-text-muted">
          {authIcon}
        </span>
        <div className="flex-1 min-w-0">
          <p className="text-sm font-medium truncate">{displayName}</p>
          {secondaryDisplayName && (
            <p className="text-xs text-text-muted truncate">{secondaryDisplayName}</p>
          )}
          <div className="mt-1 flex min-w-0 flex-wrap items-center gap-1.5 sm:gap-2">
            <Badge variant={getStatusVariant()} size="sm" dot>
              {connection.isActive === false ? translate("disabled") : (statusLabel || translate("Unknown"))}
            </Badge>
            <Badge variant="default" size="sm">
              {authLabel}
            </Badge>
            {isTeleagent && (
              <>
                <Badge
                  variant={hasTeleagentSso ? "success" : "warning"}
                  size="sm"
                  title={translate("Chat requires a TeleAgent SSO JWT; the portal operationToken cannot chat")}
                >
                  {hasTeleagentSso ? "聊天 SSO" : (hasTeleagentPortal ? "仅签到" : "未授权聊天")}
                </Badge>
                {hasTeleagentPortal && (
                  <Badge variant="info" size="sm" title={translate("Portal operationToken is only used for daily check-in")}>
                    签到凭据
                  </Badge>
                )}
                {teleagentLegacy && (
                  <Badge variant="error" size="sm" title={translate("This row used the portal token as a chat JWT — re-authorize")}>
                    需重新授权
                  </Badge>
                )}
              </>
            )}
            {secondaryAuthLabel && (
              <Badge variant="default" size="sm">
                {secondaryAuthLabel}
              </Badge>
            )}
            {privacyOn && (
              <Badge variant="default" size="sm" title={translate("Privacy redaction on: secrets in the request body are redacted for this upstream")}>
                🔒
              </Badge>
            )}
            {hasCdSyncBadge(connection.provider) && (
              <Badge
                variant={isCdSynced ? "primary" : "neutral"}
                size="sm"
                title={translate(cdSyncBadgeTitleKey(connection))}
              >
                {isCdSynced ? "CD Sync" : "Native"}
              </Badge>
            )}
            {hasAnyProxy && (
              <Badge variant={proxyBadgeVariant} size="sm">
                Proxy
              </Badge>
            )}
            {countdown.date && (
              <Badge
                variant="outline"
                size="sm"
                title={`${translate("Earliest package")}: ${countdown.name || translate("Quota package")} (${new Date(countdown.date).toLocaleString()})`}
              >
                <span className="material-symbols-outlined text-[12px] mr-1">schedule</span>
                {formatExpiry(countdown.date)}
              </Badge>
            )}
            {isCooldown && connection.isActive !== false && !connection.lastError && <CooldownTimer until={modelLockUntil} />}
            {connection.lastError && connection.isActive !== false && (
              <span className="inline-flex items-center gap-1 max-w-full truncate text-xs text-red-500 sm:max-w-[380px]" title={translateQuotaError(connection.lastError)}>
                {isCooldown && <CooldownTimer until={modelLockUntil} inline />}
                {translateQuotaError(connection.lastError)}
              </span>
            )}
            {gateUrl && (
              <>
                <a
                  href={gateUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  title={translate("Recommended: open in an incognito window and sign in with the affected account")}
                  className="shrink-0 text-xs text-blue-500 underline hover:text-blue-400"
                >
                  {translate(realnameUrl ? "Complete verification" : "Verify your account")}
                </a>
                <button
                  type="button"
                  onClick={() => copy(gateUrl, "verification")}
                  title={translate("Copy link")}
                  className="shrink-0 text-xs text-text-muted hover:text-primary"
                >
                  <span className="material-symbols-outlined text-sm align-middle">
                    {copied === "verification" ? "check" : "content_copy"}
                  </span>
                </button>
              </>
            )}
            <span className="text-xs text-text-muted">#{connection.priority}</span>
            {connection.globalPriority && (
              <span className="text-xs text-text-muted">Auto: {connection.globalPriority}</span>
            )}
            {getOneByOneLabel() && (
              <Badge variant={getOneByOneVariant()} size="sm">
                {getOneByOneLabel()}
              </Badge>
            )}
          </div>
          {hasAnyProxy && (
            <div className="mt-1 flex items-center gap-2 flex-wrap">
              <span className="max-w-full truncate text-[11px] text-text-muted sm:max-w-[420px]" title={proxyDisplayText}>
                {proxyDisplayText}
              </span>
              {maskedProxyUrl && (
                <code className="max-w-full truncate rounded bg-black/5 px-1 py-0.5 font-mono text-[10px] text-text-muted dark:bg-white/5 sm:max-w-[260px]">
                  {maskedProxyUrl}
                </code>
              )}
              {noProxyText && (
                <span className="max-w-full truncate text-[11px] text-text-muted sm:max-w-[320px]" title={noProxyText}>
                  no_proxy: {noProxyText}
                </span>
              )}
            </div>
          )}
          {lobsterResult && (
            <p
              className={`mt-1 flex items-center gap-1 text-[11px] ${
                lobsterResult.ok ? "text-green-600 dark:text-green-400" : "text-text-muted"
              }`}
            >
              <span className="material-symbols-outlined shrink-0 text-[12px]">
                {lobsterResult.ok ? "check_circle" : "info"}
              </span>
              <span>{lobsterResult.message}</span>
            </p>
          )}
          {quworkClaimResult && (
            <p
              className={`mt-1 flex items-center gap-1 text-[11px] ${
                quworkClaimResult.claimed ? "text-green-600 dark:text-green-400" : "text-text-muted"
              }`}
            >
              <span className="material-symbols-outlined shrink-0 text-[12px]">
                {quworkClaimResult.claimed ? "check_circle" : "info"}
              </span>
              <span>
                {quworkClaimResult.message}
                {typeof quworkClaimResult.balance === "number" && ` · 余额 ${quworkClaimResult.balance} 积分`}
              </span>
            </p>
          )}
          {teleagentCheckinResult && (
            <p
              className={`mt-1 flex items-center gap-1 text-[11px] ${
                teleagentCheckinResult.status === "failed"
                  ? "text-text-muted"
                  : "text-green-600 dark:text-green-400"
              }`}
            >
              <span className="material-symbols-outlined shrink-0 text-[12px]">
                {teleagentCheckinResult.status === "failed" ? "info" : "check_circle"}
              </span>
              <span>{teleagentCheckinResult.message}</span>
            </p>
          )}
          {xhxClaimResult && (
            <p
              className={`mt-1 flex items-center gap-1 text-[11px] ${
                xhxClaimResult.claimed ? "text-green-600 dark:text-green-400" : "text-text-muted"
              }`}
            >
              <span className="material-symbols-outlined shrink-0 text-[12px]">
                {xhxClaimResult.claimed ? "check_circle" : "info"}
              </span>
              <span>
                {xhxClaimResult.message}
                {typeof xhxClaimResult.balance === "number" && ` · 余额 ${xhxClaimResult.balance} 积分`}
              </span>
            </p>
          )}
          {quworkAccountBits.length > 0 && (
            <p className="mt-1 flex items-center gap-1 text-[11px] text-text-muted">
              <span className="material-symbols-outlined shrink-0 text-[12px]">{quworkPsd.quworkWechatBound ? "verified_user" : "person_alert"}</span>
              <span>{quworkAccountBits.join(" · ")}</span>
            </p>
          )}
          {connection.provider === "quwork" && connection.providerSpecificData?.quworkAccessError && !quworkClaimResult && (
            <p className="mt-1 flex items-center gap-1 text-[11px] text-amber-600 dark:text-amber-400">
              <span className="material-symbols-outlined shrink-0 text-[12px]">warning</span>
              <span>{connection.providerSpecificData.quworkAccessError}</span>
            </p>
          )}
          {meooClaimResult && (
            <p
              className={`mt-1 flex items-center gap-1 text-[11px] ${
                meooClaimResult.claimed
                  ? "text-green-600 dark:text-green-400"
                  : "text-text-muted"
              }`}
            >
              <span className="material-symbols-outlined shrink-0 text-[12px]">
                {meooClaimResult.claimed ? "check_circle" : "info"}
              </span>
              <span>
                {meooClaimResult.message}
                {typeof meooClaimResult.balance === "number" &&
                  ` · 余额 ${meooClaimResult.balance} 积分`}
              </span>
            </p>
          )}
        </div>
      </div>
      <div className="flex w-full items-center justify-between gap-2 sm:w-auto sm:justify-end">
        <div className="grid flex-1 grid-cols-3 gap-1 sm:flex sm:flex-none">
          {/* Proxy button with inline dropdown */}
          {(proxyPools || []).length > 0 && (
            <div>
              <button
                ref={proxyBtnRef}
                onClick={toggleProxyDropdown}
                className={`flex w-full flex-col items-center rounded px-2 py-1 transition-colors hover:bg-black/5 dark:hover:bg-white/5 ${hasAnyProxy ? "text-primary" : "text-text-muted hover:text-primary"}`}
                disabled={updatingProxy}
              >
                <span className="material-symbols-outlined text-[18px]">
                  {updatingProxy ? "progress_activity" : "lan"}
                </span>
                <span className="text-[10px] leading-tight">Proxy</span>
              </button>
              {showProxyDropdown && typeof document !== "undefined" && createPortal(
                <div
                  ref={proxyDropdownRef}
                  style={proxyDropdownStyle}
                  className="z-50 max-w-[78vw] min-w-[160px] overflow-y-auto rounded-lg border border-border bg-bg py-1 shadow-lg"
                >
                  <button
                    onClick={() => handleSelectProxy("__none__")}
                    className={`w-full text-left px-3 py-1.5 text-sm hover:bg-black/5 dark:hover:bg-white/5 ${!boundProxyPoolId ? "text-primary font-medium" : "text-text-main"}`}
                  >
                    None
                  </button>
                  {(proxyPools || []).map((pool) => (
                    <button
                      key={pool.id}
                      onClick={() => handleSelectProxy(pool.id)}
                      className={`w-full text-left px-3 py-1.5 text-sm hover:bg-black/5 dark:hover:bg-white/5 ${boundProxyPoolId === pool.id ? "text-primary font-medium" : "text-text-main"}`}
                    >
                      {pool.name}
                    </button>
                  ))}
                </div>,
                document.body
              )}
            </div>
          )}
          {autoPing && (
            <Tooltip text={autoPingTooltip}>
              <button
                type="button"
                onClick={() => autoPing.onConfigure?.()}
                aria-label="Configure auto-ping"
                className={`flex w-full flex-col items-center rounded px-2 py-1 transition-colors hover:bg-black/5 dark:hover:bg-white/5 ${autoPing.isActive ? "text-primary" : "text-text-muted hover:text-primary"}`}
              >
                <span className="material-symbols-outlined text-[18px]">bolt</span>
                <span className="text-[10px] leading-tight">Auto-ping</span>
              </button>
            </Tooltip>
          )}
          {showLobsterAI && (
            <Tooltip text="LobsterAI 每日积分礼（先查今日状态，未签才签；也可在实验功能页开启自动签到）">
              <button
                type="button"
                onClick={handleLobsterCheckin}
                disabled={lobsterCheckingIn}
                aria-label="每日签到"
                className="flex w-full flex-col items-center rounded px-2 py-1 text-text-muted transition-colors hover:bg-black/5 hover:text-primary dark:hover:bg-white/5 disabled:cursor-not-allowed disabled:opacity-60"
              >
                <span className={`material-symbols-outlined text-[18px] ${lobsterCheckingIn ? "animate-spin" : ""}`}>
                  {lobsterCheckingIn ? "progress_activity" : "redeem"}
                </span>
                <span className="text-[10px] leading-tight">每日签到</span>
              </button>
            </Tooltip>
          )}
          {showLobsterAI && (
            <Tooltip text="LobsterAI 邀请有礼：生成/查看我的邀请码与进度，并复制邀请文案">
              <button
                type="button"
                onClick={handleLobsterInvite}
                disabled={lobsterInviting}
                aria-label="邀请"
                className="flex w-full flex-col items-center rounded px-2 py-1 text-text-muted transition-colors hover:bg-black/5 hover:text-primary dark:hover:bg-white/5 disabled:cursor-not-allowed disabled:opacity-60"
              >
                <span className={`material-symbols-outlined text-[18px] ${lobsterInviting ? "animate-spin" : ""}`}>
                  {lobsterInviting ? "progress_activity" : "group_add"}
                </span>
                <span className="text-[10px] leading-tight">邀请</span>
              </button>
            </Tooltip>
          )}
          {showQuworkDailyClaim && (
            <Tooltip text="QuWork 每日签到领积分（先查状态，可领才领；也可在实验功能页开启自动领取）">
              <button
                type="button"
                onClick={handleQuworkDailyClaim}
                disabled={quworkClaiming}
                aria-label="每日领积分"
                className="flex w-full flex-col items-center rounded px-2 py-1 text-text-muted transition-colors hover:bg-black/5 hover:text-primary dark:hover:bg-white/5 disabled:cursor-not-allowed disabled:opacity-60"
              >
                <span className={`material-symbols-outlined text-[18px] ${quworkClaiming ? "animate-spin" : ""}`}>
                  {quworkClaiming ? "progress_activity" : "redeem"}
                </span>
                <span className="text-[10px] leading-tight">每日领积分</span>
              </button>
            </Tooltip>
          )}
          {showXhxDailyClaim && (
            <Tooltip text="商汤小浣熊每日积分签到（两步领取；需滑块验证时弹窗完成）">
              <button
                type="button"
                onClick={handleXhxDailyClaim}
                disabled={xhxClaiming}
                aria-label="每日领积分"
                className="flex w-full flex-col items-center rounded px-2 py-1 text-text-muted transition-colors hover:bg-black/5 hover:text-primary dark:hover:bg-white/5 disabled:cursor-not-allowed disabled:opacity-60"
              >
                <span className={`material-symbols-outlined text-[18px] ${xhxClaiming ? "animate-spin" : ""}`}>
                  {xhxClaiming ? "progress_activity" : "redeem"}
                </span>
                <span className="text-[10px] leading-tight">每日领积分</span>
              </button>
            </Tooltip>
          )}
          {showQuworkAccountBtn && (
            <Tooltip text="QuWork 账号：绑定微信、填写邀请码/兑换码、查看我的邀请码">
              <button
                type="button"
                onClick={() => setShowQuworkAccount(true)}
                aria-label="QuWork 账号"
                className="flex w-full flex-col items-center rounded px-2 py-1 text-text-muted transition-colors hover:bg-black/5 hover:text-primary dark:hover:bg-white/5"
              >
                <span className="material-symbols-outlined text-[18px]">manage_accounts</span>
                <span className="text-[10px] leading-tight">账号</span>
              </button>
            </Tooltip>
          )}
          {showQuworkAccount && (
            <QuworkAccountModal isOpen={showQuworkAccount} onClose={() => setShowQuworkAccount(false)} connection={connection} />
          )}
          {showMeooDailyClaim && (
            <Tooltip text="每日首次登录 Meoo 自动赠送 2000 积分 — 点击触发登录动作并核验到账">
              <button
                type="button"
                onClick={handleMeooDailyClaim}
                disabled={meooClaiming}
                aria-label="每日领积分"
                className="flex w-full flex-col items-center rounded px-2 py-1 text-text-muted transition-colors hover:bg-black/5 hover:text-primary dark:hover:bg-white/5 disabled:cursor-not-allowed disabled:opacity-60"
              >
                <span className={`material-symbols-outlined text-[18px] ${meooClaiming ? "animate-spin" : ""}`}>
                  {meooClaiming ? "progress_activity" : "redeem"}
                </span>
                <span className="text-[10px] leading-tight">每日领积分</span>
              </button>
            </Tooltip>
          )}
          {showLingxiCheckin && (
            <Tooltip
              text={
                lingxiCheckinResult?.message ||
                "每日签到领灵点（任务状态门控，已签直接返回不重复打 claim）"
              }
            >
              <button
                type="button"
                onClick={handleLingxiCheckin}
                disabled={lingxiCheckingIn}
                aria-label="每日签到"
                className="flex w-full flex-col items-center rounded px-2 py-1 text-text-muted transition-colors hover:bg-black/5 hover:text-primary dark:hover:bg-white/5 disabled:cursor-not-allowed disabled:opacity-60"
              >
                <span className={`material-symbols-outlined text-[18px] ${lingxiCheckingIn ? "animate-spin" : ""}`}>
                  {lingxiCheckingIn ? "progress_activity" : "task_alt"}
                </span>
                <span className="text-[10px] leading-tight">每日签到</span>
              </button>
            </Tooltip>
          )}
          {showTeleagentCheckin && (
            <Tooltip
              text={
                teleagentCheckinResult?.message ||
                "TeleAgent 每日签到（门户 checkDayTask 门控，未签才领取并复查）"
              }
            >
              <button
                type="button"
                onClick={handleTeleagentCheckin}
                disabled={teleagentCheckingIn}
                aria-label="每日签到"
                className="flex w-full flex-col items-center rounded px-2 py-1 text-text-muted transition-colors hover:bg-black/5 hover:text-primary dark:hover:bg-white/5 disabled:cursor-not-allowed disabled:opacity-60"
              >
                <span className={`material-symbols-outlined text-[18px] ${teleagentCheckingIn ? "animate-spin" : ""}`}>
                  {teleagentCheckingIn ? "progress_activity" : "task_alt"}
                </span>
                <span className="text-[10px] leading-tight">每日签到</span>
              </button>
            </Tooltip>
          )}
          {Number(connection.providerSpecificData?.cookieSlot) > 1 && (
            <span
              className="inline-flex items-center rounded-full bg-surface-2 px-2 py-0.5 text-[10px] font-semibold text-text-muted"
              title={translate("此会话来自登录槽 {n}（独立持久登录分区，与其它会话互不可见）").replace("{n}", String(connection.providerSpecificData.cookieSlot))}
            >
              {translate("会话 {n}").replace("{n}", String(connection.providerSpecificData.cookieSlot))}
            </span>
          )}
          {onReauth && (
            <button
              onClick={onReauth}
              title={reauthTitle ? translate(reauthTitle) : translate("Re-login (QR code)")}
              className="flex flex-col items-center rounded px-2 py-1 text-text-muted hover:bg-black/5 hover:text-primary dark:hover:bg-white/5"
            >
              <span className="material-symbols-outlined text-[18px]">{reauthIcon}</span>
              <span className="text-[10px] leading-tight">{translate(reauthLabel || "Re-login")}</span>
            </button>
          )}
          {onSlotLogin && (
            <Tooltip text={translate("登录（槽 {n}）· 独立持久会话分区").replace("{n}", String(cookieSlot))}>
              <button
                onClick={() => onSlotLogin(cookieSlot)}
                className="flex flex-col items-center rounded px-2 py-1 text-text-muted hover:bg-black/5 hover:text-primary dark:hover:bg-white/5"
              >
                <span className="material-symbols-outlined text-[18px]">switch_account</span>
                <span className="text-[10px] leading-tight">{translate("槽 {n}").replace("{n}", String(cookieSlot))}</span>
              </button>
            </Tooltip>
          )}
          <button onClick={onEdit} className="flex flex-col items-center rounded px-2 py-1 text-text-muted hover:bg-black/5 hover:text-primary dark:hover:bg-white/5">
            <span className="material-symbols-outlined text-[18px]">edit</span>
            <span className="text-[10px] leading-tight">Edit</span>
          </button>
          <button onClick={onDelete} className="flex flex-col items-center rounded px-2 py-1 text-red-500 hover:bg-red-500/10">
            <span className="material-symbols-outlined text-[18px]">delete</span>
            <span className="text-[10px] leading-tight">Delete</span>
          </button>
        </div>
        <Toggle
          size="sm"
          checked={connection.isActive ?? true}
          onChange={onToggleActive}
          title={(connection.isActive ?? true) ? "Disable connection" : "Enable connection"}
        />
      </div>
    </div>
  );
}

ConnectionRow.propTypes = {
  connection: PropTypes.shape({
    id: PropTypes.string,
    provider: PropTypes.string,
    external: PropTypes.bool,
    name: PropTypes.string,
    email: PropTypes.string,
    displayName: PropTypes.string,
    modelLockUntil: PropTypes.string,
    testStatus: PropTypes.string,
    isActive: PropTypes.bool,
    lastError: PropTypes.string,
    priority: PropTypes.number,
    globalPriority: PropTypes.number,
  }).isRequired,
  proxyPools: PropTypes.arrayOf(PropTypes.shape({
    id: PropTypes.string,
    name: PropTypes.string,
    proxyUrl: PropTypes.string,
    noProxy: PropTypes.string,
    isActive: PropTypes.bool,
  })),
  isOAuth: PropTypes.bool.isRequired,
  isFirst: PropTypes.bool.isRequired,
  isLast: PropTypes.bool.isRequired,
  onMoveUp: PropTypes.func.isRequired,
  onMoveDown: PropTypes.func.isRequired,
  onToggleActive: PropTypes.func.isRequired,
  onUpdateProxy: PropTypes.func,
  onEdit: PropTypes.func.isRequired,
  onDelete: PropTypes.func.isRequired,
  oneByOneStatus: PropTypes.shape({
    state: PropTypes.string,
    error: PropTypes.string,
  }),
  autoPing: PropTypes.shape({
    isActive: PropTypes.bool,
    reactiveOn: PropTypes.bool,
    scheduleOn: PropTypes.bool,
    scheduleSummary: PropTypes.string,
    provider: PropTypes.string,
    onConfigure: PropTypes.func,
  }),
  onReauth: PropTypes.func,
  reauthIcon: PropTypes.string,
  reauthTitle: PropTypes.string,
  reauthLabel: PropTypes.string,
};
