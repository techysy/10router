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
const DRACULA_BAT_ICON = "dracula_bat";
const BRUTAL_BOLT_ICON = "brutal_bolt";

// 经典展翅蝙蝠线框轮廓（双耳、高翼肩、三段弧形翼膜与尖尾），避开与
// dark_mode 月亮图标的语义混淆。线条风格参考 Sidebar.js 的 FeishuIcon /
// QuotaPackBar.js 的 CreditIcon，与 22px Material Symbols Outlined 对齐。
function DraculaBatIcon({ className }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path d="M12 18.5L10.3 15.2c-1.5-.3-2.8.2-3.8 1.5-.2-2-1.2-3.2-3.1-3.4-.3-1.9-1-3.4-2.2-4.6 3.1-1.6 5.9-1.5 8.1.3l.3-2.9L11.2 8.2h1.6l1.6-2.1.3 2.9c2.2-1.8 5-1.9 8.1-.3-1.2 1.2-1.9 2.7-2.2 4.6-1.9.2-2.9 1.4-3.1 3.4-1-1.3-2.3-1.8-3.8-1.5L12 18.5z" />
    </svg>
  );
}

DraculaBatIcon.propTypes = {
  className: (props, propName) => (props[propName] === undefined || typeof props[propName] === "string" ? null : new Error("className must be a string")),
};

// 狂野派（Neo-Brutalism）锐角闪电线框图标：180° 中心对称折线 + miter 硬角，
// 替代泛用的 palette 调色板占位图标，与 22px Material Symbols Outlined 对齐。
function BrutalBoltIcon({ className }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="square"
      strokeLinejoin="miter"
      strokeMiterlimit="6"
      className={className}
      aria-hidden="true"
    >
      <path d="M13.5 2.5L4.5 13.5h6.5L10.5 21.5l9-11h-6.5z" />
    </svg>
  );
}

BrutalBoltIcon.propTypes = {
  className: (props, propName) => (props[propName] === undefined || typeof props[propName] === "string" ? null : new Error("className must be a string")),
};

export function ThemeModeIcon({ icon, className }) {
  if (icon === DRACULA_BAT_ICON) {
    return <DraculaBatIcon className={cn("inline-block size-[1em] shrink-0", className)} />;
  }
  if (icon === BRUTAL_BOLT_ICON) {
    return <BrutalBoltIcon className={cn("inline-block size-[1em] shrink-0", className)} />;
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
  brutal:      { icon: BRUTAL_BOLT_ICON, label: "Theme: brutal" },
  gruvbox:     { icon: "forest",     label: "Theme: gruvbox" },
  nord:        { icon: "ac_unit",    label: "Theme: nord" },
  dracula:     { icon: DRACULA_BAT_ICON, label: "Theme: dracula" },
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
