"use client";

// 分析模型选择器：可选具体模型或文本/通用组合，组合保存时展开为具体模型候选链。
// 只负责交互与预览；保存时的权威展开由 /api/optimizer PATCH 完成。
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import PropTypes from "prop-types";
import { Popover } from "@/shared/components/PopoverMenu";
import Button from "@/shared/components/Button";
import { cn } from "@/shared/utils/cn";
import {
  ANALYSIS_BUDGET_DEFAULTS,
  ANALYSIS_MAX_CANDIDATES,
  describeComboSource,
  expandComboToCandidates,
  isTextCombo,
} from "@/lib/optimizer/analysisTarget.js";

// 被跳过成员的 title 文案。
const SKIP_REASON_LABELS = {
  combo_disabled: "Disabled in this combo",
  not_routable: "Disabled or currently unroutable",
  disabled: "Globally disabled",
  nested_not_text: "Nested combo is not a text combo",
  invalid: "Invalid member",
};

// 把毫秒渲染成秒，预算摘要与一句话说明共用。
function secondsOf(value, fallback) {
  const numeric = Number(value);
  const ms = Number.isFinite(numeric) && numeric > 0 ? numeric : fallback;
  return Math.round(ms / 1000);
}

// 读取预算字段：0 或缺失时回落到默认值。
function budgetOf(value, key) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? numeric : ANALYSIS_BUDGET_DEFAULTS[key];
}

// 触发器样式与“历史分析 → 分析范围”的 select 保持一致：固定宽度区间、同字号与内边距。
const TRIGGER_CLASS = "flex h-9 w-full sm:w-auto sm:min-w-[12rem] sm:max-w-[18rem] items-center justify-between gap-2 rounded-lg border border-border bg-surface-2/60 px-3 text-sm text-text-main";

export default function AnalysisModelPicker({ value = {}, models = [], combos = [], onChange, translate = (text) => text, translateTemplate = (text, values = {}) => Object.entries(values).reduce((acc, [key, val]) => acc.replaceAll(`{${key}}`, String(val)), translate(text)) }) {
  // 下拉开关。
  const [open, setOpen] = useState(false);
  // 搜索关键词。
  const [query, setQuery] = useState("");
  // 当前处于限流冷却中的供应商集合：显示层自动把这些 provider 的模型排到链尾。
  const [coolingProviders, setCoolingProviders] = useState(() => new Set());
  // 可路由模型集合：禁用或不可路由成员不进入候选链。
  const availableModels = useMemo(() => new Set(
    (models || []).filter((model) => model?.id && !model.disabled && !model.notRoutable).map((model) => model.id),
  ), [models]);
  // modelId → provider 映射：用于候选链排序时判断模型所属供应商。
  const modelProviderOf = useMemo(() => {
    const map = new Map();
    for (const model of (models || [])) {
      if (model?.id && model.provider) map.set(model.id, model.provider);
    }
    return map;
  }, [models]);
  // 只有文本/通用组合可以作为分析目标。
  const textCombos = useMemo(() => (combos || []).filter(isTextCombo), [combos]);
  // 当前选中的组合名：source 优先，兼容旧配置直接写组合名。
  const selectedComboName = value?.source?.type === "combo"
    ? String(value.source.comboName || "")
    : (textCombos.find((combo) => combo.name === value?.model)?.name || "");
  // 组合变化状态：已更新/已删除时不静默改链。
  const comboStatus = useMemo(
    () => describeComboSource({ source: value?.source, combos }),
    [value?.source, combos],
  );
  // 当前候选链：始终优先使用保存的链（value.model + fallbackOrder），
  // 确保用户拖拽排序的自定义顺序被保留。comboStatus 变化时仍会显示同步提示。
  const chain = (() => {
    // 如果有已保存的链，优先使用（可能是用户拖拽排序后的结果）
    if (value?.model) {
      const saved = [value.model, ...(Array.isArray(value?.fallbackOrder) ? value.fallbackOrder : [])];
      return { candidates: saved.slice(0, ANALYSIS_MAX_CANDIDATES), skipped: 0, skippedMembers: [], truncated: 0, expandedNested: false };
    }
    // 首次无保存链时：组合展开或空状态
    if (selectedComboName) {
      const expanded = expandComboToCandidates({ comboName: selectedComboName, combos, availableModels });
      return expanded.ok
        ? { candidates: expanded.candidates, skipped: expanded.skipped, skippedMembers: expanded.skippedMembers || [], truncated: expanded.truncated, expandedNested: expanded.expandedNested }
        : { candidates: [], skipped: expanded.skipped || 0, skippedMembers: expanded.skippedMembers || [], truncated: 0, expandedNested: false };
    }
    return { candidates: [], skipped: 0, skippedMembers: [], truncated: 0, expandedNested: false };
  })();

  // 冷却状态驱动的候选链自动重排：
  // 无论是否有已保存链，冷却中的供应商模型统一移到链尾，
  // 保证分析按“先试可用、最后再试限流中”的顺序执行。
  const orderedCandidates = useMemo(() => {
    if (coolingProviders.size === 0) return chain.candidates;
    // 把非冷却的放前面、冷却的放后面，各自保持内部相对顺序。
    const nonCooling = [];
    const cooling = [];
    for (const model of chain.candidates) {
      const provider = modelProviderOf.get(model);
      if (provider && coolingProviders.has(provider)) {
        cooling.push(model);
      } else {
        nonCooling.push(model);
      }
    }
    return [...nonCooling, ...cooling];
  }, [chain.candidates, coolingProviders, modelProviderOf]);

  // 后台拉取限流冷却状态：30 秒刷新一次。
  useEffect(() => {
    let cancelled = false;
    const fetchCooling = () => {
      fetch("/api/optimizer/rate-limits").then((res) => res.ok ? res.json() : null).then((json) => {
        if (cancelled || !json) return;
        const active = (json.rateLimits || []).filter((entry) => entry?.active).map((entry) => entry.provider);
        setCoolingProviders(new Set(active));
      }).catch(() => {});
    };
    fetchCooling();
    const timer = setInterval(fetchCooling, 30_000);
    return () => { cancelled = true; clearInterval(timer); };
  }, []);

  // 候选链条目：主/备选按顺序编号，被跳过成员以删除线附在链尾。
  const chainItems = [
    ...orderedCandidates.map((model, index) => ({ key: `candidate-${index}-${model}`, model, index, kind: "candidate" })),
    ...chain.skippedMembers.map((member, index) => ({ key: `skipped-${index}-${member.model}`, model: member.model, reason: member.reason, kind: "skipped" })),
  ];
  // 每个 chip 的 DOM 引用，用于检测换行位置。
  const chipRefs = useRef([]);
  // 换行后位于行首的 chip 下标：连接符在这些位置隐藏。
  const [lineStarts, setLineStarts] = useState([]);
  const chainKey = chainItems.map((item) => item.key).join("|");
  const chainItemCount = chainItems.length;

  // 拖拽排序状态
  const [dragIndex, setDragIndex] = useState(null);
  const [dragOverIndex, setDragOverIndex] = useState(null);

  // 拖拽开始：记录被拖拽条目的候选列表下标
  const handleDragStart = (event, index) => {
    setDragIndex(index);
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", String(index));
  };

  // 拖拽经过：记录当前悬停位置
  const handleDragOver = (event, index) => {
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    if (dragOverIndex !== index) setDragOverIndex(index);
  };

  // 拖拽离开：清除悬停标记
  const handleDragLeave = () => {
    setDragOverIndex(null);
  };

  // 拖拽放下：重新排序候选链
  const handleDrop = (event, dropIndex) => {
    event.preventDefault();
    if (dragIndex === null || dragIndex === dropIndex) {
      setDragIndex(null);
      setDragOverIndex(null);
      return;
    }
    // 构造新的候选顺序（基于当前显示的 orderedCandidates）
    const candidates = [...orderedCandidates];
    const [moved] = candidates.splice(dragIndex, 1);
    candidates.splice(dropIndex, 0, moved);
    // 更新 value：第一个变主模型，后面变备用链
    onChange?.({
      ...value,
      model: candidates[0],
      fallbackOrder: candidates.slice(1),
    });
    setDragIndex(null);
    setDragOverIndex(null);
  };

  // 拖拽结束：清理所有状态
  const handleDragEnd = () => {
    setDragIndex(null);
    setDragOverIndex(null);
  };

  // 测量 chip 的 offsetTop，换行时隐藏行首连接符。
  useEffect(() => {
    const measure = () => {
      const starts = [];
      for (let index = 1; index < chainItemCount; index += 1) {
        const current = chipRefs.current[index];
        const previous = chipRefs.current[index - 1];
        if (current && previous && current.offsetTop !== previous.offsetTop) starts.push(index);
      }
      setLineStarts(starts);
    };
    const frame = requestAnimationFrame(measure);
    window.addEventListener("resize", measure);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("resize", measure);
    };
  }, [chainKey, chainItemCount]);

  // 预算摘要。
  const perAttemptSeconds = secondsOf(value?.timeoutMs, ANALYSIS_BUDGET_DEFAULTS.timeoutMs);
  const totalSeconds = secondsOf(value?.totalTimeoutMs, ANALYSIS_BUDGET_DEFAULTS.totalTimeoutMs);
  const maxAttempts = budgetOf(value?.maxAttempts, "maxAttempts");
  const maxOutputTokens = budgetOf(value?.maxOutputTokens, "maxOutputTokens");
  const worstTokens = maxAttempts * maxOutputTokens;

  // 搜索过滤：模型按 ID/名称匹配，组合按名称匹配。
  const keyword = query.trim().toLowerCase();
  const filteredModels = useMemo(() => (models || [])
    .filter((model) => model?.id && (!keyword || model.id.toLowerCase().includes(keyword) || String(model.name || "").toLowerCase().includes(keyword)))
    .slice(0, 60), [models, keyword]);
  const filteredCombos = useMemo(() => textCombos
    .filter((combo) => !keyword || combo.name.toLowerCase().includes(keyword))
    .slice(0, 40), [textCombos, keyword]);

  // 选择具体模型：清空组合来源与组合展开的备用链，避免"模型 → 组合 → 模型"后残留候选链。
  const selectModel = (modelId) => {
    setOpen(false);
    onChange?.({ ...value, model: modelId, fallbackOrder: [], source: { type: "model" } });
  };

  // 选择组合：立即展开成候选链，保存时服务端会再展开一次作为权威结果。
  const selectCombo = (combo) => {
    const expanded = expandComboToCandidates({ comboName: combo.name, combos, availableModels });
    if (!expanded.ok) return;
    setOpen(false);
    onChange?.({
      ...value,
      model: expanded.candidates[0],
      fallbackOrder: expanded.candidates.slice(1),
      source: { type: "combo", comboName: combo.name, comboUpdatedAt: combo.updatedAt || null },
    });
  };

  // 组合已更新：按当前成员重新展开并保存新的版本快照。
  const syncCombo = () => {
    const combo = textCombos.find((item) => item.name === selectedComboName);
    if (!combo) return;
    selectCombo(combo);
  };

  // 组合已删除：保留当前链，只把来源改成单模型。
  const convertToModelChain = () => {
    onChange?.({ ...value, source: { type: "model" } });
  };

  // 修改预算字段。
  const updateBudget = (key, raw) => {
    const numeric = Number(raw);
    onChange?.({ ...value, [key]: Number.isFinite(numeric) ? numeric : 0 });
  };

  return (
    <div className="space-y-2">
      <div className="relative">
        <button
          type="button"
          className={TRIGGER_CLASS}
          onClick={() => setOpen((current) => !current)}
          aria-haspopup="listbox"
          aria-expanded={open}
          title={selectedComboName || value?.model || translate("Select model")}
        >
          <span className="flex min-w-0 flex-1 items-center gap-1.5">
            {selectedComboName ? (
              <>
                <span className="shrink-0 rounded bg-brand-500/10 px-1.5 py-0.5 text-[10px] font-medium text-brand-700 dark:text-brand-300">{translate("Combo")}</span>
                <span className="min-w-0 truncate">{selectedComboName}</span>
              </>
            ) : (
              <span className={cn("min-w-0 truncate", value?.model ? "font-mono text-xs" : "text-text-muted")}>{value?.model || translate("Select model")}</span>
            )}
          </span>
          <span className="material-symbols-outlined shrink-0 text-[18px] text-text-muted">expand_more</span>
        </button>
        <Popover open={open} onClose={() => setOpen(false)} className="min-w-[min(280px,calc(100vw-2rem))] max-w-[min(420px,calc(100vw-2rem))]">
          <div className="p-1">
            <div className="relative">
              <span className="material-symbols-outlined pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-[16px] text-text-muted">search</span>
              <input
                autoFocus
                className="h-8 w-full rounded-lg border border-border bg-surface pl-8 pr-3 text-xs text-text-main"
                placeholder={translate("Search models or combos…")}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
            </div>
          </div>
          <div className="max-h-[340px] overflow-y-auto">
            {filteredCombos.length ? (
              <>
                <div className="theme-sticky-surface sticky top-0 bg-surface/95 px-2 py-1 text-[11px] text-text-muted backdrop-blur">{translate("Combos")}</div>
                {filteredCombos.map((combo) => {
                  const expanded = expandComboToCandidates({ comboName: combo.name, combos, availableModels });
                  const usable = expanded.ok ? expanded.candidates.length : 0;
                  return (
                    <button
                      key={combo.name}
                      type="button"
                      disabled={!usable}
                      onClick={() => selectCombo(combo)}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs text-text-main transition-colors hover:bg-surface-2 disabled:opacity-50"
                    >
                      <span className="material-symbols-outlined text-[16px] text-text-muted">layers</span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate">{combo.name}</span>
                        <span className="mt-0.5 block text-[11px] text-text-muted">
                          {usable ? `${usable}/${(combo.models || []).length}` : translate("Combo has no usable members")}
                        </span>
                      </span>
                    </button>
                  );
                })}
              </>
            ) : null}
            {filteredModels.length ? (
              <>
                <div className="theme-sticky-surface sticky top-0 bg-surface/95 px-2 py-1 text-[11px] text-text-muted backdrop-blur">{translate("Models")}</div>
                {filteredModels.map((model) => (
                  <button
                    key={model.id}
                    type="button"
                    onClick={() => selectModel(model.id)}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs text-text-main transition-colors hover:bg-surface-2"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block truncate">{model.name || model.id}</span>
                      <span className="mt-0.5 block truncate font-mono text-[11px] text-text-muted">{model.id}</span>
                    </span>
                  </button>
                ))}
              </>
            ) : null}
            {!filteredCombos.length && !filteredModels.length ? (
              <div className="px-3 py-4 text-center text-[11px] text-text-muted">{translate("No matching models or combos")}</div>
            ) : null}
          </div>
        </Popover>
      </div>

      {/* 组合成员变化提示：不静默改链 */}
      {comboStatus.status === "changed" ? (
        <div className="ui-alert-warning flex flex-wrap items-center gap-2 rounded-xl border px-3 py-2 text-xs">
          <span className="min-w-0 flex-1">{translate("The combo changed after this chain was saved. Analysis keeps using the saved chain until you sync.")}</span>
          <Button size="sm" variant="outline" onClick={syncCombo}>{translate("Sync latest members")}</Button>
        </div>
      ) : null}
      {comboStatus.status === "deleted" ? (
        <div className="ui-alert-warning flex flex-wrap items-center gap-2 rounded-xl border px-3 py-2 text-xs">
          <span className="min-w-0 flex-1">{translate("The combo was deleted. Analysis keeps using the saved chain.")}</span>
          <Button size="sm" variant="outline" onClick={convertToModelChain}>{translate("Convert to model chain")}</Button>
        </div>
      ) : null}

      {/* 候选链预览与预算摘要 */}
      {chain.candidates.length ? (
        <div className="space-y-2 rounded-xl border border-border-subtle bg-surface-2/40 p-3">
          <div className="flex items-center justify-between">
            <div className="text-[11px] text-text-muted">{translate("Analysis candidate chain (tried in order)")}</div>
            <div className="text-[10px] text-text-muted">{translate("Drag to reorder")}</div>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {chainItems.map((item, position) => (
              <Fragment key={item.key}>
                {/* 换行时隐藏连接符，避免行首出现孤立的 › */}
                {position > 0 && !lineStarts.includes(position) ? <span aria-hidden="true" className="text-text-muted">›</span> : null}
                {item.kind === "candidate" ? (
                  <span
                    ref={(node) => { chipRefs.current[position] = node; }}
                    draggable
                    onDragStart={(event) => handleDragStart(event, item.index)}
                    onDragOver={(event) => handleDragOver(event, item.index)}
                    onDragLeave={handleDragLeave}
                    onDrop={(event) => handleDrop(event, item.index)}
                    onDragEnd={handleDragEnd}
                    className={cn(
                      "inline-flex h-7 shrink-0 cursor-grab items-center gap-1.5 rounded-full border px-2.5 font-mono text-[11px] transition-all",
                      item.index === 0 ? "border-brand-500 bg-brand-500/15 text-brand-700 dark:text-brand-300" : "border-border bg-surface text-text-main",
                      dragIndex === item.index && "opacity-40 scale-95",
                      dragOverIndex === item.index && "ring-2 ring-brand-500 ring-offset-1 ring-offset-transparent",
                    )}
                  >
                    <span className={cn(
                      "inline-flex size-4 shrink-0 items-center justify-center rounded-full text-[9px] font-semibold",
                      item.index === 0 ? "bg-brand-500 text-white" : "bg-surface-2 text-text-muted",
                    )}>
                      {item.index + 1}
                    </span>
                    <span className="max-w-[18rem] truncate">{item.model}</span>
                    {coolingProviders.has(modelProviderOf.get(item.model)) ? (
                      <span className="ui-tone-warning inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[9px] font-medium">
                        <span className="size-1.5 rounded-full bg-warning" />
                        {translate("Cooling")}
                      </span>
                    ) : null}
                    {item.index === 0 ? <span className="rounded bg-brand-500/15 px-1 py-0.5 text-[9px] font-medium text-brand-700 dark:text-brand-300">{translate("Primary")}</span> : null}
                  </span>
                ) : (
                  <span
                    ref={(node) => { chipRefs.current[position] = node; }}
                    title={`${translate("Skipped:")} ${translate(SKIP_REASON_LABELS[item.reason] || "Disabled or unroutable member")}`}
                    className="inline-flex h-7 shrink-0 items-center rounded-full border border-border bg-surface px-2.5 font-mono text-[11px] text-text-main opacity-45 line-through"
                  >
                    {item.model}
                  </span>
                )}
              </Fragment>
            ))}
          </div>
          {chain.skipped > 0 ? <div className="ui-text-warning text-[11px]">{translate("Disabled or unroutable members are skipped.")} ({chain.skipped})</div> : null}
          {chain.truncated > 0 ? (
            <div className="ui-text-warning text-[11px]">
              {translateTemplate("At most {max} candidates are kept; members from the {next}th onward are truncated.", {
                max: ANALYSIS_MAX_CANDIDATES,
                next: ANALYSIS_MAX_CANDIDATES + 1,
              })}
            </div>
          ) : null}
          {chain.expandedNested ? <div className="text-[11px] text-text-muted">{translate("Nested combos are expanded to concrete models.")}</div> : null}
          <div className="text-[11px] text-text-muted">
            {`${translate("Max attempts")} ${maxAttempts}/${Math.max(chain.candidates.length, maxAttempts)} · ${translate("Per-attempt timeout")} ${perAttemptSeconds}s · ${translate("Total budget")} ${totalSeconds}s · ${translate("Max output tokens per attempt")} ${maxOutputTokens}`}
          </div>
          <div className="text-[11px] text-text-muted">
            {selectedComboName
              ? translateTemplate("A combo is more resilient but slower and costlier: if one model is unavailable it tries the next, up to {attempts} models, about {seconds}s and {tokens} tokens.", {
                attempts: maxAttempts,
                seconds: totalSeconds,
                tokens: worstTokens,
              })
              : translate("A single model is fastest and cheapest; if it is unreachable, analysis is skipped for this round.")}
          </div>
        </div>
      ) : null}

      {/* 预算字段 */}
      <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
        <label className="space-y-1 text-[11px] text-text-muted">
          <span>{translate("Per-attempt timeout")} (ms)</span>
          <input className="h-9 w-full rounded-lg border border-border bg-surface-2/60 px-2 text-xs text-text-main" type="number" min="0" max="120000" value={value?.timeoutMs || 0} onChange={(event) => updateBudget("timeoutMs", event.target.value)} />
        </label>
        <label className="space-y-1 text-[11px] text-text-muted">
          <span>{translate("Total budget")} (ms)</span>
          <input className="h-9 w-full rounded-lg border border-border bg-surface-2/60 px-2 text-xs text-text-main" type="number" min="5000" max="180000" value={value?.totalTimeoutMs || ANALYSIS_BUDGET_DEFAULTS.totalTimeoutMs} onChange={(event) => updateBudget("totalTimeoutMs", event.target.value)} />
        </label>
        <label className="space-y-1 text-[11px] text-text-muted">
          <span>{translate("Max attempts")}</span>
          <input className="h-9 w-full rounded-lg border border-border bg-surface-2/60 px-2 text-xs text-text-main" type="number" min="1" max="5" value={value?.maxAttempts || ANALYSIS_BUDGET_DEFAULTS.maxAttempts} onChange={(event) => updateBudget("maxAttempts", event.target.value)} />
        </label>
        <label className="space-y-1 text-[11px] text-text-muted">
          <span>{translate("Max output tokens per attempt")}</span>
          <input className="h-9 w-full rounded-lg border border-border bg-surface-2/60 px-2 text-xs text-text-main" type="number" min="256" max="2000" value={value?.maxOutputTokens || ANALYSIS_BUDGET_DEFAULTS.maxOutputTokens} onChange={(event) => updateBudget("maxOutputTokens", event.target.value)} />
        </label>
      </div>
    </div>
  );
}

AnalysisModelPicker.propTypes = {
  value: PropTypes.object,
  models: PropTypes.array,
  combos: PropTypes.array,
  onChange: PropTypes.func,
  translate: PropTypes.func,
  translateTemplate: PropTypes.func,
};
