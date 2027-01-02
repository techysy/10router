"use client";

import { useState, useEffect } from "react";
import PropTypes from "prop-types";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { cn } from "@/shared/utils/cn";
import { APP_CONFIG, UPDATER_CONFIG } from "@/shared/constants/config";
import { MEDIA_PROVIDER_KINDS } from "@/shared/constants/providers";
import { useCopyToClipboard } from "@/shared/hooks/useCopyToClipboard";
import { copyTextToClipboard } from "@/shared/utils/clipboard";
import { translate, onLocaleChange } from "@/i18n/runtime";
import useSettingsStore from "@/store/settingsStore";
import Button from "./Button";
import Modal, { ConfirmModal } from "./Modal";

// const VISIBLE_MEDIA_KINDS = ["embedding", "image", "imageToText", "tts", "stt", "webSearch", "webFetch", "video", "music"];
const VISIBLE_MEDIA_KINDS = ["embedding", "image", "video", "music", "tts", "stt", "systemone", "rerank"];
// Combined entry: webSearch + webFetch share one page at /dashboard/media-providers/web
const COMBINED_WEB_ITEM = { id: "web", label: "Web Fetch & Search", icon: "travel_explore", href: "/dashboard/media-providers/web" };

const navItems = [
  { href: "/dashboard/endpoint", label: "Endpoint & Key", icon: "api" },
  { href: "/dashboard/providers", label: "Providers", icon: "dns" },
  // { href: "/dashboard/basic-chat", label: "Basic Chat", icon: "chat" }, // Hidden
  { href: "/dashboard/combos", label: "Combo & Vision Adapter", icon: "layers" },
  { href: "/dashboard/optimizer", label: "Smart Routing", icon: "auto_graph", isNew: true },
  // 模型工具作为一级菜单，紧跟智能路由。
  { href: "/dashboard/model-tools", label: "Model Tools", icon: "science", isNew: true },
  { href: "/dashboard/usage", label: "Usage", icon: "bar_chart" },
  { href: "/dashboard/quota", label: "Quota Tracker", icon: "data_usage" },
  // { href: "/dashboard/pxpipe", label: "PXPIPE", icon: "image" },
  { href: "/dashboard/cli-tools", label: "CLI Tools", icon: "terminal" },
];

const debugItems = [
  { href: "/dashboard/console-log", label: "Console Log", icon: "terminal" },
  { href: "/dashboard/translator", label: "Translator", icon: "translate" },
];

// External community entries (anchor, not router Link). Same for every
// install. 2026-11-14 (user): only the chat-group entries (Feishu¹, Discord,
// Telegram) collapse into one accordion row — the social-platform links
// (X / GitHub / About Me) stay as direct rows, labels intentionally English
// (no i18n for platform names).
// 2026-12-23 (user): the second Feishu group is gone, so the slot it held
// now points at the CreditDaddy community group instead.
// 2026-12-23/24 (user): the two Feishu-group entries ("10router" and
// "CreditDaddy") share the custom wireframe Feishu SVG icon (avoiding a
// duplicate paper-plane with Telegram and unifying the Feishu look), and
// omit any "group" / "群" suffix because they already sit inside the
// "Chat groups" accordion. Both links still point at their Feishu invites.
function FeishuIcon({ className }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path d="M8.5 14.5c2 0 4-1.03 5.5-2.8C18 7 20.71 8.41 22 9c-2.75 1.5-1.75 5.81-5.5 9c-2.31 1.96-4.75 2.51-7 2.5c-3.24-.01-6.07-1.62-7.5-2.8V8.5" />
      <path d="M2 8.5c1.38 2 4.05 4.8 7 6.8c2.95 2 6.25 3 8.5 1.7" />
      <path d="M16.8 8.5c-.38-1.15-1.37-3.53-3-5h-8C7.61 5.34 11.5 8 13.5 12" />
    </svg>
  );
}

FeishuIcon.propTypes = {
  className: PropTypes.string,
};

const chatGroupLinks = [
  { label: "10router", icon: "feishu", href: "https://applink.feishu.cn/client/chat/chatter/add_by_link?link_token=629nc6fd-1ce9-4822-8242-239f87f471c3&qr_code=true" },
  { label: "CreditDaddy", icon: "feishu", href: "https://applink.feishu.cn/client/chat/chatter/add_by_link?link_token=481hbb68-39fd-4568-9dfb-9173be3650e6&qr_code=true" },
  { label: "Discord", icon: "forum", href: "https://discord.gg/zDWT6YKav" },
  { label: "Telegram", icon: "send", href: "https://t.me/techysy" },
];

const socialLinks = [
  { label: "X", icon: "alternate_email", href: "https://x.com/techysy_ai" },
  { label: "GitHub", icon: "code", href: "https://github.com/techysy" },
  { label: "About Me", icon: "info", href: "https://shiyangyu.com/about/" },
];

// CreditDaddy — the companion app for AI coding accounts (multi-account
// management + daily credit claiming). It is a separate product from
// 10Router, so the row does NOT navigate away: it opens a short explainer
// first and lets the user jump to the download page on demand.
const CREDITDADDY_URL = "https://github.com/techysy/CreditDaddy/releases/latest";

const systemItems = [
  { href: "/dashboard/proxy-pools", label: "Proxy Pools", icon: "lan" },
  { href: "/dashboard/skills", label: "Skills", icon: "extension" },
  // 云端备份独立模块：provider 配置 / 立即备份 / 恢复 / 记录 / 定时。
  { href: "/dashboard/cloud-backup", label: "Cloud Backup", icon: "cloud_upload" },
];

// Nav row geometry. Both states are the same capsule shape, so the selected row
// reads as a pill lifted off the panel rather than a flat colour swap — that is
// the whole point of the iOS-style sidebar (a rounded "chip" highlight).
//
// The geometry (radius / padding / colours) comes from CSS variables so the
// classic look can be restored in one shot — see the `html.capsule-off` block
// at the end of globals.css and the switch on the Experimental page.
const NAV_ROW =
  "flex items-center gap-3 px-[var(--nav-px)] py-[var(--nav-py)] rounded-[var(--radius-nav)] transition-all group";
const NAV_ROW_ACTIVE =
  "bg-[var(--nav-active-bg)] text-[var(--nav-active-fg)] shadow-[var(--shadow-nav-active)]";
const NAV_ROW_IDLE =
  "text-text-muted hover:bg-[var(--nav-hover-bg)] hover:text-text-main";
// The selected row keeps the brand colour on the icon; the label stays
// high-contrast text so the active item is readable at a glance.
const NAV_ICON_ACTIVE = "material-symbols-outlined text-[18px] text-primary fill-1";
const NAV_ICON_IDLE =
  "material-symbols-outlined text-[18px] group-hover:text-primary transition-colors";
// Shared semantic nav badges: follow --color-{success,warning} mixed with
// --color-text-main for AA contrast across light, warm-glass, dark, and Brutal.
const NAV_BADGE_NEW =
  "shrink-0 inline-flex items-center px-1.5 py-0.5 rounded-[4px] border text-[10px] font-semibold leading-none tracking-wide ui-tone-success";
const NAV_BADGE_UPDATE =
  "shrink-0 inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-[4px] border text-[10px] font-semibold leading-none ui-tone-warning";

export default function Sidebar({ onClose }) {
  const pathname = usePathname();
  const [mediaOpen, setMediaOpen] = useState(false);
  const [communityOpen, setCommunityOpen] = useState(false);
  const [showCreditDaddy, setShowCreditDaddy] = useState(false);
  const [isDisconnected, setIsDisconnected] = useState(false);
  const [updateInfo, setUpdateInfo] = useState(null);
  const [installChannel, setInstallChannel] = useState(null);
  const [staleBuild, setStaleBuild] = useState(null);
  const [showUpdateModal, setShowUpdateModal] = useState(false);
  const [isUpdating, setIsUpdating] = useState(false);
  const [shutdownCountdown, setShutdownCountdown] = useState(0);
  const [enableTranslator, setEnableTranslator] = useState(false);
  // 语言切换时重渲染模块名；该词条来自优化器独立词典，不依赖全局文案观察器。
  const [, setLocaleVersion] = useState(0);
  const { copied, copy } = useCopyToClipboard(2000);

  const INSTALL_CMD = UPDATER_CONFIG.installCmdLatest;

  useEffect(() => onLocaleChange(() => {
    setLocaleVersion((version) => version + 1);
  }), []);

  useEffect(() => {
    useSettingsStore.getState().fetchSettings().then((data) => {
      if (data?.enableTranslator) setEnableTranslator(true);
    });
  }, []);

  // Lazy check for new npm version in background after initial render
  useEffect(() => {
    const timer = setTimeout(() => {
      fetch("/api/version")
        .then(res => res.json())
        .then(data => { if (data.hasUpdate) setUpdateInfo(data); })
        .catch(() => {});
    }, 2500);
    return () => clearTimeout(timer);
  }, []);

  // Detect a leftover server: /api/version reports the version ON DISK
  // (written by the CLI), so a mismatch means this process was started from a
  // previous build — the "white screen after upgrade" case. Reloading or
  // navigating cannot fix it; the process must be restarted.
  useEffect(() => {
    fetch("/api/version", { cache: "no-store" })
      .then(res => res.json())
      .then(data => {
        if (data?.installChannel) setInstallChannel(data.installChannel);
        if (data.diskVersion && data.currentVersion && data.diskVersion !== data.currentVersion) {
          setStaleBuild(data);
        }
      })
      .catch(() => {});
  }, []);

  const isActive = (href) => {
    if (href === "/dashboard/endpoint") {
      return pathname === "/dashboard" || pathname.startsWith("/dashboard/endpoint");
    }
    return pathname.startsWith(href);
  };

  // Open manual update panel (no countdown yet — user must click Copy to trigger shutdown)
  const handleUpdate = () => {
    setShowUpdateModal(false);
    setIsUpdating(true);
  };

  // Triggered by Copy button inside ManualUpdatePanel: copy + countdown + shutdown
  const handleCopyAndShutdown = async () => {
    await copyTextToClipboard(INSTALL_CMD);
    copy(INSTALL_CMD);
    let remaining = UPDATER_CONFIG.shutdownCountdownSec;
    setShutdownCountdown(remaining);
    const timer = setInterval(() => {
      remaining -= 1;
      setShutdownCountdown(remaining);
      if (remaining <= 0) {
        clearInterval(timer);
        fetch("/api/version/shutdown", { method: "POST" }).catch(() => {});
        setIsDisconnected(true);
      }
    }, 1000);
  };

  const handleCancelUpdate = () => {
    setIsUpdating(false);
    setShutdownCountdown(0);
  };

  // Note: legacy updater poll removed. New flow: copy install cmd + shutdown server,
  // user runs the command manually in another terminal.


  return (
    <>
      <aside className="sidebar-panel flex h-full w-72 max-w-[calc(100vw-2.5rem)] flex-col bg-vibrancy backdrop-blur-xl transition-colors duration-300 overflow-hidden">
        {/* No fake macOS traffic lights here on purpose: the desktop build runs
            the dashboard inside a real window that already draws its own
            controls, so a second set of red/yellow/green dots inside the page
            reads as broken window chrome. The capsule panel starts with the
            brand mark instead. */}

        {/* Logo */}
        <div className="px-6 py-4 flex flex-col gap-2">
          <Link href="/dashboard" className="flex items-center gap-3">
            <div className="brand-mark flex items-center justify-center size-9 rounded-[10px] shadow-[var(--shadow-warm)]">
              <span className="material-symbols-outlined text-white text-[20px]">hub</span>
            </div>
            <div className="flex flex-col">
              {/* Wordmark only — deliberately not APP_CONFIG.name, which stays "10Router" everywhere else. */}
              <h1 className="text-lg font-semibold tracking-tight text-text-main">
                10Router Proxy
              </h1>
              <span className="text-xs text-text-muted">v{APP_CONFIG.version}</span>
            </div>
          </Link>
          {staleBuild && (
            <div className="flex flex-col gap-1 rounded p-1.5 -m-1 bg-amber-500/10 border border-amber-500/40">
              <span className="text-xs font-semibold text-amber-700 dark:text-amber-500">
                {translate("Installed version ${disk} differs from the running build ${current}.")
                  .replace("${disk}", staleBuild.diskVersion)
                  .replace("${current}", staleBuild.currentVersion)}
              </span>
              <span className="text-[11px] text-text-muted">
                {translate("Quit and reopen 10router, then refresh this page.")}
              </span>
            </div>
          )}
          {updateInfo && (
            <div className="flex flex-col gap-1.5 rounded p-1 -m-1">
              <span className="inline-flex flex-wrap items-center gap-1 text-xs font-semibold text-green-600 dark:text-amber-500">
                <span className="material-symbols-outlined text-[14px] leading-none shrink-0" aria-hidden="true">
                  arrow_upward
                </span>
                <span>{translate("New version available:")} v{updateInfo.latestVersion}</span>
              </span>
              {updateInfo.installChannel === "fpk" ? (
                /* fpk: guide the user to the embedded Management Panel tab inside Console
                   instead of sending them to download the .fpk from Releases manually. */
                <Link
                  href="/dashboard/console-log?tab=panel"
                  onClick={onClose}
                  className="px-2 py-1.5 rounded bg-green-600 hover:bg-green-700 dark:bg-amber-500 dark:hover:bg-amber-600 text-white text-[11px] font-semibold transition-colors text-center"
                >
                  {translate("Go to Console to update")}
                </Link>
              ) : updateInfo.installChannel === "desktop" ? (
                /* desktop: npm install commands don't apply — the update ships as a
                   desktop installer attached to the matching GitHub release. */
                <a
                  href={updateInfo.releaseUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="px-2 py-1.5 rounded bg-green-600 hover:bg-green-700 dark:bg-amber-500 dark:hover:bg-amber-600 text-white text-[11px] font-semibold transition-colors text-center"
                >
                  {translate("Get the installer from Releases")}
                </a>
              ) : (
                <div className="flex items-center gap-2">
                  <button
                    onClick={() => setShowUpdateModal(true)}
                    className="px-2 py-1 rounded bg-green-600 hover:bg-green-700 dark:bg-amber-500 dark:hover:bg-amber-600 text-white text-[11px] font-semibold transition-colors cursor-pointer"
                  >
                    {translate("Update now")}
                  </button>
                  <button
                    onClick={() => copy(INSTALL_CMD)}
                    title={translate("Copy install command")}
                    className="flex-1 text-left hover:opacity-80 transition-opacity cursor-pointer min-w-0"
                  >
                    <code className="block text-[10px] text-green-600/80 dark:text-amber-400/70 font-mono truncate">
                      {copied ? "✓ " + translate("copied!") : INSTALL_CMD}
                    </code>
                  </button>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Navigation */}
        <nav className="flex-1 px-4 py-2 space-y-0.5 overflow-y-auto custom-scrollbar">
          {navItems.map((item) => (
            <Link
              key={item.href}
              href={item.href}
              onClick={onClose}
              className={cn(
                NAV_ROW,
                isActive(item.href) ? NAV_ROW_ACTIVE : NAV_ROW_IDLE
              )}
            >
              <span className={cn(isActive(item.href) ? NAV_ICON_ACTIVE : NAV_ICON_IDLE)}>
                {item.icon}
              </span>
              <span className="text-sm font-medium truncate">{item.href === "/dashboard/optimizer" ? translate(item.label, "optimizer") : item.href === "/dashboard/model-tools" ? translate(item.label, "model-tools") : item.label}</span>
              {item.isNew && (
                <span className={cn(NAV_BADGE_NEW, "ml-auto")}>NEW</span>
              )}
            </Link>
          ))}

          {/* System section */}
          <div className="pt-3 mt-2 space-y-0.5">
            <p className="px-4 text-xs font-semibold text-text-muted/60 uppercase tracking-wider mb-2">
              System
            </p>

            {/* Media Providers accordion */}
            <button
              onClick={() => setMediaOpen((v) => !v)}
              className={cn(
                NAV_ROW,
                "w-full",
                pathname.startsWith("/dashboard/media-providers")
                  ? NAV_ROW_ACTIVE
                  : NAV_ROW_IDLE
              )}
            >
              <span
                className={cn(
                  pathname.startsWith("/dashboard/media-providers")
                    ? NAV_ICON_ACTIVE
                    : NAV_ICON_IDLE
                )}
              >
                perm_media
              </span>
              <span className="text-sm font-medium flex-1 min-w-0 truncate text-left">Media Providers</span>
              {MEDIA_PROVIDER_KINDS.some((k) => VISIBLE_MEDIA_KINDS.includes(k.id) && k.isNew) && (
                <span className={NAV_BADGE_NEW}>NEW</span>
              )}
              <span className="material-symbols-outlined text-[14px] transition-transform" style={{ transform: mediaOpen ? "rotate(180deg)" : "rotate(0deg)" }}>
                expand_more
              </span>
            </button>
            {mediaOpen && (
              <div className="pl-4">
                {MEDIA_PROVIDER_KINDS.filter((k) => VISIBLE_MEDIA_KINDS.includes(k.id)).map((kind) => (
                  <Link
                    key={kind.id}
                    href={`/dashboard/media-providers/${kind.id}`}
                    onClick={onClose}
                    className={cn(
                      NAV_ROW,
                      "px-4",
                      pathname.startsWith(`/dashboard/media-providers/${kind.id}`)
                        ? NAV_ROW_ACTIVE
                        : NAV_ROW_IDLE
                    )}
                  >
                    <span
                      className={cn(
                        "material-symbols-outlined text-[16px]",
                        pathname.startsWith(`/dashboard/media-providers/${kind.id}`)
                          ? "text-primary fill-1"
                          : "group-hover:text-primary transition-colors"
                      )}
                    >
                      {kind.icon}
                    </span>
                    <span className="text-sm">{kind.label}</span>
                    {kind.isNew && (
                      <span className={cn(NAV_BADGE_NEW, "ml-auto")}>NEW</span>
                    )}
                  </Link>
                ))}
                <Link
                  key={COMBINED_WEB_ITEM.id}
                  href={COMBINED_WEB_ITEM.href}
                  onClick={onClose}
                  className={cn(
                    NAV_ROW,
                    "px-4",
                    pathname.startsWith(COMBINED_WEB_ITEM.href)
                      ? NAV_ROW_ACTIVE
                      : NAV_ROW_IDLE
                  )}
                >
                  <span
                    className={cn(
                      "material-symbols-outlined text-[16px]",
                      pathname.startsWith(COMBINED_WEB_ITEM.href)
                        ? "text-primary fill-1"
                        : "group-hover:text-primary transition-colors"
                    )}
                  >
                    {COMBINED_WEB_ITEM.icon}
                  </span>
                  <span className="text-sm">{COMBINED_WEB_ITEM.label}</span>
                </Link>
              </div>
            )}

            {systemItems.map((item) => (
              <Link
                key={item.href}
                href={item.href}
                onClick={onClose}
                className={cn(
                  NAV_ROW,
                  isActive(item.href) ? NAV_ROW_ACTIVE : NAV_ROW_IDLE
                )}
              >
                <span className={cn(isActive(item.href) ? NAV_ICON_ACTIVE : NAV_ICON_IDLE)}>
                  {item.icon}
                </span>
                <span className="text-sm font-medium">{item.label}</span>
              </Link>
            ))}

            {/* Debug items (inside System section, before Settings) */}
            {debugItems.map((item) => {
              const show = item.href !== "/dashboard/translator" || enableTranslator;
              const isFnosConsole = item.href === "/dashboard/console-log" && installChannel === "fpk";
              const showPanelUpdateDot = isFnosConsole && updateInfo?.hasUpdate;
              const itemLabel = isFnosConsole ? "Console" : item.label;
              return show ? (
                <Link
                  key={item.href}
                  href={item.href}
                  onClick={onClose}
                  className={cn(
                    NAV_ROW,
                    isActive(item.href) ? NAV_ROW_ACTIVE : NAV_ROW_IDLE
                  )}
                >
                  <span className={cn(isActive(item.href) ? NAV_ICON_ACTIVE : NAV_ICON_IDLE)}>
                    {item.icon}
                  </span>
                  <span className="text-sm font-medium truncate">{itemLabel}</span>
                  {isFnosConsole && (
                    showPanelUpdateDot ? (
                      <span className={cn(NAV_BADGE_UPDATE, "ml-auto")}>
                        <span className="material-symbols-outlined text-[12px] leading-none" aria-hidden="true">
                          arrow_upward
                        </span>
                        {translate("Update")}
                      </span>
                    ) : (
                      <span className={cn(NAV_BADGE_NEW, "ml-auto")}>
                        NEW
                      </span>
                    )
                  )}
                </Link>
              ) : null;
            })}

            {/* Experimental — beta toggles that act on provider accounts */}
            <Link
              href="/dashboard/experimental"
              onClick={onClose}
              className={cn(
                NAV_ROW,
                isActive("/dashboard/experimental") ? NAV_ROW_ACTIVE : NAV_ROW_IDLE
              )}
            >
              <span
                className={cn(
                  isActive("/dashboard/experimental") ? NAV_ICON_ACTIVE : NAV_ICON_IDLE
                )}
              >
                science
              </span>
              <span className="text-sm font-medium">Experimental</span>
            </Link>

            {/* Settings */}
            <Link
              href="/dashboard/profile"
              onClick={onClose}
              className={cn(
                NAV_ROW,
                isActive("/dashboard/profile") ? NAV_ROW_ACTIVE : NAV_ROW_IDLE
              )}
            >
              <span className={cn(isActive("/dashboard/profile") ? NAV_ICON_ACTIVE : NAV_ICON_IDLE)}>
                settings
              </span>
              <span className="text-sm font-medium">Settings</span>
            </Link>
            {/* Community — section title stays; only the chat-group entries
                collapse into one accordion row beneath it (2026-11-14 user),
                social-platform links remain direct rows. All external,
                anchor tags (new tab). */}
            <div className="pt-3 mt-2 space-y-0.5">
              <p className="px-4 text-xs font-semibold text-text-muted/60 uppercase tracking-wider mb-2">
                {translate("Community")}
              </p>
              <button
                onClick={() => setCommunityOpen((v) => !v)}
                className={cn(NAV_ROW, "w-full", NAV_ROW_IDLE)}
              >
                <span className={NAV_ICON_IDLE}>
                  groups
                </span>
                <span className="text-sm font-medium flex-1 text-left">{translate("Chat groups")}</span>
                <span className="material-symbols-outlined text-[14px] transition-transform" style={{ transform: communityOpen ? "rotate(180deg)" : "rotate(0deg)" }}>
                  expand_more
                </span>
              </button>
              {communityOpen && (
                <div className="pl-4">
                  {chatGroupLinks.map((item) => (
                    <a
                      key={item.href}
                      href={item.href}
                      target="_blank"
                      rel="noopener noreferrer"
                      onClick={onClose}
                      className={cn(NAV_ROW, "px-4", NAV_ROW_IDLE)}
                    >
                      {item.icon === "feishu" ? (
                        <FeishuIcon className="w-4 h-4 shrink-0 group-hover:text-primary transition-colors" />
                      ) : (
                        <span className="material-symbols-outlined text-[16px] group-hover:text-primary transition-colors">
                          {item.icon}
                        </span>
                      )}
                      <span className="text-sm">{translate(item.label)}</span>
                    </a>
                  ))}
                </div>
              )}
              {socialLinks.map((item) => (
                <a
                  key={item.href}
                  href={item.href}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={onClose}
                  className={cn(NAV_ROW, NAV_ROW_IDLE)}
                >
                  <span className="material-symbols-outlined text-[18px] group-hover:text-primary transition-colors">
                    {item.icon}
                  </span>
                  <span className="text-sm font-medium">{translate(item.label)}</span>
                </a>
              ))}
              {/* CreditDaddy — companion app, not part of 10Router. Opens an
                  explainer first; the jump to the download is on demand. */}
              <button
                onClick={() => setShowCreditDaddy(true)}
                className={cn(NAV_ROW, "w-full", NAV_ROW_IDLE)}
              >
                <span className="material-symbols-outlined text-[18px] group-hover:text-primary transition-colors">
                  redeem
                </span>
                <span className="text-sm font-medium">{translate("CreditDaddy")}</span>
              </button>
            </div>

          </div>
        </nav>

      </aside>

      {/* CreditDaddy explainer — the companion app is a separate product, so
          the row explains it first and leaves the jump to the user. */}
      <Modal
        isOpen={showCreditDaddy}
        onClose={() => setShowCreditDaddy(false)}
        title={translate("About CreditDaddy")}
        size="sm"
        footer={
          <>
            <Button variant="secondary" onClick={() => setShowCreditDaddy(false)}>
              {translate("Close")}
            </Button>
            <a
              href={CREDITDADDY_URL}
              target="_blank"
              rel="noopener noreferrer"
              onClick={() => setShowCreditDaddy(false)}
              className="inline-flex items-center justify-center gap-2 h-9 px-4 text-sm font-semibold rounded-[10px] bg-brand-500 hover:bg-brand-600 text-white shadow-sm transition-colors"
            >
              {translate("Open CreditDaddy")}
            </a>
          </>
        }
      >
        <p className="text-sm leading-relaxed text-text-muted">
          {translate("CreditDaddy is a companion app for AI coding accounts: multi-account management and daily credit claiming.")}
        </p>
      </Modal>

      {/* Update Confirmation Modal */}
      <ConfirmModal
        isOpen={showUpdateModal}
        onClose={() => setShowUpdateModal(false)}
        onConfirm={handleUpdate}
        title={translate("Update 10Router")}
        message={translate("Show install command for v${version}? You can copy it and shutdown to install manually.").replace("${version}", updateInfo?.latestVersion || "")}
        confirmText={translate("Show Command")}
        cancelText={translate("Cancel")}
        variant="primary"
      />

      {/* Disconnected / Updating Overlay */}
      {(isDisconnected || isUpdating) && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 backdrop-blur-sm p-6">
          {isUpdating ? (
            <ManualUpdatePanel
              latestVersion={updateInfo?.latestVersion}
              installCmd={INSTALL_CMD}
              copied={copied}
              onCopyAndShutdown={handleCopyAndShutdown}
              onCancel={handleCancelUpdate}
              countdown={shutdownCountdown}
              isDisconnected={isDisconnected}
            />
          ) : (
            <div className="text-center p-8">
              <div className="flex items-center justify-center size-16 rounded-full bg-red-500/20 text-red-500 mx-auto mb-4">
                <span className="material-symbols-outlined text-[32px]">power_off</span>
              </div>
              <h2 className="text-xl font-semibold text-white mb-2">{translate("Server Disconnected")}</h2>
              <p className="text-text-muted mb-6">{translate("The proxy server has been stopped.")}</p>
              <Button variant="secondary" onClick={() => globalThis.location.reload()}>
                {translate("Reload Page")}
              </Button>
            </div>
          )}
        </div>
      )}
    </>
  );
}

Sidebar.propTypes = {
  onClose: PropTypes.func,
};

function ManualUpdatePanel({ latestVersion, installCmd, copied, onCopyAndShutdown, onCancel, countdown, isDisconnected }) {
  const isCountingDown = countdown > 0;
  return (
    <div className="w-full max-w-lg rounded-xl bg-neutral-900/95 border border-white/10 p-6 text-white">
      <div className="flex items-center gap-3 mb-4">
        <div className="flex items-center justify-center size-11 rounded-full bg-amber-500/20 text-amber-400">
          <span className="material-symbols-outlined text-[24px]">content_copy</span>
        </div>
        <div>
          <h2 className="text-lg font-semibold">{translate("Update 10Router")}{latestVersion ? ` v${latestVersion}` : ""}</h2>
          <p className="text-xs text-white/60">
            {isDisconnected
              ? translate("Server stopped. Paste the command into a terminal to install.")
              : isCountingDown
                ? translate("Command copied. Server will stop in {s}s...").replace("{s}", String(countdown))
                : translate("Click the button below to copy the install command and shutdown.")}
          </p>
        </div>
      </div>

      <p className="text-sm text-white/80 mb-2">{translate("Install command:")}</p>
      <div className="w-full px-3 py-2 rounded bg-white/5 mb-4">
        <code className="text-xs font-mono text-amber-400 break-all">{installCmd}</code>
      </div>

      <ol className="text-xs text-white/70 space-y-1 list-decimal list-inside mb-4">
        <li>{translate("Click Copy & Shutdown below.")}</li>
        <li>{translate("Paste the command into your terminal and press Enter.")}</li>
        <li>{translate("Run 10router again after install.")}</li>
      </ol>

      {isDisconnected ? (
        <Button variant="secondary" fullWidth onClick={() => globalThis.location.reload()}>
          {translate("Reload Page")}
        </Button>
      ) : (
        <div className="flex gap-2">
          <Button
            variant="secondary"
            onClick={onCancel}
            disabled={isCountingDown}
            className="whitespace-nowrap shrink-0"
          >
            {translate("Cancel")}
          </Button>
          <Button variant="primary" fullWidth onClick={onCopyAndShutdown} disabled={isCountingDown}>
            {copied
              ? translate("✓ Copied — shutting down...")
              : isCountingDown
                ? translate("Shutting down in {s}s").replace("{s}", String(countdown))
                : translate("Copy & Shutdown")}
          </Button>
        </div>
      )}
    </div>
  );
}

ManualUpdatePanel.propTypes = {
  latestVersion: PropTypes.string,
  installCmd: PropTypes.string.isRequired,
  copied: PropTypes.bool,
  onCopyAndShutdown: PropTypes.func.isRequired,
  onCancel: PropTypes.func.isRequired,
  countdown: PropTypes.number,
  isDisconnected: PropTypes.bool,
};
