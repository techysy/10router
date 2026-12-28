"use client";

// 引入 React hooks：展开状态与可访问性 id。
import { useId, useState } from "react";

// 统一的可折叠卡片：默认展开，点击标题栏收起，只保留标题和一行摘要。
// translate 由调用方传入，保证文案走各自模块的词典命名空间。
export default function CollapsibleCard({
  // 卡片标题。
  title,
  // 卡片说明文案。
  description,
  // 标题左侧的 Material 图标名。
  icon,
  // 标题栏右侧操作区。
  action,
  // 收起时展示的一行摘要。
  summary,
  // 展开后的内容区。
  children,
  // 翻译函数，默认原样返回。
  translate = (text) => text,
}) {
  // 是否展开；默认全部展开，避免用户进来就看到空白。
  const [open, setOpen] = useState(true);
  // 内容区和标题区的稳定 id，用于 aria-controls / aria-labelledby。
  const contentId = useId();
  // 标题区 id。
  const headingId = useId();
  // 标题栏和右侧箭头共用同一个开合动作。
  const toggle = () => setOpen((current) => !current);
  // 渲染卡片容器（对齐全站 Card 令牌，确保暗色/浅色/狂野派/毛玻璃/经典模式均自动换肤）。
  return (
    <section className="theme-card relative rounded-[var(--radius-card)] border border-border-subtle bg-surface p-4 shadow-[var(--shadow-card)] focus-within:z-20 sm:p-5">
      {/* 标题栏：图标、标题、说明与右侧操作区 */}
      <div className={`flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between ${open ? "mb-4" : ""}`}>
        {/* 可点击/可键盘操作的标题区域 */}
        <div
          role="button"
          tabIndex={0}
          className="flex min-w-0 cursor-pointer items-start gap-3 rounded-lg text-left outline-none focus-visible:ring-2 focus-visible:ring-brand-500/40"
          aria-expanded={open}
          aria-controls={contentId}
          onClick={toggle}
          onKeyDown={(event) => {
            // 键盘 Enter/Space 与点击行为一致。
            if (event.key === "Enter" || event.key === " ") {
              // 阻止空格触发页面滚动。
              event.preventDefault();
              // 执行开合。
              toggle();
            }
          }}
        >
          {/* 可选图标 */}
          {icon ? (
            <div className="flex size-9 shrink-0 items-center justify-center rounded-[10px] bg-bg text-text-muted">
              <span className="material-symbols-outlined text-[20px]">{icon}</span>
            </div>
          ) : null}
          {/* 标题与说明 */}
          <div className="min-w-0">
            <h2 id={headingId} className="text-base font-semibold tracking-tight text-text-main">{title}</h2>
            {description ? (
              <p className={`mt-1 max-w-3xl text-xs leading-5 text-text-muted ${open ? "" : "line-clamp-1"}`}>
                {open ? description : (summary || description)}
              </p>
            ) : null}
          </div>
        </div>
        {/* 右侧操作区与展开/收起按钮 */}
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {action}
          {/* 箭头仅做视觉提示，标题栏本身即可键盘操作（Enter/Space）。 */}
          <button
            type="button"
            className="flex size-8 items-center justify-center rounded-lg text-text-muted outline-none transition hover:bg-surface-2 hover:text-text-main focus-visible:ring-2 focus-visible:ring-brand-500/40"
            aria-expanded={open}
            aria-controls={contentId}
            aria-label={open ? translate("Collapse section") : translate("Expand section")}
            title={open ? translate("Collapse section") : translate("Expand section")}
            onClick={toggle}
          >
            <span className={`material-symbols-outlined text-[20px] transition-transform ${open ? "" : "-rotate-90"}`}>expand_more</span>
          </button>
        </div>
      </div>
      {/* 收起时保留 DOM，避免丢失表单输入；hidden 同时让内容对辅助技术不可见。 */}
      <div id={contentId} role="region" aria-labelledby={headingId} hidden={!open}>
        {children}
      </div>
    </section>
  );
}
