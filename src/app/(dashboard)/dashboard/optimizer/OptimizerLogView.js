"use client";

// 智能路由专用日志视图：只展示路由决策相关日志，不复用官方控制台组件。
import { useEffect, useMemo, useRef, useState } from "react";
import Badge from "@/shared/components/Badge";
import Button from "@/shared/components/Button";
import Card from "@/shared/components/Card";
import { CONSOLE_LOG_CONFIG } from "@/shared/constants/config";
import { useCopyToClipboard } from "@/shared/hooks/useCopyToClipboard";
import { createTranslator } from "@/i18n/createTranslator";
import { buildRoutingSummary, filterRoutingLogs, filterRotationLogs, isRotationLogLine, isRoutingLogLine } from "@/lib/optimizer/routingLog";
import { detectRuleEnginePrefix, filterRuleEngineLogs, RULE_ENGINE_PREFIXES } from "@/lib/optimizer/ruleEngineLog";

// 智能路由统一使用 optimizer 独立词典。
const { translate, translateTemplate } = createTranslator("optimizer");

// 决策状态对应的徽标颜色和文案；共享 Badge 使用 variant。
function decisionMeta(decision) {
  if (decision === "applied") return { variant: "success", label: "Router applied" };
  if (decision === "degraded") return { variant: "warning", label: "Router degraded" };
  if (decision === "fallback") return { variant: "warning", label: "Fallback order" };
  return { variant: "default", label: "No router decision" };
}

// 原始日志按标签给一个稳定的颜色，兼顾浅色与暗色主题的对比度。
function lineClassName(line) {
  if (line.includes("[PREFILTER]")) return "text-cyan-700 dark:text-cyan-300";
  if (line.includes("[COMBO]")) return "text-green-700 dark:text-green-400";
  if (line.includes("[CHAT]")) return "text-blue-700 dark:text-blue-400";
  if (line.includes("[AUTH]")) return "text-amber-700 dark:text-yellow-300";
  if (line.includes("[RULE_HIT]")) return "text-emerald-700 dark:text-emerald-400";
  if (line.includes("[RULE_MISS]")) return "text-amber-700 dark:text-amber-300";
  if (line.includes("[ERROR_EVENT]")) return "text-red-700 dark:text-red-400";
  if (line.includes("[COOLDOWN_SET]")) return "text-orange-700 dark:text-orange-400";
  if (line.includes("[ANALYZE_JOB]") || line.includes("[ANALYZE_CANDIDATE]")) return "text-purple-700 dark:text-purple-400";
  if (line.includes("[RULE_LIFECYCLE]")) return "text-cyan-700 dark:text-cyan-400";
  if (line.includes("[COMBO-PROVIDER-ROTATION]")) {
    // 供应商维度轮换分色：集合变化重置琥珀、首位未换青、正常推进紫红。
    if (line.includes("(reset")) return "text-amber-700 dark:text-amber-300";
    if (line.includes(", unchanged")) return "text-sky-700 dark:text-sky-300";
    return "text-fuchsia-700 dark:text-fuchsia-300";
  }
  if (line.includes("[COMBO-ROTATION]")) {
    // 轮换原因分色：空闲超时琥珀、超限玫瑰。
    if (line.includes("idle_window_expired")) return "text-amber-700 dark:text-amber-400";
    if (line.includes("sticky_limit_exceeded")) return "text-rose-700 dark:text-rose-400";
    return "text-fuchsia-700 dark:text-fuchsia-300";
  }
  return "text-text-main";
}

// 摘要卡中的单个字段。
function SummaryField({ label, children }) {
  return (
    <div className="min-w-0 rounded-lg border border-border-subtle bg-surface-2/40 px-2.5 py-2">
      <div className="text-[10px] font-medium uppercase tracking-wide text-text-muted">{label}</div>
      <div className="mt-1 break-words text-[11px] leading-5 text-text-main">{children}</div>
    </div>
  );
}

export default function OptimizerLogView() {
  // 原始日志保持完整顺序，过滤和摘要都在渲染时计算。
  const [logs, setLogs] = useState([]);
  // SSE 连接状态。
  const [connected, setConnected] = useState(false);
  // 自动刷新关闭时断开 SSE，避免后台继续追加。
  const [autoRefresh, setAutoRefresh] = useState(true);
  // 日志视图模式：routing 路由决策 / rule 规则引擎 / all 两者合并。
  const [viewMode, setViewMode] = useState("routing");
  // 规则引擎前缀筛选（空串表示全部前缀）。
  const [rulePrefix, setRulePrefix] = useState("");
  // 影子对比汇总（只记录、不改排序）：短窗劣化 / 额度节奏各有多少条会改首选。
  const [shadowSummary, setShadowSummary] = useState(null);
  // 日志容器用于自动滚动到底部。
  const logRef = useRef(null);
  const { copied, copy } = useCopyToClipboard();

  // 路由决策日志（摘要始终基于该列表解析）。
  const routingLogs = useMemo(() => filterRoutingLogs(logs), [logs]);
  // 轮换日志（保留 [COMBO-ROTATION] 成员级与 [COMBO-PROVIDER-ROTATION] 供应商级两种前缀）。
  const rotationLogs = useMemo(() => filterRotationLogs(logs), [logs]);
  // 规则引擎日志（按前缀筛选）。
  const ruleLogs = useMemo(() => filterRuleEngineLogs(logs, rulePrefix), [logs, rulePrefix]);
  // 按当前视图模式得到最终展示行。
  const filteredLogs = useMemo(() => {
    // 路由视图。
    if (viewMode === "routing") return routingLogs;
    // 轮换视图。
    if (viewMode === "rotation") return rotationLogs;
    // 规则引擎视图。
    if (viewMode === "rule") return ruleLogs;
    // 合并视图：保留原始顺序并按前缀/路由规则/轮换过滤。
    return logs.filter((line) => isRoutingLogLine(line) || isRotationLogLine(line) || detectRuleEnginePrefix(line) !== null);
  }, [viewMode, routingLogs, rotationLogs, ruleLogs, logs]);
  // 摘要只解析路由日志，切换规则视图不影响摘要。
  const summary = useMemo(() => buildRoutingSummary(routingLogs), [routingLogs]);
  const decision = summary ? decisionMeta(summary.decision) : null;
  // 复制目标标识随视图变化。
  const copyTarget = `optimizer-${viewMode}-logs`;

  // 一键复制只包含过滤后的内容。
  const handleCopy = () => {
    if (!filteredLogs.length) return;
    copy(filteredLogs.join("\n"), copyTarget);
  };

  // 清空服务端控制台缓冲，同时清掉本地视图。
  const handleClear = async () => {
    try {
      await fetch("/api/translator/console-logs", { method: "DELETE" });
      setLogs([]);
    } catch (error) {
      console.error("Failed to clear routing logs:", error);
    }
  };

  // 自动刷新开启时订阅现有 SSE；关闭时主动断开。
  useEffect(() => {
    if (!autoRefresh) return undefined;
    const maxLines = CONSOLE_LOG_CONFIG.bufferMaxLines || CONSOLE_LOG_CONFIG.maxLines;
    const es = new EventSource("/api/translator/console-logs/stream");
    es.onopen = () => setConnected(true);
    es.onmessage = (event) => {
      const message = JSON.parse(event.data);
      if (message.type === "init") {
        setLogs(message.logs.slice(-maxLines));
      } else if (message.type === "line") {
        setLogs((current) => {
          const next = [...current, message.line];
          return next.length > maxLines ? next.slice(-maxLines) : next;
        });
      } else if (message.type === "lines") {
        setLogs((current) => {
          const next = [...current, ...message.lines];
          return next.length > maxLines ? next.slice(-maxLines) : next;
        });
      } else if (message.type === "clear") {
        setLogs([]);
      }
    };
    es.onerror = () => setConnected(false);
    return () => es.close();
  }, [autoRefresh]);

  // 有新日志时自动滚动到底部。
  useEffect(() => {
    if (!logRef.current) return;
    logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [filteredLogs]);

  // 拉取影子对比汇总：只读账本聚合，随日志自动刷新同步更新，不参与路由。
  const loadShadowSummary = async () => {
    try {
      const response = await fetch("/api/optimizer/routing-decisions?limit=1", { cache: "no-store" });
      if (!response.ok) return;
      const payload = await response.json().catch(() => null);
      if (payload?.summary?.shadowChanged) setShadowSummary(payload.summary.shadowChanged);
    } catch {
      // 汇总拉取失败忽略，不打扰日志视图。
    }
  };

  // 首次挂载与自动刷新恢复时拉取一次影子汇总（异步回调里 setState，避免 effect 内同步 setState）。
  useEffect(() => {
    if (!autoRefresh) return undefined;
    const controller = new AbortController();
    fetch("/api/optimizer/routing-decisions?limit=1", { cache: "no-store", signal: controller.signal })
      .then((response) => (response.ok ? response.json().catch(() => null) : null))
      .then((payload) => {
        if (payload?.summary?.shadowChanged) setShadowSummary(payload.summary.shadowChanged);
      })
      .catch(() => {
        // 汇总拉取失败或卸载中止忽略。
      });
    return () => controller.abort();
  }, [autoRefresh]);

  return (
    <div className="space-y-4">
      <Card>
        <div className="flex flex-col gap-2 border-b border-border-subtle px-4 py-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-semibold text-text-main">{translate("Routing Decision Log")}</span>
              {decision ? <Badge variant={decision.variant}>{translate(decision.label)}</Badge> : null}
              {summary?.accountLocks?.length ? (
                <Badge variant="warning">{translate("Account locks")}</Badge>
              ) : null}
            </div>
            <p className="mt-1 max-w-3xl text-[11px] leading-5 text-text-muted">
              {translate("Latest request summary parsed from the [PREFILTER] trace. Only routing decisions are shown; debug, token, compression and provider-specific noise is hidden.")}
            </p>
          </div>
          <span className={`inline-flex shrink-0 items-center gap-1.5 text-[11px] font-medium ${connected ? "text-green-700 dark:text-green-400" : "text-text-muted"}`}>
            <span className={`size-1.5 rounded-full ${connected ? "bg-success" : "bg-text-subtle"}`} />
            {connected ? translate("Live") : translate("Paused")}
          </span>
        </div>
        {summary ? (
          <div className="grid gap-2 p-4 sm:grid-cols-2 lg:grid-cols-3">
            <SummaryField label={translate("Request ID")}>
              <span className="flex flex-wrap items-center gap-2">
                <span className="font-mono">{summary.reqId || translate("None")}</span>
                {summary.reqId ? (
                  <span className="flex items-center gap-1.5">
                    <button
                      type="button"
                      className="text-text-muted hover:text-text-main"
                      title={translate("Copy traceId")}
                      aria-label={translate("Copy traceId")}
                      onClick={() => copy(summary.reqId, "summary-req-id")}
                    >
                      <span className="material-symbols-outlined text-[14px]">{copied === "summary-req-id" ? "check" : "content_copy"}</span>
                    </button>
                    <button
                      type="button"
                      className="font-medium text-brand-500 hover:underline"
                      onClick={() => { window.location.href = `/dashboard/optimizer?tab=engine&trace=${encodeURIComponent(summary.reqId)}`; }}
                    >
                      {translate("View trace")}
                    </button>
                  </span>
                ) : null}
                {summary.comboName ? <span className="text-text-muted">{summary.comboName}</span> : null}
              </span>
            </SummaryField>
            <SummaryField label={translate("Candidates")}>
              {summary.candidatesBefore == null && summary.candidatesAfter == null
                ? translate("None")
                : translateTemplate("{before} → {after}", {
                    before: summary.candidatesBefore ?? "?",
                    after: summary.candidatesAfter ?? "?",
                  })}
            </SummaryField>
            <SummaryField label={translate("Cooling models")}>
              {summary.cooling?.length ? (
                <span className="space-y-1">
                  {summary.cooling.map((entry) => (
                    <span key={`${entry.models.join(",")}-${entry.expiresAt || "na"}`} className="block">
                      {entry.models.join("、")}
                      {entry.remainingSeconds != null ? ` · ${translateTemplate("{seconds}s remaining", { seconds: entry.remainingSeconds })}` : ""}
                      {entry.reason ? <span className="text-text-muted"> ({entry.reason})</span> : null}
                    </span>
                  ))}
                </span>
              ) : translate("No cooling models")}
            </SummaryField>
            <SummaryField label={translate("Account locks")}>
              {summary.accountLocks?.length ? (
                <span className="space-y-1">
                  {summary.accountLocks.map((entry) => (
                    <span key={entry.provider} className="flex flex-wrap items-center gap-1">
                      <Badge variant="warning">{translate("Account locks")}</Badge>
                      <span>{entry.provider}</span>
                      <span className="text-text-muted">{entry.lockedCount}/{entry.totalCount}</span>
                      {entry.reason ? <span className="text-text-muted">({entry.reason})</span> : null}
                      {entry.remainingSeconds != null
                        ? <span className="text-text-muted">{translateTemplate("{seconds}s remaining", { seconds: entry.remainingSeconds })}</span>
                        : null}
                    </span>
                  ))}
                  <span className="block text-text-muted">{translate("Logged only; candidates are not removed.")}</span>
                </span>
              ) : translate("None")}
            </SummaryField>
            <SummaryField label={translate("Router first choice")}>{summary.primary || translate("None")}</SummaryField>
            <SummaryField label={translate("Router second choice")}>{summary.secondary || translate("None")}</SummaryField>
            <SummaryField label={translate("Confidence")}>
              {summary.router?.confidence != null ? Number(summary.router.confidence).toFixed(2) : translate("None")}
            </SummaryField>
            <SummaryField label={translate("Attempts")}>
              {summary.attempts?.length
                ? summary.attempts.map((attempt) => `${attempt.index}. ${attempt.model} → ${attempt.status}`).join("  ")
                : translate("None")}
            </SummaryField>
            <SummaryField label={translate("Final model")}>{summary.finalModel || translate("None")}</SummaryField>
            <SummaryField label={translate("Result")}>{summary.result || translate("None")}</SummaryField>
          </div>
        ) : (
          <p className="px-4 py-6 text-[11px] leading-5 text-text-muted">
            {translate("Waiting for a routing decision. Send a request through a combo to populate this view.")}
          </p>
        )}
      </Card>

      {shadowSummary ? (
        <Card>
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle px-4 py-3">
            <div className="flex items-center gap-2 text-xs font-semibold text-text-main">
              {translate("Shadow tie-break (recording only)")}
              <Badge variant="default">{translate("Not applied to routing")}</Badge>
            </div>
            <button
              type="button"
              className="text-[11px] text-text-muted hover:text-text-main"
              onClick={loadShadowSummary}
            >
              {translate("Refresh")}
            </button>
          </div>
          <div className="grid gap-2 p-4 sm:grid-cols-3">
            <SummaryField label={translate("Short-window degradation")}>
              {translateTemplate("{count} would reorder", { count: shadowSummary.degradation ?? 0 })}
            </SummaryField>
            <SummaryField label={translate("Quota pace")}>
              {translateTemplate("{count} would reorder", { count: shadowSummary.quotaPace ?? 0 })}
            </SummaryField>
            <SummaryField label={translate("Any shadow signal")}>
              {translateTemplate("{count} would reorder", { count: shadowSummary.any ?? 0 })}
            </SummaryField>
          </div>
        </Card>
      ) : null}

      <Card>
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle px-4 py-3">
          <div className="flex items-center gap-2 text-xs font-semibold text-text-main">
            {translate("Filtered logs")}
            <span className="rounded bg-surface-3 px-1.5 py-0.5 font-mono text-[10px] text-text-muted">{filteredLogs.length}</span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {/* 视图切换：路由决策 / 规则引擎 / 合并 */}
            <select
              className="h-8 rounded-lg border border-border bg-surface px-2 text-[11px] text-text-main"
              value={viewMode}
              onChange={(event) => setViewMode(event.target.value)}
            >
              <option value="routing">{translate("Routing")}</option>
              <option value="rotation">{translate("Combo rotation")}</option>
              <option value="rule">{translate("Rule engine")}</option>
              <option value="all">{translate("All logs")}</option>
            </select>
            {/* 规则引擎前缀筛选，仅在非路由视图显示 */}
            {viewMode !== "routing" ? (
              <select
                className="h-8 rounded-lg border border-border bg-surface px-2 text-[11px] text-text-main"
                value={rulePrefix}
                onChange={(event) => setRulePrefix(event.target.value)}
              >
                <option value="">{translate("All prefixes")}</option>
                {RULE_ENGINE_PREFIXES.map((prefix) => (
                  <option key={prefix} value={prefix}>{prefix}</option>
                ))}
              </select>
            ) : null}
            <label className="flex cursor-pointer items-center gap-1.5 rounded-lg border border-border bg-surface px-2 py-1 text-[11px] text-text-main">
              <input
                type="checkbox"
                className="size-3.5 accent-brand-500"
                checked={autoRefresh}
                onChange={(event) => {
                  setAutoRefresh(event.target.checked);
                  if (!event.target.checked) setConnected(false);
                }}
              />
              {translate("Auto refresh")}
            </label>
            <Button
              size="sm"
              variant="outline"
              icon={copied === copyTarget ? "check" : "content_copy"}
              onClick={handleCopy}
              disabled={!filteredLogs.length}
            >
              {copied === copyTarget ? translate("Copied!") : translate("Copy")}
            </Button>
            <Button size="sm" variant="outline" icon="delete" onClick={handleClear}>
              {translate("Clear")}
            </Button>
          </div>
        </div>
        <div ref={logRef} className="h-[calc(100vh-360px)] min-h-64 overflow-y-auto rounded-b-[var(--radius-card)] bg-bg-alt p-4 font-mono text-xs leading-5 custom-scrollbar">
          {filteredLogs.length ? (
            <div className="space-y-0.5">
              {filteredLogs.map((line, index) => (
                <div key={`${index}-${line.slice(0, 32)}`} className={lineClassName(line)}>
                  {line}
                </div>
              ))}
            </div>
          ) : (
            <span className="text-text-muted">{translate("No routing log lines match the filter yet.")}</span>
          )}
        </div>
      </Card>
    </div>
  );
}
