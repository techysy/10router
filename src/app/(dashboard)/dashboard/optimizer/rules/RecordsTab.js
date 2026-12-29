"use client";

// 分析记录页签：过滤条件、结果分组、记录表格与分页。
import Button from "@/shared/components/Button";
// 规则引擎共享展示组件、词典与辅助函数。
import { RESULT_GROUPS, ROW_CLASS, TD_CLASS, TH_CLASS, UnrecognizedValue, getProviderDisplayName, inputClassName, reasonLabel, resultLabel, sourceLabel, stageLabel, translate, translateTemplate } from "./ruleEngineUi";

// 分析记录页签。
export default function RecordsTab({ recordFilters, setRecordFilters, loadingRecords, loadAnalysisRecords, copied, copy, visibleRecords, hideNonError, setHideNonError, recordsTotal, hasRecordFilters, setClearConfirmOpen, resultGroup, setResultGroup, summaryTotal, summaryCount, loadingMore, analysisRecords, hiddenNonErrorCount, openRecordDetail, openTrace }) {
  // 渲染分析记录内容。
  return (
          <section className="theme-card space-y-3 rounded-[var(--radius-card)] border border-border-subtle bg-surface p-4 shadow-[var(--shadow-card)] sm:p-5">
        {/* 过滤条件 */}
        <div className="flex flex-wrap items-center gap-2">
          <select className={`${inputClassName} w-auto`} value={recordFilters.source} onChange={(event) => setRecordFilters((prev) => ({ ...prev, source: event.target.value }))}>
            <option value="">{translate("All sources")}</option>
            <option value="realtime">{translate("Realtime")}</option>
            <option value="history">{translate("History")}</option>
          </select>
          <input className={`${inputClassName} w-auto min-w-[9rem]`} placeholder={translate("Filter by result")} value={recordFilters.result} onChange={(event) => setRecordFilters((prev) => ({ ...prev, result: event.target.value }))} />
          <input className={`${inputClassName} w-full sm:w-64`} placeholder={translate("Filter by signature")} value={recordFilters.signature} onChange={(event) => setRecordFilters((prev) => ({ ...prev, signature: event.target.value }))} />
          <input className={`${inputClassName} w-auto min-w-[9rem]`} placeholder={translate("Filter by jobId")} value={recordFilters.jobId} onChange={(event) => setRecordFilters((prev) => ({ ...prev, jobId: event.target.value }))} />
          <Button size="sm" variant="outline" loading={loadingRecords} onClick={() => loadAnalysisRecords(0)}>{translate("Refresh")}</Button>
          {/* 复制当前筛选后可见的分析记录，便于整段粘贴排查 */}
          <Button
            size="sm"
            variant="outline"
            icon={copied === "records-copy" ? "check" : "content_copy"}
            disabled={!visibleRecords.length}
            onClick={() => copy(JSON.stringify(visibleRecords, null, 2), "records-copy")}
          >
            {translate("Copy visible")}
          </Button>
          <label className="flex items-center gap-1.5 text-[11px] text-text-muted">
            <input type="checkbox" className="size-3.5 accent-brand-500" checked={hideNonError} onChange={(event) => setHideNonError(event.target.checked)} />
            {translate("Hide non-error logs")}
          </label>
          <Button
            size="sm"
            variant="outline"
            className="ui-btn-retry-danger"
            icon="delete"
            disabled={loadingRecords || recordsTotal === 0}
            onClick={() => setClearConfirmOpen(true)}
          >
            {hasRecordFilters
              ? `${translate("Clear filtered results")} (${recordsTotal})`
              : `${translate("Clear all records")} (${recordsTotal})`}
          </Button>
        </div>

        {/* 结果汇总 chip：点击即筛选 */}
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => setResultGroup("")}
            className={`flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-[11px] transition ${!resultGroup ? "border-brand-500 bg-brand-500/15 font-medium text-brand-700 dark:text-brand-300" : "border-border text-text-muted hover:bg-surface-2 hover:text-text-main"}`}
          >
            {translate("All")}
            <span className="font-mono tabular-nums">{summaryTotal}</span>
          </button>
          {RESULT_GROUPS.map((group) => (
            <button
              key={group.key}
              type="button"
              onClick={() => setResultGroup((current) => (current === group.key ? "" : group.key))}
              className={`flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-[11px] transition ${resultGroup === group.key ? "border-brand-500 bg-brand-500/15 font-medium text-brand-700 dark:text-brand-300" : "border-border text-text-muted hover:bg-surface-2 hover:text-text-main"}`}
            >
              {translate(group.label)}
              <span className="font-mono tabular-nums">{summaryCount(group)}</span>
            </button>
          ))}
          <span className="ml-auto text-xs text-text-muted">{translate("Total")}: {recordsTotal}</span>
        </div>

        {/* 记录表格 */}
        <div className="max-h-[480px] overflow-auto overscroll-contain custom-scrollbar">
          <table className="w-full min-w-[1680px] text-left text-xs text-text-main">
            <thead className="theme-sticky-surface sticky top-0 z-10 bg-surface text-text-muted">
              <tr>
                <th className={TH_CLASS}>{translate("Time")}</th>
                <th className={TH_CLASS}>{translate("Source")}</th>
                <th className={TH_CLASS}>{translate("Stage")}</th>
                <th className={TH_CLASS}>{translate("Result")}</th>
                <th className={TH_CLASS}>{translate("Provider")}</th>
                <th className={TH_CLASS}>{translate("Model")}</th>
                <th className={TH_CLASS}>{translate("Status")}</th>
                <th className={TH_CLASS}>{translate("Signature")}</th>
                <th className={TH_CLASS}>{translate("Rule ID")}</th>
                <th className={TH_CLASS}>{translate("Reason")}</th>
                <th className={TH_CLASS}>{translate("Target")}</th>
                <th className={TH_CLASS}>{translate("Hit model")}</th>
                <th className={TH_CLASS}>{translate("Total tokens")}</th>
                <th className={`${TH_CLASS} theme-sticky-surface sticky right-0 z-20 border-l border-border-subtle/60 bg-surface`}>{translate("Attempt details")}</th>
              </tr>
            </thead>
            <tbody>
              {visibleRecords.length === 0 ? (
                <tr><td colSpan={14} className="px-3 py-6 text-center text-text-muted">{loadingRecords ? translate("Loading…") : translate("No analysis records")}</td></tr>
              ) : visibleRecords.map((record) => (
                <tr key={record.id} className={ROW_CLASS}>
                    <td className={TD_CLASS}>{record.createdAt || "-"}</td>
                    <td className={TD_CLASS}>{sourceLabel(record.source)}</td>
                    <td className={TD_CLASS}>{stageLabel(record.stage)}</td>
                    <td className={TD_CLASS}>{resultLabel(record.result)}</td>
                    <td className={TD_CLASS}>{record.provider ? getProviderDisplayName(record.provider) : <UnrecognizedValue />}</td>
                    <td className={TD_CLASS}>{record.model || <UnrecognizedValue />}</td>
                    <td className={TD_CLASS}>{record.statusCode ?? "-"}</td>
                    <td className={TD_CLASS}>
                      {record.signature ? (
                        <div className="flex items-center gap-1">
                          <code className="max-w-[18rem] truncate font-mono text-[11px]" title={record.signature}>{record.signature}</code>
                          <Button
                            size="xs"
                            variant="ghost"
                            className="shrink-0 !h-6 !px-1"
                            icon={copied === `rec-${record.id}` ? "check" : "content_copy"}
                            onClick={(event) => { event.stopPropagation(); copy(record.signature, `rec-${record.id}`); }}
                          />
                        </div>
                      ) : <UnrecognizedValue />}
                    </td>
                    <td className={`${TD_CLASS} font-mono text-[11px]`}>{record.ruleId || "-"}</td>
                    <td className={`${TD_CLASS} text-text-muted`}>{reasonLabel(record.reason)}</td>
                    <td className={`${TD_CLASS} font-mono text-[11px]`}>{record.aiTarget || "-"}</td>
                    <td className={`${TD_CLASS} font-mono text-[11px]`}>{record.aiModel || "-"}</td>
                    <td className={TD_CLASS}>{(Number(record.promptTokens) || 0) + (Number(record.completionTokens) || 0) || "-"}</td>
                    <td className={`${TD_CLASS} theme-sticky-surface sticky right-0 border-l border-border-subtle/60 bg-surface`}>
                      <div className="flex items-center gap-1.5">
                        <span>{record.attempts?.length ?? 0}</span>
                        <Button size="xs" variant="outline" onClick={() => openRecordDetail(record)}>{translate("View details")}</Button>
                        {record.traceId ? (
                          <Button size="xs" variant="ghost" onClick={() => openTrace(record.traceId)}>{translate("Trace")}</Button>
                        ) : null}
                      </div>
                    </td>
                  </tr>
              ))}
            </tbody>
          </table>
        </div>

        {/* 分页与隐藏提示 */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-[11px] text-text-muted">
            {translateTemplate("Showing {shown} of {total}", { shown: visibleRecords.length, total: recordsTotal })}
            {hiddenNonErrorCount ? ` · ${translateTemplate("Hidden {count} non-error logs", { count: hiddenNonErrorCount })}` : ""}
          </span>
          {analysisRecords.length < recordsTotal ? (
            <Button size="sm" variant="outline" loading={loadingMore} onClick={() => loadAnalysisRecords(analysisRecords.length)}>{translate("Load more")}</Button>
          ) : null}
        </div>
      </section>
  );
}
