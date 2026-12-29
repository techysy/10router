"use client";

// 请求追踪页签：最近请求列表与按 traceId 查询入口。
import Button from "@/shared/components/Button";
import Badge from "@/shared/components/Badge";
// 规则引擎共享展示组件、词典与辅助函数。
import { ROW_CLASS, TD_CLASS, TH_CLASS, TRACE_OUTCOME_LABELS, inputClassName, translate } from "./ruleEngineUi";
// 展示层时间格式化。
import { formatTime } from "@/lib/optimizer/displayFormat.js";

// 请求追踪页签。
export default function TraceTab({ recentTraces, loadingTraces, loadRecentTraces, traceQueryOpen, setTraceQueryOpen, traceIdInput, setTraceIdInput, loadingTrace, loadTrace, copied, copy, openTraceDetail }) {
  // 渲染请求追踪内容。
  return (
          <section className="theme-card space-y-4 rounded-[var(--radius-card)] border border-border-subtle bg-surface p-4 shadow-[var(--shadow-card)] sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-xs font-semibold text-text-main">
            {translate("Recent requests")}
            <Badge variant="default" size="xs">{recentTraces.length}</Badge>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" variant="outline" loading={loadingTraces} onClick={loadRecentTraces}>{translate("Refresh")}</Button>
            <Button size="sm" variant="ghost" icon={traceQueryOpen ? "expand_less" : "search"} onClick={() => setTraceQueryOpen((current) => !current)}>
              {translate("Search by ID")}
            </Button>
          </div>
        </div>

        {traceQueryOpen ? (
          <div className="rounded-xl border border-border-subtle p-3">
            <div className="flex flex-wrap items-center gap-2">
              <input className={`${inputClassName} w-full sm:w-72`} placeholder="traceId" value={traceIdInput} onChange={(event) => setTraceIdInput(event.target.value)} />
              <Button size="sm" variant="primary" loading={loadingTrace} onClick={loadTrace}>{translate("Search")}</Button>
            </div>
            <p className="mt-2 text-[11px] leading-5 text-text-muted">
              {translate("traceId is kept for the last 50 requests in this process only; copy it from the console log after a restart.")}
            </p>
          </div>
        ) : null}

        {/* 最近请求列表：详情与时间线通过弹窗查看，行本身不再展开 */}
        <div className="overflow-x-auto custom-scrollbar">
          <table className="w-full min-w-[960px] text-left text-xs text-text-main">
            <thead className="theme-sticky-surface sticky top-0 z-10 bg-surface text-text-muted">
              <tr>
                <th className={TH_CLASS}>{translate("Time")}</th>
                <th className={TH_CLASS}>{translate("Combo")}</th>
                <th className={TH_CLASS}>{translate("Candidates")}</th>
                <th className={TH_CLASS}>{translate("Result")}</th>
                <th className={TH_CLASS}>{translate("Final model")}</th>
                <th className={TH_CLASS}>{translate("Trace ID")}</th>
                <th className={TH_CLASS}>{translate("Actions")}</th>
              </tr>
            </thead>
            <tbody>
              {recentTraces.length === 0 ? (
                <tr><td colSpan={7} className="px-3 py-6 text-center text-text-muted">{loadingTraces ? translate("Loading…") : translate("No recent requests in this process yet.")}</td></tr>
              ) : recentTraces.map((trace) => (
                <tr key={trace.id} className={ROW_CLASS}>
                    <td className={TD_CLASS}>{formatTime(trace.startedAt)}</td>
                    <td className={TD_CLASS}>{trace.comboName || "-"}</td>
                    <td className={TD_CLASS}>{`${trace.candidateCount ?? 0} → ${trace.availableCount ?? 0}`}</td>
                    <td className={TD_CLASS}>
                      <Badge variant={trace.outcome === "served" ? "success" : trace.outcome === "unavailable" || trace.outcome === "failed_through" ? "error" : trace.outcome === "fast_fail" ? "warning" : "default"} size="sm">
                        {translate(TRACE_OUTCOME_LABELS[trace.outcome] || "Unknown")}
                      </Badge>
                    </td>
                    <td className={TD_CLASS}>{trace.finalModel || "-"}</td>
                    <td className={`${TD_CLASS} font-mono`}>{trace.id}</td>
                    <td className={TD_CLASS}>
                      <div className="flex items-center gap-1">
                        <Button
                          size="xs"
                          variant="ghost"
                          icon={copied === `trace-${trace.id}` ? "check" : "content_copy"}
                          onClick={(event) => { event.stopPropagation(); copy(trace.id, `trace-${trace.id}`); }}
                        >
                          {copied === `trace-${trace.id}` ? translate("Copied!") : translate("Copy")}
                        </Button>
                        <Button size="xs" variant="outline" onClick={() => openTraceDetail(trace)}>{translate("View details")}</Button>
                      </div>
                    </td>
                  </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
  );
}
