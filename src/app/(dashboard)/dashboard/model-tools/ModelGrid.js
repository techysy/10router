"use client";

// 按供应商分组的模型网格：支持三态全选、折叠与可选的拖拽排序。
import { useEffect, useMemo, useRef, useState } from "react";
// 嵌套拖拽所需的 @dnd-kit 能力。
import { DndContext, KeyboardSensor, PointerSensor, closestCorners, useSensor, useSensors } from "@dnd-kit/core";
import { SortableContext, rectSortingStrategy, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
// 词组翻译与占位符模板。
import { translate, translateTemplate } from "./modelToolsI18n";
// 供应商友好显示名。
import { providerDisplayName } from "@/lib/optimizer/providerDisplayName.js";

// 供应商分组头的三态全选。
export function ProviderTriState({ provider, ids, selected, onChange, limit = 0, showCount = false }) {
  // 原生 checkbox 的 indeterminate 状态不能通过属性设置，需要 ref。
  const inputRef = useRef(null);
  // 选中集合用于快速判断。
  const selectedSet = useMemo(() => new Set(selected), [selected]);
  // 统计当前组已选数量。
  const selectedCount = ids.reduce((count, id) => count + (selectedSet.has(id) ? 1 : 0), 0);
  // 全选状态。
  const allChecked = ids.length > 0 && selectedCount === ids.length;
  // 半选状态。
  const indeterminate = selectedCount > 0 && !allChecked;
  // 是否有供应商级数量上限。
  const capped = limit > 0;
  // 是否超过上限。
  const overLimit = capped && selectedCount > limit;
  // 同步半选视觉状态。
  useEffect(() => {
    // 将 indeterminate 写入原生节点。
    if (inputRef.current) inputRef.current.indeterminate = indeterminate;
  }, [indeterminate]);
  // 切换当前组全选/取消全选。
  const toggle = () => {
    // 已全选时从选中列表移除当前组。
    if (allChecked) {
      // 当前组可见 ID 集合。
      const visible = new Set(ids);
      // 过滤掉当前组。
      onChange(selected.filter((id) => !visible.has(id)));
      // 结束。
      return;
    }
    // 复制选中列表。
    const next = [...selected];
    // 已选数量计数。
    let count = selectedCount;
    // 逐个补选未选中项。
    for (const id of ids) {
      // 已选中则跳过。
      if (selectedSet.has(id)) continue;
      // 达到上限时停止补选。
      if (capped && count >= limit) break;
      // 追加到选中列表。
      next.push(id);
      // 计数加一。
      count += 1;
    }
    // 回传新选中列表。
    onChange(next);
  };
  // 可访问性文案。
  const label = translateTemplate("Select all models of {provider}", { provider: providerDisplayName(provider) });
  // 渲染三态复选框与计数。
  return (
    <span className="inline-flex shrink-0 items-center gap-1">
      <input
        ref={inputRef}
        type="checkbox"
        className="size-3.5 shrink-0 accent-brand-500"
        checked={allChecked}
        onChange={toggle}
        aria-label={label}
        title={capped && selectedCount >= limit ? translateTemplate("Provider limit reached: at most {limit} models per provider", { limit }) : label}
        data-provider-select={provider}
      />
      {capped ? (
        <span className={`rounded-md border px-1.5 py-0.5 tabular-nums text-[11px] ${overLimit ? "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-400" : "border-border-subtle bg-surface-2 text-text-muted"}`} title={translateTemplate("Selected {selected}/{limit}", { selected: selectedCount, limit })}>
          {translateTemplate("Selected {selected}/{limit}", { selected: selectedCount, limit })}
        </span>
      ) : showCount ? (
        <span className="rounded px-1 py-0.5 tabular-nums text-[10px] text-text-muted">
          {translateTemplate("Selected {selected}/{total}", { selected: selectedCount, total: ids.length })}
        </span>
      ) : null}
    </span>
  );
}

// 按供应商分组的紧凑模型网格。
// 当 dndEnabled=true 时，自动委托给 GroupedModelGridDnd（内嵌 @dnd-kit 嵌套 SortableContext），
// 否则走纯展示逻辑零 overhead。props 完全相同。
export default function GroupedModelGrid(props) {
  // 按 provider 分组 + 排序（与 dndEnabled 无关的公共逻辑）。
  const groups = useMemo(() => {
    // 取出数据与分组排序器。
    const { items, sortGroups } = props;
    // 按 provider 聚合。
    const map = new Map();
    // 遍历每个模型项。
    for (const item of items) {
      // provider 缺失时从模型 ID 推断。
      const provider = item.provider || String(item.id || "").split("/")[0] || "—";
      // 初始化分组数组。
      if (!map.has(provider)) map.set(provider, []);
      // 追加到对应分组。
      map.get(provider).push(item);
    }
    // 按传入排序器或字母序输出分组。
    return [...map.entries()].sort(sortGroups || (([left], [right]) => String(left).localeCompare(String(right))));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.items, props.sortGroups]);
  // 空列表展示占位提示。
  if (!props.items.length) {
    return <div className="rounded-xl border border-dashed border-border bg-surface-2/30 px-4 py-6 text-center text-xs text-text-muted">{props.emptyText}</div>;
  }
  // dndEnabled 委托给独立组件以隔离 @dnd-kit hooks（避免跨调用路径条件调用 eslint 报错）。
  if (props.dndEnabled) return <GroupedModelGridDnd {...props} groups={groups} />;
  // 非拖拽：直接原地渲染。
  return <GroupedModelGridPlain {...props} groups={groups} />;
}

// 公共组头渲染（折叠按钮 + providerDisplayName + 数量）。
function GroupHeaderInner({ provider, list, collapsed, toggleGroup, renderGroupHeader, renderGroupActions, renderGroupSelect, selectRight }) {
  // 渲染折叠按钮、供应商名、数量与操作区。
  return (<>
    <button type="button" className="flex size-5 shrink-0 items-center justify-center rounded text-text-muted outline-none transition hover:bg-surface-2 hover:text-text-main focus-visible:ring-2 focus-visible:ring-brand-500/40" aria-expanded={!collapsed} aria-label={collapsed ? translate("Expand section") : translate("Collapse section")} title={collapsed ? translate("Expand section") : translate("Collapse section")} onClick={() => toggleGroup(provider)}>
      <span className={`material-symbols-outlined text-[16px] transition-transform ${collapsed ? "-rotate-90" : ""}`}>expand_more</span>
    </button>
    <span className="font-semibold text-text-main">{providerDisplayName(provider)}</span>
    <span className="rounded bg-surface-3 px-1.5 py-0.5 tabular-nums">{list.filter((item) => !item.disabled).length}{list.some((item) => item.disabled) ? `/${list.length}` : ""}</span>
    {renderGroupHeader ? renderGroupHeader(provider, list) : null}
    {renderGroupActions ? renderGroupActions(provider, list) : null}
    {selectRight ? (<span className="ml-auto inline-flex shrink-0">{renderGroupSelect ? renderGroupSelect(provider, list) : null}</span>) : renderGroupSelect ? renderGroupSelect(provider, list) : null}
  </>);
}

// 非拖拽版：零 overhead 的纯渲染。
function GroupedModelGridPlain({ items, emptyText, renderItem, columns = "sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4", gutter = "gap-1.5", groups, renderGroupHeader, renderGroupActions, renderGroupSelect, selectRight = false, collapsed: externalCollapsed, setCollapsed: externalSetCollapsed, hideCollapseActions = false }) {
  // 记录折叠的供应商组：外部传入优先，否则内部管理。
  const [internalCollapsed, internalSetCollapsed] = useState(() => new Set());
  // 最终使用的 collapsed 状态。
  const collapsedProviders = externalCollapsed || internalCollapsed;
  // 最终使用的 setter。
  const setCollapsedProviders = externalSetCollapsed || internalSetCollapsed;
  // 切换单个分组折叠状态。
  const toggleGroup = (provider) => setCollapsedProviders((current) => {
    // 复制集合避免原地修改。
    const next = new Set(current);
    // 在折叠与展开之间切换。
    if (next.has(provider)) next.delete(provider); else next.add(provider);
    // 返回新集合。
    return next;
  });
  // 一次折叠或展开全部分组。
  const setAllCollapsed = (collapse) => setCollapsedProviders(collapse ? new Set(groups.map(([p]) => p)) : new Set());
  // 渲染分组列表。
  return (
    <div className="space-y-5">
      {!hideCollapseActions && groups.length > 1 ? (
        <div className="flex items-center gap-2 text-[11px] text-text-muted">
          <button type="button" className="text-brand-500 hover:underline" onClick={() => setAllCollapsed(true)}>{translate("Collapse all")}</button>
          <span className="text-border">|</span>
          <button type="button" className="text-brand-500 hover:underline" onClick={() => setAllCollapsed(false)}>{translate("Expand all")}</button>
        </div>
      ) : null}
      {groups.map(([provider, list]) => {
        // 当前分组是否折叠。
        const collapsed = collapsedProviders.has(provider);
        // 渲染组头与模型网格。
        return (
          <div key={provider} data-provider-group={provider}>
            <div className="mb-2 flex flex-wrap items-center gap-x-2 gap-y-1.5 border-b-2 border-border pb-1.5 text-xs text-text-muted">
              <GroupHeaderInner provider={provider} list={list} collapsed={collapsed} toggleGroup={toggleGroup} renderGroupHeader={renderGroupHeader} renderGroupActions={renderGroupActions} renderGroupSelect={renderGroupSelect} selectRight={selectRight} />
            </div>
            {collapsed ? null : (
              <div className={`grid grid-cols-1 ${gutter} ${columns}`}>
                {list.map((item) => renderItem(item))}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

// 组间可拖拽的供应商组头行：提成顶层组件，避免拖拽时因父组件重渲染而被重新挂载导致拖拽中断。
function SortableGroupRow({ provider, list, index, collapsed, toggleGroup, renderGroupHeader, renderGroupActions, renderGroupSelect, selectRight }) {
  // 绑定组头拖拽能力。
  const { attributes, listeners, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id: `provider:${provider}`, data: { type: "provider", provider, index } });
  // 组合拖拽变换样式。
  const style = { transform: CSS.Transform.toString(transform), transition, opacity: isDragging ? 0.6 : undefined };
  // 渲染可拖拽组头。
  return (
    <div style={style} className="mb-2 flex flex-wrap items-center gap-x-2 gap-y-1.5 border-b-2 border-border pb-1.5 text-xs text-text-muted">
      <span
        ref={setActivatorNodeRef}
        {...attributes}
        {...listeners}
        role="button"
        tabIndex={0}
        aria-label={`${translate("Drag provider")} ${providerDisplayName(provider)}`}
        style={{ touchAction: "none" }}
        className="flex size-5 shrink-0 cursor-grab items-center justify-center rounded text-text-muted hover:text-text-main active:cursor-grabbing"
      >
        <span className="material-symbols-outlined text-[16px]">drag_indicator</span>
      </span>
      <GroupHeaderInner provider={provider} list={list} collapsed={collapsed} toggleGroup={toggleGroup} renderGroupHeader={renderGroupHeader} renderGroupActions={renderGroupActions} renderGroupSelect={renderGroupSelect} selectRight={selectRight} />
    </div>
  );
}

// 组内可拖拽卡片：提成顶层组件，保证 useSortable 身份稳定，拖拽中不会被重挂载。
function SortableCard({ item, index, renderItem, getItemDndKey }) {
  // 当前卡片的拖拽 key。
  const key = getItemDndKey(item);
  // 绑定卡片拖拽能力。
  const { attributes, listeners, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id: `model:${key}`, data: { type: "model", item, index, provider: item.provider || String(item.id).split("/")[0] } });
  // 组合拖拽变换样式。
  const style = { transform: CSS.Transform.toString(transform), transition, opacity: isDragging ? 0.75 : undefined };
  // 渲染带把手的卡片包装。
  return (
    <div style={style} className="relative h-full">
      <span
        ref={setActivatorNodeRef}
        {...attributes}
        {...listeners}
        role="button"
        tabIndex={0}
        aria-label={`${translate("Drag model")} ${key}`}
        style={{ touchAction: "none" }}
        onClick={(event) => event.stopPropagation()}
        className="pointer-events-auto absolute left-1 top-1 z-10 flex size-4 cursor-grab items-center justify-center rounded bg-surface/70 text-text-muted opacity-50 transition hover:opacity-100 active:cursor-grabbing"
      >
        <span className="material-symbols-outlined text-[12px]">drag_indicator</span>
      </span>
      {renderItem(item)}
    </div>
  );
}

// 开启拖拽版：外层 DndContext + 组间 SortableContext + 每组内层 SortableContext。
// 所有 @dnd-kit hooks 都在顶层子组件里，eslint 能正确识别顺序稳定。
function GroupedModelGridDnd({ items, emptyText, renderItem, columns = "sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4", gutter = "gap-1.5", renderGroupHeader, renderGroupSelect, renderGroupActions, selectRight = false, groups, getDndItemKey, onReorderGroup, onReorderItems }) {
  // 记录折叠的供应商组。
  const [collapsedProviders, setCollapsedProviders] = useState(() => new Set());
  // 切换单个分组折叠状态。
  const toggleGroup = (provider) => setCollapsedProviders((current) => {
    // 复制集合避免原地修改。
    const next = new Set(current);
    // 在折叠与展开之间切换。
    if (next.has(provider)) next.delete(provider); else next.add(provider);
    // 返回新集合。
    return next;
  });
  // 一次折叠或展开全部分组。
  const setAllCollapsed = (collapse) => setCollapsedProviders(collapse ? new Set(groups.map(([p]) => p)) : new Set());

  // 统一拖拽传感器：指针需移动 6px 才激活，键盘走可排序坐标。
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  // 生成稳定的拖拽项 key。
  const getItemDndKey = getDndItemKey || ((item) => item.id != null ? String(item.id) : (item.model != null ? String(item.model) : String(item)));

  // 供应商拖拽 ID 列表。
  const providerDndIds = groups.map(([provider]) => `provider:${provider}`);
  // 拖拽结束回调：区分组间与组内排序，索引从 groups 重新推导，不依赖 data.current。
  const handleDragEnd = (event) => {
    // 读取激活项与放置目标。
    const { active, over } = event;
    // 无目标或原地释放时忽略。
    if (!over || active.id === over.id) return;
    // 读取字符串 ID。
    const activeId = String(active.id);
    // 读取目标字符串 ID。
    const overId = String(over.id);
    // 判断激活项是否为供应商组。
    const activeIsProvider = activeId.startsWith("provider:");
    // 判断目标是否为供应商组。
    const overIsProvider = overId.startsWith("provider:");
    // 组间拖拽：从 groups 查找真实索引。
    if (activeIsProvider && overIsProvider && onReorderGroup) {
      // 激活的供应商名。
      const activeProvider = activeId.slice("provider:".length);
      // 目标供应商名。
      const overProvider = overId.slice("provider:".length);
      // 在分组列表中查找起始索引。
      const fromIndex = groups.findIndex(([provider]) => provider === activeProvider);
      // 在分组列表中查找目标索引。
      const toIndex = groups.findIndex(([provider]) => provider === overProvider);
      // 只处理有效索引。
      if (fromIndex >= 0 && toIndex >= 0) onReorderGroup({ provider: activeProvider, fromIndex, toIndex });
      // 结束处理。
      return;
    }
    // 组内拖拽：从 groups 中查找激活卡片所在列表与索引。
    if (!activeIsProvider && !overIsProvider && onReorderItems) {
      // 去掉 model: 前缀得到模型 key。
      const activeKey = activeId.slice("model:".length);
      // 目标模型 key。
      const overKey = overId.slice("model:".length);
      // 查找激活项所在供应商与索引。
      let activeProvider = "";
      // 激活项组内索引。
      let fromIndex = -1;
      // 目标项组内索引。
      let toIndex = -1;
      // 遍历分组定位索引。
      for (const [provider, list] of groups) {
        // 激活项索引。
        const ai = list.findIndex((item) => getItemDndKey(item) === activeKey);
        // 目标项索引。
        const oi = list.findIndex((item) => getItemDndKey(item) === overKey);
        // 命中激活项所在组。
        if (ai >= 0) {
          // 记录供应商。
          activeProvider = provider;
          // 记录起始索引。
          fromIndex = ai;
        }
        // 同组内命中目标项。
        if (ai >= 0 && oi >= 0) toIndex = oi;
      }
      // 供应商与索引都有效才回传。
      if (activeProvider && fromIndex >= 0 && toIndex >= 0) onReorderItems({ provider: activeProvider, fromIndex, toIndex });
    }
  };

  // 渲染拖拽网格。
  return (
    <DndContext sensors={sensors} collisionDetection={closestCorners} onDragEnd={handleDragEnd}>
      <div className="space-y-5">
        <div className="mb-1 flex items-center gap-2 text-[11px] text-text-muted">
          <span>↕ {translate("Drag group handle to reorder providers; drag card handle to reorder within group")}</span>
          {groups.length > 1 ? (<><span className="text-border">|</span><button type="button" className="text-brand-500 hover:underline" onClick={() => setAllCollapsed(true)}>{translate("Collapse all")}</button><span className="text-border">|</span><button type="button" className="text-brand-500 hover:underline" onClick={() => setAllCollapsed(false)}>{translate("Expand all")}</button></>) : null}
        </div>
        <SortableContext items={providerDndIds} strategy={verticalListSortingStrategy}>
          {groups.map(([provider, list], groupIdx) => {
            // 当前分组是否折叠。
            const collapsed = collapsedProviders.has(provider);
            // 组内模型拖拽 ID 列表。
            const modelDndIds = list.map((item) => `model:${getItemDndKey(item)}`);
            // 渲染分组容器。
            return (
              <div key={provider} data-provider-group={provider}>
                <SortableGroupRow provider={provider} list={list} collapsed={collapsed} toggleGroup={toggleGroup} index={groupIdx} renderGroupHeader={renderGroupHeader} renderGroupActions={renderGroupActions} renderGroupSelect={renderGroupSelect} selectRight={selectRight} />
                {collapsed ? null : (
                  <SortableContext items={modelDndIds} strategy={rectSortingStrategy}>
                    <div className={`grid grid-cols-1 ${gutter} ${columns}`}>
                      {list.map((item, idx) => (<SortableCard key={getItemDndKey(item)} item={item} index={idx} renderItem={renderItem} getItemDndKey={getItemDndKey} />))}
                    </div>
                  </SortableContext>
                )}
              </div>
            );
          })}
        </SortableContext>
      </div>
    </DndContext>
  );
}

// 命名导出供 ModelPicker 等子组件复用拖拽网格。
export { GroupedModelGrid };
