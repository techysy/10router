"use client";

// 组合轮换日志视图：订阅控制台 SSE，只过滤 [COMBO-ROTATION] 前缀的行，展示成员切换历史。
import { useEffect, useMemo, useRef, useState } from "react";
// Material Symbols 图标在 JSX 中使用。
const MaterialSymbol = ({ name, className = "" }) => (
  <span className={`material-symbols-outlined ${className}`} aria-hidden="true">{name}</span>
);

// 缓冲区最大行数，超过时丢弃最旧的。
const MAX_LINES = 500;

/**
 * 判断一行是否属于轮换日志（[COMBO-ROTATION] 前缀）。
 * @param {string} line
 * @returns {boolean}
 */
function isRotationLogLine(line) {
  return typeof line === "string" && line.includes("[COMBO-ROTATION]");
}

/**
 * 给轮换日志行上色：根据原因高亮 idle_window（黄）/ sticky_limit（红）。
 * @param {string} line
 * @returns {string}
 */
function lineClassName(line) {
  if (line.includes("idle_window_expired")) return "text-amber-400";
  if (line.includes("sticky_limit_exceeded")) return "text-rose-400";
  return "text-slate-300";
}

/**
 * 组合轮换日志视图。完全复用控制台 SSE（/api/translator/console-logs/stream），
 * 只过滤出 [COMBO-ROTATION] 前缀的行。
 */
export default function OptimizerRotationLogView() {
  // 所有控制台日志行（原始）。
  const [logs, setLogs] = useState([]);
  // SSE 连接状态。
  const [connected, setConnected] = useState(false);
  // 自动刷新开关（默认开）。
  const [autoRefresh, setAutoRefresh] = useState(true);
  // 自动滚动开关（默认开）。
  const [autoScroll, setAutoScroll] = useState(true);
  // 日志容器 ref，用于自动滚到底部。
  const logRef = useRef(null);

  // 自动订阅 SSE：autoRefresh 开关控制。
  useEffect(() => {
    if (!autoRefresh) return undefined;
    const es = new EventSource("/api/translator/console-logs/stream");
    es.onopen = () => setConnected(true);
    es.onmessage = (event) => {
      const message = JSON.parse(event.data);
      if (message.type === "init") {
        setLogs(message.logs.slice(-MAX_LINES));
      } else if (message.type === "line") {
        setLogs((current) => {
          const next = [...current, message.line];
          return next.length > MAX_LINES ? next.slice(-MAX_LINES) : next;
        });
      } else if (message.type === "lines") {
        setLogs((current) => {
          const next = [...current, ...message.lines];
          return next.length > MAX_LINES ? next.slice(-MAX_LINES) : next;
        });
      } else if (message.type === "clear") {
        setLogs([]);
      }
    };
    es.onerror = () => setConnected(false);
    // 卸载或关闭开关时断开。
    return () => es.close();
  }, [autoRefresh]);

  // 过滤出轮换日志。
  const rotationLogs = useMemo(() => logs.filter(isRotationLogLine), [logs]);

  // 有新轮换行时自动滚到底部。
  useEffect(() => {
    if (!autoScroll) return;
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [rotationLogs, autoScroll]);

  // 清空服务端缓冲（同时清掉本地视图）。
  const handleClear = async () => {
    try {
      await fetch("/api/translator/console-logs", { method: "DELETE" });
      setLogs([]);
    } catch { /* fail-open */ }
  };

  return (
    <div className="space-y-3">
      {/* 顶部工具栏：连接状态 + 开关 + 统计 */}
      <div className="flex flex-wrap items-center gap-3 rounded-xl border border-border-subtle bg-surface-1 px-3 py-2 text-xs">
        {/* 连接状态指示器 */}
        <span className="inline-flex items-center gap-1.5">
          <span className={`inline-block size-2 rounded-full ${connected ? "bg-emerald-500" : "bg-rose-500"}`} />
          <span className="text-text-muted">{connected ? "Live" : "Disconnected"}</span>
        </span>
        {/* 自动刷新开关 */}
        <label className="inline-flex items-center gap-1.5 text-text-muted">
          <input
            type="checkbox"
            className="size-3.5 accent-brand-500"
            checked={autoRefresh}
            onChange={(event) => setAutoRefresh(event.target.checked)}
          />
          Auto-refresh
        </label>
        {/* 自动滚动开关 */}
        <label className="inline-flex items-center gap-1.5 text-text-muted">
          <input
            type="checkbox"
            className="size-3.5 accent-brand-500"
            checked={autoScroll}
            onChange={(event) => setAutoScroll(event.target.checked)}
          />
          Auto-scroll
        </label>
        {/* 统计 */}
        <span className="ml-auto text-text-muted">
          <span className="font-mono text-brand-500">{rotationLogs.length}</span> rotation events
        </span>
      </div>

      {/* 日志显示窗 */}
      <div className="overflow-hidden rounded-xl border border-border-subtle">
        <div className="flex items-center justify-between border-b border-border-subtle bg-surface-2 px-3 py-1.5 text-[11px] font-medium text-text-muted">
          <span>COMBO-ROTATION events</span>
          <button
            type="button"
            onClick={handleClear}
            className="inline-flex items-center gap-1 text-text-muted transition hover:text-rose-500"
            title="Clear all console logs (affects all views)"
          >
            <MaterialSymbol name="delete" className="text-[14px]" />
            Clear
          </button>
        </div>
        <div ref={logRef} className="h-[calc(100vh-420px)] min-h-64 overflow-y-auto bg-black px-4 py-3 font-mono text-xs leading-relaxed">
          {rotationLogs.length ? (
            <div className="space-y-0.5">
              {rotationLogs.map((line, index) => (
                <div key={`${index}-${line.slice(0, 32)}`} className={lineClassName(line)}>
                  {line}
                </div>
              ))}
            </div>
          ) : (
            <div className="text-text-muted">
              No rotation events yet. Start a chat request with combo strategy &quot;round-robin&quot; and let the idle window expire or the sticky limit kick in — switching members will be logged here.
            </div>
          )}
        </div>
      </div>

      {/* 图例：颜色含义 */}
      <div className="flex flex-wrap items-center gap-3 text-[11px] text-text-muted">
        <span className="inline-flex items-center gap-1">
          <span className="inline-block h-2 w-4 rounded bg-amber-400" />
          idle_window_expired：空闲超时触发切换
        </span>
        <span className="inline-flex items-center gap-1">
          <span className="inline-block h-2 w-4 rounded bg-rose-400" />
          sticky_limit_exceeded：连续请求数超限触发切换
        </span>
      </div>
    </div>
  );
}
