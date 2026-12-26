"use client";

// 表单字段容器，统一标签、提示和控件间距。
export default function Field({ label, hint, children, className = "" }) {
  // 渲染标签容器。
  return (
    <label className={`block ${className}`}>
      {/* 字段标签 */}
      <span className="mb-1.5 flex items-center gap-1 text-xs font-medium text-text-muted">{label}</span>
      {/* 字段控件 */}
      {children}
      {/* 可选提示文案 */}
      {hint ? <span className="mt-1 block text-[11px] leading-4 text-text-muted/80">{hint}</span> : null}
    </label>
  );
}
