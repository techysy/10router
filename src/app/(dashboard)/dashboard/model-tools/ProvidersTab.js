"use client";

// 供应商与可达性页签：屏蔽供应商选择 + 可达性探针操作栏与模型网格。
import { useState } from "react";
import CollapsibleCard from "@/shared/components/CollapsibleCard";
import Badge from "@/shared/components/Badge";
import Button from "@/shared/components/Button";
import { inputClassName } from "@/shared/components/formStyles";
// 翻译与模板插值。
import { translate, translateTemplate } from "./modelToolsI18n";
// 供应商别名归一化。
import { canonicalProviderId } from "@/lib/optimizer/providerAliases";
// 供应商友好显示名。
import { providerDisplayName } from "@/lib/optimizer/providerDisplayName.js";
// 时间格式化。
import { formatTime } from "@/lib/optimizer/displayFormat.js";
// 分组网格与组头三态全选。
import GroupedModelGrid, { ProviderTriState } from "./ModelGrid";
// 卡片视觉组件与图例。
import { BusyLegend, BusyLine, ProbeStatus, ScoreLegend, SelectionBadge, SelectionWatermark } from "./ModelCardParts";
// 探针与繁忙度辅助函数。
import { RUN_STATUS, SELECTED_CARD_CLASS, SELECTED_CARD_STYLE, busynessBadgeMeta, busynessTooltip, currentProbeLabel, isResumableRun, modelLeafText, probeStatusMeta, scoreTierMeta, selectionCardProps, stoppedReasonLabel } from "./modelToolsUtils";

// 供应商与可达性页签。
export default function ProvidersTab({
  // 被屏蔽供应商集合。
  shieldedProviderSet,
  // 可屏蔽供应商选项。
  shieldProviderOptions,
  // 写入单个设置字段。
  updateSetting,
  // 切换单个供应商屏蔽状态。
  toggleShieldedProvider,
  // 经过排序与筛选后的探针卡片。
  probeCards,
  // 是否跳过已评估模型。
  skipFreshProbe,
  // 设置是否跳过已评估模型。
  setSkipFreshProbe,
  // 是否跳过限流冷却中的供应商。
  skipCooldownProviders,
  // 设置是否跳过冷却供应商。
  setSkipCooldownProviders,
  // 当前忙碌动作标识。
  busy,
  // 评估已选模型。
  evaluate,
  // 探测全部模型。
  evaluateAll,
  // 测试不可达模型。
  evaluateUnreachable,
  // 单独评估一个模型。
  evaluateSingleModel,
  // 当前后台评估任务。
  evaluationTask,
  // 探针进度。
  probeProgress,
  // 正在评估的模型 ID。
  evaluatingIds,
  // 暂停评估任务。
  pauseEvaluationTask,
  // 取消评估任务。
  cancelEvaluationTask,
  // 停止当前任何评估并重置本地状态。
  stopEvaluation,
  // 最近一次后台评估运行。
  latestBackgroundEvaluationRun,
  // 继续未完成的评估运行。
  resumeEvaluationRun,
  // 探针错误列表。
  probeErrors,
  // 重试失败目标。
  retryProbeTargets,
  // 移除单条错误。
  removeProbeError,
  // 搜索关键词。
  probeQuery,
  // 更新搜索关键词。
  setProbeQuery,
  // 已选模型 ID。
  selectedModels,
  // 更新已选模型。
  setSelectedModels,
  // 探针视图数据（含隐藏禁用数量）。
  probeView,
  // 重置全部排序值。
  resetAllSortValues,
  // 是否展示禁用模型。
  showDisabledProbe,
  // 切换禁用模型展示。
  setShowDisabledProbe,
  // 排序后的探针卡片。
  sortedProbeCards,
  // 按供应商顺序排序分组。
  sortGroupsByProviderOrder,
  // 拖拽供应商分组排序。
  handleProbeReorderGroup,
  // 拖拽组内模型排序。
  handleProbeReorderItems,
  // 读取供应商配额总数。
  providerQuotaTotal,
  // 每供应商批量排序草稿。
  groupSortDraft,
  // 更新批量排序草稿。
  setGroupSortDraft,
  // 批量写入某供应商排序值。
  batchAssignSortToProvider,
  // 打开评分编辑弹窗。
  openScoreEditor,
  // 当前设置（读取模型排序值）。
  settings,
  // 更新单个模型排序值。
  updateModelSortValue,
  // 更新供应商排序值。
  updateProviderOrder,
  // 切换模型手动禁用。
  toggleModelDisabled,
  // 切换免费模型标识（加入/移除 freeModels 数组）。
  toggleFreeModel,
  // 手动标记为免费的模型 ID 集合（从 settings.freeModels 读入）。
  freeModels,
}) {
  // 供应商排序值输入草稿：key=provider，避免每次输入立即 PATCH。
  const [providerOrderDraft, setProviderOrderDraft] = useState({});
  // 模型排序值输入草稿：key=model.id，失焦或回车时统一提交。
  const [modelSortDraft, setModelSortDraft] = useState({});
  // 提交单个模型排序值。
  const commitModelSort = (modelId, rawValue) => {
    // 清除当前模型草稿。
    setModelSortDraft((current) => {
      // 复制草稿。
      const next = { ...current };
      // 删除当前模型草稿。
      delete next[modelId];
      // 返回新草稿。
      return next;
    });
    // 写入模型排序值。
    updateModelSortValue(modelId, rawValue);
  };
  // 是否正在进行评估（同步或后台），用于显示停止按钮与进度。
  const evaluatingNow = busy === "evaluate"
    || busy === "evaluate-single"
    || busy === "evaluate-all"
    || busy === "evaluate-unreachable"
    || busy === "probe-retry"
    || evaluationTask?.status === "running"
    || evaluationTask?.status === "starting"
    || evaluatingIds.length > 0;
  // 提交单个供应商排序值：空值恢复默认顺序。
  const commitProviderOrder = (provider, rawValue) => {
    // 清除草稿，让输入框回到受控状态。
    setProviderOrderDraft((current) => {
      // 复制草稿。
      const next = { ...current };
      // 删除当前供应商草稿。
      delete next[provider];
      // 返回新草稿。
      return next;
    });
    // 写入排序值。
    updateProviderOrder?.(provider, rawValue);
  };
  // 渲染两个卡片：屏蔽供应商与可达性探针。
  return (
    <>
      {/* 页签 ①：供应商与可达性（探针与屏蔽供应商合并为单页） */}
      <CollapsibleCard
        translate={translate}
        title={translate("Shield Provider")}
        icon="block"
        description={translate("Select providers to shield globally; shielded providers are hidden from reachability probe, adapter defaults, and score-based combo generation. Takes effect after saving.")}
        action={shieldedProviderSet.size ? <Badge size="compact" tone="amber">{translateTemplate("{count} shielded", { count: shieldedProviderSet.size })}</Badge> : null}
      >
        {!shieldProviderOptions.length ? (
          <div className="rounded-xl border border-dashed border-border px-4 py-6 text-center text-xs text-text-muted">{translate("No providers available to shield")}</div>
        ) : (
          <>
            {shieldedProviderSet.size >= shieldProviderOptions.length ? (
              <div className="mb-3 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11px] leading-5 text-amber-700 dark:text-amber-400">
                {translate("All providers are shielded; reachability tests, adapter defaults and score combos will have no candidates.")}
              </div>
            ) : null}
            <div className="mb-3 flex items-center gap-2 text-[11px]">
              <button type="button" className="text-brand-500 hover:underline" onClick={() => updateSetting("shieldedProviders", shieldProviderOptions.map((item) => canonicalProviderId(String(item.provider))))}>
                {translate("Select all")}
              </button>
              <span className="text-border">|</span>
              <button type="button" className="text-text-muted hover:text-text-main" onClick={() => updateSetting("shieldedProviders", [])}>
                {translate("Clear")}
              </button>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {shieldProviderOptions.map((item) => {
                // 是否已屏蔽。
                const checked = shieldedProviderSet.has(canonicalProviderId(String(item.provider)));
                // 渲染供应商复选标签。
                return (
                  <label
                    key={item.provider}
                    className={`flex cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] ${checked ? "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-400" : "border-border bg-surface text-text-main hover:border-brand-500/40"}`}
                  >
                    <input
                      type="checkbox"
                      className="size-3.5 shrink-0 accent-amber-500"
                      checked={checked}
                      onChange={() => toggleShieldedProvider(item.provider)}
                    />
                    <span className="truncate">{item.name}</span>
                  </label>
                );
              })}
            </div>
          </>
        )}
      </CollapsibleCard>

      <CollapsibleCard
        translate={translate}
        title={translate("Reachability Probe")}
        icon="fact_check"
        description={translate("Sends one lightweight text request to each selected model to verify routing, auth and reachability. Records status (pass/fail/rate_limited/timeout) and latency only; no scores derived, no code/tool/vision/audio probes.")}
        action={<Badge size="compact" tone="amber">{translate("Probe incurs real usage")}</Badge>}
        summary={`${probeCards.filter((model) => !model.disabled).length} ${translate("available models")}`}
      >
        {/* 操作栏置顶：进入页面即可开始/停止测试，不必滚到底部。 */}
        <div className="sticky top-[60px] z-20 mb-3 flex flex-wrap items-center gap-2 rounded-lg bg-bg/95 px-2 py-2 backdrop-blur">
          <label
            className="flex items-center gap-2 text-[11px] text-text-muted"
            title={translate("Counts as evaluated when the latest text probe within 24 hours returned pass, fail, timeout or rate_limited; uncheck to re-test every enabled model.")}
          >
            <input
              type="checkbox"
              className="size-3.5 accent-brand-500"
              aria-label={translate("Skip already-evaluated reachability")}
              checked={skipFreshProbe}
              onChange={(event) => setSkipFreshProbe(event.target.checked)}
            />
            {translate("Skip already-evaluated reachability")}
          </label>
          <label className="inline-flex items-center gap-1.5 text-[11px] text-text-muted">
            <input
              type="checkbox"
              className="size-3.5 accent-brand-500"
              aria-label={translate("Skip rate-limited providers")}
              checked={skipCooldownProviders}
              onChange={(event) => setSkipCooldownProviders(event.target.checked)}
            />
            {translate("Skip rate-limited providers")}
          </label>
          {/* 可达性测试操作改为紧凑图标按钮，悬停显示提示文案 */}
          <Button
            variant="outline"
            size="sm"
            className="bg-surface"
            loading={busy === "evaluate"}
            onClick={evaluate}
            title={translate("Evaluate selected models")}
            aria-label={translate("Evaluate selected models")}
          >
            <span className="material-symbols-outlined text-[18px]">playlist_play</span>
          </Button>
          <Button
            variant="outline"
            size="sm"
            className="bg-surface"
            loading={busy === "evaluate-all"}
            onClick={evaluateAll}
            disabled={busy === "evaluate-all"}
            title={translate("Probe all models")}
            aria-label={translate("Probe all models")}
          >
            <span className="material-symbols-outlined text-[18px]">fact_check</span>
          </Button>
          <Button
            variant="outline"
            size="sm"
            className="bg-surface"
            loading={busy === "evaluate-unreachable"}
            onClick={evaluateUnreachable}
            disabled={busy === "evaluate-unreachable"}
            title={translate("Test unreachable models")}
            aria-label={translate("Test unreachable models")}
          >
            <span className="material-symbols-outlined text-[18px]">healing</span>
          </Button>
          {/* 停止评估：任何评估进行中都显示，点击同时中止同步请求并重置“正在评估”状态 */}
          {evaluatingNow ? (
            <span className="inline-flex items-center gap-1">
              {(evaluationTask?.status === "running" || evaluationTask?.status === "starting") ? (
                <Button
                  variant="outline"
                  size="sm"
                  className="border-amber-500/50 bg-amber-500/10 text-amber-600 hover:bg-amber-500/20 dark:text-amber-400"
                  onClick={() => pauseEvaluationTask?.()}
                  title={translate("Pause after the current model finishes")}
                  aria-label={translate("Pause")}
                >
                  <span className="material-symbols-outlined text-[18px]">pause</span>
                </Button>
              ) : null}
              <Button
                variant="outline"
                size="sm"
                className="border-rose-500/50 bg-rose-500/10 text-rose-600 hover:bg-rose-500/20 dark:text-rose-400"
                onClick={() => (stopEvaluation ? stopEvaluation() : cancelEvaluationTask?.())}
                title={translate("Stop evaluation")}
                aria-label={translate("Stop evaluation")}
              >
                <span className="material-symbols-outlined text-[18px]">stop</span>
              </Button>
            </span>
          ) : null}
          {(evaluationTask?.status === "running" || evaluationTask?.status === "starting") && probeProgress ? (
            <span className="text-[11px] tabular-nums text-text-muted">
              {translateTemplate("Progress {done}/{total}", { done: probeProgress.done, total: probeProgress.total })}
              {evaluationTask?.currentModel ? ` · ${translateTemplate("Current model: {model}", { model: currentProbeLabel(evaluationTask) })}` : ""}
              {evaluationTask?.failed ? ` · ${translate("Failed")} ${evaluationTask.failed}` : ""}
              {evaluationTask?.stoppedReason ? ` · ${stoppedReasonLabel(evaluationTask.stoppedReason)}` : ""}
              {evaluatingIds.length ? ` · ${translateTemplate("Evaluating {count}", { count: evaluatingIds.length })}` : ""}
            </span>
          ) : null}
          {busy !== "evaluate-all" && probeProgress ? (
            <span className="text-[11px] tabular-nums text-text-muted">
              {translateTemplate("Progress {done}/{total}", { done: probeProgress.done, total: probeProgress.total })}
            </span>
          ) : null}
          {(!evaluationTask || (evaluationTask.status !== "running" && evaluationTask.status !== "starting")) && latestBackgroundEvaluationRun && latestBackgroundEvaluationRun.status !== "running" ? (
            <span className="flex flex-wrap items-center gap-2 text-[11px] text-text-muted">
              <span>{translate(RUN_STATUS[latestBackgroundEvaluationRun.status]?.label || latestBackgroundEvaluationRun.status)}: {latestBackgroundEvaluationRun.stats?.done ?? 0}/{latestBackgroundEvaluationRun.stats?.total ?? 0}</span>
              {latestBackgroundEvaluationRun.stats?.stoppedReason ? (
                <span className="text-amber-600">· {stoppedReasonLabel(latestBackgroundEvaluationRun.stats.stoppedReason)}</span>
              ) : null}
              {isResumableRun(latestBackgroundEvaluationRun) ? (
                <Button size="xs" variant="outline" onClick={() => resumeEvaluationRun(latestBackgroundEvaluationRun)}>
                  {translate("Continue unfinished models")} ({latestBackgroundEvaluationRun.stats.pending.length})
                </Button>
              ) : null}
            </span>
          ) : null}
          <span className="text-[11px] leading-5 text-text-muted sm:ml-auto">{translate("One lightweight text request per selected model; results update on the same cards.")}</span>
        </div>
        <ScoreLegend />
        <BusyLegend />
        {probeErrors.length ? (
          <div className="mb-3 space-y-1.5" role="alert" aria-label={translate("Probe errors")}>
            {probeErrors.map((entry) => (
              <div key={entry.id} className="rounded-lg border border-red-500/30 bg-red-500/5 px-3 py-2 text-[11px]">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge size="compact" tone="red">{translate("Error")}</Badge>
                  <span className="font-mono font-medium text-red-500">{entry.code}</span>
                  <span className="min-w-0 flex-1 break-words text-text-muted">{entry.message}</span>
                  <span className="shrink-0 tabular-nums text-text-muted">{formatTime(entry.at)}</span>
                  <button type="button" className="shrink-0 text-brand-500 hover:underline disabled:opacity-40" disabled={Boolean(busy)} onClick={() => retryProbeTargets(entry)}>{translate("Retry")}</button>
                  <button type="button" className="shrink-0 text-text-muted hover:text-text-main" onClick={() => removeProbeError(entry.id)}>{translate("Dismiss")}</button>
                </div>
                {entry.models?.length ? (
                  <div className="mt-1 break-all text-text-muted">{translate("Affected models")}: {entry.models.join(", ")}</div>
                ) : null}
              </div>
            ))}
          </div>
        ) : null}
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <input
            type="search"
            value={probeQuery}
            onChange={(event) => setProbeQuery(event.target.value)}
            placeholder={translate("Search models")}
            aria-label={translate("Search models")}
            className={`${inputClassName} h-8 text-xs sm:max-w-xs`}
          />
          <div className="flex items-center gap-2 text-[11px]">
            <button
              type="button"
              className="text-brand-500 hover:underline disabled:opacity-40"
              disabled={!probeCards.some((model) => !model.disabled)}
              onClick={() => setSelectedModels((current) => [...new Set([...current, ...probeCards.filter((model) => !model.disabled).map((model) => model.id)])])}
            >
              {translate("Select all")}
            </button>
            <span className="text-border">|</span>
            <button
              type="button"
              className="text-text-muted hover:text-text-main disabled:opacity-40"
              disabled={!selectedModels.length}
              onClick={() => setSelectedModels((current) => current.filter((id) => !probeCards.some((model) => model.id === id)))}
            >
              {translate("Deselect all")}
            </button>
          </div>
          <span className="text-[11px] text-text-muted sm:ml-auto">{selectedModels.length} {translate("selected models")}</span>
        </div>
        {probeView.hiddenDisabledCount ? (
          <div className="mt-1 flex items-center gap-2 text-[11px] text-text-muted">
            <span>{translateTemplate("Hidden {count} disabled models", { count: probeView.hiddenDisabledCount })}</span>
            <button type="button" className="text-brand-500 hover:underline disabled:opacity-40" onClick={resetAllSortValues}>
              {translate("Reset all sort values")}
            </button>
            <button type="button" className="text-brand-500 hover:underline" onClick={() => setShowDisabledProbe((current) => !current)}>
              {showDisabledProbe ? translate("Hide disabled models") : translate("Show disabled models")}
            </button>
          </div>
        ) : null}
        <div className="mt-3">
          <GroupedModelGrid
            items={sortedProbeCards}
            emptyText={translate("No matching models. Try a different search term.")}
            selectRight
            columns="sm:grid-cols-2 lg:grid-cols-4"
            gutter="gap-3"
            sortGroups={sortGroupsByProviderOrder}
            dndEnabled={Boolean(sortedProbeCards.length)}
            onReorderGroup={handleProbeReorderGroup}
            onReorderItems={handleProbeReorderItems}
            renderGroupHeader={(provider) => {
              // 读取供应商配额总数。
              const total = providerQuotaTotal(provider);
              // 有配额时展示徽标。
              return total != null ? (
                <span className="rounded-md border border-slate-200 bg-slate-100 px-1.5 py-0.5 tabular-nums text-[11px] text-slate-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300" title={translate("Provider quota total from the quota tracker")}>
                  {translate("Quota")} {total.toLocaleString()}
                </span>
              ) : null;
            }}
            renderGroupSelect={(provider, list) => (
              <ProviderTriState
                provider={provider}
                ids={list.filter((model) => !model.disabled).map((model) => model.id)}
                selected={selectedModels}
                onChange={setSelectedModels}
                showCount
              />
            )}
            renderGroupActions={(provider) => {
              // 读取当前组批量模型排序草稿。
              const draft = groupSortDraft[provider] ?? "";
              // 供应商排序值：优先草稿，否则读取已保存值。
              const providerDraft = providerOrderDraft[provider] ?? (settings?.providerOrder?.[provider] ?? "");
              // 渲染供应商排序值输入 + 批量模型排序输入；评估期间也允许排序，不锁输入。
              return (
                <span className="inline-flex items-center gap-1 text-[11px]">
                  <input
                    type="number"
                    min="0"
                    step="1"
                    data-provider-order={provider}
                    aria-label={translateTemplate("Provider sort value for {provider}", { provider: providerDisplayName(provider) })}
                    placeholder={translate("Provider #")}
                    title={translate("Provider sort value (ascending; smaller numbers rank first)")}
                    value={providerDraft}
                    onClick={(event) => event.stopPropagation()}
                    onChange={(event) => setProviderOrderDraft((current) => ({ ...current, [provider]: event.target.value }))}
                    onBlur={(event) => commitProviderOrder(provider, event.target.value)}
                    onKeyDown={(event) => {
                      // 回车提交并失焦。
                      if (event.key === "Enter") event.currentTarget.blur();
                    }}
                    className="h-6 w-14 rounded border border-border bg-surface px-1.5 text-[11px] tabular-nums text-text-muted placeholder:text-text-muted/60 focus:outline-none focus:ring-1 focus:ring-brand-500/40"
                  />
                  <input
                    type="number"
                    min="0"
                    step="1"
                    aria-label={translateTemplate("Batch assign sort value for {provider}", { provider: providerDisplayName(provider) })}
                    placeholder={translate("Sort #")}
                    value={draft}
                    onChange={(event) => setGroupSortDraft((current) => ({ ...current, [provider]: event.target.value }))}
                    onKeyDown={(event) => {
                      // 回车直接应用当前排序值。
                      if (event.key === "Enter") batchAssignSortToProvider(provider, event.target.value);
                    }}
                    className="h-6 w-14 rounded border border-border bg-surface px-1.5 text-[11px] tabular-nums text-text-muted placeholder:text-text-muted/60 focus:outline-none focus:ring-1 focus:ring-brand-500/40"
                  />
                  <button
                    type="button"
                    title={translate("Apply this sort value to all models under the provider")}
                    className="h-6 rounded border border-brand-500/40 bg-brand-500/10 px-2 text-[11px] text-brand-600 hover:bg-brand-500/20 disabled:opacity-40 dark:text-brand-300"
                    disabled={draft === ""}
                    onClick={() => {
                      // 写入批量排序值。
                      batchAssignSortToProvider(provider, draft);
                      // 清空该组草稿。
                      setGroupSortDraft((current) => {
                        // 复制草稿映射。
                        const next = { ...current };
                        // 删除当前供应商草稿。
                        delete next[provider];
                        // 返回新映射。
                        return next;
                      });
                    }}
                  >
                    {translate("Apply")}
                  </button>
                  <button
                    type="button"
                    title={translate("Clear custom sort for all models under the provider (restore to 100 − composite score)")}
                    className="h-6 rounded border border-border bg-surface px-2 text-[11px] text-text-muted hover:text-text-main"
                    onClick={() => batchAssignSortToProvider(provider, null)}
                  >
                    {translate("Reset")}
                  </button>
                </span>
              );
            }}
            renderItem={(model) => {
              // 是否选中。
              const checked = selectedModels.includes(model.id);
              // 是否评估中。
              const evaluating = evaluatingIds.includes(model.id);
              // 最近评估结论。
              const assessment = model.assessment || null;
              // 评估状态展示信息。
              const meta = probeStatusMeta(assessment?.status);
              // 告警级别。
              const severity = meta.severity;
              // 是否禁用。
              const locked = model.disabled;
              // 评分档位。
              const tier = scoreTierMeta(model.compositeScore, evaluating);
              // 是否缺少综合分。
              const scoreMissing = model.compositeScore == null || !Number.isFinite(Number(model.compositeScore));
              // 展示分数。
              const scoreText = scoreMissing ? "—" : Math.round(model.compositeScore);
              // 繁忙度恢复为卡片左侧竖线。
              const busyMeta = busynessBadgeMeta(model.busyness);
              // 竖线色调：优先繁忙度，其次探针告警。
              const lineTone = busyMeta?.tone || (severity === "error" ? "red" : severity ? "amber" : null);
              // 排序值默认取 100 减综合评分，可手动覆盖。
              const sortDefault = model.compositeScore == null ? "" : String(Math.max(0, Math.round(100 - model.compositeScore)));
              // 当前自定义排序值：优先本地输入草稿，避免输入过程被 PATCH 回包覆盖。
              const sortValueInput = modelSortDraft[model.id] ?? (settings?.modelSortValues?.[model.id] ?? "");
              // 展示用模型短名。
              const leaf = modelLeafText(model.id);
              // 延迟。
              const latency = assessment?.latencyMs;
              // 失败原因分类。
              const reason = assessment?.errorCategory;
              // 是否健康。
              const healthy = String(assessment?.status || "").toLowerCase() === "pass";
              // 完整原因收进 tooltip，胶囊只保留短状态，避免撑破卡片。
              const statusTitle = reason
                ? translateTemplate("Probe status: {status}; reason: {reason}", { status: meta.label, reason })
                : `${meta.label}${latency != null ? ` · ${latency} ms` : ""}`;
              // authorized（在组合中）用蓝色三角 + 蓝边 + 渐变底；checked 非 authorized 用绿边 + Watermark。
              const isAuthorizedCard = Boolean(model.authorized);
              // 仅勾选未授权的样式分支。
              const isCheckedOnly = checked && !isAuthorizedCard;
              // 渲染模型卡片。
              return (
                <div
                  key={model.id}
                  data-probe-model={model.id}
                  data-probe-severity={severity || undefined}
                  data-probe-selected={checked || undefined}
                  {...selectionCardProps({
                    selected: checked,
                    // 禁用模型也允许勾选测试；探针通过后会由服务端自动恢复。
                    disabled: false,
                    label: `${translate("Select")} ${leaf}`,
                    onToggle: () => setSelectedModels((current) => (checked
                      ? current.filter((id) => id !== model.id)
                      : [...new Set([...current, model.id])])),
                  })}
                  style={isAuthorizedCard ? SELECTED_CARD_STYLE : undefined}
                  className={`relative isolate flex h-full min-h-[76px] min-w-0 cursor-pointer flex-col rounded-lg border bg-surface p-3 pl-5 shadow-sm transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500/40 ${locked ? "border-border opacity-70" : isAuthorizedCard ? `overflow-hidden ${SELECTED_CARD_CLASS}` : evaluating ? "border-brand-500/50" : isCheckedOnly ? "border-emerald-500 bg-emerald-50/40 dark:bg-emerald-500/5" : "border-border hover:border-slate-300 dark:hover:border-slate-600"}`}
                  title={locked ? translate("Manually disabled; select and test to restore it") : model.id}
                >
                  {/* 大字水印：仅 checked 且非 authorized 时显示，与蓝色三角互斥 */}
                  {isCheckedOnly ? <SelectionWatermark selected /> : null}
                  {/* 蓝色三角角标：仅 authorized（在组合中）时显示 */}
                  <SelectionBadge selected={isAuthorizedCard} />
                  <BusyLine tone={lineTone} title={busyMeta ? busynessTooltip(model.busyness) : statusTitle} />
                  <span className="relative z-10 flex min-w-0 items-center gap-2">
                    {/* 模型勾选框：显式勾选用于批量评估 */}
                    <input
                      type="checkbox"
                      data-probe-checkbox
                      aria-label={`${translate("Select")} ${leaf}`}
                      checked={checked}
                      className="size-3.5 shrink-0 accent-brand-500"
                      onClick={(event) => event.stopPropagation()}
                      onKeyDown={(event) => event.stopPropagation()}
                      onChange={() => setSelectedModels((current) => (checked
                        ? current.filter((id) => id !== model.id)
                        : [...new Set([...current, model.id])]))}
                    />
                    <span className="min-w-0 flex-1 truncate text-sm font-semibold text-text-main" title={model.id}>{leaf}</span>
                    {evaluating ? <span className="inline-flex shrink-0 items-center gap-1 text-[11px] font-medium text-brand-500"><span className="size-1.5 animate-pulse rounded-full bg-brand-500" />{translate("Evaluating")}</span> : null}
                    <span className="shrink-0 text-right">
                      <ProbeStatus
                        healthy={healthy}
                        latency={latency}
                        statusTitle={statusTitle}
                        assessment={assessment}
                        meta={meta}
                        severity={severity}
                      />
                    </span>
                  </span>
                  <span className="relative z-10 mt-2 flex items-center gap-2">
                    <span className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        data-probe-score
                        title={translate("Composite score; click to edit composite, vision and audio")}
                        aria-label={`${translate(tier.label)}: ${scoreMissing ? translate("No score") : scoreText}`}
                        className={`inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-xs font-medium tabular-nums hover:ring-1 hover:ring-brand-500/40 ${tier.className}`}
                        onClick={(event) => {
                          // 阻止卡片选中。
                          event.preventDefault();
                          // 阻止事件冒泡。
                          event.stopPropagation();
                          // 打开评分编辑弹窗。
                          openScoreEditor(model.id, model.provider);
                        }}
                      >
                        <span aria-hidden="true">{tier.marker}</span>{scoreText}
                      </button>
                      <span
                        className="flex min-w-0 items-center gap-0.5 text-[11px] text-text-muted"
                        title={translate("Sort value (ascending; smaller numbers rank first); defaults to 100 minus the composite score")}
                        onClick={(event) => event.stopPropagation()}
                      >
                        <span className="shrink-0">{translate("Sort")}</span>
                        <span aria-hidden="true">#</span>
                        <input
                          type="number"
                          min="0"
                          step="1"
                          data-model-sort={model.id}
                          aria-label={translate("Sort value")}
                          placeholder={sortDefault}
                          value={sortValueInput}
                          onClick={(event) => event.stopPropagation()}
                          onChange={(event) => {
                            // 阻止卡片选中。
                            event.stopPropagation();
                            // 仅更新本地草稿，失焦或回车再提交。
                            setModelSortDraft((current) => ({ ...current, [model.id]: event.target.value }));
                          }}
                          onBlur={(event) => commitModelSort(model.id, event.target.value)}
                          onKeyDown={(event) => {
                            // 回车提交并失焦。
                            if (event.key === "Enter") event.currentTarget.blur();
                          }}
                          className="h-4 w-7 min-w-0 border-0 bg-transparent p-0 font-mono text-[11px] tabular-nums text-text-muted placeholder:text-text-muted/60 focus:outline-none focus:ring-0"
                        />
                      </span>
                    </span>
                    {/* 操作图标组：单独评估 / 免费标记 / 禁用切换；悬停显示提示文案节省卡片空间 */}
                    <span className="flex shrink-0 items-center gap-0.5">
                      {/* 单独评估当前模型 */}
                      <button
                        type="button"
                        data-probe-test
                        title={translate("Test this model")}
                        aria-label={`${translate("Test this model")} ${leaf}`}
                        className="inline-flex size-6 items-center justify-center rounded text-text-muted transition hover:bg-brand-500/10 hover:text-brand-500"
                        onClick={(event) => {
                          // 阻止卡片选中。
                          event.preventDefault();
                          // 阻止事件冒泡。
                          event.stopPropagation();
                          // 单独评估当前模型。
                          evaluateSingleModel?.(model.id);
                        }}
                      >
                        <span className="material-symbols-outlined text-[16px]">{evaluating ? "hourglass_top" : "play_circle"}</span>
                      </button>
                      {/* 免费模型图标：手动标记免费，SWRR 里跳过 quota 维度 */}
                      {(() => {
                        // 当前模型是否已标记为免费。
                        const isFree = Array.isArray(freeModels) && freeModels.includes(model.id);
                        return (
                          <button
                            type="button"
                            data-probe-free
                            data-active={isFree || undefined}
                            title={isFree ? translate("Free model — click to unmark") : translate("Mark as free model — SWRR skips quota dimension for free models")}
                            aria-label={isFree ? translate("Free model — click to unmark") : translate("Mark as free model")}
                            className={`inline-flex size-6 items-center justify-center rounded transition ${isFree
                              ? "bg-emerald-500/15 text-emerald-600 hover:bg-emerald-500/25 dark:text-emerald-400"
                              : "text-text-muted hover:bg-emerald-500/10 hover:text-emerald-600 dark:hover:text-emerald-400"}`}
                            onClick={(event) => {
                              // 阻止卡片选中。
                              event.preventDefault();
                              // 阻止事件冒泡。
                              event.stopPropagation();
                              // 切换免费标识。
                              toggleFreeModel(model.id);
                            }}
                          >
                            <span className="material-symbols-outlined text-[16px]">workspace_premium</span>
                          </button>
                        );
                      })()}
                      {/* 禁用/启用切换图标：不可路由但已禁用时也显示启用入口以支持恢复 */}
                      {model.notRoutable && !model.disabled ? null : (
                        <button
                          type="button"
                          data-probe-disable
                          data-active={model.disabled || undefined}
                          title={model.disabled ? translate("Model disabled — click to enable") : translate("Disable model")}
                          aria-label={model.disabled ? translate("Enable model") : translate("Disable model")}
                          className={`inline-flex size-6 items-center justify-center rounded transition ${model.disabled
                            ? "bg-rose-500/15 text-rose-600 hover:bg-rose-500/25 dark:text-rose-400"
                            : "text-text-muted hover:bg-rose-500/10 hover:text-rose-600 dark:hover:text-rose-400"}`}
                          onClick={(event) => {
                            // 阻止卡片选中。
                            event.preventDefault();
                            // 阻止事件冒泡。
                            event.stopPropagation();
                            // 切换禁用状态。
                            toggleModelDisabled(model);
                          }}
                        >
                          <span className="material-symbols-outlined text-[16px]">{model.disabled ? "check_circle" : "block"}</span>
                        </button>
                      )}
                    </span>
                  </span>
                </div>
              );
            }}
          />
        </div>
      </CollapsibleCard>
    </>
  );
}
