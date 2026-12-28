"use client";

// 可达性测试日志面板：展示每次探针运行的摘要、状态过滤与逐模型明细。
import { useMemo } from "react";
// 共享 UI 基础组件。
import CollapsibleCard from "@/shared/components/CollapsibleCard";
import Badge from "@/shared/components/Badge";
import Button from "@/shared/components/Button";
import { inputClassName } from "@/shared/components/formStyles";
// 翻译函数。
import { translate } from "./modelToolsI18n";
// 时间与耗时格式化。
import { formatDurationBetween, formatTime } from "@/lib/optimizer/displayFormat.js";
// 运行状态与探针评估辅助函数。
import { RUN_STATUS, busynessBadgeMeta, busynessTooltip, evaluationTaskFromRun, isPausedRun, isResumableRun, probeStatusMeta } from "./modelToolsUtils";

// 可达性测试日志。
export default function ReachabilityLogsPanel({ runs, busynessByModel = null, statusFilter, onStatusFilter, openRunId, detail, detailLoading, onOpen, onResume, onPause, onCancel, onDelete, onClear, busy }) {
  // 状态过滤同时区分继续的 paused 与取消的 interrupted。
  const filtered = useMemo(() => runs.filter((run) => {
    // 无过滤条件时全部展示。
    if (!statusFilter) return true;
    // 暂停态单独过滤。
    if (statusFilter === "paused") return isPausedRun(run);
    // 中断态排除暂停。
    if (statusFilter === "interrupted") return run.status === "interrupted" && !isPausedRun(run);
    // 其它状态直接按字段匹配。
    return run.status === statusFilter;
  }), [runs, statusFilter]);
  // 状态下拉选项。
  const statuses = [
    { value: "", label: "All statuses" },
    { value: "running", label: "Running" },
    { value: "completed", label: "Completed" },
    { value: "failed", label: "Failed" },
    { value: "interrupted", label: "Interrupted" },
    { value: "paused", label: "Paused" },
  ];
  // 渲染日志面板。
  return (
    <CollapsibleCard
      translate={translate}
      title={translate("Reachability Logs")}
      icon="fact_check"
      description={translate("Capability probe runs with per-model results, status and latency.")}
      action={runs.length ? <Button size="sm" variant="outline" icon="delete_sweep" onClick={onClear}>{translate("Clear logs")}</Button> : null}
    >
      <div className="mb-3 flex flex-wrap items-center gap-2 text-[11px]">
        <label className="flex items-center gap-1.5 text-text-muted">
          {translate("Filter by status")}
          <select className={`${inputClassName} h-8 w-auto min-w-[10rem] text-xs`} value={statusFilter} onChange={(event) => onStatusFilter(event.target.value)}>
            {statuses.map((item) => <option key={item.value} value={item.value}>{translate(item.label)}</option>)}
          </select>
        </label>
        <span className="text-text-muted">{translate("Retention")}: 50</span>
      </div>
      {!filtered.length ? (
        <div className="rounded-xl border border-dashed border-border bg-surface-2/30 px-4 py-6 text-center text-xs text-text-muted">{translate("No reachability logs yet")}</div>
      ) : (
        <ul className="space-y-2">
          {filtered.map((run) => {
            // 转成前端任务进度结构。
            const task = evaluationTaskFromRun(run);
            // 是否暂停态。
            const pausedRun = isPausedRun(run);
            // 徽标状态：暂停单独展示。
            const status = pausedRun ? { label: "Paused", tone: "amber" } : (RUN_STATUS[run.status] || { label: run.status, tone: "neutral" });
            // 触发方式文案。
            const trigger = run.stats?.mode === "all" ? "Probe all models" : "Evaluate selected models";
            // 当前记录是否展开。
            const open = openRunId === run.id;
            // 渲染单条运行记录。
            return (
              <li key={run.id} className="rounded-xl border border-border-subtle bg-surface-2/30 p-3 text-[11px]">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge size="compact" tone={status.tone} dot>{translate(status.label)}</Badge>
                  <span className="font-medium text-text-main">{translate(trigger)}</span>
                  <span className="tabular-nums text-text-muted">{task.done}/{task.total}</span>
                  {task.failed ? <span className="text-red-600 dark:text-red-400">{translate("Failed")} {task.failed}</span> : null}
                  <span className="tabular-nums text-text-muted">{formatTime(run.startedAt)}</span>
                  <span className="text-text-muted">{translate("Duration")} {formatDurationBetween(run.startedAt, run.finishedAt)}</span>
                  <div className="ml-auto flex items-center gap-2">
                    <button type="button" className="text-brand-500 hover:underline" onClick={() => (open ? onOpen("") : onOpen(run.id))}>
                      {open ? translate("Hide details") : translate("Run details")}
                    </button>
                    {run.status === "running" ? <button type="button" className="text-text-main hover:underline" onClick={() => onPause(run)}>{translate("Pause")}</button> : null}
                    {run.status === "running" ? <button type="button" className="text-text-muted hover:text-text-main" onClick={() => onCancel(run)}>{translate("Cancel")}</button> : null}
                    {isResumableRun(run) ? (
                      <button type="button" className="text-brand-500 hover:underline disabled:opacity-40" disabled={Boolean(busy)} onClick={() => onResume(run)}>{translate("Continue unfinished models")}</button>
                    ) : null}
                    <button type="button" className="text-text-muted transition-colors hover:text-red-600 dark:hover:text-red-400" onClick={() => onDelete(run.id)}>{translate("Delete log")}</button>
                  </div>
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-3 text-[10px] text-text-muted">
                  <span>{translate("Run ID:")} {run.id}</span>
                  <button
                    type="button"
                    className="text-brand-500 hover:underline"
                    onClick={() => {
                      // 支持剪贴板时复制运行 ID。
                      if (navigator?.clipboard?.writeText) navigator.clipboard.writeText(run.id).catch(() => {});
                    }}
                  >
                    {translate("Copy run ID")}
                  </button>
                  {run.stats?.stoppedReason ? <span className="text-amber-700 dark:text-amber-400">{run.stats.stoppedReason}</span> : null}
                </div>
                {open ? (
                  <div className="mt-2 space-y-1">
                    {detailLoading ? <div className="text-text-muted">{translate("Loading optimizer status…")}</div> : null}
                    {!detailLoading && Array.isArray(detail) && detail.length ? detail.map((assessment) => {
                      // 计算探针状态展示信息。
                      const meta = probeStatusMeta(assessment.status);
                      // 繁忙度徽标：展示该模型当前/近期繁忙状态。
                      const busyness = busynessByModel?.get(assessment.model) || null;
                      // 计算繁忙度徽标。
                      const busyMeta = busynessBadgeMeta(busyness);
                      // 渲染逐模型明细行。
                      return (
                        <div key={`${assessment.model}-${assessment.capability}-${assessment.assessedAt}`} className="flex flex-wrap items-center gap-2 rounded-lg border border-border-subtle bg-surface px-2 py-1">
                          <span className="min-w-0 flex-1 truncate font-mono text-[10px] text-text-main" title={assessment.model}>{assessment.model}</span>
                          {busyMeta ? <span className="shrink-0" title={busynessTooltip(busyness)}><Badge size="compact" tone={busyMeta.tone}>{busyMeta.label}</Badge></span> : null}
                          <span className="text-[10px] text-text-muted">{assessment.capability}</span>
                          <span className={`text-[10px] font-medium ${meta.tone}`}>{meta.emoji} {meta.label}</span>
                          <span className="tabular-nums text-[10px] text-text-muted">{assessment.latencyMs ?? "—"} ms</span>
                          {assessment.errorCategory ? <span className="text-[10px] text-red-600 dark:text-red-400">{assessment.errorCategory}</span> : null}
                        </div>
                      );
                    }) : null}
                    {!detailLoading && (!Array.isArray(detail) || !detail.length) ? <div className="text-text-muted">{translate("No reachability logs yet")}</div> : null}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </CollapsibleCard>
  );
}
