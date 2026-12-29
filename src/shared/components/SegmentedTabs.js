"use client";

// 分段页签导航：智能路由与模型工具共用同一套样式、吸顶行为与可访问性。
// tabs 的 label 由调用方按各自命名空间翻译后传入。
export default function SegmentedTabs({
  // 页签定义：value / label / icon。
  tabs,
  // 当前选中值。
  value,
  // 切换回调。
  onChange,
  // 是否吸顶。
  sticky = false,
  // 视觉层级尺寸：md 为主导航，sm 为二级子页签。
  size = "md",
  // 无标签时的可访问性说明。
  ariaLabel = "",
  // 可选角标计数函数。
  getCount,
}) {
  // 二级子页签使用更轻量视觉权重，避免与主导航形成双层等重胶囊条。
  const isSmall = size === "sm";
  // 页签按钮列表。
  const tablist = (
    <div
      role="tablist"
      aria-label={ariaLabel}
      className={`flex w-full items-center overflow-x-auto custom-scrollbar sm:w-fit ${
        isSmall
          ? "gap-0.5 rounded-[var(--radius-pill)] border border-border-subtle/80 bg-surface-2/50 p-0.5"
          : "theme-segmented-track gap-1 rounded-[var(--radius-pill)] border border-border-subtle bg-surface-2/80 p-1"
      }`}
    >
      {tabs.map((tab) => {
        // 当前页签是否激活。
        const active = value === tab.value;
        // 读取可选角标计数。
        const count = getCount ? getCount(tab) : 0;
        // 渲染单个页签按钮。
        return (
          <button
            key={tab.value}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onChange(tab.value)}
            className={`flex shrink-0 items-center whitespace-nowrap font-medium outline-none transition-all focus-visible:ring-2 focus-visible:ring-brand-500/40 ${
              isSmall
                ? `h-8 gap-1 rounded-[calc(var(--radius-pill)-5px)] px-2.5 text-xs ${active ? "bg-surface text-text-main shadow-xs" : "text-text-muted hover:text-text-main"}`
                : `h-9 gap-1.5 rounded-[calc(var(--radius-pill)-4px)] px-3 text-xs sm:px-4 sm:text-sm ${active ? "theme-segmented-active bg-surface text-text-main shadow-[var(--shadow-soft)]" : "text-text-muted hover:text-text-main"}`
            }`}
          >
            <span className={`material-symbols-outlined ${isSmall ? "text-[14px]" : "text-[16px]"}`}>{tab.icon}</span>
            {tab.label}
            {count ? <span className={`rounded-full px-1.5 py-0.5 text-[10px] tabular-nums ${active ? "bg-brand-500/10 text-brand-700 dark:text-brand-300" : "bg-surface-3 text-text-muted"}`}>{count}</span> : null}
          </button>
        );
      })}
    </div>
  );
  // 非吸顶时直接返回页签列表。
  if (!sticky) return tablist;
  // 吸顶容器：仅让胶囊本体吸顶，不再铺整宽矩形背景条造成双层色块与正文穿透。
  return (
    <div className="sticky top-0 z-30 w-full sm:w-fit">
      <div className="theme-modal rounded-[var(--radius-pill)] shadow-[var(--shadow-card)] backdrop-blur-md">
        {tablist}
      </div>
    </div>
  );
}
