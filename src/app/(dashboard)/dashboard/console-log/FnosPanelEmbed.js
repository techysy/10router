"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { translate } from "@/i18n/runtime";

const PANEL_PROXY_URL = "/api/fnos-panel";
const PANEL_EMBED_URL = "/api/fnos-panel?embed=1";
const PANEL_LOGIN_URL = "/login?force=1&next=/dashboard/console-log%3Ftab%3Dpanel";
const VERSION_POLL_MS = 5 * 60 * 1000;
const DEFAULT_PANEL_HEIGHT = 460;
const MIN_PANEL_HEIGHT = 220;

export default function FnosPanelEmbed({ onUpdateStatus }) {
  const [panelInfo, setPanelInfo] = useState(null);
  const [authState, setAuthState] = useState("checking");
  const [viewportHeight, setViewportHeight] = useState(640);
  const [contentHeight, setContentHeight] = useState(null);
  const iframeRef = useRef(null);
  const stopMeasureRef = useRef(null);

  useEffect(() => {
    const updateHeight = () => {
      setViewportHeight(Math.max(DEFAULT_PANEL_HEIGHT, (globalThis.innerHeight || 800) - 188));
    };
    updateHeight();
    globalThis.addEventListener("resize", updateHeight);
    return () => globalThis.removeEventListener("resize", updateHeight);
  }, []);

  const stopMeasuring = useCallback(() => {
    if (stopMeasureRef.current) {
      stopMeasureRef.current();
      stopMeasureRef.current = null;
    }
  }, []);

  // 内嵌面板与主应用同源（经 /api/fnos-panel 反代），直接量 .wrap 的真实内容高度：
  // 内容短时把 iframe 收到内容高度，避免底部留一大块空画布；内容超视口时仍由 iframe 内部滚动。
  const startMeasuring = useCallback(() => {
    stopMeasuring();
    let doc = null;
    try {
      doc = iframeRef.current?.contentDocument || null;
    } catch {
      doc = null;
    }
    const wrap = doc?.querySelector?.(".wrap");
    if (!wrap) {
      setContentHeight(null);
      return;
    }
    const report = () => {
      const next = Math.ceil(wrap.getBoundingClientRect().height);
      if (next > 0) setContentHeight(next);
    };
    report();
    const ViewResizeObserver = doc.defaultView?.ResizeObserver || globalThis.ResizeObserver;
    if (typeof ViewResizeObserver === "function") {
      const observer = new ViewResizeObserver(report);
      observer.observe(wrap);
      stopMeasureRef.current = () => observer.disconnect();
    }
  }, [stopMeasuring]);

  useEffect(() => {
    if (authState !== "ok") stopMeasuring();
  }, [authState, stopMeasuring]);

  useEffect(() => stopMeasuring, [stopMeasuring]);

  useEffect(() => {
    let alive = true;
    const poll = () => {
      fetch("/api/fnos-panel/api/plugin-version", { cache: "no-store" })
        .then(async (res) => {
          if (!alive) return;
          if (res.status === 401) {
            setAuthState("unauthorized");
            setPanelInfo(null);
            onUpdateStatus?.(false);
            return;
          }
          setAuthState("ok");
          if (!res.ok) return;
          const data = await res.json().catch(() => null);
          if (!alive || !data) return;
          setPanelInfo(data);
          onUpdateStatus?.(Boolean(data.hasUpdate && data.latest));
        })
        .catch(() => {
          if (alive) setAuthState("ok");
        });
    };
    poll();
    const timer = setInterval(poll, VERSION_POLL_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [onUpdateStatus]);

  const portLabel = panelInfo?.port ? `:${panelInfo.port}` : ":20125";
  const hasNewVersion = Boolean(panelInfo?.hasUpdate && panelInfo?.latest);
  const panelHeight = Math.min(
    viewportHeight,
    Math.max(MIN_PANEL_HEIGHT, contentHeight ?? DEFAULT_PANEL_HEIGHT),
  );

  return (
    <div className="flex flex-col gap-2 w-full">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 px-1 text-xs text-text-muted shrink-0">
        <span className="whitespace-nowrap">
          {translate("Management Panel")} ({portLabel})
        </span>
        {authState !== "unauthorized" && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            {hasNewVersion && (
              <span className="inline-flex shrink-0 whitespace-nowrap items-center gap-1 px-1.5 py-0.5 rounded-[4px] border text-[10px] font-semibold leading-none ui-tone-warning">
                <span className="size-1.5 rounded-full ui-bar-warning" aria-hidden="true" />
                {translate("New version")} v{panelInfo.latest}
              </span>
            )}
            <a
              href={PANEL_PROXY_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex shrink-0 whitespace-nowrap items-center gap-1 underline hover:text-text-main transition-colors"
            >
              <span>{translate("Open in new window")}</span>
              <svg
                viewBox="0 0 24 24"
                width="12"
                height="12"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
                <polyline points="15 3 21 3 21 9" />
                <line x1="10" y1="14" x2="21" y2="3" />
              </svg>
            </a>
          </div>
        )}
      </div>

      {authState === "unauthorized" ? (
        <div className="flex-1 w-full min-h-[420px] rounded-xl border border-border bg-surface flex flex-col items-center justify-center gap-3 p-6 text-center">
          <span className="flex items-center justify-center size-12 rounded-full bg-primary/10 text-primary">
            <span className="material-symbols-outlined text-[24px]">lock</span>
          </span>
          <p className="text-sm font-semibold text-text-main">
            {translate("Sign in required for Management Panel")}
          </p>
          <p className="text-xs text-text-muted max-w-md">
            {translate("The fnOS management panel can restart and upgrade the server, so it always requires a signed-in session even when dashboard login is turned off.")}
          </p>
          <a
            href={PANEL_LOGIN_URL}
            className="inline-flex items-center justify-center gap-1.5 px-4 h-9 mt-1 rounded-lg bg-primary text-white text-sm font-semibold hover:opacity-90 transition-opacity"
          >
            {translate("Sign in to continue")}
          </a>
        </div>
      ) : authState === "checking" ? (
        <div className="flex-1 w-full min-h-[420px] rounded-xl border border-border bg-surface flex items-center justify-center text-sm text-text-muted">
          {translate("Loading management panel...")}
        </div>
      ) : (
        <iframe
          ref={iframeRef}
          title={translate("Management Panel")}
          src={PANEL_EMBED_URL}
          onLoad={startMeasuring}
          style={{ height: `${panelHeight}px` }}
          className="w-full rounded-xl border border-border bg-transparent"
        />
      )}
    </div>
  );
}
