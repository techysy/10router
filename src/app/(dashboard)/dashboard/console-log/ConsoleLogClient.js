"use client";

import { useState, useEffect, useRef } from "react";
import { Card, Button } from "@/shared/components";
import { CONSOLE_LOG_CONFIG } from "@/shared/constants/config";
import { useCopyToClipboard } from "@/shared/hooks/useCopyToClipboard";
import { translate } from "@/i18n/runtime";
import { cn } from "@/shared/utils/cn";
import FnosPanelEmbed from "./FnosPanelEmbed";

const LOG_LEVEL_COLORS = {
  LOG: "text-green-400",
  INFO: "text-blue-400",
  WARN: "text-yellow-400",
  ERROR: "text-red-400",
  DEBUG: "text-purple-400",
};

function colorLine(line) {
  const match = line.match(/\[(\w+)\]/g);
  const levelTag = match ? match[1]?.replace(/\[|\]/g, "") : null;
  const color = LOG_LEVEL_COLORS[levelTag] || "text-green-400";
  return <span className={color}>{line}</span>;
}

export default function ConsoleLogClient() {
  const [logs, setLogs] = useState([]);
  const [connected, setConnected] = useState(false);
  const [installChannel, setInstallChannel] = useState(null);
  const [activeTab, setActiveTab] = useState("console");
  const [panelHasUpdate, setPanelHasUpdate] = useState(false);
  const logRef = useRef(null);
  const { copied, copy } = useCopyToClipboard();

  useEffect(() => {
    let alive = true;
    fetch("/api/version", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!alive) return;
        const ch = data?.installChannel || null;
        setInstallChannel(ch);
        if (ch === "fpk") {
          const tab = new URLSearchParams(globalThis.location?.search || "").get("tab");
          if (tab === "panel") setActiveTab("panel");
        }
      })
      .catch(() => {});
    return () => { alive = false; };
  }, []);

  const isFpk = installChannel === "fpk";
  const showPanelTab = isFpk && activeTab === "panel";

  // 一键复制当前显示的全部日志：按行拼接为纯文本，时间戳与级别原样保留。
  const handleCopyAll = () => {
    if (!logs.length) return;
    copy(logs.join("\n"), "console-logs");
  };

  const handleClear = async () => {
    try {
      await fetch("/api/translator/console-logs", { method: "DELETE" });
      // UI cleared via SSE "clear" event
    } catch (err) {
      console.error("Failed to clear console logs:", err);
    }
  };

  useEffect(() => {
    const es = new EventSource("/api/translator/console-logs/stream");

    es.onopen = () => setConnected(true);

    es.onmessage = (e) => {
      const msg = JSON.parse(e.data);
      if (msg.type === "init") {
        setLogs(msg.logs.slice(-CONSOLE_LOG_CONFIG.maxLines));
      } else if (msg.type === "line") {
        setLogs((prev) => {
          const next = [...prev, msg.line];
          return next.length > CONSOLE_LOG_CONFIG.maxLines ? next.slice(-CONSOLE_LOG_CONFIG.maxLines) : next;
        });
      } else if (msg.type === "lines") {
        setLogs((prev) => {
          const next = [...prev, ...msg.lines];
          return next.length > CONSOLE_LOG_CONFIG.maxLines ? next.slice(-CONSOLE_LOG_CONFIG.maxLines) : next;
        });
      } else if (msg.type === "clear") {
        setLogs([]);
      }
    };

    es.onerror = () => setConnected(false);

    return () => es.close();
  }, []);

  // Auto-scroll to bottom on new logs
  useEffect(() => {
    if (!logRef.current) return;
    logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [logs]);

  return (
    <div className="space-y-3">
      {isFpk && (
        <div className="inline-flex max-w-full items-center gap-1 p-1 rounded-xl border border-border bg-surface overflow-x-auto custom-scrollbar">
          <button
            type="button"
            onClick={() => setActiveTab("console")}
            className={cn(
              "inline-flex shrink-0 whitespace-nowrap items-center gap-1.5 px-2.5 sm:px-3 py-1.5 rounded-lg text-xs sm:text-sm font-medium transition-colors",
              !showPanelTab
                ? "bg-[var(--nav-active-bg)] text-[var(--nav-active-fg)] shadow-[var(--shadow-nav-active)]"
                : "text-text-muted hover:text-text-main hover:bg-[var(--nav-hover-bg)]"
            )}
          >
            <span className="material-symbols-outlined text-[16px]">terminal</span>
            <span>{translate("Console Log")}</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab("panel")}
            className={cn(
              "inline-flex shrink-0 whitespace-nowrap items-center gap-1.5 px-2.5 sm:px-3 py-1.5 rounded-lg text-xs sm:text-sm font-medium transition-colors",
              showPanelTab
                ? "bg-[var(--nav-active-bg)] text-[var(--nav-active-fg)] shadow-[var(--shadow-nav-active)]"
                : "text-text-muted hover:text-text-main hover:bg-[var(--nav-hover-bg)]"
            )}
          >
            <span className="material-symbols-outlined text-[16px]">admin_panel_settings</span>
            <span>{translate("Management Panel")}</span>
            {panelHasUpdate && (
              <span className="inline-flex shrink-0 whitespace-nowrap items-center gap-0.5 px-1.5 py-0.5 rounded-[4px] border text-[10px] font-semibold leading-none ui-tone-warning">
                <span className="material-symbols-outlined text-[12px] leading-none" aria-hidden="true">
                  arrow_upward
                </span>
                {translate("Update")}
              </span>
            )}
          </button>
        </div>
      )}

      {showPanelTab ? (
        <FnosPanelEmbed onUpdateStatus={setPanelHasUpdate} />
      ) : (
        <Card>
          <div className="flex items-center justify-end gap-2 px-4 pt-3 pb-2">
            <Button
              size="sm"
              variant="outline"
              icon={copied === "console-logs" ? "check" : "content_copy"}
              onClick={handleCopyAll}
              disabled={!logs.length}
            >
              {copied === "console-logs" ? translate("Copied!") : translate("Copy")}
            </Button>
            <Button size="sm" variant="outline" icon="delete" onClick={handleClear}>
              Clear
            </Button>
          </div>
          <div
            ref={logRef}
            className="bg-black rounded-b-lg p-4 text-xs font-mono h-[calc(100vh-220px)] overflow-y-auto"
          >
            {logs.length === 0 ? (
              <span className="text-text-muted">No console logs yet.</span>
            ) : (
              <div className="space-y-0.5">
                {logs.map((line, i) => (
                  <div key={i}>{colorLine(line)}</div>
                ))}
              </div>
            )}
          </div>
        </Card>
      )}
    </div>
  );
}
