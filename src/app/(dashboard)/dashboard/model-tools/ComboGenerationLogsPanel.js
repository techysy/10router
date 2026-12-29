"use client";

// 组合生成日志面板：展示每次组合生成/更新的结果、层级过滤与排除明细。
import { useMemo } from "react";
// 共享 UI 基础组件。
import CollapsibleCard from "@/shared/components/CollapsibleCard";
import Badge from "@/shared/components/Badge";
import Button from "@/shared/components/Button";
import { inputClassName } from "@/shared/components/formStyles";
// 翻译函数。
import { translate } from "./modelToolsI18n";
// 时间格式化。
import { formatTime } from "@/lib/optimizer/displayFormat.js";
// 运行状态与繁忙度辅助函数。
import { RUN_STATUS, busynessBadgeMeta, busynessTooltip } from "./modelToolsUtils";

// 组合生成日志。
export default function ComboGenerationLogsPanel({ runs, busynessByModel = null, tierFilter, onTierFilter, openRunId, onOpen, onDelete, onClear }) {
  // 按层级过滤运行记录。
  const filtered = useMemo(() => runs.filter((run) => !tierFilter || run.stats?.tier === tierFilter), [runs, tierFilter]);
  // 结果状态转展示文案。
  const outcomeLabel = (outcome) => ({
    preview: "Preview",
    created: "Combo created",
    updated: "Combo updated",
    failed: "Failed",
  }[outcome] || outcome);
  // 渲染组合生成日志。
  return (
    <CollapsibleCard
      translate={translate}
      title={translate("Combo Generation Logs")}
      icon="auto_awesome"
      description={translate("Generate combo decision logs for tier filtering, shielded providers, exclusions and final members.")}
      summary={`${filtered.length} / ${runs.length}`}
      action={runs.length ? <Button size="sm" variant="outline" icon="delete_sweep" onClick={onClear}>{translate("Clear logs")}</Button> : null}
    >
      <div className="mb-3 flex flex-wrap items-center gap-2 text-[11px]">
        <label className="flex items-center gap-1.5 text-text-muted">
          {translate("Filter by tier")}
          <select className={`${inputClassName} h-8 w-auto min-w-[10rem] text-xs`} value={tierFilter} onChange={(event) => onTierFilter(event.target.value)}>
            <option value="">{translate("All tiers")}</option>
            <option value="fast">{translate("Quick tier (70–79)")}</option>
            <option value="advanced">{translate("Advanced tier (80+)")}</option>
            <option value="auto">{translate("Auto tier (70+)")}</option>
          </select>
        </label>
        <span className="text-text-muted">{translate("Retention")}: 50</span>
      </div>
      {!filtered.length ? (
        <div className="rounded-xl border border-dashed border-border bg-surface-2/30 px-4 py-6 text-center text-xs text-text-muted">{translate("No generation logs yet. Generate a preview in Generate Combos by Score.")}</div>
      ) : (
        <ul className="space-y-2">
          {filtered.map((run) => {
            // 读取统计对象。
            const stats = run.stats && typeof run.stats === "object" ? run.stats : {};
            // 计算运行状态。
            const status = RUN_STATUS[run.status] || { label: run.status, tone: "neutral" };
            // 当前记录是否展开。
            const open = openRunId === run.id;
            // 层级展示文案。
            const tierLabel = { fast: "Quick tier (70–79)", advanced: "Advanced tier (80+)", auto: "Auto tier (70+)" }[stats.tier] || stats.tier || "—";
            // 渲染单条运行记录。
            return (
              <li key={run.id} className="rounded-xl border border-border-subtle bg-surface-2/30 p-3 text-[11px]">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge size="compact" tone={status.tone} dot>{translate(status.label)}</Badge>
                  <span className="font-medium text-text-main">{translate("Tier")}: {translate(tierLabel)}</span>
                  <span className="text-text-muted">{translate("Generated at")} {formatTime(run.startedAt)}</span>
                  <div className="ml-auto flex items-center gap-2">
                    <button type="button" className="text-brand-500 hover:underline" onClick={() => onOpen(open ? "" : run.id)}>
                      {open ? translate("Hide details") : translate("Run details")}
                    </button>
                    <button type="button" className="text-text-muted transition-colors hover:text-danger" onClick={() => onDelete(run.id)}>{translate("Delete log")}</button>
                  </div>
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-3 text-[10px] text-text-muted">
                  <span>{stats.candidateCount ?? 0} {translate("models")}</span>
                  <span>{translate("Excluded models")}: {Array.isArray(stats.excluded) ? stats.excluded.length : 0}</span>
                  <span>{translate("Final models")}: {Array.isArray(stats.selectedModels) ? stats.selectedModels.length : 0}</span>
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
                </div>
                {open ? (
                  <div className="mt-2 space-y-1.5 rounded-lg border border-border-subtle bg-surface p-2.5 text-[11px]">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge size="compact" tone={stats.outcome?.status === "failed" ? "red" : "green"}>{translate(outcomeLabel(stats.outcome?.status || (run.status === "failed" ? "failed" : "preview")))}</Badge>
                      {stats.name ? <span className="text-text-muted">{stats.name}</span> : null}
                    </div>
                    {Array.isArray(stats.selectedModels) && stats.selectedModels.length ? (
                      <div className="flex flex-wrap items-center gap-1.5 break-all text-text-main">
                        <span>{translate("Final models")}:</span>
                        {stats.selectedModels.map((modelId) => {
                          // 读取该模型当前繁忙度，仅对中高繁忙展示徽标。
                          const busyness = busynessByModel?.get(modelId) || null;
                          // 计算繁忙度徽标。
                          const busyMeta = busynessBadgeMeta(busyness);
                          // 渲染模型与繁忙度徽标。
                          return (
                            <span key={modelId} className="inline-flex items-center gap-1">
                              <span title={busyMeta ? busynessTooltip(busyness) : modelId}>{modelId}</span>
                              {busyMeta ? <Badge size="compact" tone={busyMeta.tone}>{busyMeta.label}</Badge> : null}
                            </span>
                          );
                        })}
                      </div>
                    ) : null}
                    {Array.isArray(stats.excluded) && stats.excluded.length ? (
                      <div className="break-all text-text-muted">
                        {translate("Excluded models")}: {stats.excluded.map((item) => `${item.model} (${item.reason})`).join(", ")}
                      </div>
                    ) : null}
                    {run.error ? <div className="ui-text-danger">{run.error}</div> : null}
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
