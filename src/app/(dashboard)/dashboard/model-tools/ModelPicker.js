"use client";

// 可搜索的模型多选列表：按供应商分组、支持供应商级限流与拖拽排序。
import { useMemo, useState } from "react";
// 排序默认分数。
import { DEFAULT_SORT_VALUE } from "@/lib/optimizer/comboSort";
// 输入框统一样式。
import { inputClassName } from "@/shared/components/formStyles";
// 翻译与模板插值。
import { translate, translateTemplate } from "./modelToolsI18n";
// 供应商友好名。
import { providerDisplayName } from "@/lib/optimizer/providerDisplayName.js";
// 分组网格与组头三态。
import GroupedModelGrid, { ProviderTriState } from "./ModelGrid";
// 卡片视觉组件。
import { BusyLine, ScoreBadge } from "./ModelCardParts";
// 繁忙度与探针状态辅助函数。
import { busynessBadgeMeta, busynessTooltip, probeStatusMeta } from "./modelToolsUtils";

// 可搜索的模型多选列表。
export default function ModelPicker({ models, selected, onChange, onEditScore, maxPerProvider = 0, latestReachability = null }) {
  // 搜索关键词。
  const [query, setQuery] = useState("");
  // 归一化关键词。
  const keyword = query.trim().toLowerCase();
  // 过滤掉手动禁用的模型。
  const selectableModels = useMemo(() => models.filter((model) => !model.disabled), [models]);
  // 按关键词过滤模型。
  const filtered = useMemo(
    () => selectableModels.filter((model) => !keyword || model.id.toLowerCase().includes(keyword) || String(model.provider || "").toLowerCase().includes(keyword) || providerDisplayName(model.provider || "").toLowerCase().includes(keyword)),
    [selectableModels, keyword],
  );
  // 把候选模型的 provider 映射做成一次查找：key = model.id，value = provider 前缀，避免每条规则重复 split。
  const idToProvider = useMemo(() => {
    // 构建 ID → 供应商映射。
    const map = new Map();
    // 遍历可选模型。
    for (const model of selectableModels) map.set(model.id, model.provider || String(model.id).split("/")[0]);
    // 返回映射。
    return map;
  }, [selectableModels]);
  // 每个供应商的候选模型有序列表（按当前列表顺序），用于 enforce 时按可见顺序裁剪。
  const providerOrder = useMemo(() => {
    // 构建供应商 → 模型 ID 列表。
    const order = new Map();
    // 遍历可选模型。
    for (const model of selectableModels) {
      // 确定供应商。
      const provider = model.provider || String(model.id).split("/")[0];
      // 初始化供应商列表。
      if (!order.has(provider)) order.set(provider, []);
      // 追加模型 ID。
      order.get(provider).push(model.id);
    }
    // 返回顺序表。
    return order;
  }, [selectableModels]);
  // 内部限流：按 provider 分组，每组只保留 maxPerProvider 个，超出者取消勾选；不改动未超限的顺序。
  const enforce = (next) => {
    // 未设置上限时原样返回。
    if (!maxPerProvider || maxPerProvider <= 0) return next;
    // 统计各供应商已选数量。
    const providerCounts = new Map();
    // 结果列表。
    const result = [];
    // 按原顺序遍历选中项。
    for (const id of next) {
      // 确定供应商。
      const provider = idToProvider.get(id) || String(id).split("/")[0];
      // 当前供应商已选数量加一。
      const count = (providerCounts.get(provider) || 0) + 1;
      // 超过上限则跳过。
      if (count > maxPerProvider) continue;
      // 记录新数量。
      providerCounts.set(provider, count);
      // 保留该项。
      result.push(id);
    }
    // 返回裁剪后的列表。
    return result;
  };
  // 当前筛选结果是否全部选中。
  const allVisibleSelected = filtered.length > 0 && filtered.every((model) => selected.includes(model.id));
  // 切换当前筛选结果的全选/取消全选。
  const toggleVisible = () => {
    // 当前可见模型 ID。
    const visibleIds = filtered.map((model) => model.id);
    // 全选时取消可见项。
    if (allVisibleSelected) {
      // 过滤掉可见项。
      onChange(selected.filter((id) => !visibleIds.includes(id)));
      // 结束。
      return;
    }
    // 合并选中项并执行供应商级限流。
    onChange(enforce([...new Set([...selected, ...visibleIds])]));
  };
  // 渲染选择器。
  return (
    <div data-model-picker>
      <div className="relative mb-2">
        <span className="material-symbols-outlined pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[16px] text-text-muted">search</span>
        <input
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={translate("Search model ID or provider")}
          aria-label={translate("Search models")}
          className={`${inputClassName} pl-8`}
        />
      </div>
      <div className="mb-2 flex items-center justify-between gap-2 text-[11px] text-text-muted">
        <span>{translate("Selected")} {selected.length} / {selectableModels.length} {translate("available models")}{models.length > selectableModels.length ? `; ${translate("hidden")} ${models.length - selectableModels.length} ${translate("disabled items")}` : ""}</span>
        <div className="flex shrink-0 items-center gap-2">
          <button type="button" className="text-brand-500 hover:underline" onClick={toggleVisible} disabled={!filtered.length}>
            {allVisibleSelected ? translate("Deselect current results") : translate("Select all current results")}
          </button>
          <span className="text-border">|</span>
          <button type="button" className="hover:text-text-main" onClick={() => onChange([])} disabled={!selected.length}>{translate("Clear")}</button>
        </div>
      </div>
      {maxPerProvider > 0 ? (
        <p className="mb-2 text-[10px] leading-4 text-text-muted">{translateTemplate("Each provider allows at most {limit} models; manually disabled or probe-confirmed unavailable models never enter the preview.", { limit: maxPerProvider })}</p>
      ) : null}
      <GroupedModelGrid
        items={filtered}
        emptyText={translate("No matching models. Try a different search term.")}
        renderGroupSelect={(provider, list) => (
          <ProviderTriState provider={provider} ids={list.map((model) => model.id)} selected={selected} onChange={onChange} limit={maxPerProvider} />
        )}
        renderItem={(model) => {
          // 展示用模型短名。
          const leaf = model.id.split("/").slice(1).join("/") || model.id;
          // 综合评分，缺失时回退默认值。
          const capabilityScore = model.compositeScore ?? model.score ?? DEFAULT_SORT_VALUE;
          // 繁忙度徽标：展示该模型近期限流与冷却状态。
          const busyMeta = busynessBadgeMeta(model.busyness);
          // 最近一次探针结论：仅展示需要警惕的非通过状态。
          const assessment = latestReachability?.get(model.id) || null;
          // 非通过状态才展示探针提醒。
          const probeMeta = assessment && !["pass"].includes(String(assessment.status || "").toLowerCase()) ? probeStatusMeta(assessment.status) : null;
          // 渲染单个可勾选模型行。
          return (
            <label key={model.id} className={`relative flex cursor-pointer items-center gap-2 rounded-lg border px-2.5 py-1.5 text-[11px] transition-colors ${selected.includes(model.id) ? "border-brand-500/40 bg-brand-500/5" : "border-border-subtle bg-surface hover:border-brand-500/30"}`}>
              <BusyLine tone={busyMeta?.tone} title={busyMeta ? busynessTooltip(model.busyness) : ""} />
              <input
                type="checkbox"
                className="size-3.5 shrink-0 accent-brand-500"
                checked={selected.includes(model.id)}
                onChange={(event) => {
                // 计算勾选/取消后的列表。
                const next = event.target.checked ? [...selected, model.id] : selected.filter((id) => id !== model.id);
                // 单个模型勾选也要走 per-provider 限流，避免绕过供应商级全选框直接勾出超限。
                onChange(enforce(next));
              }}
              />
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-1.5">
                  <span className="truncate font-medium text-text-main" title={model.id}>{leaf}</span>
                  {model.authorized ? <span className="shrink-0 rounded bg-brand-500/10 px-1 py-0.5 text-[10px] font-medium text-brand-700 dark:text-brand-300">{translate("Authorized combo")}</span> : null}
                  {probeMeta ? <span className={`shrink-0 text-[10px] font-medium ${probeMeta.tone}`} title={assessment?.errorCategory || ""}>{probeMeta.emoji} {probeMeta.label}</span> : null}
                  <span className="shrink-0 text-[10px] text-text-muted">{translate("Score")}</span>
                  <ScoreBadge score={Math.round(capabilityScore)} onEdit={onEditScore ? () => onEditScore(model.id, model.provider) : undefined} />
                </span>
                <span className="block truncate text-[10px] text-text-muted" title={model.id}>{model.id}</span>
              </span>
            </label>
          );
        }}
      />
    </div>
  );
}
