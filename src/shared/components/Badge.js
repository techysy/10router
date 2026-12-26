"use client";

import { cn } from "@/shared/utils/cn";

// variant 到 Tailwind 类的映射。
const variants = {
  default: "bg-surface-2 text-text-muted",
  primary: "bg-brand-500/10 text-brand-600 dark:text-brand-300",
  success: "bg-green-500/10 text-green-600 dark:text-green-400",
  warning: "bg-yellow-500/10 text-yellow-600 dark:text-yellow-400",
  error: "bg-red-500/10 text-red-600 dark:text-red-400",
  info: "bg-blue-500/10 text-blue-600 dark:text-blue-400",
};

// tone 到 variant 的别名映射，兼容历史调用（tone="red"/"amber" 等）。
const toneToVariant = {
  red: "error",
  amber: "warning",
  yellow: "warning",
  green: "success",
  brand: "primary",
  blue: "info",
  info: "info",
  neutral: "default",
  default: "default",
};

// 尺寸到内边距/字号类的映射；compact 对齐智能路由与模型工具的历史观感。
const sizes = {
  xs: "px-1.5 py-0.5 text-[9px] gap-1",
  sm: "px-2 py-0.5 text-[10px] gap-1",
  md: "px-2.5 py-1 text-xs gap-1",
  lg: "px-3 py-1.5 text-sm gap-1",
  compact: "shrink-0 px-2 py-0.5 text-[11px] gap-1.5",
};

// 不同尺寸下图标字体大小。
const iconSizes = {
  xs: "10px",
  sm: "12px",
  md: "14px",
  lg: "16px",
};

// tone 对应的 dot 圆点背景色（与 variant 逻辑对齐）。
const toneDotColors = {
  red: "bg-red-500",
  amber: "bg-yellow-500",
  yellow: "bg-yellow-500",
  green: "bg-green-500",
  brand: "bg-brand-500",
  blue: "bg-blue-500",
  info: "bg-blue-500",
  neutral: "bg-gray-500",
  default: "bg-gray-500",
};

export default function Badge({
  children,
  variant = "default",
  tone = null,
  size = "md",
  dot = false,
  pulse = false,
  icon,
  className,
  // Native span attributes (title / aria-label / data-*) pass through, so a
  // badge can carry a tooltip without the caller wrapping it.
  ...rest
}) {
  // 如果传入了 tone，优先用 tone 映射到 variant。
  const effectiveVariant = tone && toneToVariant[tone] ? toneToVariant[tone] : variant;
  // tone 对应的 dot 颜色（variant 的 dot 颜色保持原样）。
  const dotToneColor = tone && toneDotColors[tone] ? toneDotColors[tone] : null;
  return (
    <span
      className={cn(
        "inline-flex items-center rounded-full font-medium leading-none",
        variants[effectiveVariant] || variants.default,
        sizes[size],
        className
      )}
      {...rest}
    >
      {dot && (
        <span
          className={cn(
            "size-1.5 rounded-full",
            pulse && "animate-pulse",
            dotToneColor || (
              effectiveVariant === "success" && "bg-green-500",
              effectiveVariant === "warning" && "bg-yellow-500",
              effectiveVariant === "error" && "bg-red-500",
              effectiveVariant === "info" && "bg-blue-500",
              effectiveVariant === "primary" && "bg-brand-500",
              effectiveVariant === "default" && "bg-gray-500"
            )
          )}
        />
      )}
      {icon && (
        <span
          className="material-symbols-outlined shrink-0 leading-none"
          style={{ fontSize: iconSizes[size] || "12px", width: iconSizes[size] || "12px", height: iconSizes[size] || "12px" }}
        >
          {icon}
        </span>
      )}
      {children}
    </span>
  );
}
