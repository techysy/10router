"use client";

// TeleAgent 连接向导。弹窗壳与其它供应商的登录弹窗一致（顶部 tab 选主路径 +
// 底部按钮），不额外做 A/B/C 编号，避免看起来像另一个产品。
//
// 主路径（默认「浏览器登录」）：
//   浏览器登录：桌面壳内开 TeleAgent 隔离登录窗，关窗前每 1.5s 自动收割；
//     本机部署（localhost）用一次性临时 Chrome + CDP 读 HttpOnly Cookie。
//   本机客户端：从已登录的 TeleAgent 客户端读 token.json / Cookie（macOS/Windows）。
// 高级选项（默认折叠）：粘贴凭据、一次性书签（依赖 document.cookie，读不到
//   HttpOnly 的 SSO JWT，仅兜底）、网关 apiKey。
//
// 风险提示必须显式勾选；所有请求都只回布尔量，token 不进入 React state。

import { useEffect, useRef, useState } from "react";
import PropTypes from "prop-types";
import { Button, Modal } from "@/shared/components";
import { TELEAGENT_RISK_NOTICE_VERSION } from "open-sse/config/teleagentConfig.js";

const RISK_VERSION = TELEAGENT_RISK_NOTICE_VERSION;

const DESKTOP_MESSAGES = {
  DESKTOP_UNSUPPORTED: "自动读取只支持 macOS / Windows。请改用浏览器登录或粘贴。",
  DESKTOP_NOT_INSTALLED: "没有检测到 TeleAgent 桌面客户端。请先安装并登录，或改用浏览器登录。",
  DESKTOP_NO_SESSION: "客户端已安装但没有本地登录会话。请打开 TeleAgent 客户端登录后再试。",
  DESKTOP_KEYCHAIN_DENIED: "macOS 钥匙串拒绝了访问。请在系统弹窗里允许后重试。",
  DESKTOP_DECRYPT_FAILED: "客户端会话解密失败。请重新登录客户端后再试。",
  DESKTOP_TOKEN_INVALID: "客户端会话里没有可用的 TeleAgent 登录态。请重新登录后再试。",
  TELEAGENT_SSO_MISSING: "只拿到门户 operationToken，缺少聊天 SSO JWT。请用浏览器登录或从客户端读取。",
  TELEAGENT_CHROME_NOT_FOUND: "未找到 Chrome/Chromium。请安装 Chrome，或改用粘贴凭据。",
  TELEAGENT_CDP_START_FAILED: "临时 Chrome 启动失败。请检查本机 Chrome 是否可运行，或改用粘贴凭据。",
  TELEAGENT_CDP_TIMEOUT: "等待登录 5 分钟超时，临时窗口已关闭。请重试或改用粘贴凭据。",
  TELEAGENT_CDP_WINDOW_CLOSED: "临时 Chrome 窗口在登录完成前被关闭。请重试。",
  TELEAGENT_CDP_SSO_MISSING: "只读到门户 operationToken，没读到 HttpOnly 的聊天 SSO JWT。请确认登录的是聊天页。",
  TELEAGENT_CDP_ALREADY_RUNNING: "已有临时 Chrome 窗口在等待登录，请先完成或关闭它。",
};

export default function TeleagentConnectModal({ isOpen, onClose, onConnected }) {
  const [mode, setMode] = useState("browser");
  const [risk, setRisk] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState(null);
  const [saved, setSaved] = useState(null);
  const [probe, setProbe] = useState(null);
  const [capture, setCapture] = useState(null);
  const [cdpLastCookies, setCdpLastCookies] = useState([]);
  const [cdpLastParsed, setCdpLastParsed] = useState(null);
  const [paste, setPaste] = useState("");
  const [preview, setPreview] = useState(null);
  const [gatewayKey, setGatewayKey] = useState("");
  const [gatewaySource, setGatewaySource] = useState("");
  const [gatewayError, setGatewayError] = useState("");
  const [inShell] = useState(() => typeof window !== "undefined" && !!window.sessionPool?.login);
  const [isLocal] = useState(() => typeof window !== "undefined"
    && /^(localhost|127\.0\.0\.1|\[::1\])$/i.test(window.location.hostname));
  // 能否由服务端自动打开浏览器：桌面壳开隔离窗口，本机部署开临时 Chrome；
  // 远程部署（10Router 在 NAS/服务器）Chrome 会开在服务端，用户看不到，只能粘贴/书签。
  const canAutoOpenBrowser = inShell || isLocal;
  const openedAt = useRef(0);
  const pollTimer = useRef(null);
  const loginRequested = useRef(false);
  const attemptRef = useRef(0);
  const cdpSessionId = useRef("");
  // 桌面壳登录窗绑定第一次生成的 captureId；返回再进入必须复用它，否则壳
  // 回传的会话对不上（新令牌不会被壳使用，旧令牌又可能过期）。
  const shellCaptureRef = useRef(null);
  // 超时状态机：A 5 分钟 timeout、A2 10 分钟 ot_expired、B 15 秒读取超时。
  const [phase, setPhase] = useState("idle");
  const [startedAt, setStartedAt] = useState(0);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const abortRef = useRef(null);
  const deadlineTimer = useRef(null);

  const cleanup = () => {
    if (pollTimer.current) clearInterval(pollTimer.current);
    pollTimer.current = null;
  };

  const clearDeadline = () => {
    if (deadlineTimer.current) clearTimeout(deadlineTimer.current);
    deadlineTimer.current = null;
  };

  const disarmTimer = () => {
    clearDeadline();
    setStartedAt(0);
    setPhase("idle");
  };

  const armTimer = (ms, timeoutPhase) => {
    clearDeadline();
    const now = Date.now();
    setNowTick(now);
    setStartedAt(now);
    setPhase("waiting");
    deadlineTimer.current = setTimeout(() => {
      deadlineTimer.current = null;
      if (pollTimer.current) {
        clearInterval(pollTimer.current);
        pollTimer.current = null;
      }
      abortRef.current?.abort?.();
      setStartedAt(0);
      setBusy(false);
      setError("");
      setPhase(timeoutPhase);
    }, ms);
  };

  useEffect(() => {
    if (!startedAt) return undefined;
    const id = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(id);
  }, [startedAt]);

  useEffect(() => {
    if (!isOpen) return;
    openedAt.current = Date.now();
    fetch("/api/oauth/teleagent/desktop/probe")
      .then((r) => r.json())
      .then((j) => setProbe(j))
      .catch(() => setProbe(null));
    fetch("/api/oauth/teleagent/gateway-key")
      .then((r) => r.json())
      .then((j) => {
        if (j?.found && j.apiKey) {
          setGatewayKey(j.apiKey);
          setGatewaySource(j.source || "本机客户端");
        }
      })
      .catch(() => {});
    return () => {
      cleanup();
      clearDeadline();
    };
  }, [isOpen]);

  const finish = (connection) => {
    cleanup();
    disarmTimer();
    setResult(connection);
    setBusy(false);
    if (gatewayKey.trim() && connection?.id) {
      fetch("/api/oauth/teleagent/gateway-key", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ connectionId: connection.id, apiKey: gatewayKey.trim() }),
      })
        .then((r) => r.json().then((j) => ({ ok: r.ok, j })))
        .then(({ ok, j }) => { if (!ok) setGatewayError(j?.error || "网关 apiKey 保存失败"); })
        .catch((e) => setGatewayError(String(e?.message || e)));
    }
    if (onConnected) onConnected();
  };

  // 返回上一步：只停止轮询与清除当步错误，保留已选路径、已填内容、捕获 token。
  // 成功页返回时把结果收进 saved（连接已在服务端落库），回到默认的主路径页。
  const goBack = () => {
    cleanup();
    cancelCdp();
    disarmTimer();
    abortRef.current?.abort?.();
    attemptRef.current += 1;
    setBusy(false);
    setError("");
    if (result) {
      setSaved(result);
      setResult(null);
      // 成功时捕获令牌已被服务端消费；重新选路径要换一张新令牌，避免复用过期会话。
      setCapture(null);
      loginRequested.current = false;
      shellCaptureRef.current = null;
    }
    setMode("browser");
  };

  const request = async (url, options) => {
    const res = await fetch(url, options);
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.ok === false) {
      const mapped = DESKTOP_MESSAGES[body.code] || body.error || `HTTP ${res.status}`;
      throw new Error(mapped);
    }
    return body;
  };

  const ensureRisk = () => {
    if (!risk) {
      setError("请先勾选风险确认：这是非官方接口，可能触发上游风控或封号。");
      return false;
    }
    return true;
  };

  // 服务端 commit 会校验版本与确认时间；三条路径共用同一条同意记录。
  const riskNoticePayload = (source) => ({
    version: TELEAGENT_RISK_NOTICE_VERSION,
    agreedAt: new Date().toISOString(),
    source,
  });

  // A. 桌面壳内浏览器登录：只走 sessionPool 隔离窗口，不再提示书签。
  const startBrowser = async () => {
    if (!ensureRisk()) return;
    if (typeof window === "undefined" || !window.sessionPool?.login) {
      setMode("browser");
      setError("当前不在桌面壳内，浏览器登录不可用。请用高级选项里的「粘贴凭据」或「一次性书签」。");
      return;
    }
    cleanup();
    const attempt = ++attemptRef.current;
    if (!loginRequested.current) openedAt.current = Date.now();
    setMode("browser");
    setError("");
    setBusy(true);
    let current = shellCaptureRef.current;
    if (!current || !loginRequested.current) {
      // 捕获令牌申请失败要退回未开始态并给出原因，否则按钮会停在等待中。
      current = await request("/api/oauth/teleagent/capture-init", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ riskNotice: riskNoticePayload("browser-session") }),
      }).catch((e) => {
        setBusy(false);
        setError(String(e?.message || e));
        return null;
      });
      if (!current) return;
      shellCaptureRef.current = current;
      setCapture(current);
    }
    // 返回后再次进入时复用已打开的登录窗，不再重复开窗。
    if (!loginRequested.current) {
      loginRequested.current = true;
      await window.sessionPool.login("teleagent", 1, current.captureId);
    }
    armTimer(5 * 60 * 1000, "timeout");
    // 桌面壳在 session-capture 里直接落库；轮询连接列表比 capture-status 更可靠。
    pollTimer.current = setInterval(async () => {
      try {
        const r = await fetch("/api/providers");
        const j = await r.json().catch(() => ({}));
        const hit = (j.connections || []).find(
          (c) => c.provider === "teleagent" && new Date(c.updatedAt || 0).getTime() > openedAt.current,
        );
        if (hit && attempt === attemptRef.current) finish(hit);
      } catch { /* transient */ }
    }, 1500);
  };

  // 纯浏览器（服务在本机）：临时 Chrome + CDP 读 HttpOnly Cookie。
  const cancelCdp = () => {
    const sessionId = cdpSessionId.current;
    if (!sessionId) return;
    cdpSessionId.current = "";
    fetch("/api/oauth/teleagent/cdp/cancel", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId }),
    }).catch(() => {});
  };

  const startCdp = async () => {
    if (!ensureRisk()) return;
    if (!canAutoOpenBrowser) {
      setError("当前 10Router 不运行在这台电脑上，Chrome 会开在服务器端你看不到。请改用「本机客户端」或高级选项里的粘贴凭据/书签。");
      return;
    }
    cleanup();
    const attempt = ++attemptRef.current;
    setMode("browser");
    setError("");
    setBusy(true);
    try {
      const started = await request("/api/oauth/teleagent/cdp/start", { method: "POST" });
      cdpSessionId.current = started.sessionId;
      armTimer(5 * 60 * 1000, "timeout");
      pollTimer.current = setInterval(async () => {
        try {
          const r = await fetch(`/api/oauth/teleagent/cdp/status?sessionId=${encodeURIComponent(cdpSessionId.current)}`);
          const j = await r.json().catch(() => ({}));
          if (attempt !== attemptRef.current) return;
          // 保存调试字段，UI 显示当前读到了哪些 Cookie、解析到哪一步。
          setCdpLastCookies(j.lastCookies || []);
          setCdpLastParsed(j.lastParsed || null);
          if (j.status === "captured") {
            cleanup();
            disarmTimer();
            cdpSessionId.current = "";
            finish(j.connection);
          } else if (j.status === "failed" || j.status === "expired") {
            cleanup();
            disarmTimer();
            cdpSessionId.current = "";
            setBusy(false);
            if (j.errorCode === "TELEAGENT_CDP_TIMEOUT") {
              setPhase("timeout");
            } else {
              setError(DESKTOP_MESSAGES[j.errorCode] || j.message || "临时 Chrome 捕获失败。");
            }
          }
        } catch { /* transient */ }
      }, 1000);
    } catch (e) {
      disarmTimer();
      setBusy(false);
      setError(String(e?.message || e));
    }
  };

  // 高级选项：一次性书签（兼容路径，不再是默认）。
  const startBookmark = async () => {
    if (!ensureRisk()) return;
    cleanup();
    disarmTimer();
    const attempt = ++attemptRef.current;
    setMode("bookmark");
    setError("");
    const current = await request("/api/oauth/teleagent/capture-init", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ riskNotice: riskNoticePayload("browser-session") }),
    });
    setCapture(current);
    armTimer(10 * 60 * 1000, "ot_expired");
    setBusy(false);
    pollTimer.current = setInterval(async () => {
      try {
        const r = await fetch(`/api/oauth/teleagent/capture-status?captureId=${encodeURIComponent(current.captureId)}`);
        const j = await r.json().catch(() => ({}));
        if (j.status === "captured") {
          cleanup();
          disarmTimer();
          setBusy(true);
          const body = await request("/api/oauth/teleagent/commit", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              captureId: current.captureId,
              source: "browser-session",
              riskNotice: riskNoticePayload("browser-session"),
            }),
          });
          if (attempt !== attemptRef.current) {
            // 用户已返回：服务端落库成功，保留结果提示并丢弃已消费的捕获令牌。
            setSaved(body.connection);
            setCapture(null);
            loginRequested.current = false;
            setBusy(false);
            return;
          }
          finish(body.connection);
        }
        if (j.status === "expired") {
          cleanup();
          disarmTimer();
          setBusy(false);
          setPhase("ot_expired");
        }
      } catch { /* transient */ }
    }, 1500);
  };

  // B. 本机客户端
  const importDesktop = async () => {
    if (!ensureRisk()) return;
    if (bUnavailable) {
      setError(bUnavailableReason || "本机客户端不可用，请改用浏览器登录或高级选项里的粘贴凭据。");
      return;
    }
    cleanup();
    disarmTimer();
    const attempt = ++attemptRef.current;
    setMode("desktop");
    setBusy(true);
    setError("");
    abortRef.current = new AbortController();
    armTimer(15 * 1000, "timeout");
    try {
      const body = await request("/api/oauth/teleagent/desktop/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          gatewayApiKey: gatewayKey.trim() || undefined,
          riskNotice: riskNoticePayload("desktop-client"),
        }),
        signal: abortRef.current.signal,
      });
      if (attempt !== attemptRef.current) return;
      disarmTimer();
      finish(body.connection);
    } catch (e) {
      disarmTimer();
      if (attempt !== attemptRef.current) return;
      if (!abortRef.current?.signal?.aborted) setError(String(e?.message || e));
      setBusy(false);
    }
  };

  // C. 粘贴
  const previewPaste = async () => {
    setError("");
    try {
      const body = await request("/api/oauth/teleagent/paste", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ credential: paste }),
      });
      setPreview(body);
    } catch (e) {
      setPreview(null);
      setError(String(e?.message || e));
    }
  };

  const commitPaste = async () => {
    if (!ensureRisk()) return;
    cleanup();
    disarmTimer();
    const attempt = ++attemptRef.current;
    setBusy(true);
    setError("");
    try {
      const body = await request("/api/oauth/teleagent/commit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          credential: paste,
          source: "paste",
          riskNotice: riskNoticePayload("paste"),
          gatewayApiKey: gatewayKey.trim() || undefined,
        }),
      });
      if (attempt !== attemptRef.current) return;
      finish(body.connection);
    } catch (e) {
      setError(String(e?.message || e));
      setBusy(false);
    }
  };

  const close = () => {
    cleanup();
    cancelCdp();
    disarmTimer();
    abortRef.current?.abort?.();
    attemptRef.current += 1;
    loginRequested.current = false;
    shellCaptureRef.current = null;
    onClose();
  };

  // Esc 层级：成功页/高级步 → 返回主路径；已在主路径 → 关闭弹窗。
  const handleEscape = () => {
    if (result || mode !== "browser") goBack();
    else close();
  };

  const bookmarklet = capture?.bookmarklet || "";
  const bUnavailable = probe?.supported === false || probe?.installed === false;
  // 探测失败时的原因文案；远程部署连浏览器路径也开不了，兜底指向高级选项。
  const desktopHint = probe?.supported === false
    ? "当前平台未提供 TeleAgent 桌面端。"
    : probe?.installed === false
      ? "未检测到本机 TeleAgent 客户端。安装并登录客户端后点「重新检测」。"
      : "";
  const remoteFallback = !canAutoOpenBrowser
    ? "当前 10Router 不运行在这台电脑上，请改用高级选项里的「粘贴凭据」或「一次性书签」。"
    : "";
  const bUnavailableReason = `${desktopHint}${remoteFallback}`;
  const reprobe = () => {
    setProbe(null);
    fetch("/api/oauth/teleagent/desktop/probe")
      .then((r) => r.json())
      .then((j) => setProbe(j))
      .catch(() => setProbe(null));
  };
  // 主路径切换：切 tab 只清当步错误，不动已开始的轮询与已捕获的令牌。
  const switchMode = (next) => {
    setError("");
    setMode(next);
  };

  // 顶部 tab 条，样式与 QuWork 等供应商的登录弹窗保持一致。
  const tabBtn = (id, label) => (
    <button
      type="button"
      onClick={() => switchMode(id)}
      className={`flex-1 rounded-md px-3 py-1.5 text-sm transition-colors ${mode === id ? "bg-primary text-white" : "text-text-muted hover:bg-black/5 dark:hover:bg-white/5"}`}
    >
      {label}
    </button>
  );

  const elapsedSec = startedAt ? Math.max(0, Math.floor((nowTick - startedAt) / 1000)) : 0;
  const formatClock = (sec) => `${String(Math.floor(sec / 60)).padStart(2, "0")}:${String(sec % 60).padStart(2, "0")}`;

  return (
    <Modal isOpen={isOpen} title="TeleAgent 登录" onClose={close} onEscape={handleEscape}>
      <div className="flex flex-col gap-4 text-sm">
        <p className="text-xs text-text-muted leading-relaxed">
          用你自己的 TeleAgent 账号登录，凭据只保存在本机 10Router；登录成功后会自动创建连接。
        </p>
        <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs leading-relaxed">
          <p className="font-medium">非官方接口风险</p>
          <p className="mt-1 text-text-muted">
            TeleAgent 消费端没有开放 API。连接会复用你本人登录后的凭据，可能违反服务条款并触发限流或封禁。
            本项目不做登录模拟，也不会自动在几种方式之间切换。风险文案版本 {RISK_VERSION}。
          </p>
          <label className="mt-2 flex items-center gap-2">
            <input type="checkbox" checked={risk} onChange={(e) => setRisk(e.target.checked)} />
            我已阅读并理解上述风险，仍要连接 TeleAgent
          </label>
        </div>

        {result ? (
          <div className="flex flex-col gap-3">
            <p className="text-green-500">
              已连接{result.name ? `：${result.name}` : ""}
              {result.portalUserIdMasked ? `（${result.portalUserIdMasked}）` : ""}
            </p>
            <p className="text-xs text-text-muted">连接已保存。可以返回重新选择接入方式继续添加，或直接完成。</p>
            {gatewayError && <p className="text-xs text-red-500">{gatewayError}</p>}
          </div>
        ) : (
          <>
            {(mode === "browser" || mode === "desktop") && (
              <div className="flex gap-1 rounded-lg bg-bg-alt p-1">
                {tabBtn("browser", "浏览器登录")}
                {tabBtn("desktop", "本机客户端")}
              </div>
            )}

            {saved && (
              <p className="rounded-lg border border-green-500/30 bg-green-500/10 p-2 text-xs text-green-600 dark:text-green-400">
                已保存{saved.name ? `「${saved.name}」` : "上一条连接"}，可继续添加下一个账号。
              </p>
            )}

            {mode === "browser" && (
              <div className="flex flex-col gap-3 text-xs leading-relaxed">
                {phase === "timeout" ? (
                  <div className="flex flex-col gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 p-2">
                    <p className="text-amber-600 dark:text-amber-400">
                      登录超时（5 分钟）。{inShell ? "窗口还开着，你可以继续登录；已停止自动检测。" : "临时 Chrome 窗口已停止检测。"}
                    </p>
                    <div className="flex flex-wrap gap-2">
                      <Button size="sm" variant="primary" onClick={inShell ? startBrowser : startCdp}>
                        {inShell ? "我已登录，继续" : "重新打开临时窗口"}
                      </Button>
                      <Button size="sm" variant="ghost" onClick={goBack}>取消</Button>
                    </div>
                  </div>
                ) : busy ? (
                  <>
                    <p>
                      {inShell
                        ? "已请求在桌面壳内打开 TeleAgent 登录窗。登录成功后窗口会自动回传；若未自动完成，关窗后再试。"
                        : "已打开临时 Chrome 窗口。请在该窗口登录 agent.teleai.com.cn；服务端每秒通过 CDP 读取 Cookie，成功后会自动关窗并删除临时 profile。"}
                    </p>
                    {!inShell && <p className="text-text-muted">最长等待 5 分钟；提前关窗或超时会停止并给出原因。</p>}
                    {phase === "waiting" && <p className="text-text-muted">已用 {formatClock(elapsedSec)} / 05:00</p>}
                    <p className="text-blue-500">等待登录完成…</p>
                    {!inShell && (cdpLastCookies.length > 0 || cdpLastParsed) && (
                      <div className="mt-2 rounded-lg border border-black/10 bg-black/5 p-2 text-[11px] leading-relaxed dark:border-white/10 dark:bg-white/5">
                        {cdpLastCookies.length > 0 && (
                          <p>Cookie 命中 ({cdpLastCookies.length})：<code className="font-mono">{cdpLastCookies.join(", ")}</code></p>
                        )}
                        {cdpLastParsed && (
                          <p className="mt-1">
                            解析结果：
                            SSO {cdpLastParsed.hasSso ? <span className="text-green-500">✓</span> : <span className="text-red-500">✗</span>}
                            门户 {cdpLastParsed.hasPortal ? <span className="text-green-500">✓</span> : <span className="text-red-500">✗</span>}
                            oper {cdpLastParsed.hasOper ? <span className="text-green-500">✓</span> : <span className="text-zinc-400">—</span>}
                            userId {cdpLastParsed.hasUserId ? <span className="text-green-500">✓</span> : <span className="text-red-500">✗</span>}
                          </p>
                        )}
                        {cdpLastParsed && !cdpLastParsed.hasSso && !cdpLastParsed.hasPortal && (
                          <p className="mt-1 text-amber-500">登录后 Cookie 还没落到 teleai.com.cn 域，可能在别的域名下。</p>
                        )}
                        {cdpLastParsed && cdpLastParsed.hasPortal && !cdpLastParsed.hasSso && (
                          <p className="mt-1 text-amber-500">只拿到门户 token，聊天 SSO JWT 还没生成——请继续完成登录流程直到进入聊天界面。</p>
                        )}
                        {cdpLastParsed && cdpLastParsed.hasSso && !cdpLastParsed.hasPortal && (
                          <p className="mt-1 text-amber-500">只拿到 SSO JWT，门户 token 缺失——可能是登录流程没走完门户签到环节。</p>
                        )}
                      </div>
                    )}
                  </>
                ) : (
                  <>
                    <p>
                      {inShell
                        ? "在桌面壳的 TeleAgent 隔离窗口里登录，窗口关闭前会自动回传 Cookie。"
                        : "打开一个独立的临时 Chrome 窗口，服务端通过 CDP 读取 HttpOnly Cookie；登录后自动关窗并删除临时 profile。"}
                    </p>
                    {!canAutoOpenBrowser && (
                      <p className="text-amber-600 dark:text-amber-400">
                        当前 10Router 不运行在这台电脑上，无法自动打开登录窗口。请改用「本机客户端」，
                        或在高级选项里粘贴凭据 / 使用一次性书签。
                      </p>
                    )}
                    <Button
                      size="sm"
                      variant="primary"
                      fullWidth
                      onClick={inShell ? startBrowser : startCdp}
                      disabled={busy}
                    >
                      打开浏览器并登录
                    </Button>
                  </>
                )}
              </div>
            )}

            {mode === "bookmark" && (
              <div className="flex flex-col gap-3 text-xs leading-relaxed">
                {phase === "ot_expired" ? (
                  <div className="flex flex-col gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 p-2">
                    <p className="text-amber-600 dark:text-amber-400">
                      捕获令牌已过期（10 分钟）。重新生成后可继续，不会丢失已登录状态。
                    </p>
                    <Button size="sm" variant="primary" onClick={() => startBookmark()}>重新生成</Button>
                  </div>
                ) : (
                  <>
                    <p className="font-medium">兼容方式：一次性书签（不是默认路径）</p>
                    <p>① 把这个按钮拖到书签栏（只需一次）：</p>
                    {bookmarklet ? (
                      <a
                        ref={(el) => { if (el && el.getAttribute("href") !== bookmarklet) el.setAttribute("href", bookmarklet); }}
                        href="#"
                        onClick={(e) => e.preventDefault()}
                        className="inline-flex w-fit cursor-move select-none items-center gap-1 rounded-md bg-blue-600 px-2 py-0.5 text-xs text-white no-underline hover:bg-blue-500"
                      >
                        捕获 TeleAgent 会话
                      </a>
                    ) : <span className="text-text-muted">生成中…</span>}
                    <p>② 打开并登录 agent.teleai.com.cn，然后点一次书签；Cookie 会回传到本机弹窗。</p>
                    <p className="text-text-muted">书签令牌 10 分钟有效；已用 {formatClock(elapsedSec)}，过期可重新生成。</p>
                    {busy && <p className="text-blue-500">正在保存…</p>}
                  </>
                )}
              </div>
            )}

            {mode === "desktop" && (
              <div className="flex flex-col gap-3 text-xs">
                {bUnavailable && (
                  <div className="flex flex-col gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 p-2">
                    <p className="text-amber-600 dark:text-amber-400">{bUnavailableReason}</p>
                    <button type="button" onClick={reprobe} className="self-start text-blue-500 underline">重新检测</button>
                  </div>
                )}
                {phase === "timeout" ? (
                  <div className="flex flex-col gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 p-2">
                    <p className="text-amber-600 dark:text-amber-400">
                      读取本机客户端超时（15 秒）。客户端可能正在运行并占用数据文件，或系统密钥不可用。
                    </p>
                    <div className="flex flex-wrap gap-2">
                      <Button size="sm" variant="primary" onClick={importDesktop}>重试</Button>
                      {canAutoOpenBrowser && (
                        <Button size="sm" variant="ghost" onClick={() => switchMode("browser")}>改用浏览器登录</Button>
                      )}
                    </div>
                  </div>
                ) : busy ? (
                  <p className="text-blue-500">正在读取本机客户端会话…</p>
                ) : (
                  <>
                    <p className="text-text-muted">
                      读取已登录的 TeleAgent 桌面客户端会话（macOS / Windows，只读）。
                      {probe ? ` 当前：${probe.installed ? (probe.hasSession ? "已检测到会话" : "已安装未登录") : "未安装/不支持"}` : ""}
                    </p>
                    <p className="text-text-muted">
                      {probe?.message || "将读取本机 TeleAgent 客户端的 token.json；读不到时尝试 Chromium Cookies。"}
                    </p>
                    <Button size="sm" variant="primary" fullWidth onClick={importDesktop} disabled={busy}>
                      从本机客户端读取
                    </Button>
                  </>
                )}
              </div>
            )}

            {mode === "paste" && (
              <div className="flex flex-col gap-3">
                <p className="text-xs text-text-muted">
                  逐步操作：在 agent.teleai.com.cn 登录后按 F12 → Application → Cookies → 选中该站点，
                  复制 <code>x-token</code>（聊天 SSO）和 <code>operationToken</code>（门户签到），
                  拼成 <code>x-token=…; operationToken=…</code> 粘贴到下面。
                </p>
                <textarea
                  value={paste}
                  onChange={(e) => setPaste(e.target.value)}
                  rows={4}
                  spellCheck={false}
                  placeholder="x-token=…; operationToken=…; operToken=…; userId=…"
                  className="w-full rounded-lg border border-black/10 bg-transparent px-3 py-2 font-mono text-xs outline-none focus:border-blue-500 dark:border-white/10"
                />
                {preview && (
                  <div className="text-xs text-text-muted">
                    <p className={preview.hasSso ? "text-green-600 dark:text-green-400" : "text-amber-600 dark:text-amber-400"}>
                      {preview.hasSso
                        ? "已识别 SSO JWT：可以聊天。"
                        : "未识别 SSO JWT：只能签到，聊天不可用。"}
                    </p>
                    <p className="mt-1">
                      门户 token {preview.hasPortal ? "有" : "无"} / 账号 {preview.portalUserIdMasked}
                    </p>
                    {preview.warnings?.map((w) => <span key={w} className="block text-amber-500">{w}</span>)}
                  </div>
                )}
                <div className="flex justify-end gap-2">
                  <Button size="sm" variant="ghost" onClick={previewPaste} disabled={!paste.trim() || busy}>解析</Button>
                  <Button size="sm" variant="primary" onClick={commitPaste} disabled={!paste.trim() || busy}>
                    {busy ? "正在保存…" : "保存连接"}
                  </Button>
                </div>
              </div>
            )}

            {(mode === "browser" || mode === "desktop") && (
              <details className="rounded-lg border border-black/10 p-3 text-xs dark:border-white/10">
                <summary className="cursor-pointer text-text-muted">
                  高级选项：粘贴凭据 / 一次性书签 / 网关 apiKey
                </summary>
                <div className="mt-3 flex flex-col gap-3">
                  <div className="flex flex-col gap-2">
                    <p className="font-medium">粘贴凭据</p>
                    <p className="text-text-muted">
                      F12 → Application → Cookies → 复制 <code>x-token</code>（聊天 SSO）和
                      <code>operationToken</code>（门户签到）。
                    </p>
                    <Button size="sm" variant="ghost" onClick={() => switchMode("paste")}>打开粘贴面板</Button>
                  </div>
                  <div className="flex flex-col gap-2">
                    <p className="font-medium">一次性书签（兼容方式，后续可能移除）</p>
                    <p className="text-text-muted">
                      书签依赖 <code>document.cookie</code>，读不到 HttpOnly 的 SSO JWT，只作为兜底。
                    </p>
                    <Button size="sm" variant="ghost" onClick={() => startBookmark()}>生成书签并捕获</Button>
                  </div>
                  <div className="flex flex-col gap-1">
                    <p className="font-medium">网关 apiKey（仅用于让上游认出官方客户端形态）</p>
                    <p className="text-text-muted">
                      不是账号密码。优先从本机 TeleAgent 客户端自动读取；读不到时向分享者索取后填入。
                      缺失时聊天会返回「40105 类：未配置网关 apiKey」。
                    </p>
                    <input
                      type="password"
                      value={gatewayKey}
                      onChange={(e) => { setGatewayKey(e.target.value); setGatewaySource(""); setGatewayError(""); }}
                      placeholder="网关 apiKey（可留空，之后在连接页补）"
                      className="mt-2 w-full rounded-lg border border-black/10 bg-transparent px-3 py-2 font-mono text-xs outline-none focus:border-blue-500 dark:border-white/10"
                    />
                    {gatewaySource && (
                      <p className="mt-1 text-green-600 dark:text-green-400">已从 {gatewaySource} 自动填入。</p>
                    )}
                  </div>
                </div>
              </details>
            )}

            {error && (
              <div className="flex flex-col gap-2 rounded-lg border border-red-500/30 bg-red-500/10 p-2">
                <p className="text-xs text-red-500" style={{ wordBreak: "break-word" }}>{error}</p>
                <div className="flex flex-wrap gap-2">
                  {mode !== "browser" && canAutoOpenBrowser && (
                    <Button size="sm" variant="ghost" onClick={() => switchMode("browser")}>
                      改用浏览器登录
                    </Button>
                  )}
                  {mode !== "desktop" && !bUnavailable && (
                    <Button size="sm" variant="ghost" onClick={importDesktop}>
                      改用从本机客户端读取
                    </Button>
                  )}
                  {mode !== "paste" && (
                    <Button size="sm" variant="ghost" onClick={() => { disarmTimer(); switchMode("paste"); }}>
                      粘贴凭据
                    </Button>
                  )}
                </div>
              </div>
            )}
          </>
        )}

        <div className="flex justify-end gap-2">
          {(result || mode !== "browser") && (
            <Button size="sm" variant="ghost" icon="arrow_back" onClick={goBack}>
              返回
            </Button>
          )}
          <Button size="sm" variant={result ? "primary" : "ghost"} onClick={close}>
            {result ? "完成" : "关闭"}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

TeleagentConnectModal.propTypes = {
  isOpen: PropTypes.bool.isRequired,
  onClose: PropTypes.func.isRequired,
  onConnected: PropTypes.func,
};
