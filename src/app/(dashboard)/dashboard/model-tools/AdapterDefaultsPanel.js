"use client";

// 适配器默认模型面板：为视觉/音频适配器选择默认模型池。
import { useMemo, useState } from "react";
// 组合排序工具：按供应商与排序值稳定排序、生成供应商顺序键。
import { sortModelsByProviderAndSortValue } from "@/lib/optimizer/comboSort";
// 共享 UI 基础组件。
import CollapsibleCard from "@/shared/components/CollapsibleCard";
import Badge from "@/shared/components/Badge";
import { inputClassName } from "@/shared/components/formStyles";
// 翻译函数。
import { translate, translateTemplate } from "./modelToolsI18n";
// 供应商别名归一化。
import { canonicalProviderId } from "@/lib/optimizer/providerAliases";
// 供应商友好名。
import { providerDisplayName } from "@/lib/optimizer/providerDisplayName.js";
// 卡片视觉组件。
import { BusyLine, ScoreBadge, SelectionBadge } from "./ModelCardParts";
// 分组网格。
import GroupedModelGrid from "./ModelGrid";
// 繁忙度与选中态工具。
import { SELECTED_CARD_CLASS, SELECTED_CARD_STYLE, STATUS_PILL_CLASS, busynessBadgeMeta, busynessTooltip, selectionCardProps } from "./modelToolsUtils";

// 适配器默认模型面板：候选来自内置基础评分表。
export default function AdapterDefaultsPanel({
  // 当前适配器能力：audioInput 或 vision。
  capability,
  // 全部可选模型。
  models,
  // 当前已选模型 ID。
  selected,
  // 选中列表变更回调。
  onChange,
  // 打开评分编辑弹窗。
  onEditScore,
  // 读取模型指定能力分数。
  scoreFor,
  // 被屏蔽供应商集合。
  shieldedProviderSet,
  // 最近可达性结论表。
  latestReachability,
  // 读取供应商配额总数。
  providerQuotaTotal,
  // 当前设置草稿：用于排序拖拽回显与持久化。
  settings,
  // 按供应商配额排序分组。
  sortGroupsByProviderOrder,
  // 批量更新供应商顺序。
  updateProviderOrderBatch,
  // 更新本地设置草稿。
  setSettings,
  // 更新最近保存的设置。
  setSavedSettings,
  // 设置忙碌状态。
  setBusy,
  // 统一 JSON 请求函数。
  request,
  // 重新加载聚合数据。
  load,
  // 全局通知函数。
  notify,
}) {
  // 候选搜索关键词。
  const [query, setQuery] = useState("");
  // 供应商排序值草稿：输入时只改草稿，失焦或回车时才持久化，避免逐键请求。
  const [providerOrderDraft, setProviderOrderDraft] = useState({});
  // 模型排序值草稿：同样在失焦或回车时批量持久化。
  const [modelSortDraft, setModelSortDraft] = useState({});
  // 归一化关键词。
  const keyword = query.trim().toLowerCase();
  // 探针明确失败才算不可达。
  const isUnreachable = (modelId) => {
    // 读取最近探针结论。
    const assessment = latestReachability.get(modelId);
    // 无记录视为未失败。
    if (!assessment) return false;
    // 归一化状态。
    const status = String(assessment.status || "").toLowerCase();
    // 明确失败状态判定不可达。
    return status === "fail" || status === "failed" || status === "error" || status === "unsupported";
  };
  // 构造候选列表：按能力筛选、去除屏蔽供应商、过滤低分并排序。
  const candidates = useMemo(() => models
    .map((model) => ({
      id: model.id,
      provider: model.provider || "",
      score: scoreFor(model.id, model.provider || "")[capability === "audioInput" ? "audio" : "vision"],
      unreachable: isUnreachable(model.id),
      // 繁忙度信息：来自模型接口，用于在候选列表中提示经常限流的模型。
      busyness: model.busyness || null,
      // 最近探针状态：用于展示限流/超时等需要关注的信息。
      probeStatus: latestReachability.get(model.id)?.status || null,
      probeError: latestReachability.get(model.id)?.errorCategory || null,
    }))
    .filter((candidate) => !shieldedProviderSet.has(canonicalProviderId(String(candidate.provider))))
    .filter((candidate) => candidate.score != null && candidate.score >= 50)
    .sort((a, b) => b.score - a.score)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  , [models, capability, scoreFor, shieldedProviderSet, latestReachability]);
  // 按关键词过滤候选。
  const filtered = useMemo(() => candidates.filter((candidate) => !keyword
    || candidate.id.toLowerCase().includes(keyword)
    || providerDisplayName(candidate.provider).toLowerCase().includes(keyword)), [candidates, keyword]);
  // 供应商分组按配额总数排序：配额高的排前面，缺失配额的排后面。
  const sortGroups = ([left], [right]) => {
    // 读取左右两组配额。
    const leftTotal = providerQuotaTotal?.(left);
    // 读取右组配额。
    const rightTotal = providerQuotaTotal?.(right);
    // 都有配额时按数值降序。
    if (leftTotal != null && rightTotal != null && leftTotal !== rightTotal) return rightTotal - leftTotal;
    // 左侧有配额时排前。
    if (leftTotal != null && rightTotal == null) return -1;
    // 右侧有配额时排后。
    if (leftTotal == null && rightTotal != null) return 1;
    // 都没有配额时按字母序。
    return String(left).localeCompare(String(right));
  };
  // 已选模型到繁忙度的映射，供选中标签展示繁忙提示。
  const busynessById = useMemo(() => new Map(candidates.map((candidate) => [candidate.id, candidate.busyness])), [candidates]);
  // 可全选的候选 ID：排除探针确认不可达。
  const selectableIds = filtered.filter((candidate) => !candidate.unreachable).map((candidate) => candidate.id);
  // 切换单个模型选中状态。
  const toggle = (modelId) => {
    // 已选则移除，未选则追加。
    onChange(selected.includes(modelId) ? selected.filter((id) => id !== modelId) : [...selected, modelId]);
  };
  // 无候选时的提示文案。
  const emptyText = translate("No built-in high-score candidates. Adjust scores or choose a model with a higher base score.");
  // 提交单个供应商排序值：空值恢复默认顺序，写入已保存设置。
  const commitProviderOrder = (provider, rawValue) => {
    // 清除该供应商草稿，输入框回到受控状态。
    setProviderOrderDraft((current) => {
      // 复制草稿。
      const next = { ...current };
      // 删除当前供应商草稿。
      delete next[provider];
      // 返回新草稿。
      return next;
    });
    // 复制当前顺序映射。
    const nextMap = { ...(settings?.providerOrder || {}) };
    // 空值删除该供应商排序。
    if (rawValue === "") delete nextMap[provider];
    // 非空且合法数值写入。
    else {
      // 解析数值。
      const num = Number(rawValue);
      // 有限值才写入。
      if (Number.isFinite(num)) nextMap[provider] = Math.max(0, Math.round(num));
    }
    // 批量持久化供应商顺序。
    updateProviderOrderBatch(nextMap);
  };
  // 提交单个模型排序值：空值恢复默认顺序。
  const commitModelSort = (modelId, rawValue) => {
    // 清除该模型草稿。
    setModelSortDraft((current) => {
      // 复制草稿。
      const next = { ...current };
      // 删除当前模型草稿。
      delete next[modelId];
      // 返回新草稿。
      return next;
    });
    // 复制当前模型排序映射。
    const nextMap = { ...(settings?.modelSortValues || {}) };
    // 空值删除该模型排序。
    if (rawValue === "") delete nextMap[modelId];
    // 非空且合法数值写入。
    else {
      // 解析数值。
      const num = Number(rawValue);
      // 有限值才写入。
      if (Number.isFinite(num)) nextMap[modelId] = Math.max(0, Math.round(num));
    }
    // 标记排序保存中。
    setBusy("sortValue");
    // 持久化模型排序值。
    request("/api/model-tools", { method: "PATCH", body: JSON.stringify({ autoOptimizer: { modelSortValues: nextMap } }) })
      .then((payload) => {
        // 更新本地设置草稿。
        setSettings((current) => ({ ...current, modelSortValues: payload.settings.modelSortValues }));
        // 更新已保存设置。
        setSavedSettings((current) => ({ ...current, modelSortValues: payload.settings.modelSortValues }));
        // 提示保存成功。
        notify("success", translate("Sort value saved"));
        // 静默刷新聚合数据。
        return load({ silent: true });
      })
      .catch((error) => notify("error", error.message, translate("Save failed")))
      .finally(() => setBusy(""));
  };
  // 渲染适配器默认模型面板。
  return (
    <CollapsibleCard
      translate={translate}
      title={translate(capability === "audioInput" ? "Audio adapter" : "Vision adapter")}
      icon="tune"
      description={translate("Configure default model pools for vision and audio adapters. Candidates come from the built-in base score table.")}
      action={<Badge size="compact" tone="brand">{selected.length} {translate("defaults")}</Badge>}
    >
      <div className="mb-2 flex flex-col gap-2 sm:flex-row sm:items-center">
        <input
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={translate("Search candidate models")}
          aria-label={translate("Search candidate models")}
          className={`${inputClassName} h-8 text-xs sm:max-w-xs`}
        />
        <div className="flex items-center gap-2 text-[11px] sm:ml-auto">
          <button type="button" className="text-brand-500 hover:underline disabled:opacity-40" disabled={!selectableIds.length} onClick={() => onChange([...new Set([...selected, ...selectableIds])])}>
            {translate("Select all")}
          </button>
          <span className="text-border">|</span>
          <button type="button" className="text-text-muted hover:text-text-main disabled:opacity-40" disabled={!selected.length} onClick={() => onChange([])}>
            {translate("Deselect all")}
          </button>
        </div>
      </div>
      {selected.length ? (
        <div className="mb-2 flex flex-wrap gap-1">
          {selected.map((modelId) => {
            // 读取该模型的繁忙度，中高繁忙时在选中标签上提示。
            const busyness = busynessById.get(modelId) || null;
            // 计算繁忙度徽标。
            const busyMeta = busynessBadgeMeta(busyness);
            // 渲染已选模型标签。
            return (
              <span key={modelId} title={busyMeta ? busynessTooltip(busyness) : modelId} className="inline-flex items-center gap-1 rounded-full border border-emerald-500/40 bg-emerald-500/10 px-2 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
                {modelId}
                {busyMeta ? <span className="rounded bg-emerald-500/15 px-1 text-[9px]">{busyMeta.label}</span> : null}
                <button type="button" className="text-emerald-700/70 hover:text-emerald-700 dark:text-emerald-300/70 dark:hover:text-emerald-300" onClick={() => toggle(modelId)}>×</button>
              </span>
            );
          })}
        </div>
      ) : (
        <div className="mb-2 text-[11px] text-text-muted">{translate("No defaults yet; pick from the list below.")}</div>
      )}
      <GroupedModelGrid
        items={sortModelsByProviderAndSortValue(filtered, settings?.providerOrder || {}, settings?.modelSortValues || {})}
        emptyText={candidates.length ? translate("No candidates match this capability.") : emptyText}
        sortGroups={sortGroupsByProviderOrder}
        renderGroupHeader={(provider) => {
          // 读取供应商配额总数。
          const total = providerQuotaTotal?.(provider);
          // 无配额时不展示。
          return total != null ? (
            <span className="rounded-md border border-slate-200 bg-slate-100 px-1.5 py-0.5 tabular-nums text-[11px] text-slate-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300" title={translate("Provider quota total from the quota tracker")}>
              {translate("Quota")} {total.toLocaleString()}
            </span>
          ) : null;
        }}
        renderGroupActions={(provider) => {
          // 供应商排序值：优先草稿，否则读取已保存值。
          const providerDraft = providerOrderDraft[provider] ?? (settings?.providerOrder?.[provider] ?? "");
          return (
            <span className="inline-flex items-center gap-1 text-[11px]">
              <input
                type="number"
                min="0"
                step="1"
                aria-label={translateTemplate("Provider sort value for {provider}", { provider: providerDisplayName(provider) })}
                placeholder={translate("Provider #")}
                title={translate("Provider sort value (ascending; smaller numbers rank first)")}
                value={providerDraft}
                onClick={(event) => event.stopPropagation()}
                onChange={(event) => {
                  event.stopPropagation();
                  // 只更新草稿，不立即请求。
                  const raw = event.target.value;
                  setProviderOrderDraft((current) => ({ ...current, [provider]: raw }));
                }}
                onBlur={(event) => commitProviderOrder(provider, event.target.value)}
                onKeyDown={(event) => {
                  // 回车提交。
                  if (event.key === "Enter") event.target.blur();
                }}
                className="h-6 w-14 rounded border border-border bg-surface px-1.5 text-[11px] tabular-nums text-text-muted placeholder:text-text-muted/60 focus:outline-none focus:ring-1 focus:ring-brand-500/40"
              />
            </span>
          );
        }}
        renderItem={(candidate) => {
          // 当前模型是否选中。
          const checked = selected.includes(candidate.id);
          // 展示用模型短名。
          const leaf = candidate.id.split("/").slice(1).join("/") || candidate.id;
          // 繁忙度左侧竖线。
          const busyMeta = busynessBadgeMeta(candidate.busyness);
          // 冷却或探针限流都视为限流提示。
          const rateLimited = Boolean(candidate.busyness?.cooling) || String(candidate.probeStatus || "").toLowerCase() === "rate_limited";
          // 渲染候选卡片。
          return (
            <div
              key={candidate.id}
              data-adapter-model={candidate.id}
              data-adapter-disabled={candidate.unreachable || undefined}
              data-adapter-selected={checked || undefined}
              {...selectionCardProps({
                selected: checked,
                disabled: candidate.unreachable,
                label: `${translate("Select")} ${leaf}`,
                onToggle: () => toggle(candidate.id),
              })}
              style={checked && !candidate.unreachable ? SELECTED_CARD_STYLE : undefined}
              className={`relative isolate flex h-full min-h-[72px] flex-col justify-center rounded-lg border px-3 py-2 transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500/40 ${candidate.unreachable ? "cursor-not-allowed border-dashed border-border bg-surface-2/40 opacity-70" : "cursor-pointer " + (checked ? `overflow-hidden ${SELECTED_CARD_CLASS}` : "border-border bg-surface hover:border-slate-300 dark:hover:border-slate-600")}`}
            >
              <SelectionBadge selected={checked && !candidate.unreachable} />
              <BusyLine tone={busyMeta?.tone || (candidate.unreachable ? "red" : null)} title={busyMeta ? busynessTooltip(candidate.busyness) : candidate.probeError || ""} />
              <span className="relative z-10 flex min-w-0 items-center gap-1.5 pr-6">
                <span className={`min-w-0 truncate text-sm font-semibold ${candidate.unreachable ? "text-text-muted line-through" : "text-text-main"}`} title={candidate.unreachable ? translate("Probe confirmed unreachable; greyed out and not selectable") : candidate.id}>{leaf}</span>
                {candidate.unreachable ? (
                  <span className={`${STATUS_PILL_CLASS} border-rose-200 bg-rose-50 text-rose-700 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-400`}>{translate("Unreachable")}</span>
                ) : rateLimited ? (
                  <span className={`${STATUS_PILL_CLASS} border-amber-200 bg-amber-50 text-amber-700 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-400`}>{translate("Rate limited")}</span>
                ) : null}
              </span>
              <span className="relative z-10 mt-1.5 flex min-w-0 items-center gap-1.5">
                <span className="flex shrink-0 items-center gap-0.5 font-mono text-xs text-text-muted">
                  <span aria-hidden="true">#</span>
                  <input
                    type="number"
                    min="0"
                    step="1"
                    aria-label={translate("Sort value")}
                    title={translate("Sort value (ascending; smaller numbers rank first)")}
                    value={modelSortDraft[candidate.id] ?? (settings?.modelSortValues?.[candidate.id] ?? "")}
                    placeholder={String(Math.round(candidate.score))}
                    onClick={(event) => event.stopPropagation()}
                    onChange={(event) => {
                      // 阻止卡片选中。
                      event.stopPropagation();
                      // 只更新草稿，不立即请求。
                      const raw = event.target.value;
                      setModelSortDraft((current) => ({ ...current, [candidate.id]: raw }));
                    }}
                    onBlur={(event) => commitModelSort(candidate.id, event.target.value)}
                    onKeyDown={(event) => {
                      // 回车提交。
                      if (event.key === "Enter") event.target.blur();
                    }}
                    className="h-6 w-12 rounded border border-border bg-surface px-1.5 text-[11px] tabular-nums text-text-muted placeholder:text-text-muted/60 focus:outline-none focus:ring-1 focus:ring-brand-500/40"
                  />
                </span>
                <ScoreBadge score={candidate.score} onEdit={() => onEditScore(candidate.id, candidate.provider)} />
                <span className={`min-w-0 truncate font-mono text-[11px] ${candidate.unreachable ? "text-text-muted/80" : "text-text-muted"}`} title={candidate.id}>{candidate.id}</span>
              </span>
            </div>
          );
        }}
      />
    </CollapsibleCard>
  );
}
