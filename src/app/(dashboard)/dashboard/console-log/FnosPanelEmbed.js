"use client";

import { useState, useEffect } from "react";
import { translate } from "@/i18n/runtime";

const PANEL_PROXY_URL = "/api/fnos-panel/";
const PANEL_EMBED_URL = "/api/fnos-panel/?embed=1";
const VERSION_POLL_MS = 5 * 60 * 1000;

export default function FnosPanelEmbed({ onUpdateStatus }) {
  const [panelInfo, setPanelInfo] = useState(null);
  const [iframeHeight, setIframeHeight] = useState(640);

  useEffect(() => {
    const updateHeight = () => {
      setIframeHeight(Math.max(460, (globalThis.innerHeight || 800) - 188));
    };
    updateHeight();
    globalThis.addEventListener("resize", updateHeight);
    return () => globalThis.removeEventListener("resize", updateHeight);
  }, []);

  useEffect(() => {
    let alive = true;
    const poll = () => {
      fetch("/api/fnos-panel/api/plugin-version", { cache: "no-store" })
        .then((res) => (res.ok ? res.json() : null))
        .then((data) => {
          if (!alive || !data) return;
          setPanelInfo(data);
          onUpdateStatus?.(Boolean(data.hasUpdate && data.latest));
        })
        .catch(() => {});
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

  return (
    <div className="flex flex-col gap-2 w-full" style={{ height: `${iframeHeight}px`, minHeight: 460 }}>
      <div className="flex items-center justify-between gap-2 px-1 text-xs text-text-muted shrink-0">
        <span>
          {translate("Management Panel")} ({portLabel})
        </span>
        <div className="flex items-center gap-3">
          {hasNewVersion && (
            <span className="inline-flex items-center gap-1.5 font-semibold text-red-500">
              <span className="size-1.5 rounded-full bg-red-500" aria-hidden="true" />
              {translate("New version")} v{panelInfo.latest}
            </span>
          )}
          <a
            href={PANEL_PROXY_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 underline hover:text-text-main transition-colors"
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
      </div>

      <iframe
        title={translate("Management Panel")}
        src={PANEL_EMBED_URL}
        className="flex-1 w-full min-h-[420px] rounded-xl border border-border bg-surface"
      />
    </div>
  );
}
