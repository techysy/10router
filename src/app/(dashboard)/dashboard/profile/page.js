"use client";

import { useState, useEffect, useRef, useCallback } from "react";
import Link from "next/link";
import { Card, Button, Toggle, Input } from "@/shared/components";
import SegmentedTabs from "@/shared/components/SegmentedTabs";
import Modal, { ConfirmModal } from "@/shared/components/Modal";
import { SECURITY_STATUS_CHANGED } from "@/shared/components/SecurityBanner";
import SecurityCard from "./SecurityCard";
import LanguageSwitcher from "@/shared/components/LanguageSwitcher";
import { useTheme } from "@/shared/hooks/useTheme";
import { cn } from "@/shared/utils/cn";
import { APP_CONFIG } from "@/shared/constants/config";
import { LOCALE_COOKIE, normalizeLocale } from "@/i18n/config";
import { LOCALE_FLAGS } from "@/shared/constants/locales";
import { isRegionalCurrencyEnabled } from "@/shared/utils/currency";
import { isCompactUnitsEnabled } from "@/shared/utils/compactNumber";
import { copyTextToClipboard } from "@/shared/utils/clipboard";
import { translate } from "@/i18n/runtime";
import { RoutingStrategySelect } from "@/shared/components/RoutingStrategySelect";
import { SESSION_ROUND_ROBIN } from "open-sse/config/routingStrategies.js";
import { MODE_META, ThemeModeIcon, resolveThemeMeta } from "@/shared/components/ThemeToggle";
import ThemePickerPanel from "@/shared/components/ThemePicker";

const PROFILE_TABS = [
  { value: "general", label: "General", icon: "tune" },
  { value: "security", label: "Security & Login", icon: "shield" },
];
const PROFILE_TAB_IDS = new Set(PROFILE_TABS.map((tab) => tab.value));

function getLocaleFromCookie() {
  if (typeof document === "undefined") return "en";
  const cookie = document.cookie
    .split(";")
    .find((c) => c.trim().startsWith(`${LOCALE_COOKIE}=`));
  const value = cookie ? decodeURIComponent(cookie.split("=")[1]) : "en";
  return normalizeLocale(value);
}

export default function ProfilePage() {
  const { theme, setTheme, isDark, systemFamily } = useTheme();
  const [activeTab, setActiveTab] = useState("general");
  const [locale, setLocale] = useState(() => getLocaleFromCookie());
  const [regional, setRegional] = useState(true);
  const [compactUnits, setCompactUnits] = useState(true);
  const [langOpen, setLangOpen] = useState(false);
  const [themePickerOpen, setThemePickerOpen] = useState(false);
  const themeAnchorRef = useRef(null);
  const [shutdownOpen, setShutdownOpen] = useState(false);
  // Turning the login check off is a one-click way to publish every provider and
  // credential to anyone who can route to this port (issue #9, item 4), so it
  // goes through a confirmation the way "require API key" already does.
  const [loginOffConfirmOpen, setLoginOffConfirmOpen] = useState(false);
  const [bannerHideConfirmOpen, setBannerHideConfirmOpen] = useState(false);
  // Turning the log-in check on without a password of your own (issue #33): set
  // one here and enable the check in the same request.
  const [loginOnPassword, setLoginOnPassword] = useState({ open: false, value: "", confirm: "", error: "", loading: false });
  const [updateCheckStatus, setUpdateCheckStatus] = useState({ loading: false, message: "", type: "" });
  // Last explicit check's result (only what the desktop-shell handoff needs):
  // hasUpdate + which install channel this server was launched by.
  const [updateInfo, setUpdateInfo] = useState(null);
  const [shellNotifyStatus, setShellNotifyStatus] = useState({ loading: false, message: "", type: "" });
  const [isShuttingDown, setIsShuttingDown] = useState(false);
  const [settings, setSettings] = useState({ fallbackStrategy: "fill-first" });
  const [loading, setLoading] = useState(true);
  const [passwords, setPasswords] = useState({ current: "", new: "", confirm: "" });
  const [passStatus, setPassStatus] = useState({ type: "", message: "" });
  const [passLoading, setPassLoading] = useState(false);
  const [dbLoading, setDbLoading] = useState(false);
  const [dbStatus, setDbStatus] = useState({ type: "", message: "" });
  const [dbAuth, setDbAuth] = useState({ open: false, mode: "", password: "" });
  const pendingImportRef = useRef(null);
  const [oidcForm, setOidcForm] = useState({
    authMode: "password",
    oidcIssuerUrl: "",
    oidcClientId: "",
    oidcScopes: "openid profile email",
    oidcLoginLabel: "Sign in with OIDC",
  });
  const [oidcClientSecret, setOidcClientSecret] = useState("");
  const [oidcStatus, setOidcStatus] = useState({ type: "", message: "" });
  const [oidcLoading, setOidcLoading] = useState(false);
  const [oidcTestLoading, setOidcTestLoading] = useState(false);
  const [oidcTestStatus, setOidcTestStatus] = useState({ type: "", message: "" });
  const [oidcExpanded, setOidcExpanded] = useState(false);

  const origin = typeof window !== "undefined" ? window.location.origin : "";
  const oidcRedirectUri = origin ? `${origin}/api/auth/oidc/callback` : "/api/auth/oidc/callback";
  const samlAcsUrl = origin ? `${origin}/api/auth/saml/acs` : "/api/auth/saml/acs";
  const samlMetadataUrl = origin ? `${origin}/api/auth/saml/metadata` : "/api/auth/saml/metadata";
  
  // SAML State
  const [ssoTypeTab, setSsoTypeTab] = useState("saml");
  const [samlForm, setSamlForm] = useState({
    samlEntryPoint: "",
    samlIssuer: "urn:10router:sp",
    samlCert: "",
    samlLoginLabel: "Sign in with SAML SSO",
    samlAttributeEmail: "email",
    samlAttributeName: "name",
  });
  const [samlStatus, setSamlStatus] = useState({ type: "", message: "" });
  const [samlLoading, setSamlLoading] = useState(false);
  const [samlTestLoading, setSamlTestLoading] = useState(false);
  const [samlTestStatus, setSamlTestStatus] = useState({ type: "", message: "" });
  const [showSamlGuide, setShowSamlGuide] = useState(false);
  const idpMetadataFileRef = useRef(null);
  const certFileRef = useRef(null);

  const importFileRef = useRef(null);
  const usageImportFileRef = useRef(null);
  const pendingUsageImportRef = useRef(null);
  const [usageImportStatus, setUsageImportStatus] = useState({ type: "", message: "" });
  const [usageImportLoading, setUsageImportLoading] = useState(false);
  const [proxyForm, setProxyForm] = useState({
    outboundProxyEnabled: false,
    outboundProxyUrl: "",
    outboundNoProxy: "",
  });
  const [proxyStatus, setProxyStatus] = useState({ type: "", message: "" });
  const [proxyLoading, setProxyLoading] = useState(false);
  const [proxyTestLoading, setProxyTestLoading] = useState(false);
  const [promptTokenLimitInput, setPromptTokenLimitInput] = useState("");
  const [promptTokenLimitStatus, setPromptTokenLimitStatus] = useState({ type: "", message: "" });
  const [promptTokenLimitLoading, setPromptTokenLimitLoading] = useState(false);

  const changeTab = useCallback((nextTab) => {
    const resolved = PROFILE_TAB_IDS.has(nextTab) ? nextTab : "general";
    setActiveTab(resolved);
    if (typeof window === "undefined") return;
    const params = new URLSearchParams(window.location.search);
    params.set("tab", resolved);
    const query = params.toString();
    window.history.replaceState(null, "", `${window.location.pathname}${query ? `?${query}` : ""}`);
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const syncFromUrl = () => {
      const tab = new URLSearchParams(window.location.search).get("tab");
      setActiveTab(tab && PROFILE_TAB_IDS.has(tab) ? tab : "general");
    };
    const timer = window.setTimeout(syncFromUrl, 0);
    window.addEventListener("popstate", syncFromUrl);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("popstate", syncFromUrl);
    };
  }, []);

  const [isRemoteHost, setIsRemoteHost] = useState(false);
  useEffect(() => {
    let active = true;
    Promise.resolve().then(() => {
      if (active && typeof window !== "undefined") {
        setIsRemoteHost(!["localhost", "127.0.0.1", "::1"].includes(window.location.hostname));
      }
    });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    let active = true;
    Promise.resolve().then(() => {
      if (!active) return;
      setLocale(getLocaleFromCookie());
      setRegional(isRegionalCurrencyEnabled());
      setCompactUnits(isCompactUnitsEnabled());
    });
    return () => {
      active = false;
    };
  }, [langOpen]);

  const toggleCurrency = () => {
    const next = !isRegionalCurrencyEnabled();
    if (typeof localStorage !== "undefined") {
      localStorage.setItem("useRegionalCurrency", next ? "1" : "0");
    }
    setRegional(next);
  };

  const toggleCompactUnits = () => {
    const next = !isCompactUnitsEnabled();
    if (typeof localStorage !== "undefined") {
      localStorage.setItem("compactUnits", next ? "1" : "0");
    }
    setCompactUnits(next);
  };

  const toggleShowCommunityProviders = async () => {
    // Default is SHOWN; toggling hides/shows. Flip the stored flag.
    const next = settings.showCommunityProviders === false;
    try {
      const res = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ showCommunityProviders: next }),
      });
      const data = await res.json();
      if (res.ok) {
        setSettings((prev) => ({ ...prev, ...data }));
      }
    } catch (error) {
      console.log("Error toggling show-community-providers:", error);
    }
  };

  useEffect(() => {
    fetch("/api/settings")
      .then((res) => res.json())
      .then((data) => {
        setSettings(data);
        setOidcForm({
          authMode: data?.authMode || "password",
          oidcIssuerUrl: data?.oidcIssuerUrl || "",
          oidcClientId: data?.oidcClientId || "",
          oidcScopes: data?.oidcScopes || "openid profile email",
          oidcLoginLabel: data?.oidcLoginLabel || "Sign in with OIDC",
        });
        setOidcClientSecret("");
        setSsoTypeTab(data?.ssoType || "saml");
        setSamlForm({
          samlEntryPoint: data?.samlEntryPoint || "",
          samlIssuer: data?.samlIssuer || "urn:10router:sp",
          samlCert: data?.samlCert || "",
          samlLoginLabel: data?.samlLoginLabel || "Sign in with SAML SSO",
          samlAttributeEmail: data?.samlAttributeEmail || "email",
          samlAttributeName: data?.samlAttributeName || "name",
        });
        if (
          data?.authMode === "sso" ||
          data?.authMode === "saml" ||
          data?.authMode === "oidc" ||
          data?.authMode === "both"
        ) {
          setOidcExpanded(true);
        }
        setProxyForm({
          outboundProxyEnabled: data?.outboundProxyEnabled === true,
          outboundProxyUrl: data?.outboundProxyUrl || "",
          outboundNoProxy: data?.outboundNoProxy || "",
        });
        setPromptTokenLimitInput(
          typeof data?.promptTokenHardLimit === "number" ? String(data.promptTokenHardLimit) : ""
        );
        setLoading(false);
      })
      .catch((err) => {
        console.error("Failed to fetch settings:", err);
        setLoading(false);
      });
  }, []);

  const savePromptTokenHardLimit = async (e) => {
    if (e?.preventDefault) e.preventDefault();
    setPromptTokenLimitStatus({ type: "", message: "" });
    const raw = String(promptTokenLimitInput ?? "").trim();
    let nextValue = null;
    if (raw !== "") {
      if (!/^\d+$/.test(raw)) {
        setPromptTokenLimitStatus({
          type: "error",
          message: translate("Enter a non-negative integer, 0 to disable, or leave blank for auto"),
        });
        return;
      }
      const parsed = Number(raw);
      if (!Number.isSafeInteger(parsed) || parsed < 0) {
        setPromptTokenLimitStatus({
          type: "error",
          message: translate("Enter a non-negative integer, 0 to disable, or leave blank for auto"),
        });
        return;
      }
      nextValue = parsed;
    }
    setPromptTokenLimitLoading(true);
    try {
      const res = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ promptTokenHardLimit: nextValue }),
      });
      const data = await res.json();
      if (res.ok) {
        setSettings((prev) => ({ ...prev, ...data }));
        setPromptTokenLimitInput(
          typeof data?.promptTokenHardLimit === "number" ? String(data.promptTokenHardLimit) : ""
        );
        setPromptTokenLimitStatus({
          type: "success",
          message: nextValue === null
            ? translate("Prompt token hard limit reset to auto")
            : nextValue === 0
              ? translate("Prompt token hard limit disabled")
              : translate("Prompt token hard limit saved"),
        });
      } else {
        setPromptTokenLimitStatus({
          type: "error",
          message: data?.error || translate("Failed to save prompt token hard limit"),
        });
      }
    } catch {
      setPromptTokenLimitStatus({ type: "error", message: translate("An error occurred") });
    } finally {
      setPromptTokenLimitLoading(false);
    }
  };

  const updateOutboundProxy = async (e) => {
    e.preventDefault();
    if (settings.outboundProxyEnabled !== true) return;
    setProxyLoading(true);
    setProxyStatus({ type: "", message: "" });

    try {
      const res = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          outboundProxyUrl: proxyForm.outboundProxyUrl,
          outboundNoProxy: proxyForm.outboundNoProxy,
        }),
      });

      const data = await res.json();
      if (res.ok) {
        setSettings((prev) => ({ ...prev, ...data }));
        setProxyStatus({ type: "success", message: "Proxy settings applied" });
      } else {
        setProxyStatus({ type: "error", message: data.error || "Failed to update proxy settings" });
      }
    } catch (err) {
      setProxyStatus({ type: "error", message: "An error occurred" });
    } finally {
      setProxyLoading(false);
    }
  };

  const testOutboundProxy = async () => {
    if (settings.outboundProxyEnabled !== true) return;

    const proxyUrl = (proxyForm.outboundProxyUrl || "").trim();
    if (!proxyUrl) {
      setProxyStatus({ type: "error", message: "Please enter a Proxy URL to test" });
      return;
    }

    setProxyTestLoading(true);
    setProxyStatus({ type: "", message: "" });

    try {
      const res = await fetch("/api/settings/proxy-test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ proxyUrl }),
      });

      const data = await res.json();
      if (res.ok && data?.ok) {
        setProxyStatus({
          type: "success",
          message: `Proxy test OK (${data.status}) in ${data.elapsedMs}ms`,
        });
      } else {
        setProxyStatus({
          type: "error",
          message: data?.error || "Proxy test failed",
        });
      }
    } catch (err) {
      setProxyStatus({ type: "error", message: "An error occurred" });
    } finally {
      setProxyTestLoading(false);
    }
  };

  const updateOutboundProxyEnabled = async (outboundProxyEnabled) => {
    setProxyLoading(true);
    setProxyStatus({ type: "", message: "" });

    try {
      const res = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ outboundProxyEnabled }),
      });

      const data = await res.json();
      if (res.ok) {
        setSettings((prev) => ({ ...prev, ...data }));
        setProxyForm((prev) => ({ ...prev, outboundProxyEnabled: data?.outboundProxyEnabled === true }));
        setProxyStatus({
          type: "success",
          message: outboundProxyEnabled ? "Proxy enabled" : "Proxy disabled",
        });
      } else {
        setProxyStatus({ type: "error", message: data.error || "Failed to update proxy settings" });
      }
    } catch (err) {
      setProxyStatus({ type: "error", message: "An error occurred" });
    } finally {
      setProxyLoading(false);
    }
  };

  const handlePasswordChange = async (e) => {
    e.preventDefault();
    if (!passwords.new.trim()) {
      setPassStatus({ type: "error", message: translate("Password cannot be empty") });
      return;
    }
    if (passwords.new !== passwords.confirm) {
      setPassStatus({ type: "error", message: "Passwords do not match" });
      return;
    }

    setPassLoading(true);
    setPassStatus({ type: "", message: "" });

    try {
      const res = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          currentPassword: passwords.current,
          newPassword: passwords.new,
        }),
      });

      const data = await res.json();

      if (res.ok) {
        setPassStatus({ type: "success", message: "Password updated successfully" });
        setPasswords({ current: "", new: "", confirm: "" });
        setSettings((prev) => ({ ...prev, hasPassword: true }));
        window.dispatchEvent(new Event(SECURITY_STATUS_CHANGED));
      } else {
        setPassStatus({ type: "error", message: data.error || "Failed to update password" });
      }
    } catch (err) {
      setPassStatus({ type: "error", message: "An error occurred" });
    } finally {
      setPassLoading(false);
    }
  };

  const updateFallbackStrategy = async (strategy) => {
    try {
      const res = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ fallbackStrategy: strategy }),
      });
      if (res.ok) {
        setSettings(prev => ({ ...prev, fallbackStrategy: strategy }));
      }
    } catch (err) {
      console.error("Failed to update settings:", err);
    }
  };

  const updateComboStrategy = async (strategy) => {
    try {
      const res = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ comboStrategy: strategy }),
      });
      if (res.ok) {
        setSettings(prev => ({ ...prev, comboStrategy: strategy }));
      }
    } catch (err) {
      console.error("Failed to update combo strategy:", err);
    }
  };

  const updateStickyLimit = async (limit) => {
    const numLimit = parseInt(limit);
    if (isNaN(numLimit) || numLimit < 1) return;

    try {
      const res = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ stickyRoundRobinLimit: numLimit }),
      });
      if (res.ok) {
        setSettings(prev => ({ ...prev, stickyRoundRobinLimit: numLimit }));
      }
    } catch (err) {
      console.error("Failed to update sticky limit:", err);
    }
  };

  const updateComboStickyLimit = async (limit) => {
    // 0 = no per-request cap (time-window sticky governs switching alone)
    const numLimit = parseInt(limit);
    if (isNaN(numLimit) || numLimit < 0) return;

    try {
      const res = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ comboStickyRoundRobinLimit: numLimit }),
      });
      if (res.ok) {
        setSettings(prev => ({ ...prev, comboStickyRoundRobinLimit: numLimit }));
      }
    } catch (err) {
      console.error("Failed to update combo sticky limit:", err);
    }
  };

  const updateComboStickyWindow = async (minutes) => {
    const num = parseFloat(minutes);
    if (isNaN(num) || num <= 0) return;

    try {
      const res = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ comboStickyWindowMinutes: num }),
      });
      if (res.ok) {
        setSettings(prev => ({ ...prev, comboStickyWindowMinutes: num }));
      }
    } catch (err) {
      console.error("Failed to update combo sticky window:", err);
    }
  };

  const updateRequireLogin = async (requireLogin) => {
    try {
      const res = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ requireLogin }),
      });
      if (!res.ok) {
        // No password of your own yet: the server refuses rather than lock you out
        // behind the hidden first-login password. Ask for one instead.
        const data = await res.json().catch(() => ({}));
        if (data?.code === "PASSWORD_REQUIRED") setLoginOnPassword({ open: true, value: "", confirm: "", error: "", loading: false });
        return;
      }
      if (res.ok) {
        // Server clears hideLoginOffBanner when the check goes back on — mirror it.
        setSettings(prev => ({ ...prev, requireLogin, ...(requireLogin ? { hideLoginOffBanner: false } : {}) }));
        window.dispatchEvent(new Event(SECURITY_STATUS_CHANGED));
      }
    } catch (err) {
      console.error("Failed to update require login:", err);
    }
  };

  const enableLoginWithPassword = async () => {
    const { value, confirm } = loginOnPassword;
    if (!value.trim()) {
      setLoginOnPassword((s) => ({ ...s, error: translate("Password cannot be empty") }));
      return;
    }
    if (value !== confirm) {
      setLoginOnPassword((s) => ({ ...s, error: translate("Passwords do not match") }));
      return;
    }
    setLoginOnPassword((s) => ({ ...s, loading: true, error: "" }));
    try {
      const res = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ newPassword: value, requireLogin: true }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setLoginOnPassword((s) => ({ ...s, loading: false, error: data?.error || translate("Failed to update password") }));
        return;
      }
      setSettings((prev) => ({ ...prev, requireLogin: true, hasPassword: true, hideLoginOffBanner: false }));
      setLoginOnPassword({ open: false, value: "", confirm: "", error: "", loading: false });
      window.dispatchEvent(new Event(SECURITY_STATUS_CHANGED));
    } catch {
      setLoginOnPassword((s) => ({ ...s, loading: false, error: translate("An error occurred") }));
    }
  };

  const updateAutoUpdateCheck = async (autoUpdateCheck) => {
    try {
      const res = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ autoUpdateCheck }),
      });
      if (res.ok) {
        setSettings(prev => ({ ...prev, autoUpdateCheck }));
        setUpdateCheckStatus({ loading: false, message: "", type: "" });
      }
    } catch (err) {
      console.error("Failed to update automatic update check:", err);
    }
  };

  // Explicit check — works with automatic checks off (?check=1 asks the registry now).
  const checkForUpdatesNow = async () => {
    setUpdateCheckStatus({ loading: true, message: "", type: "" });
    setUpdateInfo(null);
    setShellNotifyStatus({ loading: false, message: "", type: "", needsLogin: false });
    try {
      const res = await fetch("/api/version?check=1", { cache: "no-store" });
      const data = res.ok ? await res.json() : null;
      if (!data?.latestVersion) {
        setUpdateCheckStatus({ loading: false, type: "error", message: translate("Could not reach the update server. Try again later.") });
      } else if (data.hasUpdate) {
        setUpdateCheckStatus({ loading: false, type: "info", message: translate("New version available: v${latest} (installed v${current})").replace("${latest}", data.latestVersion).replace("${current}", data.currentVersion) });
        setUpdateInfo({ latestVersion: data.latestVersion, installChannel: data.installChannel || "", hasUpdate: true });
      } else {
        setUpdateCheckStatus({ loading: false, type: "ok", message: translate("You are on the latest version (v${current}).").replace("${current}", data.currentVersion) });
      }
    } catch {
      setUpdateCheckStatus({ loading: false, type: "error", message: translate("Could not reach the update server. Try again later.") });
    }
  };

  // Desktop install (tray shell): hand the update over to the shell, which owns
  // the download → SHA256 → install flow. The shell reacts to the marker with
  // its own update window; this page cannot reach Electron directly.
  // #221: the hand-off endpoint is ALWAYS_PROTECTED (401 for an anonymous
  // session even though GET /api/version is public) — say so instead of
  // reporting every non-2xx as "could not notify the desktop shell" (that
  // text sent people chasing a tray/communication fault). 403 = not a
  // desktop install, 500 = the marker file could not be written.
  const notifyShellUpdate = async () => {
    setShellNotifyStatus({ loading: true, message: "", type: "" });
    const failMessage = translate("Could not notify the desktop shell. Use the Releases page instead.");
    try {
      const res = await fetch("/api/version/shell-update", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ version: updateInfo?.latestVersion || "" }),
      });
      if (res.ok) {
        setShellNotifyStatus({ loading: false, type: "ok", message: translate("Desktop shell notified — confirm the download in its update window (system tray).") });
      } else if (res.status === 401) {
        setShellNotifyStatus({ loading: false, type: "error", needsLogin: true, message: translate("Please sign in to update via the desktop shell.") });
      } else if (res.status === 403) {
        setShellNotifyStatus({ loading: false, type: "error", message: translate("Only the desktop install (tray shell) can take over from here — download the installer from the release page instead.") });
      } else {
        setShellNotifyStatus({ loading: false, type: "error", message: failMessage });
      }
    } catch {
      setShellNotifyStatus({ loading: false, type: "error", message: failMessage });
    }
  };

  const patchSecuritySetting = async (body, label) => {
    try {
      const res = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        setSettings((prev) => ({ ...prev, ...data }));
        window.dispatchEvent(new Event(SECURITY_STATUS_CHANGED));
      }
    } catch (error) {
      console.log(label, error);
    }
  };

  const updateHideLoginOffBanner = async (hideLoginOffBanner) => {
    try {
      const res = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ hideLoginOffBanner }),
      });
      if (res.ok) {
        setSettings(prev => ({ ...prev, hideLoginOffBanner }));
        window.dispatchEvent(new Event(SECURITY_STATUS_CHANGED));
      }
    } catch (err) {
      console.error("Failed to update login-off banner:", err);
    }
  };

  const updateOidcForm = (field, value) => {
    setOidcForm((prev) => ({ ...prev, [field]: value }));
  };

  const saveOidcSettings = async (authMode = oidcForm.authMode || "password") => {
    const issuerUrl = oidcForm.oidcIssuerUrl.trim();
    const clientId = oidcForm.oidcClientId.trim();
    const scopes = oidcForm.oidcScopes.trim();
    const loginLabel = oidcForm.oidcLoginLabel.trim();
    const secret = oidcClientSecret.trim();

    if (authMode !== "password" && (!issuerUrl || !clientId || !secret) && !settings.oidcConfigured) {
      setOidcStatus({ type: "error", message: "Issuer URL, client ID, and client secret are required to enable OIDC." });
      return;
    }

    setOidcLoading(true);
    setOidcStatus({ type: "", message: "" });
    setOidcTestStatus({ type: "", message: "" });

    try {
      const payload = {
        authMode,
        ssoType: "oidc",
        oidcIssuerUrl: issuerUrl,
        oidcClientId: clientId,
        oidcScopes: scopes || "openid profile email",
        oidcLoginLabel: loginLabel || "Sign in with OIDC",
      };
      if (secret) {
        payload.oidcClientSecret = secret;
      }

      const res = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

      const data = await res.json();
      if (res.ok) {
        setSettings((prev) => ({ ...prev, ...data }));
        setOidcForm({
          authMode: data?.authMode || authMode,
          oidcIssuerUrl: data?.oidcIssuerUrl || issuerUrl,
          oidcClientId: data?.oidcClientId || clientId,
          oidcScopes: data?.oidcScopes || scopes || "openid profile email",
          oidcLoginLabel: data?.oidcLoginLabel || loginLabel || "Sign in with OIDC",
        });
        setOidcClientSecret("");
        setOidcStatus({
          type: "success",
          message:
            authMode === "oidc"
              ? "OIDC login enabled"
              : authMode === "both"
                ? "Password and OIDC login enabled"
                : "OIDC settings saved",
        });
      } else {
        setOidcStatus({ type: "error", message: data.error || "Failed to save OIDC settings" });
      }
    } catch (err) {
      setOidcStatus({ type: "error", message: "An error occurred" });
    } finally {
      setOidcLoading(false);
    }
  };

  const testOidcConnection = async () => {
    const issuerUrl = oidcForm.oidcIssuerUrl.trim();
    const clientId = oidcForm.oidcClientId.trim();
    const scopes = oidcForm.oidcScopes.trim();
    const secret = oidcClientSecret.trim();

    if (!issuerUrl || !clientId) {
      setOidcTestStatus({ type: "error", message: "Issuer URL and client ID are required to test the connection." });
      return;
    }

    setOidcTestLoading(true);
    setOidcStatus({ type: "", message: "" });
    setOidcTestStatus({ type: "", message: "" });

    try {
      const saveRes = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          authMode: oidcForm.authMode || settings.authMode || "password",
          oidcIssuerUrl: issuerUrl,
          oidcClientId: clientId,
          oidcScopes: scopes || "openid profile email",
          oidcLoginLabel: oidcForm.oidcLoginLabel.trim() || "Sign in with OIDC",
          ...(secret ? { oidcClientSecret: secret } : {}),
        }),
      });

      const saved = await saveRes.json().catch(() => ({}));
      if (!saveRes.ok) {
        setOidcTestStatus({
          type: "error",
          message: saved.error || "Failed to save OIDC settings before testing",
        });
        return;
      }

      const res = await fetch("/api/auth/oidc/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          issuerUrl: saved.oidcIssuerUrl || issuerUrl,
          clientId: saved.oidcClientId || clientId,
          scopes: saved.oidcScopes || scopes || "openid profile email",
        }),
      });

      const data = await res.json().catch(() => ({}));
      if (res.ok && data?.ok) {
        const statusMessage = data.clientSecretTested
          ? data.clientSecretValid === true
            ? `Connection OK. Discovery loaded from ${data.issuerUrl}. Client secret validated too.`
            : `Connection OK. Discovery loaded from ${data.issuerUrl}. Client secret was not checked.`
          : `Connection OK. Discovery loaded from ${data.issuerUrl}.`;
        setOidcTestStatus({
          type: "success",
          message: statusMessage,
        });
      } else {
        setOidcTestStatus({ type: "error", message: data.error || "OIDC connection test failed" });
      }
    } catch (err) {
      setOidcTestStatus({ type: "error", message: "An error occurred" });
    } finally {
      setOidcTestLoading(false);
    }
  };

  const updateSamlForm = (field, value) => {
    setSamlForm((prev) => ({ ...prev, [field]: value }));
  };

  const handleIdpMetadataUpload = (event) => {
    const file = event.target.files?.[0];
    if (idpMetadataFileRef.current) idpMetadataFileRef.current.value = "";
    if (!file) return;

    const reader = new FileReader();
    reader.onload = (e) => {
      try {
        const xmlText = e.target?.result || "";
        const parser = new DOMParser();
        const doc = parser.parseFromString(xmlText, "text/xml");
        const parserError = doc.querySelector("parsererror");
        if (parserError) {
          setSamlStatus({ type: "error", message: "Unable to parse valid SAML IdP metadata from XML file" });
          return;
        }

        const entityID = doc.documentElement.getAttribute("entityID") || "";
        const ssoNodes = Array.from(doc.querySelectorAll("SingleSignOnService, *|SingleSignOnService"));
        let ssoUrl = "";
        for (const node of ssoNodes) {
          const binding = node.getAttribute("Binding") || "";
          const location = node.getAttribute("Location") || "";
          if (location) {
            ssoUrl = location;
            if (binding.includes("HTTP-Redirect")) break;
          }
        }

        const certNodes = Array.from(doc.querySelectorAll("X509Certificate, *|X509Certificate"));
        let certStr = "";
        if (certNodes.length > 0) {
          certStr = certNodes[0].textContent.trim();
        }

        setSamlForm((prev) => ({
          ...prev,
          samlEntryPoint: ssoUrl || prev.samlEntryPoint,
          samlIssuer: prev.samlIssuer || "urn:10router:sp",
          samlCert: certStr || prev.samlCert,
        }));

        setSamlStatus({
          type: "success",
          message: `IdP Metadata imported! (SSO URL: ${ssoUrl ? "found" : "not found"}, EntityID: ${entityID ? "found" : "not found"}, Cert: ${certStr ? "found" : "not found"})`,
        });
      } catch (err) {
        setSamlStatus({ type: "error", message: "Error reading IdP Metadata XML file" });
      }
    };
    reader.readAsText(file);
  };

  const handleCertFileUpload = (event) => {
    const file = event.target.files?.[0];
    if (certFileRef.current) certFileRef.current.value = "";
    if (!file) return;

    const reader = new FileReader();
    reader.onload = (e) => {
      const text = e.target?.result || "";
      setSamlForm((prev) => ({ ...prev, samlCert: text.trim() }));
      setSamlStatus({ type: "success", message: "Certificate file loaded into configuration." });
    };
    reader.readAsText(file);
  };

  const saveSamlSettings = async (targetAuthMode = oidcForm.authMode || "password") => {
    setSamlLoading(true);
    setSamlStatus({ type: "", message: "" });
    setSamlTestStatus({ type: "", message: "" });

    try {
      const payload = {
        authMode: targetAuthMode,
        ssoType: "saml",
        samlEntryPoint: samlForm.samlEntryPoint.trim(),
        samlIssuer: samlForm.samlIssuer.trim() || "urn:10router:sp",
        samlCert: samlForm.samlCert.trim(),
        samlLoginLabel: samlForm.samlLoginLabel.trim() || "Sign in with SAML SSO",
        samlAttributeEmail: samlForm.samlAttributeEmail.trim() || "email",
        samlAttributeName: samlForm.samlAttributeName.trim() || "name",
      };

      const res = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

      const data = await res.json();
      if (res.ok) {
        setSettings((prev) => ({ ...prev, ...data }));
        setSamlForm({
          samlEntryPoint: data?.samlEntryPoint || payload.samlEntryPoint,
          samlIssuer: data?.samlIssuer || payload.samlIssuer,
          samlCert: data?.samlCert || payload.samlCert,
          samlLoginLabel: data?.samlLoginLabel || payload.samlLoginLabel,
          samlAttributeEmail: data?.samlAttributeEmail || payload.samlAttributeEmail,
          samlAttributeName: data?.samlAttributeName || payload.samlAttributeName,
        });
        setSamlStatus({
          type: "success",
          message:
            targetAuthMode === "sso" || targetAuthMode === "saml"
              ? "SAML SSO login enabled"
              : targetAuthMode === "both"
                ? "Password and SAML SSO login enabled"
                : "SAML 2.0 settings saved",
        });
      } else {
        setSamlStatus({ type: "error", message: data.error || "Failed to save SAML settings" });
      }
    } catch {
      setSamlStatus({ type: "error", message: "An error occurred while saving SAML settings" });
    } finally {
      setSamlLoading(false);
    }
  };

  const testSamlConnection = async () => {
    setSamlTestLoading(true);
    setSamlStatus({ type: "", message: "" });
    setSamlTestStatus({ type: "", message: "" });

    try {
      const res = await fetch("/api/auth/saml/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          samlEntryPoint: samlForm.samlEntryPoint.trim(),
          samlIssuer: samlForm.samlIssuer.trim(),
          samlCert: samlForm.samlCert.trim(),
        }),
      });

      const data = await res.json();
      if (res.ok && data.ok) {
        setSamlTestStatus({ type: "success", message: data.message || "SAML configuration verified!" });
      } else {
        setSamlTestStatus({ type: "error", message: data.error || "SAML configuration test failed" });
      }
    } catch {
      setSamlTestStatus({ type: "error", message: "An error occurred while testing SAML configuration" });
    } finally {
      setSamlTestLoading(false);
    }
  };

  const updateObservabilityEnabled = async (enabled) => {
    try {
      const res = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enableObservability: enabled }),
      });
      if (res.ok) {
        setSettings(prev => ({ ...prev, enableObservability: enabled }));
      }
    } catch (err) {
      console.error("Failed to update enableObservability:", err);
    }
  };

  const reloadSettings = async () => {
    try {
      const res = await fetch("/api/settings");
      if (!res.ok) return;
      const data = await res.json();
      setSettings(data);
    } catch (err) {
      console.error("Failed to reload settings:", err);
    }
  };

  const handleExportDatabase = async (password) => {
    setDbLoading(true);
    setDbStatus({ type: "", message: "" });
    try {
      const res = await fetch("/api/settings/database", {
        headers: { "x-10r-password": password },
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || "Failed to export database");
      }

      const payload = await res.json();
      const content = JSON.stringify(payload, null, 2);
      const blob = new Blob([content], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      const stamp = new Date().toISOString().replace(/[.:]/g, "-");
      anchor.href = url;
      anchor.download = `10router-backup-${stamp}.json`;
      document.body.appendChild(anchor);
      anchor.click();
      document.body.removeChild(anchor);
      URL.revokeObjectURL(url);

      // A backup taken while some credentials could not be decrypted still
      // downloads — the ciphertext is carried through rather than dropped — but
      // calling that a plain success would hide the one thing the operator needs
      // to know: those rows are only restorable on a machine holding the key
      // they were encrypted with.
      const credentialErrors = Array.isArray(payload?.credentialErrors)
        ? payload.credentialErrors
        : [];
      if (credentialErrors.length > 0) {
        setDbStatus({
          type: "error",
          message: translate(
            "Backup downloaded, but {count} connection(s) could not be decrypted — their credentials are stored as ciphertext and can only be restored with the original key.",
          ).replace("{count}", String(credentialErrors.length)),
        });
      } else {
        setDbStatus({ type: "success", message: "Database backup downloaded" });
      }
    } catch (err) {
      setDbStatus({ type: "error", message: err.message || "Failed to export database" });
    } finally {
      setDbLoading(false);
    }
  };

  const handleImportDatabase = (event) => {
    const file = event.target.files?.[0];
    if (importFileRef.current) importFileRef.current.value = "";
    if (!file) return;
    pendingImportRef.current = file;
    setDbStatus({ type: "", message: "" });
    setDbAuth({ open: true, mode: "import", password: "" });
  };

  const isSqliteFile = (file) =>
    /\\.(sqlite|sqlite3|db)$/i.test(file.name) ||
    file.type === "application/x-sqlite3" ||
    file.type === "application/vnd.sqlite3" ||
    file.type === "application/octet-stream";
  const isJsonFile = (file) =>
    /\\.(json)$/i.test(file.name) || file.type === "application/json";

  const handleUsageImportFile = (event) => {
    const file = event.target.files?.[0];
    if (usageImportFileRef.current) usageImportFileRef.current.value = "";
    if (!file) return;
    // Hard validation: accept attribute is only a UI hint — some browsers
    // (Safari etc.) let any file through. Allow SQLite db files OR the JSON
    // usage payload (e.g. the ZCode sync-usage export / a saved usage JSON).
    if (!isSqliteFile(file) && !isJsonFile(file)) {
      setUsageImportStatus({ type: "error", message: translate("Only SQLite (.sqlite/.db) or JSON (.json) usage files can be imported") });
      return;
    }
    void importUsageFile(file);
  };

  const importUsageFile = async (file, password = null) => {
    setUsageImportLoading(true);
    setUsageImportStatus({ type: "", message: "" });
    try {
      const isJson = isJsonFile(file) && !isSqliteFile(file);
      const headers = {};
      if (password) headers["x-10r-password"] = password;

      let body;
      if (isJson) {
        let parsed;
        try {
          const raw = await file.text();
          parsed = JSON.parse(raw);
        } catch {
          setUsageImportLoading(false);
          setUsageImportStatus({ type: "error", message: translate("Invalid JSON usage file") });
          return;
        }
        // Accept either the raw usageHistory array or a wrapper object.
        body = JSON.stringify(Array.isArray(parsed) ? { usageHistory: parsed } : parsed);
        headers["Content-Type"] = "application/json";
      } else {
        const form = new FormData();
        form.append("file", file);
        body = form;
      }

      const res = await fetch("/api/settings/database/import-usage", {
        method: "POST",
        body,
        headers,
      });
      const data = await res.json();
      if (!res.ok) {
        // Session expired / not logged in — fall back to the password modal.
        if (res.status === 401 && !password) {
          pendingUsageImportRef.current = file;
          setDbAuth({ open: true, mode: "usage-import", password: "" });
          return;
        }
        throw new Error(data.error || "Failed to import usage");
      }
      setUsageImportStatus({
        type: "success",
        message: `${translate("Imported")} ${data.imported} ${translate("usage records")} (${translate("skipped")} ${data.skipped}, ${translate("total")} ${data.total})`,
      });
    } catch (err) {
      setUsageImportStatus({ type: "error", message: err.message || "Failed to import usage" });
    } finally {
      setUsageImportLoading(false);
    }
  };

  const runImportDatabase = async (password) => {
    const file = pendingImportRef.current;
    if (!file) return;
    setDbLoading(true);
    try {
      const raw = await file.text();
      const payload = JSON.parse(raw);

      const res = await fetch("/api/settings/database", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...payload, password }),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || "Failed to import database");
      }

      await reloadSettings();
      setDbStatus({ type: "success", message: "Database imported successfully" });
    } catch (err) {
      setDbStatus({ type: "error", message: err.message || "Invalid backup file" });
    } finally {
      pendingImportRef.current = null;
      setDbLoading(false);
    }
  };

  // Confirm password modal, then run export or import.
  const handleDbAuthConfirm = async () => {
    const { mode, password } = dbAuth;
    setDbAuth({ open: false, mode: "", password: "" });
    if (mode === "export") await handleExportDatabase(password);
    else if (mode === "import") await runImportDatabase(password);
    else if (mode === "usage-import") {
      const file = pendingUsageImportRef.current;
      pendingUsageImportRef.current = null;
      if (file) await importUsageFile(file, password);
    }
  };

  const observabilityEnabled = settings.enableObservability === true;

  const handleShutdown = async () => {
    setIsShuttingDown(true);
    try {
      await fetch("/api/version/shutdown", { method: "POST" });
    } catch (e) {
      // Expected to fail as server shuts down; ignore error
    }
    setIsShuttingDown(false);
    setShutdownOpen(false);
  };

  const handleLogout = async () => {
    try {
      const res = await fetch("/api/auth/logout", { method: "POST" });
      if (res.ok) {
        window.location.assign("/login");
      }
    } catch (err) {
      console.error("Failed to logout:", err);
    }
  };

  return (
    <div className="mx-auto w-full max-w-6xl px-4 sm:px-0">
      <div className="flex flex-col gap-6">
        <SegmentedTabs
          tabs={PROFILE_TABS.map((tab) => ({ ...tab, label: translate(tab.label) }))}
          value={activeTab}
          onChange={changeTab}
          ariaLabel={translate("Settings sections")}
        />

        {/* Tab 1: General (Local Mode, Language, Routing Strategy, Request Limits, Network, Providers, Observability) */}
        <div
          role="tabpanel"
          id="profile-panel-general"
          aria-label={translate("General")}
          hidden={activeTab !== "general"}
          className={activeTab === "general" ? "flex flex-col gap-6" : "hidden"}
        >
        {/* Local Mode Info */}
        <Card>
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 mb-4">
            <div className="flex items-center gap-3 sm:gap-4">
              <div className="size-10 sm:size-12 rounded-lg bg-green-500/10 text-green-500 flex items-center justify-center shrink-0">
                <span className="material-symbols-outlined text-xl sm:text-2xl">computer</span>
              </div>
              <div>
                <h2 className="text-lg sm:text-xl font-semibold">Local Mode</h2>
                <p className="text-sm text-text-muted">Running on your machine</p>
              </div>
            </div>
            <div className="relative w-full sm:w-auto" data-theme-picker-root>
              {/* 主题多了（8 + system），行内循环按钮放不下也点不过来 ——
                  与顶栏主题按钮共用 ThemePicker 面板，锚定本按钮下沿弹出。 */}
              <button
                ref={themeAnchorRef}
                type="button"
                onClick={() => setThemePickerOpen(true)}
                aria-haspopup="dialog"
                aria-expanded={themePickerOpen}
                className="flex items-center gap-2 px-3 py-2 rounded-lg border border-border bg-surface hover:border-brand-500/50 hover:bg-surface-2 transition-all text-sm w-full sm:w-auto justify-between sm:justify-start"
              >
                <span className="flex items-center gap-2">
                  <ThemeModeIcon
                    icon={resolveThemeMeta(theme, systemFamily, isDark).icon}
                    className="text-[18px] text-text-muted"
                  />
                  <span className="font-medium">{translate(resolveThemeMeta(theme, systemFamily, isDark).label)}</span>
                </span>
                <span className="material-symbols-outlined text-[18px] text-text-muted">palette</span>
              </button>
              <ThemePickerPanel open={themePickerOpen} onClose={() => setThemePickerOpen(false)} anchorRef={themeAnchorRef} />
            </div>
          </div>
          <div className="flex flex-col gap-3 pt-4 border-t border-border">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between p-3 rounded-lg bg-bg border border-border gap-2">
              <div>
                <p className="font-medium text-sm sm:text-base">Database Location</p>
                <p className="text-xs sm:text-sm text-text-muted font-mono break-all">~/.10router/db/data.sqlite</p>
              </div>
            </div>
            <div className="flex flex-col sm:flex-row gap-2">
              <Button
                variant="secondary"
                icon="download"
                onClick={() => setDbAuth({ open: true, mode: "export", password: "" })}
                loading={dbLoading}
                className="w-full sm:w-auto"
              >
                Download Backup
              </Button>
              <Button
                variant="outline"
                icon="upload"
                onClick={() => importFileRef.current?.click()}
                disabled={dbLoading}
                className="w-full sm:w-auto"
              >
                Import Backup
              </Button>
              <Button
                variant="outline"
                icon="history"
                onClick={() => usageImportFileRef.current?.click()}
                loading={usageImportLoading}
                className="w-full sm:w-auto"
              >
                {translate("Import Usage")}
              </Button>
              <input
                ref={importFileRef}
                type="file"
                accept="application/json,.json"
                className="hidden"
                onChange={handleImportDatabase}
              />
              <input
                ref={usageImportFileRef}
                type="file"
                accept=".sqlite,.db,.sqlite3,.json,application/json"
                className="hidden"
                onChange={handleUsageImportFile}
              />
            </div>
            <p className="text-xs text-amber-600 dark:text-amber-400">
              {translate("The backup file contains provider credentials in readable form — store it like a password.")}
            </p>
            {dbStatus.message && (
              <p className={`text-sm ${dbStatus.type === "error" ? "text-red-500" : "text-green-600 dark:text-green-400"}`}>
                {dbStatus.message}
              </p>
            )}
            {usageImportStatus.message && (
              <p className={`text-sm ${usageImportStatus.type === "error" ? "text-red-500" : "text-green-600 dark:text-green-400"}`}>
                {usageImportStatus.message}
              </p>
            )}
          </div>
        </Card>

        {/* Language */}
        <Card>
          <div className="flex items-center gap-3 mb-4">
            <div className="size-10 rounded-lg bg-blue-500/10 text-blue-500 flex items-center justify-center shrink-0">
              <span className="material-symbols-outlined text-[20px]">language</span>
            </div>
            <h3 className="text-base sm:text-lg font-semibold">{translate("Language")}</h3>
          </div>
          <button
            onClick={() => setLangOpen(true)}
            className="flex items-center justify-between w-full p-3 rounded-lg bg-bg border border-border hover:border-primary/50 transition-colors"
            data-i18n-skip="true"
          >
            <span className="text-sm text-text-muted">{translate("Display language")}</span>
            <span className="text-2xl">{LOCALE_FLAGS[locale] || "🌐"}</span>
          </button>
          <div className="flex items-center justify-between gap-4 mt-3 p-3 rounded-lg bg-bg border border-border">
            <div className="flex-1 min-w-0">
              <p className="text-sm font-medium">{translate("Regional currency")}</p>
              <p className="text-xs text-text-muted">Show costs in local currency (¥/NT$/₩/₫); off → $</p>
            </div>
            <Toggle checked={regional} onChange={toggleCurrency} />
          </div>
          <div className="flex items-center justify-between gap-4 mt-3 p-3 rounded-lg bg-bg border border-border">
            <div className="flex-1 min-w-0">
              <p className="text-sm font-medium">{translate("Unit abbreviation")}</p>
              <p className="text-xs text-text-muted">Large numbers as 亿/万 (zh) or M/B (en); off → full numbers</p>
            </div>
            <Toggle checked={compactUnits} onChange={toggleCompactUnits} />
          </div>
        </Card>

        {/* Routing Preferences */}
        <Card>
          <div className="flex items-center gap-3 mb-4">
            <div className="size-10 rounded-lg flex items-center justify-center bg-blue-500/10 text-blue-500 shrink-0">
              <span className="material-symbols-outlined text-[20px]">route</span>
            </div>
            <h3 className="text-base sm:text-lg font-semibold">Routing Strategy</h3>
          </div>
          <div className="flex flex-col gap-4">
            <div className="flex items-start sm:items-center justify-between gap-4">
              <div className="flex-1 min-w-0">
                <p className="font-medium text-sm sm:text-base">Account routing</p>
                <p className="text-xs sm:text-sm text-text-muted">
                  Default strategy for selecting accounts
                </p>
              </div>
              <RoutingStrategySelect
                layer="account"
                accessibleLabel="Account routing"
                options={[{ value: "fill-first", label: "Fill First (Use in order)" }, { value: "round-robin" }]}
                value={settings.fallbackStrategy || "fill-first"}
                onChange={(e) => updateFallbackStrategy(e.target.value)}
                disabled={loading}
                className="w-52 max-w-full shrink-0"
              />
            </div>

            {/* Sticky Round Robin Limit */}
            {["round-robin", SESSION_ROUND_ROBIN].includes(settings.fallbackStrategy) && (
              <div className="flex items-start sm:items-center justify-between gap-4 pt-2 border-t border-border/50">
                <div className="flex-1 min-w-0">
                  <p className="font-medium text-sm sm:text-base">Sticky Limit</p>
                  <p className="text-xs sm:text-sm text-text-muted">
                    Calls per account before switching
                  </p>
                </div>
                <Input
                  type="number"
                  min="1"
                  max="10"
                  value={settings.stickyRoundRobinLimit || 3}
                  onChange={(e) => updateStickyLimit(e.target.value)}
                  disabled={loading}
                  className="w-16 sm:w-20 text-center shrink-0"
                />
              </div>
            )}

            {/* Combo Round Robin */}
            <div className="flex items-start sm:items-center justify-between gap-4 pt-4 border-t border-border/50">
              <div className="flex-1 min-w-0">
                <p className="font-medium text-sm sm:text-base">Combo routing</p>
                <p className="text-xs sm:text-sm text-text-muted">
                  Default strategy for selecting combo members
                </p>
              </div>
              <RoutingStrategySelect
                layer="combo"
                accessibleLabel="Combo routing"
                options={[{ value: "fallback", label: "Fallback — try in order" }, { value: "round-robin" }]}
                value={settings.comboStrategy || "fallback"}
                onChange={(e) => updateComboStrategy(e.target.value)}
                disabled={loading}
                className="w-52 max-w-full shrink-0"
              />
            </div>

            {["round-robin", SESSION_ROUND_ROBIN].includes(settings.comboStrategy) && (
              <p className="text-xs text-amber-600 dark:text-amber-400">
                {translate("Experimental feature — may be unstable. Use with caution.", "optimizer")}
              </p>
            )}

            {/* Combo Sticky Window (time-window sticky, primary) */}
            {["round-robin", SESSION_ROUND_ROBIN].includes(settings.comboStrategy) && (
              <div className="flex items-center justify-between pt-2 border-t border-border/50">
                <div>
                  <p className="font-medium">Combo Sticky Window</p>
                  <p className="text-sm text-text-muted">
                    Minutes a combo keeps answering with the same model before rotating (idle time between requests)
                  </p>
                </div>
                <Input
                  type="number"
                  min="0.5"
                  step="0.5"
                  value={settings.comboStickyWindowMinutes ?? 5}
                  onChange={(e) => updateComboStickyWindow(e.target.value)}
                  disabled={loading}
                  className="w-20 text-center"
                />
              </div>
            )}

            {/* Combo Sticky Round Robin Limit (per-request cap, 0 = window only) */}
            {["round-robin", SESSION_ROUND_ROBIN].includes(settings.comboStrategy) && (
              <div className="flex items-center justify-between pt-2 border-t border-border/50">
                <div>
                  <p className="font-medium">Combo Sticky Limit</p>
                  <p className="text-sm text-text-muted">
                    Max consecutive calls per combo model (0 = no cap, window only)
                  </p>
                </div>
                <Input
                  type="number"
                  min="0"
                  max="100"
                  value={settings.comboStickyRoundRobinLimit ?? 0}
                  onChange={(e) => updateComboStickyLimit(e.target.value)}
                  disabled={loading}
                  className="w-20 text-center"
                />
              </div>
            )}

            <p className="text-xs text-text-muted italic pt-2 border-t border-border/50">
              {translate("Note: Per-provider strategies (such as Earliest Expiry First or specific fallback/round-robin) take precedence over these global defaults.")}
            </p>
          </div>
        </Card>

        {/* Request Limits */}
        <Card>
          <div className="flex items-center gap-3 mb-4">
            <div className="size-10 rounded-lg flex items-center justify-center bg-amber-500/10 text-amber-500 shrink-0">
              <span className="material-symbols-outlined text-[20px]">data_usage</span>
            </div>
            <h3 className="text-base sm:text-lg font-semibold">{translate("Request Limits")}</h3>
          </div>
          <form onSubmit={savePromptTokenHardLimit} className="flex flex-col gap-3">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div className="flex-1 min-w-0">
                <p className="font-medium text-sm sm:text-base">{translate("Prompt token hard limit")}</p>
                <p className="text-xs sm:text-sm text-text-muted">
                  {translate("Checked after auto-compaction. Leave blank for auto (follows model context window, 200,000 minimum), enter 0 to disable, or set a fixed token cap.")}
                </p>
              </div>
              <div className="flex w-full sm:w-64 md:w-72 lg:w-80 items-center gap-2 shrink-0">
                <Input
                  type="number"
                  min="0"
                  step="1"
                  placeholder={translate("Auto")}
                  aria-label={translate("Prompt token hard limit")}
                  value={promptTokenLimitInput}
                  onChange={(e) => {
                    setPromptTokenLimitInput(e.target.value);
                    if (promptTokenLimitStatus.message) setPromptTokenLimitStatus({ type: "", message: "" });
                  }}
                  disabled={loading || promptTokenLimitLoading}
                  className="flex-1 min-w-0"
                />
                <Button
                  type="submit"
                  variant="primary"
                  loading={promptTokenLimitLoading}
                  disabled={loading || promptTokenLimitLoading}
                  className="shrink-0"
                >
                  {translate("Save")}
                </Button>
              </div>
            </div>
            {promptTokenLimitStatus.message && (
              <p className={`text-xs sm:text-sm ${promptTokenLimitStatus.type === "error" ? "text-red-500" : "text-green-500"}`}>
                {promptTokenLimitStatus.message}
              </p>
            )}
          </form>
        </Card>

        {/* Network */}
        <Card>
          <div className="flex items-center gap-3 mb-4">
            <div className="size-10 rounded-lg flex items-center justify-center bg-purple-500/10 text-purple-500 shrink-0">
              <span className="material-symbols-outlined text-[20px]">wifi</span>
            </div>
            <h3 className="text-base sm:text-lg font-semibold">{translate("Network")}</h3>
          </div>

          <div className="flex flex-col gap-4">
            <div className="flex items-start sm:items-center justify-between gap-4">
              <div className="flex-1 min-w-0">
                <p className="font-medium text-sm sm:text-base">Outbound Proxy</p>
                <p className="text-xs sm:text-sm text-text-muted">Enable proxy for OAuth + provider outbound requests.</p>
              </div>
              <Toggle
                checked={settings.outboundProxyEnabled === true}
                onChange={() => updateOutboundProxyEnabled(!(settings.outboundProxyEnabled === true))}
                disabled={loading || proxyLoading}
              />
            </div>

            {settings.outboundProxyEnabled === true && (
              <form onSubmit={updateOutboundProxy} className="flex flex-col gap-4 pt-2 border-t border-border/50">
                <div className="flex flex-col gap-2">
                  <label className="font-medium text-sm sm:text-base">Proxy URL</label>
                  <Input
                    placeholder="http://127.0.0.1:7897"
                    value={proxyForm.outboundProxyUrl}
                    onChange={(e) => setProxyForm((prev) => ({ ...prev, outboundProxyUrl: e.target.value }))}
                    disabled={loading || proxyLoading}
                  />
                  <p className="text-xs sm:text-sm text-text-muted">Leave empty to inherit existing env proxy (if any).</p>
                </div>

                <div className="flex flex-col gap-2 pt-2 border-t border-border/50">
                  <label className="font-medium text-sm sm:text-base">No Proxy</label>
                  <Input
                    placeholder="localhost,127.0.0.1"
                    value={proxyForm.outboundNoProxy}
                    onChange={(e) => setProxyForm((prev) => ({ ...prev, outboundNoProxy: e.target.value }))}
                    disabled={loading || proxyLoading}
                  />
                  <p className="text-xs sm:text-sm text-text-muted">Comma-separated hostnames/domains to bypass the proxy.</p>
                </div>

                <div className="pt-2 border-t border-border/50 flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
                  <Button
                    type="button"
                    variant="secondary"
                    loading={proxyTestLoading}
                    disabled={loading || proxyLoading}
                    onClick={testOutboundProxy}
                    className="w-full sm:w-auto"
                  >
                    Test proxy URL
                  </Button>
                  <Button type="submit" variant="primary" loading={proxyLoading} className="w-full sm:w-auto">
                    Apply
                  </Button>
                </div>
              </form>
            )}

            {proxyStatus.message && (
              <p className={`text-xs sm:text-sm ${proxyStatus.type === "error" ? "text-red-500" : "text-green-500"} pt-2 border-t border-border/50`}>
                {proxyStatus.message}
              </p>
            )}
          </div>
        </Card>

        {/* Providers — provider list & catalog behavior */}
        <Card>
          <div className="flex items-center gap-3 mb-4">
            <div className="size-10 rounded-lg flex items-center justify-center bg-cyan-500/10 text-cyan-500 shrink-0">
              <span className="material-symbols-outlined text-[20px]">device_hub</span>
            </div>
            <h3 className="text-base sm:text-lg font-semibold">{translate("Providers")}</h3>
          </div>
          <div className="flex flex-col gap-4">
            {/* Show community welfare / trial providers (体验) */}
            <div className="flex items-start sm:items-center justify-between gap-4">
              <div className="flex-1 min-w-0">
                <p className="font-medium text-sm sm:text-base">{translate("Show trial providers")}</p>
                <p className="text-xs sm:text-sm text-text-muted">
                  {translate("Show public unauthenticated trial channels (e.g. OpenCode Free)")}
                </p>
              </div>
              <Toggle
                checked={settings.showCommunityProviders !== false}
                onChange={toggleShowCommunityProviders}
              />
            </div>
          </div>
        </Card>

        {/* Observability Settings */}
        <Card>
          <div className="flex items-center gap-3 mb-4">
            <div className="size-10 rounded-lg flex items-center justify-center bg-orange-500/10 text-orange-500 shrink-0">
              <span className="material-symbols-outlined text-[20px]">monitoring</span>
            </div>
            <h3 className="text-base sm:text-lg font-semibold">{translate("Observability")}</h3>
          </div>
          <div className="flex items-start sm:items-center justify-between gap-4">
            <div className="flex-1 min-w-0">
              <p className="font-medium text-sm sm:text-base">Enable Observability</p>
              <p className="text-xs sm:text-sm text-text-muted">
                Record request details for inspection in the logs view
              </p>
            </div>
            <Toggle
              checked={observabilityEnabled}
              onChange={updateObservabilityEnabled}
              disabled={loading}
            />
          </div>
        </Card>
        </div>

        {/* Tab 2: Security & Login (SecurityCard, Single Sign-On) */}
        <div
          role="tabpanel"
          id="profile-panel-security"
          aria-label={translate("Security & Login")}
          hidden={activeTab !== "security"}
          className={activeTab === "security" ? "flex flex-col gap-6" : "hidden"}
        >
        {/* Security (unified: login check, password, local-only, exposure read-out, auto-update) */}
        <SecurityCard
          settings={settings}
          patch={patchSecuritySetting}
          beforeContent={
            <>
              <div className="flex items-start sm:items-center justify-between gap-4">
                <div className="flex-1 min-w-0">
                  <p className="font-medium text-sm sm:text-base">{translate("Require login")}</p>
                  <p className="text-xs sm:text-sm text-text-muted">
                    {translate("When ON, dashboard requires password. When OFF, access without login.")}
                  </p>
                </div>
                <Toggle
                  checked={settings.requireLogin !== false}
                  onChange={() => {
                    if (settings.requireLogin === false) updateRequireLogin(true);
                    else setLoginOffConfirmOpen(true);
                  }}
                  disabled={loading}
                />
              </div>
              {/* Only while the check is off: the banner it controls exists only then.
                  Hiding takes a confirmation; showing it again is immediate. */}
              {settings.requireLogin === false && (
                <div className="flex items-start sm:items-center justify-between gap-4 pl-3 border-l-2 border-red-500/40">
                  <div className="flex-1 min-w-0">
                    <p className="font-medium text-sm sm:text-base">{translate("Show the log-in-off warning banner")}</p>
                    <p className="text-xs sm:text-sm text-text-muted">
                      {translate("The red banner at the top of every page while the log-in check is off. Turning log-in back on shows it again next time.")}
                    </p>
                  </div>
                  <Toggle
                    checked={settings.hideLoginOffBanner !== true}
                    onChange={() => {
                      if (settings.hideLoginOffBanner === true) updateHideLoginOffBanner(false);
                      else setBannerHideConfirmOpen(true);
                    }}
                    disabled={loading}
                  />
                </div>
              )}
              {/* Default is ON — the server only treats an explicit `false` as off
                  (`requireLogin !== false` everywhere in the guard). Testing
                  `=== true` here hid the form on every install that never touched
                  this setting, i.e. exactly the installations that still need to
                  set a first password. */}
              {settings.requireLogin !== false && (
                <form onSubmit={handlePasswordChange} className="flex flex-col gap-4 pt-4 border-t border-border/50">
                  {settings.hasPassword && (
                    <div className="flex flex-col gap-2">
                      <label className="text-xs sm:text-sm font-medium">Current Password</label>
                      <Input
                        type="password"
                        placeholder="Enter current password"
                        value={passwords.current}
                        onChange={(e) => setPasswords({ ...passwords, current: e.target.value })}
                        required
                      />
                    </div>
                  )}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div className="flex flex-col gap-2">
                      <label className="text-xs sm:text-sm font-medium">New Password</label>
                      <Input
                        type="password"
                        placeholder="Enter new password"
                        value={passwords.new}
                        onChange={(e) => setPasswords({ ...passwords, new: e.target.value })}
                        required
                      />
                    </div>
                    <div className="flex flex-col gap-2">
                      <label className="text-xs sm:text-sm font-medium">Confirm New Password</label>
                      <Input
                        type="password"
                        placeholder="Confirm new password"
                        value={passwords.confirm}
                        onChange={(e) => setPasswords({ ...passwords, confirm: e.target.value })}
                        required
                      />
                    </div>
                  </div>

                  {passStatus.message && (
                    <p className={`text-xs sm:text-sm ${passStatus.type === "error" ? "text-red-500" : "text-green-500"}`}>
                      {passStatus.message}
                    </p>
                  )}

                  <div className="pt-2">
                    <Button type="submit" variant="primary" loading={passLoading} className="w-full sm:w-auto">
                      {settings.hasPassword ? "Update Password" : "Set Password"}
                    </Button>
                  </div>
                </form>
              )}
            </>
          }
          afterContent={
            /* Automatic update checks. Off = nothing polls the npm registry on
               its own (dashboard, tray balloon, CLI launcher); "Check now" and
               the tray's "Check for updates" still ask on demand. */
            <div className="flex flex-col gap-2 pt-4 border-t border-border/50">
              <div className="flex items-start sm:items-center justify-between gap-4">
                <div className="flex-1 min-w-0">
                  <p className="font-medium text-sm sm:text-base">{translate("Check for updates automatically")}</p>
                  <p className="text-xs sm:text-sm text-text-muted">
                    {translate("When OFF, 10Router no longer contacts the update server on its own or shows new-version notices — including security fixes. You can still check by hand.")}
                  </p>
                </div>
                <Toggle
                  checked={settings.autoUpdateCheck !== false}
                  onChange={() => updateAutoUpdateCheck(settings.autoUpdateCheck === false)}
                  disabled={loading}
                />
              </div>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                <Button type="button" variant="secondary" size="sm" onClick={checkForUpdatesNow} loading={updateCheckStatus.loading}>
                  {translate("Check now")}
                </Button>
                {updateInfo && updateInfo.installChannel === "desktop" && (
                  <Button type="button" variant="secondary" size="sm" onClick={notifyShellUpdate} loading={shellNotifyStatus.loading}>
                    {translate("Update via desktop shell")}
                  </Button>
                )}
                {updateInfo && updateInfo.installChannel === "fpk" && updateInfo.hasUpdate && (
                  <Link
                    href="/dashboard/console-log?tab=panel"
                    className="inline-flex shrink-0 whitespace-nowrap items-center justify-center gap-2 font-semibold transition-all duration-150 ease-out cursor-pointer active:scale-[0.97] bg-surface-2 hover:bg-surface-3 text-text-main border border-border h-7 px-3 text-xs rounded-[8px]"
                  >
                    {translate("Go to Console to update")}
                  </Link>
                )}
                {updateCheckStatus.message && (
                  <p className={`min-w-0 break-words text-xs sm:text-sm ${updateCheckStatus.type === "error" ? "text-red-500" : updateCheckStatus.type === "info" ? "text-primary" : "text-green-500"}`}>
                    {updateCheckStatus.message}
                  </p>
                )}
                {shellNotifyStatus.message && (
                  <p className={`min-w-0 break-words text-xs sm:text-sm ${shellNotifyStatus.type === "error" ? "text-red-500" : "text-green-500"}`}>
                    {shellNotifyStatus.message}
                    {shellNotifyStatus.needsLogin && (
                      <a
                        href="/login?next=/dashboard/profile&force=1"
                        className="ml-1 font-medium underline hover:no-underline"
                      >
                        {translate("Login")}
                      </a>
                    )}
                  </p>
                )}
              </div>
            </div>
          }
        />

        {/* Single Sign-On (SSO) */}
        <Card>
          <button
            type="button"
            onClick={() => setOidcExpanded((v) => !v)}
            className="w-full flex items-center gap-3 text-left"
          >
            <div className="size-10 rounded-lg flex items-center justify-center bg-indigo-500/10 text-indigo-500 shrink-0">
              <span className="material-symbols-outlined text-[20px]">lock_open</span>
            </div>
            <div className="flex-1 min-w-0">
              <h3 className="text-base sm:text-lg font-semibold">{translate("Single Sign-On (SSO)")}</h3>
              <p className="text-xs text-text-muted">
                {settings.authMode === "sso" || settings.authMode === "oidc" || settings.authMode === "saml"
                  ? `${settings.ssoType === "saml" ? "SAML 2.0" : "OIDC"} SSO active`
                  : settings.authMode === "both"
                    ? `Password + ${settings.ssoType === "saml" ? "SAML 2.0" : "OIDC"} active`
                    : "Optional SSO via Okta, Entra ID, Keycloak, or OIDC"}
              </p>
            </div>
            <span className="material-symbols-outlined text-text-muted shrink-0">
              {oidcExpanded ? "expand_less" : "expand_more"}
            </span>
          </button>
          {oidcExpanded && (
            <div className="flex flex-col gap-4 mt-4">
              <p className="text-xs sm:text-sm text-text-muted">
                {translate("Configure enterprise Single Sign-On (SSO) for dashboard access using SAML 2.0 or OIDC.")}
              </p>

              {/* SSO Protocol Switcher Tabs */}
              <div className="flex flex-col gap-2">
                <label className="font-medium text-sm sm:text-base">SSO Protocol</label>
                <div className="flex p-1 rounded-lg bg-black/5 dark:bg-white/5 border border-border">
                  <button
                    type="button"
                    onClick={() => setSsoTypeTab("saml")}
                    className={cn(
                      "flex-1 py-1.5 px-3 rounded-md font-medium text-xs sm:text-sm transition-all text-center",
                      ssoTypeTab === "saml"
                        ? "bg-white dark:bg-white/10 text-text-main shadow-sm"
                        : "text-text-muted hover:text-text-main"
                    )}
                  >
                    SAML 2.0
                  </button>
                  <button
                    type="button"
                    onClick={() => setSsoTypeTab("oidc")}
                    className={cn(
                      "flex-1 py-1.5 px-3 rounded-md font-medium text-xs sm:text-sm transition-all text-center",
                      ssoTypeTab === "oidc"
                        ? "bg-white dark:bg-white/10 text-text-main shadow-sm"
                        : "text-text-muted hover:text-text-main"
                    )}
                  >
                    OIDC
                  </button>
                </div>
              </div>

              {/* Auth Mode selection */}
              <div className="flex flex-col gap-2">
                <label className="font-medium text-sm sm:text-base">Auth Mode</label>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  {[
                    {
                      value: "password",
                      title: "Password only",
                      desc: "Keep legacy password login.",
                    },
                    {
                      value: "sso",
                      title: `${ssoTypeTab === "saml" ? "SAML" : "OIDC"} only`,
                      desc: "Require SSO for dashboard access.",
                    },
                    {
                      value: "both",
                      title: "Both",
                      desc: "Allow password or SSO login.",
                    },
                  ].map((option) => {
                    const currentMode = oidcForm.authMode;
                    const active =
                      option.value === "password"
                        ? currentMode === "password"
                        : option.value === "sso"
                          ? currentMode === "sso" || currentMode === "saml" || currentMode === "oidc"
                          : currentMode === "both";
                    return (
                      <button
                        key={option.value}
                        type="button"
                        onClick={() => updateOidcForm("authMode", option.value)}
                        className={cn(
                          "text-left rounded-lg border p-3 transition-colors",
                          active
                            ? "border-primary bg-primary/5"
                            : "border-border bg-bg hover:bg-black/5 dark:hover:bg-white/5"
                        )}
                        disabled={loading || oidcLoading || samlLoading}
                      >
                        <p className="font-medium text-sm sm:text-base">{option.title}</p>
                        <p className="text-xs sm:text-sm text-text-muted mt-1">{option.desc}</p>
                      </button>
                    );
                  })}
                </div>
              </div>

              {ssoTypeTab === "saml" ? (
                /* SAML Configuration Panel */
                <div className="flex flex-col gap-4 pt-2 border-t border-border/50">
                  {/* IdP Setup Guidelines Banner & Collapsible Drawer */}
                  <div className="rounded-lg border border-border bg-bg/80 overflow-hidden">
                    <button
                      type="button"
                      onClick={() => setShowSamlGuide((prev) => !prev)}
                      className="w-full p-3 flex items-center justify-between gap-2 text-left hover:bg-surface/50 transition-colors"
                    >
                      <div className="flex items-center gap-2">
                        <span className="material-symbols-outlined text-primary text-lg">menu_book</span>
                        <div>
                          <p className="font-semibold text-xs sm:text-sm text-text-main">
                            IdP Setup Guidelines & Provider Configuration Instructions
                          </p>
                          <p className="text-[11px] text-text-muted">
                            Click to view setup steps for AWS IAM Identity Center, Okta, Entra ID, Keycloak, & Authentik
                          </p>
                        </div>
                      </div>
                      <span
                        className="material-symbols-outlined text-text-muted transition-transform text-lg"
                        style={{ transform: showSamlGuide ? "rotate(180deg)" : "none" }}
                      >
                        expand_more
                      </span>
                    </button>

                    {showSamlGuide && (
                      <div className="p-4 border-t border-border bg-surface/30 text-xs text-text-main flex flex-col gap-3">
                        <div className="p-2.5 rounded border border-primary/20 bg-primary/5 text-primary text-xs">
                          <p className="font-semibold mb-1">🔑 Required Service Provider (SP) Values for your IdP Setup:</p>
                          <ul className="list-disc pl-4 space-y-1 font-mono text-[11px]">
                            <li>
                              <b>Assertion Consumer Service (ACS) URL:</b>{" "}
                              <code className="bg-bg px-1 py-0.5 rounded break-all">{samlAcsUrl}</code>
                            </li>
                            <li>
                              <b>SP Entity ID / Audience URI:</b>{" "}
                              <code className="bg-bg px-1 py-0.5 rounded break-all">{samlForm.samlIssuer || "urn:10router:sp"}</code>
                            </li>
                            <li>
                              <b>NameID Format:</b>{" "}
                              <code className="bg-bg px-1 py-0.5 rounded">EmailAddress</code> or <code className="bg-bg px-1 py-0.5 rounded">Unspecified</code>
                            </li>
                          </ul>
                        </div>

                        <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-1">
                          <div className="p-3 rounded border border-border bg-bg/50 flex flex-col gap-1.5">
                            <p className="font-semibold text-text-main flex items-center gap-1.5">
                              <span>☁️</span> AWS IAM Identity Center
                            </p>
                            <ol className="list-decimal pl-4 text-text-muted space-y-1">
                              <li>Applications → <b>Add application</b> → Select <b>Add custom SAML 2.0 application</b>.</li>
                              <li>Set <b>Application ACS URL</b> to <code className="text-text-main font-mono">{samlAcsUrl}</code>.</li>
                              <li>Set <b>Application SAML audience</b> to <code className="text-text-main font-mono">{samlForm.samlIssuer || "urn:10router:sp"}</code>.</li>
                              <li>Under <i>Attribute mappings</i>, map <code className="text-text-main font-mono">Subject</code> or <code className="text-text-main font-mono">email</code> to <code className="text-text-main font-mono">${`{user:email}`}</code>.</li>
                              <li>Download <b>IAM Identity Center SAML metadata XML</b> file and use 1-Click Import below!</li>
                            </ol>
                          </div>

                          <div className="p-3 rounded border border-border bg-bg/50 flex flex-col gap-1.5">
                            <p className="font-semibold text-text-main flex items-center gap-1.5">
                              <span>🔷</span> Microsoft Entra ID (Azure AD)
                            </p>
                            <ol className="list-decimal pl-4 text-text-muted space-y-1">
                              <li>Enterprise Applications → <b>New application</b> → <b>Create your own application</b>.</li>
                              <li>Select <b>Single sign-on</b> → <b>SAML</b>.</li>
                              <li><b>Identifier (Entity ID):</b> <code className="text-text-main font-mono">{samlForm.samlIssuer || "urn:10router:sp"}</code></li>
                              <li><b>Reply URL (ACS):</b> <code className="text-text-main font-mono">{samlAcsUrl}</code></li>
                              <li>Download <b>Federation Metadata XML</b> and import or copy X.509 Certificate.</li>
                            </ol>
                          </div>

                          <div className="p-3 rounded border border-border bg-bg/50 flex flex-col gap-1.5">
                            <p className="font-semibold text-text-main flex items-center gap-1.5">
                              <span>🟢</span> Okta / Auth0
                            </p>
                            <ol className="list-decimal pl-4 text-text-muted space-y-1">
                              <li>Applications → <b>Create App Integration</b> → Select <b>SAML 2.0</b>.</li>
                              <li><b>Single Sign-On URL:</b> <code className="text-text-main font-mono">{samlAcsUrl}</code></li>
                              <li><b>Audience URI (SP Entity ID):</b> <code className="text-text-main font-mono">{samlForm.samlIssuer || "urn:10router:sp"}</code></li>
                              <li>Name ID format: <i>EmailAddress</i>.</li>
                              <li>Download Identity Provider metadata XML or copy the X.509 cert.</li>
                            </ol>
                          </div>

                          <div className="p-3 rounded border border-border bg-bg/50 flex flex-col gap-1.5">
                            <p className="font-semibold text-text-main flex items-center gap-1.5">
                              <span>🛡️</span> Keycloak / Authentik
                            </p>
                            <ol className="list-decimal pl-4 text-text-muted space-y-1">
                              <li>Clients → <b>Create client</b> → Select <b>SAML</b>.</li>
                              <li><b>Client ID:</b> <code className="text-text-main font-mono">{samlForm.samlIssuer || "urn:10router:sp"}</code></li>
                              <li><b>Master SAML Processing URL:</b> <code className="text-text-main font-mono">{samlAcsUrl}</code></li>
                              <li>Export SAML Descriptor XML or copy IDP Certificate PEM.</li>
                            </ol>
                          </div>
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Quick Import Card */}
                  <div className="p-3 rounded-lg border border-dashed border-primary/40 bg-primary/5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div>
                      <p className="font-medium text-sm text-text-main">1-Click IdP Metadata XML Import</p>
                      <p className="text-xs text-text-muted">Auto-fill SSO URL, Issuer & Cert from XML metadata</p>
                    </div>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      icon="upload_file"
                      onClick={() => idpMetadataFileRef.current?.click()}
                    >
                      Upload Metadata XML
                    </Button>
                    <input
                      ref={idpMetadataFileRef}
                      type="file"
                      accept=".xml,application/xml,text/xml"
                      className="hidden"
                      onChange={handleIdpMetadataUpload}
                    />
                  </div>

                  <div className="grid grid-cols-1 gap-4">
                    <div className="flex flex-col gap-2">
                      <label className="font-medium text-sm sm:text-base">Single Sign-On Service URL (samlEntryPoint)</label>
                      <Input
                        placeholder="https://idp.example.com/app/saml/sso/..."
                        value={samlForm.samlEntryPoint}
                        onChange={(e) => updateSamlForm("samlEntryPoint", e.target.value)}
                        disabled={loading || samlLoading}
                      />
                    </div>

                    <div className="flex flex-col gap-2">
                      <label className="font-medium text-sm sm:text-base">SP Entity ID / Audience (samlIssuer)</label>
                      <Input
                        placeholder="urn:10router:sp"
                        value={samlForm.samlIssuer}
                        onChange={(e) => updateSamlForm("samlIssuer", e.target.value)}
                        disabled={loading || samlLoading}
                      />
                    </div>

                    <div className="flex flex-col gap-2">
                      <div className="flex items-center justify-between">
                        <label className="font-medium text-sm sm:text-base">IdP X.509 Certificate (samlCert)</label>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          icon="file_upload"
                          onClick={() => certFileRef.current?.click()}
                        >
                          Upload Certificate
                        </Button>
                        <input
                          ref={certFileRef}
                          type="file"
                          accept=".crt,.pem,.cer,text/plain"
                          className="hidden"
                          onChange={handleCertFileUpload}
                        />
                      </div>
                      <textarea
                        rows={4}
                        placeholder="-----BEGIN CERTIFICATE-----&#10;MIIC...&#10;-----END CERTIFICATE-----"
                        value={samlForm.samlCert}
                        onChange={(e) => updateSamlForm("samlCert", e.target.value)}
                        className="w-full p-2.5 rounded-lg border border-border bg-bg text-xs font-mono text-text-main focus:outline-none focus:border-primary"
                        disabled={loading || samlLoading}
                      />
                      <p className="text-xs text-text-muted">Paste raw Base64 certificate or PEM block.</p>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                      <div className="flex flex-col gap-2">
                        <label className="font-medium text-sm sm:text-base">Login Button Label</label>
                        <Input
                          placeholder="Sign in with SAML SSO"
                          value={samlForm.samlLoginLabel}
                          onChange={(e) => updateSamlForm("samlLoginLabel", e.target.value)}
                          disabled={loading || samlLoading}
                        />
                      </div>

                      <div className="flex flex-col gap-2">
                        <label className="font-medium text-sm sm:text-base">Email Claim Attribute</label>
                        <Input
                          placeholder="email"
                          value={samlForm.samlAttributeEmail}
                          onChange={(e) => updateSamlForm("samlAttributeEmail", e.target.value)}
                          disabled={loading || samlLoading}
                        />
                      </div>

                      <div className="flex flex-col gap-2">
                        <label className="font-medium text-sm sm:text-base">Display Name Claim</label>
                        <Input
                          placeholder="name"
                          value={samlForm.samlAttributeName}
                          onChange={(e) => updateSamlForm("samlAttributeName", e.target.value)}
                          disabled={loading || samlLoading}
                        />
                      </div>
                    </div>
                  </div>

                  <div className="flex flex-col gap-2 p-3 rounded-lg border border-border bg-bg text-xs sm:text-sm text-text-muted">
                    <div className="flex items-center justify-between gap-2">
                      <div>
                        <p className="font-medium text-text-main">ACS Callback URL</p>
                        <code className="block break-all font-mono text-xs">{samlAcsUrl}</code>
                      </div>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        icon="content_copy"
                        onClick={async () => {
                          // 此前是裸 navigator.clipboard 调用:非安全上下文(LAN IP)下
                          // 直接 TypeError,却照样弹「已复制」——统一走带兜底的 helper
                          await copyTextToClipboard(samlAcsUrl);
                          setSamlStatus({ type: "success", message: "ACS URL copied to clipboard!" });
                        }}
                      >
                        Copy
                      </Button>
                    </div>
                    <div className="flex items-center justify-between gap-2 pt-2 border-t border-border/50">
                      <div>
                        <p className="font-medium text-text-main">SP XML Metadata</p>
                        <code className="block break-all font-mono text-xs">{samlMetadataUrl}</code>
                      </div>
                      <a
                        href={samlMetadataUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        download="10router-sp-metadata.xml"
                        className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
                      >
                        <span className="material-symbols-outlined text-[16px]">download</span>
                        Download XML
                      </a>
                    </div>
                  </div>

                  <div className="flex flex-col sm:flex-row gap-2 pt-2 border-t border-border/50">
                    <Button
                      type="button"
                      variant="primary"
                      loading={samlLoading}
                      onClick={() => saveSamlSettings(oidcForm.authMode)}
                      className="w-full sm:w-auto"
                    >
                      Save SAML settings
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      loading={samlTestLoading}
                      onClick={testSamlConnection}
                      className="w-full sm:w-auto"
                    >
                      Test SAML settings
                    </Button>
                  </div>

                  {samlTestStatus.message && (
                    <p className={`text-xs sm:text-sm ${samlTestStatus.type === "error" ? "text-red-500" : "text-green-500"}`}>
                      {samlTestStatus.message}
                    </p>
                  )}

                  {samlStatus.message && (
                    <p className={`text-xs sm:text-sm ${samlStatus.type === "error" ? "text-red-500" : "text-green-500"}`}>
                      {samlStatus.message}
                    </p>
                  )}
                </div>
              ) : (
                /* OIDC Panel */
                <div className="flex flex-col gap-4 pt-2 border-t border-border/50">
                  <div className="grid grid-cols-1 gap-4">
                    <div className="flex flex-col gap-2">
                      <label className="font-medium text-sm sm:text-base">Issuer URL</label>
                      <Input
                        placeholder="https://auth.example.com/application/o/10router/"
                        value={oidcForm.oidcIssuerUrl}
                        onChange={(e) => updateOidcForm("oidcIssuerUrl", e.target.value)}
                        disabled={loading || oidcLoading}
                      />
                    </div>

                    <div className="flex flex-col gap-2">
                      <label className="font-medium text-sm sm:text-base">Client ID</label>
                      <Input
                        placeholder="10router-dashboard"
                        value={oidcForm.oidcClientId}
                        onChange={(e) => updateOidcForm("oidcClientId", e.target.value)}
                        disabled={loading || oidcLoading}
                      />
                    </div>

                    <div className="flex flex-col gap-2">
                      <label className="font-medium text-sm sm:text-base">Client Secret</label>
                      <Input
                        type="password"
                        placeholder="Leave blank to keep existing secret"
                        value={oidcClientSecret}
                        onChange={(e) => setOidcClientSecret(e.target.value)}
                        disabled={loading || oidcLoading}
                      />
                      <p className="text-xs sm:text-sm text-text-muted">This value is write-only after saving.</p>
                    </div>

                    <div className="flex flex-col gap-2">
                      <label className="font-medium text-sm sm:text-base">Scopes</label>
                      <Input
                        placeholder="openid profile email"
                        value={oidcForm.oidcScopes}
                        onChange={(e) => updateOidcForm("oidcScopes", e.target.value)}
                        disabled={loading || oidcLoading}
                      />
                    </div>

                    <div className="flex flex-col gap-2">
                      <label className="font-medium text-sm sm:text-base">Login Button Label</label>
                      <Input
                        placeholder="Sign in with OIDC"
                        value={oidcForm.oidcLoginLabel}
                        onChange={(e) => updateOidcForm("oidcLoginLabel", e.target.value)}
                        disabled={loading || oidcLoading}
                      />
                    </div>
                  </div>

                  <div className="rounded-lg border border-border bg-bg p-3 text-xs sm:text-sm text-text-muted">
                    <p className="font-medium text-text-main mb-1">Redirect URI</p>
                    <code className="block break-all font-mono">{oidcRedirectUri}</code>
                  </div>

                  <div className="flex flex-col sm:flex-row gap-2 pt-2 border-t border-border/50">
                    <Button type="button" variant="primary" loading={oidcLoading} onClick={() => saveOidcSettings()} className="w-full sm:w-auto">
                      Save OIDC settings
                    </Button>
                    <Button type="button" variant="outline" loading={oidcTestLoading} onClick={testOidcConnection} className="w-full sm:w-auto">
                      Test connection
                    </Button>
                  </div>

                  {oidcTestStatus.message && (
                    <p className={`text-xs sm:text-sm ${oidcTestStatus.type === "error" ? "text-red-500" : "text-green-500"}`}>
                      {oidcTestStatus.message}
                    </p>
                  )}

                  {oidcStatus.message && (
                    <p className={`text-xs sm:text-sm ${oidcStatus.type === "error" ? "text-red-500" : "text-green-500"}`}>
                      {oidcStatus.message}
                    </p>
                  )}
                </div>
              )}

              {settings.authMode === "oidc" || settings.authMode === "saml" || settings.authMode === "sso" ? (
                <p className="text-xs sm:text-sm text-amber-600 dark:text-amber-400">
                  SSO login ({settings.ssoType === "saml" ? "SAML 2.0" : "OIDC"}) is currently active. Password login is disabled until you switch back.
                </p>
              ) : null}

              {settings.authMode === "both" && (
                <p className="text-xs sm:text-sm text-amber-600 dark:text-amber-400">
                  Password and SSO login ({settings.ssoType === "saml" ? "SAML 2.0" : "OIDC"}) are both active.
                </p>
              )}
            </div>
          )}
        </Card>
        </div>

        {/* Account actions */}
        <div className="flex flex-col sm:flex-row gap-2">
          <Button
            variant="outline"
            fullWidth
            icon="power_settings_new"
            onClick={() => setShutdownOpen(true)}
            className="text-red-500 border-red-200 hover:bg-red-50 hover:border-red-300"
          >
            Shutdown
          </Button>
          <Button
            variant="outline"
            fullWidth
            icon="logout"
            onClick={handleLogout}
          >
            Logout
          </Button>
        </div>

        {/* App Info */}
        <div className="text-center text-xs sm:text-sm text-text-muted py-4">
          <p>{APP_CONFIG.name} v{APP_CONFIG.version}</p>
          <p className="mt-1">{isRemoteHost ? "Remote Mode" : "Local Mode - All data stored on your machine"}</p>
        </div>
      </div>

      <LanguageSwitcher
        hideTrigger
        isOpen={langOpen}
        onClose={(next) => {
          setLangOpen(false);
          setLocale(next);
        }}
      />

      <ConfirmModal
        isOpen={loginOffConfirmOpen}
        onClose={() => setLoginOffConfirmOpen(false)}
        onConfirm={() => {
          setLoginOffConfirmOpen(false);
          updateRequireLogin(false);
        }}
        title={translate("Turn off the log-in check?")}
        message={translate("Anyone who can reach this port will be able to manage every provider, key and credential without a password. The dashboard keeps a warning banner while it is off.")}
        confirmText={translate("Turn it off")}
        cancelText={translate("Cancel")}
        variant="danger"
      />
      <ConfirmModal
        isOpen={bannerHideConfirmOpen}
        onClose={() => setBannerHideConfirmOpen(false)}
        onConfirm={() => {
          setBannerHideConfirmOpen(false);
          updateHideLoginOffBanner(true);
        }}
        title={translate("Hide the log-in-off warning?")}
        message={translate("The dashboard stays open to anyone who can reach this port — hiding the banner only removes the reminder, not the risk. It comes back automatically if you turn the log-in check on and off again.")}
        confirmText={translate("Hide it")}
        cancelText={translate("Cancel")}
        variant="danger"
      />
      <ConfirmModal
        isOpen={shutdownOpen}
        onClose={() => setShutdownOpen(false)}
        onConfirm={handleShutdown}
        title="Close Proxy"
        message="Are you sure you want to close the proxy server?"
        confirmText="Close"
        cancelText="Cancel"
        variant="danger"
        loading={isShuttingDown}
      />

      <Modal
        isOpen={loginOnPassword.open}
        onClose={() => setLoginOnPassword({ open: false, value: "", confirm: "", error: "", loading: false })}
        title={translate("Set a password to turn on the log-in check")}
        size="sm"
        footer={
          <>
            <Button variant="ghost" onClick={() => setLoginOnPassword({ open: false, value: "", confirm: "", error: "", loading: false })} disabled={loginOnPassword.loading}>
              {translate("Cancel")}
            </Button>
            <Button variant="primary" onClick={enableLoginWithPassword} loading={loginOnPassword.loading}>
              {translate("Set password and turn on")}
            </Button>
          </>
        }
      >
        <p className="text-text-muted mb-3 text-sm">
          {translate("You have not set a dashboard password of your own yet. Choose one now — you will need it to sign in from then on.")}
        </p>
        <div className="flex flex-col gap-3">
          <Input
            type="password"
            value={loginOnPassword.value}
            onChange={(e) => setLoginOnPassword((s) => ({ ...s, value: e.target.value, error: "" }))}
            placeholder={translate("New password")}
            autoFocus
          />
          <Input
            type="password"
            value={loginOnPassword.confirm}
            onChange={(e) => setLoginOnPassword((s) => ({ ...s, confirm: e.target.value, error: "" }))}
            onKeyDown={(e) => { if (e.key === "Enter") enableLoginWithPassword(); }}
            placeholder={translate("Confirm new password")}
          />
          {loginOnPassword.error && <p className="text-xs text-red-500">{loginOnPassword.error}</p>}
        </div>
      </Modal>

      <Modal
        isOpen={dbAuth.open}
        onClose={() => setDbAuth({ open: false, mode: "", password: "" })}
        title="Confirm Password"
        size="sm"
        footer={
          <>
            <Button variant="ghost" onClick={() => setDbAuth({ open: false, mode: "", password: "" })} disabled={dbLoading}>
              Cancel
            </Button>
            <Button variant="primary" onClick={handleDbAuthConfirm} loading={dbLoading} disabled={!dbAuth.password}>
              Confirm
            </Button>
          </>
        }
      >
        <p className="text-text-muted mb-3 text-sm">
          Enter your current password to {dbAuth.mode === "export" ? "export" : "import"} the database.
        </p>
        <Input
          type="password"
          value={dbAuth.password}
          onChange={(e) => setDbAuth((s) => ({ ...s, password: e.target.value }))}
          onKeyDown={(e) => { if (e.key === "Enter" && dbAuth.password) handleDbAuthConfirm(); }}
          placeholder="Current password"
          autoFocus
        />
      </Modal>
    </div>
  );
}
