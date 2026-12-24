"use client";

import { useRef, useState } from "react";
import { useTheme } from "@/shared/hooks/useTheme";
import { translate } from "@/i18n/runtime";
import { cn } from "@/shared/utils/cn";
import ThemePickerPanel from "./ThemePicker";

// 顶栏/登录页的主题入口：按钮不再循环切换（主题多了循环不可用），点开
// 锚定在本按钮下沿的主题面板（右上角交互区，见 ThemePicker.js）。
// MODE_META 是全部主题的 UI 元数据单一来源 —— 新增主题在这里加一次，
// 设置页的主题行共用。自定义 SVG 图标的 key 必须经 ThemeModeIcon 渲染。
const DRACULA_MOON_ICON = "dracula_moon";

// 正朝向新月（开口朝右上，对齐标准 dark_mode）+ 两颗精致星点，线条风格
// 参考 Sidebar.js 的 FeishuIcon / QuotaPackBar.js 的 CreditIcon，与 22px
// Material Symbols Outlined 视觉对齐。
function DraculaMoonIcon({ className }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path d="M20.2 13.8A8.5 8.5 0 1 1 10.2 3.8a6.4 6.4 0 0 0 10 10z" />
      <path d="M17.5 3.4v4" />
      <path d="M15.5 5.4h4" />
      <circle cx="20.3" cy="9.4" r="0.85" fill="currentColor" stroke="none" />
    </svg>
  );
}

DraculaMoonIcon.propTypes = {
  className: (props, propName) => (props[propName] === undefined || typeof props[propName] === "string" ? null : new Error("className must be a string")),
};

export function ThemeModeIcon({ icon, className }) {
  if (icon === DRACULA_MOON_ICON) {
    return <DraculaMoonIcon className={cn("inline-block size-[1em] shrink-0", className)} />;
  }
  return (
    <span className={cn("material-symbols-outlined", className)}>
      {icon}
    </span>
  );
}

ThemeModeIcon.propTypes = {
  icon: (props, propName) => (typeof props[propName] === "string" ? null : new Error("icon must be a string")),
  className: (props, propName) => (props[propName] === undefined || typeof props[propName] === "string" ? null : new Error("className must be a string")),
};

export const MODE_META = {
  system:      { icon: "routine",    label: "Theme: system" },
  light:       { icon: "light_mode", label: "Theme: light" },
  dark:        { icon: "dark_mode",  label: "Theme: dark" },
  brutal:      { icon: "palette",    label: "Theme: brutal" },
  gruvbox:     { icon: "forest",     label: "Theme: gruvbox" },
  nord:        { icon: "ac_unit",    label: "Theme: nord" },
  dracula:     { icon: DRACULA_MOON_ICON, label: "Theme: dracula" },
  "glass-light": { icon: "blur_on",  label: "Theme: glass light" },
  "glass-dark":  { icon: "blur_on",  label: "Theme: glass dark" },
};

// 按钮文字解析：跟随系统时显示「当前生效的具体主题」（毛玻璃 · 浅/深），不
// 重复「跟随系统」——图标（routine）已经表明在跟随，文字该补充的是跟到了谁。
// 非 system 直接用各自的主题 label。
export function resolveThemeMeta(theme, systemFamily, isDark) {
  if (theme !== "system") return MODE_META[theme] || MODE_META.system;
  const key = systemFamily === "glass" ? (isDark ? "glass-dark" : "glass-light") : (isDark ? "dark" : "light");
  return { ...MODE_META[key], icon: MODE_META.system.icon };
}

export default function ThemeToggle({ className, variant = "default" }) {
  const { theme, systemFamily, isDark } = useTheme();
  const [open, setOpen] = useState(false);
  const btnRef = useRef(null);
  const mode = resolveThemeMeta(theme, systemFamily, isDark);

  const variants = {
    default: cn(
      "flex items-center justify-center size-10 rounded-full",
      "text-text-muted hover:text-text-main",
      open && "bg-surface-2 text-text-main",
      "hover:bg-surface-2 transition-colors"
    ),
    card: cn(
      "flex items-center justify-center size-11 rounded-full",
      "bg-surface/60 hover:bg-surface",
      "border border-border",
      "backdrop-blur-md shadow-sm hover:shadow-[var(--shadow-warm)]",
      "text-text-muted hover:text-brand-500",
      "transition-all group"
    ),
  };

  return (
    <div className={cn("relative", className)} data-theme-picker-root>
      <button
        ref={btnRef}
        onClick={() => setOpen((v) => !v)}
        className={cn(variants[variant])}
        aria-label={translate(mode.label)}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={translate(mode.label)}
        data-theme-mode={theme}
      >
        <ThemeModeIcon
          icon={mode.icon}
          className={cn(
            "text-[22px]",
            variant === "card" && "transition-transform duration-300 group-hover:rotate-12"
          )}
        />
      </button>
      <ThemePickerPanel open={open} onClose={() => setOpen(false)} anchorRef={btnRef} />
    </div>
  );
}

ThemeToggle.propTypes = {
  className: (props, propName) => (props[propName] === undefined || typeof props[propName] === "string" ? null : new Error("className must be a string")),
  variant: (props, propName) => (["default", "card"].includes(props[propName]) ? null : new Error("variant must be default|card")),
};
