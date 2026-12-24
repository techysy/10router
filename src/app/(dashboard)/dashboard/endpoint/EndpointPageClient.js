"use client";

import { useState, useEffect, useRef, useCallback } from "react";
import PropTypes from "prop-types";
import { Card, Button, Input, Modal, CardSkeleton, Toggle, ConfirmModal, ModelSelectModal } from "@/shared/components";
import { useCopyToClipboard } from "@/shared/hooks/useCopyToClipboard";
import {
  TUNNEL_BENEFITS,
  TUNNEL_PING_INTERVAL_MS,
  TUNNEL_PING_MAX_MS,
  STATUS_POLL_FAST_MS,
  REACHABLE_MISS_THRESHOLD,
  CLIENT_PING_FAST_MS,
} from "./endpointConstants";
import { clientPingUrl, clientPingAny } from "./endpointPing";
import useSettingsStore from "@/store/settingsStore";
import EndpointRow from "./components/EndpointRow";
import StatusAlert from "./components/StatusAlert";
import Tooltip from "./components/Tooltip";
import SecurityWarning from "./components/SecurityWarning";
import GatewayStatusBar from "./components/GatewayStatusBar";
import { translate } from "@/i18n/runtime";

// Compact token counts for the per-key daily-limit row (100000000 → "100M").
function formatTokenCount(n) {
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  return String(n);
}

// Mirasim (and other agents) point at 10Router with one of the API keys created
// here. The digest groups today's rows by key → endpoint → model; flatten all
// keys/endpoints into a single model list first. Raw ids are kept (an id is a
// real model), but the card groups them by vendor family: `zai_glm-5.3-flash`,
// `glm-5.3-flash` and `GLM 5.3 Flash` are one family, punctuation/case/prefix
// differences included. Rules mirror the feige-fry-cards vendor logos, and the
// assets are copied from that project into /providers/feige-*.png.
const ACTIVE_MODEL_FAMILIES = [
  ["deepseek", "deepseek", "DeepSeek"],
  ["hy", "hunyuan", "Hunyuan"],
  ["hunyuan", "hunyuan", "Hunyuan"],
  ["qwen", "qwen", "Qwen"],
  // qwork-auto is a QwenWork routing alias, not a separate product family.
  ["qwork", "qwen", "Qwen"],
  // zhipu/glm/zcode share the official Zhipu mark (feige's mapping).
  ["zhipu", "zhipu", "Zhipu"],
  ["glm", "zhipu", "GLM"],
  ["zcode", "zhipu", "ZCode"],
  ["chatglm", "zhipu", "ChatGLM"],
  ["claude", "claude", "Claude"],
  ["anthropic", "claude", "Claude"],
  ["gemini", "gemini", "Gemini"],
  ["kimi", "kimi", "Kimi"],
  ["moonshot", "moonshot", "Moonshot"],
  ["minimax", "minimax", "MiniMax"],
  ["doubao", "doubao", "Doubao"],
  ["gpt", "openai", "GPT"],
  ["openai", "openai", "OpenAI"],
  ["step", "stepfun", "Step"],
  ["codebuddy", "codebuddy", "CodeBuddy"],
  ["grok", "grok", "Grok"],
  ["longcat", "longcat", "LongCat"],
  ["mimo", "xiaomimimo", "MiMo"],
  ["dots", "dotsstudio", "Dots"],
  ["muse", "muse", "Muse"],
  ["ling", "ling", "Ling"],
  ["upstage", "upstage", "Upstage"],
];

// Normalize a model id/display name the way feige does: lowercase, strip
// routing prefixes, separators and version suffixes before matching a family.
function activeModelFamily(raw, display) {
  const norm = String(raw || "")
    .toLowerCase()
    .replace(/^.*[\/]/, "")
    .replace(/[\s_.:/]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  const hay = `${norm} ${String(display || "").toLowerCase()}`;
  for (const [needle, icon, label] of ACTIVE_MODEL_FAMILIES) {
    if (new RegExp(`(?:^|[^a-z])${needle}(?:[0-9.]*(?:[^a-z]|$))`).test(hay)) return { icon, label };
  }
  return { icon: null, label: "Other" };
}

function ActiveModelsDigestCard({ keys, keylessDigest }) {
  const models = new Map();
  // Per-key digests, then the keyless digest (synced/imported usage that has no
  // API key and therefore no row in `keys`) flattened the same way.
  const digests = [];
  for (const k of keys || []) {
    if (k.endpointDigest) digests.push(k.endpointDigest);
  }
  if (keylessDigest) digests.push(keylessDigest);
  for (const digest of digests) {
    if (!digest?.activeEndpoints) continue;
    for (const e of digest.endpoints || []) {
      for (const m of e.models || []) {
        const raw = m.rawModel;
        if (!raw) continue;
        const key = `${raw}|${m.provider || ""}`;
        const entry = models.get(key) || {
          key,
          display: m.modelDisplay || raw,
          raw,
          requests: 0,
          tokens: 0,
        };
        entry.requests += m.requests || 0;
        entry.tokens += m.tokens || 0;
        models.set(key, entry);
      }
    }
  }
  const flat = [...models.values()].sort(
    (a, b) => b.requests - a.requests || b.tokens - a.tokens || a.display.localeCompare(b.display)
  );
  if (!flat.length) return null;
  const families = new Map();
  for (const m of flat) {
    const f = activeModelFamily(m.raw, m.display);
    const key = f.icon || f.label;
    const group = families.get(key) || {
      key,
      label: f.label,
      icon: f.icon,
      requests: 0,
      tokens: 0,
      models: [],
    };
    group.requests += m.requests;
    group.tokens += m.tokens;
    group.models.push(m);
    families.set(key, group);
  }
  const active = [...families.values()].sort(
    (a, b) => b.requests - a.requests || b.tokens - a.tokens || a.label.localeCompare(b.label)
  );
  return (
    <Card padding="sm" className="px-4 py-2.5">
      <div className="mb-2 flex items-center gap-2 text-xs">
        <span className="material-symbols-outlined text-[16px] text-text-muted">hub</span>
        <span className="font-semibold text-text-main">{translate("Active model families today")}</span>
        <span className="text-text-muted tabular-nums">
          {translate("Active")} <b className="font-semibold text-primary">{active.length}</b>
        </span>
      </div>
      {/* One card per vendor family, with the feige-fry-cards vendor logo and
          every model in that family listed under it. Same model across keys or
          wire paths is counted once; spelling/case/punctuation variants land
          in the same family card. */}
      <div className="grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-3">
        {active.map((f) => (
          <section key={f.key} className="min-w-0 rounded-lg border border-border bg-surface-2/40 px-3 py-2">
            <div className="flex min-w-0 items-center gap-2">
              {f.icon ? (
                <img
                  src={`/providers/feige-${f.icon}.png`}
                  alt=""
                  width={20}
                  height={20}
                  className="size-5 shrink-0 rounded object-contain"
                  loading="lazy"
                  decoding="async"
                />
              ) : (
                <span className="material-symbols-outlined size-5 shrink-0 text-[18px] text-text-muted">category</span>
              )}
              <span className="min-w-0 truncate font-semibold text-text-main" title={f.label}>{f.label}</span>
              <span className="ml-auto shrink-0 text-text-muted tabular-nums">
                {f.requests} {translate("requests")} · {formatTokenCount(f.tokens)} {translate("tokens")}
              </span>
            </div>
            <div className="mt-1 flex min-w-0 flex-col gap-0.5">
              {f.models.map((m) => (
                <div key={m.key} className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 tabular-nums">
                  <span className="min-w-0 break-words text-text-main" title={m.raw !== m.display ? m.raw : undefined}>
                    {m.display}
                  </span>
                  <span className="shrink-0 text-text-muted">
                    {m.requests} {translate("requests")} · {formatTokenCount(m.tokens)} {translate("tokens")}
                  </span>
                </div>
              ))}
            </div>
          </section>
        ))}
      </div>
    </Card>
  );
}

// Key names are stored verbatim, and the app-generated ones are English
// ("Default Key", and the " (rotated)" suffix the rotate endpoint appends), so
// a localized UI would otherwise mix languages inside one line. Known English
// names translate through the dictionary; user-typed names miss the lookup and
// come back unchanged. The suffix is peeled off first so repeated rotations
// ("x (rotated) (rotated)") still translate their base name.
function translateKeyName(name) {
  if (!name || typeof name !== "string") return name;
  const m = /^(.*?)((?:\s*\(rotated\))*)$/.exec(name);
  const base = translate(m[1]);
  const rounds = (m[2].match(/\(rotated\)/g) || []).length;
  if (!rounds) return base;
  return `${base} ${Array.from({ length: rounds }, () => translate("(rotated)")).join(" ")}`;
}

export default function APIPageClient({ machineId }) {
  const [keys, setKeys] = useState([]);
  // Digest for usage rows without an API key (synced/imported usage) — it has
  // no key row to ride on, so /api/keys returns it beside the per-key digests.
  const [keylessDigest, setKeylessDigest] = useState(null);
  const [loading, setLoading] = useState(true);
  const [showAddModal, setShowAddModal] = useState(false);
  const [newKeyName, setNewKeyName] = useState("");
  const [newKeyLimit, setNewKeyLimit] = useState("");
  const [limitModal, setLimitModal] = useState(null); // key record being edited | null
  const [limitInput, setLimitInput] = useState("");
  const [limitSaving, setLimitSaving] = useState(false);

  // Key Access Control Modal (Allowed Models & Combos).
  // allowedModels/allowedCombos are the checked concrete ids; allowedPatterns
  // is the wildcard escape hatch (anthropic/*, *claude*) the backend also
  // matches (checkApiKeyModelAccess) — a pure checkbox picker would lose it.
  const [accessModal, setAccessModal] = useState(null);
  const [allowedModels, setAllowedModels] = useState([]);
  const [allowedCombos, setAllowedCombos] = useState([]);
  const [allowedPatterns, setAllowedPatterns] = useState("");
  const [accessSaving, setAccessSaving] = useState(false);
  const [showAccessSelect, setShowAccessSelect] = useState(false);
  const [activeProviders, setActiveProviders] = useState([]);
  const [comboNames, setComboNames] = useState([]);

  const [createdKey, setCreatedKey] = useState(null);
  const [confirmState, setConfirmState] = useState(null);

  const [requireApiKey, setRequireApiKey] = useState(false);
  const [dailyLimitEnabled, setDailyLimitEnabled] = useState(true);
  const [apiKeyRotation, setApiKeyRotation] = useState(false);
  const [rotatingKeys, setRotatingKeys] = useState(false);
  const rotateGuardRef = useRef(false); // blocks double-submit before React re-renders
  const [rotatedKeysSummary, setRotatedKeysSummary] = useState(null);
  const [requireLogin, setRequireLogin] = useState(true);
  const [hasPassword, setHasPassword] = useState(true);
 const [tunnelDashboardAccess, setTunnelDashboardAccess] = useState(false);

 // Cloudflare Tunnel state
  const [tunnelChecking, setTunnelChecking] = useState(true);
  const [tunnelEnabled, setTunnelEnabled] = useState(false);
  const [tunnelReachable, setTunnelReachable] = useState(false);
  const [tunnelUrl, setTunnelUrl] = useState("");
  const [tunnelPublicUrl, setTunnelPublicUrl] = useState("");
  const [tunnelLoading, setTunnelLoading] = useState(false);
  const [tunnelProgress, setTunnelProgress] = useState("");
  const [tunnelStatus, setTunnelStatus] = useState(null);
  const [showEnableTunnelModal, setShowEnableTunnelModal] = useState(false);
  const [showDisableTunnelModal, setShowDisableTunnelModal] = useState(false);

  // Tailscale state
  const [tsEnabled, setTsEnabled] = useState(false);
  const [tsReachable, setTsReachable] = useState(false);
  const [tsUrl, setTsUrl] = useState("");
  const [tsLoading, setTsLoading] = useState(false);
  const [tsProgress, setTsProgress] = useState("");
  const [tsStatus, setTsStatus] = useState(null);
  const [tsAuthUrl, setTsAuthUrl] = useState("");
  const [tsAuthLabel, setTsAuthLabel] = useState("");
  const [tsInstalled, setTsInstalled] = useState(null); // null=checking, true/false
  const [tsInstalling, setTsInstalling] = useState(false);
  const [tsInstallLog, setTsInstallLog] = useState([]);
  const [tsSudoPassword, setTsSudoPassword] = useState("");
  const [tsConnecting, setTsConnecting] = useState(false);
  const [showTsModal, setShowTsModal] = useState(false);
  const [showDisableTsModal, setShowDisableTsModal] = useState(false);
  const tsLogRef = useRef(null);

  // Debounce reachable=false: server may briefly return false during background refresh.
  // Only flip UI to "reconnecting" after N consecutive misses to avoid spinner flicker.
  const tunnelMissRef = useRef(0);
  const tsMissRef = useRef(0);
  // Browser-side reachable cache (independent of backend DNS quirks)
  const tunnelClientReachableRef = useRef(false);
  const tsClientReachableRef = useRef(false);
  // Track whether reachable=true was ever observed in this session.
  // Distinguishes "Checking..." (initial cold cache) from "Reconnecting..." (lost connection).
  const tunnelEverReachableRef = useRef(false);
  const tsEverReachableRef = useRef(false);
  const [tunnelEverReachable, setTunnelEverReachable] = useState(false);
  const [tsEverReachable, setTsEverReachable] = useState(false);

  // API key visibility toggle state
  const [visibleKeys, setVisibleKeys] = useState(new Set());

  // Client-side local/remote detection (UI hint only, not a security gate)
  const [isRemoteHost, setIsRemoteHost] = useState(false);
  useEffect(() => {
    if (typeof window !== "undefined")
      setIsRemoteHost(!["localhost", "127.0.0.1", "::1"].includes(window.location.hostname));
  }, []);

  const { copied, copy } = useCopyToClipboard();

  // Security gate: block remote exposure while dashboard uses default password or login is off.
  const isLoginUnsafe = !requireLogin || !hasPassword;
  const unsafeReason = !requireLogin
    ? "Enable \"Require login\" and set a custom password before activating the tunnel."
    : "Set a dashboard password before activating the tunnel.";

  // Auto-scroll install log
  useEffect(() => {
    if (tsLogRef.current) tsLogRef.current.scrollTop = tsLogRef.current.scrollHeight;
  }, [tsInstallLog]);

  useEffect(() => {
    fetchData();
    loadSettings();
  }, []);

  // Keep the per-key digest card on the SAME 60s cadence as GatewayStatusBar's
  // today stats — the card used to fetch /api/keys once on mount, so its
  // per-key counts froze at page load while the bar kept ticking, and the two
  // numbers drifted apart on a page left open. Visibility-return refreshes
  // both at once. Keys churn rarely; one light GET per minute is nothing next
  // to the stats poll already running.
  useEffect(() => {
    const refreshDigest = async () => {
      try {
        const res = await fetch("/api/keys");
        if (!res.ok) return;
        const data = await res.json();
        if (Array.isArray(data.keys)) setKeys(data.keys);
        setKeylessDigest(data.keylessDigest || null);
      } catch { /* keep the last painted rows */ }
    };
    const id = setInterval(() => { if (!document.hidden) refreshDigest(); }, 60000);
    const onVisible = () => { if (document.visibilityState === "visible") refreshDigest(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  // Status poll: only while degraded (not yet reachable). Stop once healthy to avoid spam.
  // Visibility re-check: refresh once when tab becomes visible.
  useEffect(() => {
    const anyEnabled = tunnelEnabled || tsEnabled;
    if (!anyEnabled) return;
    const tunnelHealthy = !tunnelEnabled || tunnelReachable;
    const tsHealthy = !tsEnabled || tsReachable;
    const allHealthy = tunnelHealthy && tsHealthy;
    const onVisible = () => { if (!document.hidden) syncTunnelStatus(); };
    document.addEventListener("visibilitychange", onVisible);
    if (allHealthy) return () => document.removeEventListener("visibilitychange", onVisible);
    const timer = setInterval(() => { if (!document.hidden) syncTunnelStatus(); }, STATUS_POLL_FAST_MS);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [tunnelEnabled, tsEnabled, tunnelReachable, tsReachable]);

  // Browser-side periodic ping: probes tunnel/tailscale URLs directly so UI stays
  // "reachable" even when backend DNS (1.1.1.1) hiccups on *.ts.net or *.trycloudflare.com.
  // Adaptive: slow when healthy, fast when degraded; pause when tab hidden.
  useEffect(() => {
    const probeBoth = async () => {
      if (document.hidden) return;
      if (tunnelEnabled && (tunnelUrl || tunnelPublicUrl)) {
        const ok = await clientPingAny(tunnelPublicUrl, tunnelUrl);
        tunnelClientReachableRef.current = ok;
        if (ok) { tunnelMissRef.current = 0; setTunnelReachable(true); if (!tunnelEverReachableRef.current) { tunnelEverReachableRef.current = true; setTunnelEverReachable(true); } }
        else { tunnelMissRef.current += 1; if (tunnelMissRef.current >= REACHABLE_MISS_THRESHOLD) setTunnelReachable(false); }
      } else {
        tunnelClientReachableRef.current = false;
      }
      if (tsEnabled && tsUrl) {
        const ok = await clientPingUrl(tsUrl);
        tsClientReachableRef.current = ok;
        if (ok) { tsMissRef.current = 0; setTsReachable(true); if (!tsEverReachableRef.current) { tsEverReachableRef.current = true; setTsEverReachable(true); } }
        else { tsMissRef.current += 1; if (tsMissRef.current >= REACHABLE_MISS_THRESHOLD) setTsReachable(false); }
      } else {
        tsClientReachableRef.current = false;
      }
    };
    const anyEnabled = (tunnelEnabled && (tunnelUrl || tunnelPublicUrl)) || (tsEnabled && tsUrl);
    if (!anyEnabled) return;
    probeBoth();
    const tunnelHealthy = !tunnelEnabled || tunnelReachable;
    const tsHealthy = !tsEnabled || tsReachable;
    if (tunnelHealthy && tsHealthy) return;
    const id = setInterval(probeBoth, CLIENT_PING_FAST_MS);
    return () => clearInterval(id);
  }, [tunnelEnabled, tunnelUrl, tunnelPublicUrl, tsEnabled, tsUrl, tunnelReachable, tsReachable]);

  // Client-side reachable only (server no longer probes; watchdog handles backend health).
  // Miss-debounce: only flip to false after N consecutive misses.
  const updateReachable = useCallback((_unused, clientRef, missRef, setter, everRef, everSetter) => {
    const reachable = clientRef.current;
    if (reachable) {
      missRef.current = 0;
      setter(true);
      if (!everRef.current) {
        everRef.current = true;
        everSetter(true);
      }
    } else {
      missRef.current += 1;
      if (missRef.current >= REACHABLE_MISS_THRESHOLD) setter(false);
    }
  }, []);

  // Trust user intent (settingsEnabled): UI stays "enabled" while watchdog restarts process
  const syncTunnelStatus = async () => {
    try {
      const statusRes = await fetch("/api/tunnel/status", { cache: "no-store" });
      if (!statusRes.ok) return;
      const data = await statusRes.json();
      const tEnabled = data.tunnel?.settingsEnabled ?? data.tunnel?.enabled ?? false;
      const tUrl = data.tunnel?.tunnelUrl || "";
      setTunnelUrl(tUrl);
      setTunnelPublicUrl(data.tunnel?.publicUrl || "");
      setTunnelEnabled(tEnabled);
      updateReachable(null, tunnelClientReachableRef, tunnelMissRef, setTunnelReachable, tunnelEverReachableRef, setTunnelEverReachable);

      const tsEn = data.tailscale?.settingsEnabled ?? data.tailscale?.enabled ?? false;
      const tsUrlVal = data.tailscale?.tunnelUrl || "";
      setTsUrl(tsUrlVal);
      setTsEnabled(tsEn);
      updateReachable(null, tsClientReachableRef, tsMissRef, setTsReachable, tsEverReachableRef, setTsEverReachable);
    } catch { /* ignore poll errors */ }
  };

  const loadSettings = async () => {
    setTunnelChecking(true);
    try {
      const [settingsData, statusRes] = await Promise.all([
        useSettingsStore.getState().fetchSettings(),
        fetch("/api/tunnel/status", { cache: "no-store" })
      ]);
      if (settingsData) {
        setRequireApiKey(settingsData.requireApiKey || false);
        setDailyLimitEnabled(settingsData.dailyTokenLimitEnabled !== false);
        setApiKeyRotation(settingsData.apiKeyRotation === true);
        setRequireLogin(settingsData.requireLogin !== false);
        setHasPassword(settingsData.hasPassword || false);
        setTunnelDashboardAccess(settingsData.tunnelDashboardAccess || false);
      }
      if (statusRes.ok) {
        const data = await statusRes.json();
        const tEnabled = data.tunnel?.settingsEnabled ?? data.tunnel?.enabled ?? false;
        const tUrl = data.tunnel?.tunnelUrl || "";
        setTunnelUrl(tUrl);
        setTunnelPublicUrl(data.tunnel?.publicUrl || "");
        setTunnelEnabled(tEnabled);
        updateReachable(null, tunnelClientReachableRef, tunnelMissRef, setTunnelReachable, tunnelEverReachableRef, setTunnelEverReachable);

        const tsEn = data.tailscale?.settingsEnabled ?? data.tailscale?.enabled ?? false;
        const tsUrlVal = data.tailscale?.tunnelUrl || "";
        setTsUrl(tsUrlVal);
        setTsEnabled(tsEn);
        updateReachable(null, tsClientReachableRef, tsMissRef, setTsReachable, tsEverReachableRef, setTsEverReachable);
      }
    } catch (error) {
      console.log("Error loading settings:", error);
    } finally {
      setTunnelChecking(false);
    }
  };

  const handleTunnelDashboardAccess = async (value) => {
    try {
      const updated = await useSettingsStore.getState().patchSettings({ tunnelDashboardAccess: value });
      if (updated) setTunnelDashboardAccess(value);
    } catch (error) {
      console.log("Error updating tunnelDashboardAccess:", error);
    }
  };

  const handleRequireApiKey = async (value) => {
    try {
      const updated = await useSettingsStore.getState().patchSettings({ requireApiKey: value });
      if (updated) setRequireApiKey(value);
    } catch (error) {
      console.log("Error updating requireApiKey:", error);
    }
  };

  const handleDailyLimitEnabled = async (value) => {
    try {
      const updated = await useSettingsStore.getState().patchSettings({ dailyTokenLimitEnabled: value });
      if (updated) setDailyLimitEnabled(value);
    } catch (error) {
      console.log("Error updating dailyTokenLimitEnabled:", error);
    }
  };

  const handleApiKeyRotation = async (value) => {
    try {
      const updated = await useSettingsStore.getState().patchSettings({ apiKeyRotation: value });
      if (updated) setApiKeyRotation(value);
      return !!updated;
    } catch (error) {
      console.log("Error updating apiKeyRotation:", error);
      return false;
    }
  };

  const handleRotateKeys = async () => {
    // Close the confirm dialog right away and block re-entry — a second click
    // while the request is in flight would rotate every key again.
    if (rotateGuardRef.current) return;
    rotateGuardRef.current = true;
    setConfirmState(null);
    setRotatingKeys(true);
    try {
      const res = await fetch("/api/keys/rotate", { method: "POST" });
      if (res.ok) {
        const data = await res.json();
        // Reload keys list; user must copy the new keys from the result modal
        const keysRes = await fetch("/api/keys");
        if (keysRes.ok) {
          const keysData = await keysRes.json();
          setKeys(keysData.keys || []);
          setKeylessDigest(keysData.keylessDigest || null);
        }
        setRotatedKeysSummary(data);
      }
    } catch (error) {
      console.log("Error rotating keys:", error);
    } finally {
      setRotatingKeys(false);
      rotateGuardRef.current = false;
    }
  };

  const fetchData = async () => {
    try {
      const fetchKeys = async () => {
        const res = await fetch("/api/keys");
        if (!res.ok) return [];
        const data = await res.json();
        setKeylessDigest(data.keylessDigest || null);
        return data.keys || [];
      };

      let existing = await fetchKeys();
      // Auto-provision a default key for first-time users so the endpoint works out of the box.
      if (existing.length === 0) {
        try {
          const createRes = await fetch("/api/keys", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name: "Default Key" }),
          });
          if (createRes.ok) existing = await fetchKeys();
        } catch { /* fall through to empty render */ }
      }
      setKeys(existing);
    } catch (error) {
      console.log("Error fetching data:", error);
    } finally {
      setLoading(false);
    }
  };

  // u2500u2500u2500 Cloudflare Tunnel handlers
  // Ping tunnel health until reachable. Race multiple URLs (shortlink + direct) — 1 OK is enough.
  const pingTunnelHealth = async (...urls) => {
    setTunnelLoading(true);
    setTunnelProgress("Waiting for tunnel ready...");
    const targets = urls.filter(Boolean).map((u) => `${u}/api/health`);
    const start = Date.now();
    while (Date.now() - start < TUNNEL_PING_MAX_MS) {
      await new Promise((r) => setTimeout(r, TUNNEL_PING_INTERVAL_MS));
      const ok = await Promise.any(targets.map(async (h) => {
        const p = await fetch(h, { mode: "cors", cache: "no-store" });
        if (p.ok) return true;
        throw new Error("not ready");
      })).catch(() => false);
      if (ok) {
        setTunnelEnabled(true);
        setTunnelLoading(false);
        setTunnelProgress("");
        return true;
      }
      // Every 5 pings (~10s), check if backend process still alive
      if ((Date.now() - start) % 10000 < TUNNEL_PING_INTERVAL_MS) {
        try {
          const statusRes = await fetch("/api/tunnel/status");
          if (statusRes.ok) {
            const status = await statusRes.json();
            if (!status.tunnel?.enabled) {
              setTunnelStatus({ type: "error", message: translate("Tunnel process stopped unexpectedly.") });
              setTunnelLoading(false);
              setTunnelProgress("");
              return false;
            }
          }
        } catch { /* ignore */ }
      }
    }
    setTunnelStatus({ type: "error", message: translate("Tunnel created but not reachable. Please try again.") });
    setTunnelLoading(false);
    setTunnelProgress("");
    return false;
  };

  const handleEnableTunnel = async () => {
    setShowEnableTunnelModal(false);
    setTunnelLoading(true);
    setTunnelStatus(null);
    setTunnelProgress("Creating tunnel...");

    // Poll download progress while enable request is pending
    let polling = true;
    const pollProgress = async () => {
      while (polling) {
        try {
          const r = await fetch("/api/tunnel/status");
          if (r.ok) {
            const s = await r.json();
            if (s.download?.downloading) {
              setTunnelProgress(`Downloading cloudflared... ${s.download.progress}%`);
            } else if (polling) {
              setTunnelProgress("Creating tunnel...");
            }
          }
        } catch { /* ignore */ }
        await new Promise((r) => setTimeout(r, 1000));
      }
    };
    pollProgress();

    try {
      const res = await fetch("/api/tunnel/enable", { method: "POST" });
      polling = false;
      const data = await res.json();
      if (!res.ok) {
        setTunnelStatus({ type: "error", message: data.error || "Failed to enable tunnel" });
        return;
      }

      const url = data.tunnelUrl;
      if (!url) {
        setTunnelStatus({ type: "error", message: translate("No tunnel URL returned") });
        return;
      }

      setTunnelUrl(url);
      setTunnelPublicUrl(data.publicUrl || "");
      await pingTunnelHealth(data.publicUrl, url);
    } catch (error) {
      setTunnelStatus({ type: "error", message: error.message });
    } finally {
      polling = false;
      setTunnelLoading(false);
      setTunnelProgress("");
    }
  };

  const handleDisableTunnel = async () => {
    setTunnelLoading(true);
    setTunnelStatus(null);
    try {
      const res = await fetch("/api/tunnel/disable", { method: "POST" });
      const data = await res.json();
      if (res.ok) {
        setTunnelEnabled(false);
        setTunnelUrl("");
        setShowDisableTunnelModal(false);
        setTunnelStatus({ type: "success", message: translate("Tunnel disabled") });
      } else {
        setTunnelStatus({ type: "error", message: data.error || translate("Failed to disable tunnel") });
      }
    } catch (error) {
      setTunnelStatus({ type: "error", message: error.message });
    } finally {
      setTunnelLoading(false);
    }
  };

  // u2500u2500u2500 Tailscale handlers
  const checkTailscaleInstalled = async () => {
    setTsInstalled(null);
    try {
      const res = await fetch("/api/tunnel/tailscale-check");
      if (res.ok) {
        const data = await res.json();
        setTsInstalled(data.installed);
        return data;
      }
    } catch { /* ignore */ }
    setTsInstalled(false);
    return { installed: false };
  };

  const handleInstallTailscale = async () => {
    setTsInstalling(true);
    setTsStatus(null);
    setTsInstallLog([]);
    try {
      const res = await fetch("/api/tunnel/tailscale-install", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sudoPassword: tsSudoPassword }),
      });
      setTsSudoPassword("");

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const parts = buffer.split("\n\n");
        buffer = parts.pop() || "";
        for (const part of parts) {
          const lines = part.split("\n");
          let event = "progress";
          let data = null;
          for (const line of lines) {
            if (line.startsWith("event: ")) event = line.slice(7).trim();
            if (line.startsWith("data: ")) {
              try { data = JSON.parse(line.slice(6)); } catch { /* skip */ }
            }
          }
          if (!data) continue;
          if (event === "progress") {
            setTsInstallLog((prev) => [...prev.slice(-50), data.message]);
          } else if (event === "done") {
            setTsInstalled(true);
            setTsInstalling(false);
            setShowTsModal(false);
            handleConnectTailscale();
            return;
          } else if (event === "error") {
            setTsStatus({ type: "error", message: data.error || translate("Install failed") });
          }
        }
      }
    } catch (e) {
      setTsStatus({ type: "error", message: e.message });
    } finally {
      setTsInstalling(false);
    }
  };

  // Ping Tailscale health until reachable
  const pingTsHealth = async (url) => {
    setTsProgress(translate("Waiting for Tailscale ready..."));
    const healthUrl = `${url}/api/health`;
    const start = Date.now();
    while (Date.now() - start < TUNNEL_PING_MAX_MS) {
      await new Promise((r) => setTimeout(r, TUNNEL_PING_INTERVAL_MS));
      try {
        const ping = await fetch(healthUrl, { mode: "no-cors", cache: "no-store" });
        if (ping.ok || ping.type === "opaque") return true;
      } catch { /* not ready yet */ }
    }
    return false;
  };

  // Show inline login button instead of auto-opening popup (browsers block popups
  // opened after async work because the user gesture is lost).
  const requestUserAuth = (url, label) => {
    setTsAuthUrl(url);
    setTsAuthLabel(label);
  };

  const clearUserAuth = () => {
    setTsAuthUrl("");
    setTsAuthLabel("");
  };

  const handleConnectTailscale = async () => {
    setShowTsModal(false);
    setTsConnecting(true);
    setTsLoading(true);
    setTsStatus(null);
    setTsProgress("Connecting...");
    clearUserAuth();
    try {
      const res = await fetch("/api/tunnel/tailscale-enable", { method: "POST" });
      const data = await res.json();

      if (res.ok && data.success) {
        setTsUrl(data.tunnelUrl || "");
        const reachable = await pingTsHealth(data.tunnelUrl);
        setTsEnabled(true);
        setTsStatus(reachable ? null : { type: "warning", message: translate("Connected but not reachable yet.") });
        return;
      }

      if (data.needsLogin && data.authUrl) {
        requestUserAuth(data.authUrl, translate("Open Login Page"));
        setTsProgress(translate("Login required — click \"Open Login Page\" to continue"));
        for (let i = 0; i < 40; i++) {
          await new Promise((r) => setTimeout(r, 3000));
          try {
            const r2 = await fetch("/api/tunnel/tailscale-check");
            if (r2.ok) {
              const check = await r2.json();
              if (check.loggedIn) {
                clearUserAuth();
                setTsProgress(translate("Starting funnel..."));
                const res2 = await fetch("/api/tunnel/tailscale-enable", { method: "POST" });
                const data2 = await res2.json();
                if (res2.ok && data2.success) {
                  setTsUrl(data2.tunnelUrl || "");
                  const ok2 = await pingTsHealth(data2.tunnelUrl);
                  setTsEnabled(true);
                  setTsStatus(ok2 ? null : { type: "warning", message: translate("Connected but not reachable yet.") });
                } else if (data2.funnelNotEnabled && data2.enableUrl) {
                  await pollFunnelEnable(data2.enableUrl);
                } else {
                  setTsStatus({ type: "error", message: data2.error || translate("Failed to start funnel") });
                }
                return;
              }
            }
          } catch { /* retry */ }
        }
        clearUserAuth();
        setTsStatus({ type: "error", message: translate("Login timed out. Please try again.") });
        return;
      }

      if (data.funnelNotEnabled && data.enableUrl) {
        await pollFunnelEnable(data.enableUrl);
        return;
      }

      setTsStatus({ type: "error", message: data.error || translate("Failed to connect") });
    } catch (error) {
      setTsStatus({ type: "error", message: error.message });
    } finally {
      setTsLoading(false);
      setTsConnecting(false);
      setTsProgress("");
      clearUserAuth();
    }
  };

  const pollFunnelEnable = async (enableUrl) => {
    requestUserAuth(enableUrl, translate("Open Funnel Settings"));
    setTsProgress(translate("Click \"Open Funnel Settings\" to enable Funnel..."));
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 3000));
      try {
        const res = await fetch("/api/tunnel/tailscale-enable", { method: "POST" });
        const data = await res.json();
        if (res.ok && data.success) {
          clearUserAuth();
          setTsUrl(data.tunnelUrl || "");
          const ok3 = await pingTsHealth(data.tunnelUrl);
          setTsEnabled(true);
          setTsStatus(ok3 ? null : { type: "warning", message: translate("Connected but not reachable yet.") });
          return;
        }
        if (data.funnelNotEnabled) continue;
        if (data.error) {
          clearUserAuth();
          setTsStatus({ type: "error", message: data.error });
          return;
        }
      } catch { /* retry */ }
    }
    clearUserAuth();
    setTsStatus({ type: "error", message: translate("Timed out waiting for Funnel to be enabled.") });
  };

  const handleDisableTailscale = async () => {
    setTsLoading(true);
    setTsStatus(null);
    try {
      const res = await fetch("/api/tunnel/tailscale-disable", { method: "POST" });
      const data = await res.json();
      if (res.ok) {
        setTsEnabled(false);
        setTsUrl("");
        setShowDisableTsModal(false);
        setTsStatus({ type: "success", message: translate("Tailscale disabled") });
      } else {
        setTsStatus({ type: "error", message: data.error || translate("Failed to disable Tailscale") });
      }
    } catch (e) {
      setTsStatus({ type: "error", message: e.message });
    } finally {
      setTsLoading(false);
    }
  };

  const handleOpenTsModal = async () => {
    setTsStatus(null);
    setTsInstallLog([]);
    const data = await checkTailscaleInstalled();
    if (data?.installed && data?.hasCachedPassword) {
      handleConnectTailscale();
    } else {
      setShowTsModal(true);
    }
  };

  const handleCreateKey = async () => {
    if (!newKeyName.trim()) return;

    try {
      const res = await fetch("/api/keys", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: newKeyName.trim(),
          dailyTokenLimit: newKeyLimit.trim() ? Number(newKeyLimit.trim()) : undefined,
        }),
      });
      const data = await res.json();

      if (res.ok) {
        setCreatedKey(data.key);
        await fetchData();
        setNewKeyName("");
        setNewKeyLimit("");
        setShowAddModal(false);
      }
    } catch (error) {
      console.log("Error creating key:", error);
    }
  };

  // PUTs the per-key daily cap (empty input → null = unlimited). fetchData
  // re-runs so the row shows the fresh limit AND its today-usage join.
  const handleSaveLimit = async () => {
    if (!limitModal) return;
    setLimitSaving(true);
    try {
      const res = await fetch(`/api/keys/${limitModal.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ dailyTokenLimit: limitInput.trim() ? Number(limitInput.trim()) : null }),
      });
      if (res.ok) {
        setLimitModal(null);
        await fetchData();
      }
    } catch (error) {
      console.log("Error saving daily limit:", error);
    } finally {
      setLimitSaving(false);
    }
  };

  // Open the access-control modal: split the stored whitelist into concrete
  // checked ids (checkbox-able) and wildcard patterns (advanced box). The
  // backend matches wildcards in allowedModels only (checkApiKeyModelAccess),
  // so patterns live in the models field on save — round-trip is lossless.
  const openAccessModal = async (key) => {
    setAccessModal(key);
    const allModels = key.allowedModels || [];
    setAllowedModels(allModels.filter((m) => !m.includes("*")));
    setAllowedPatterns(allModels.filter((m) => m.includes("*")).join(", "));
    setAllowedCombos(key.allowedCombos || []);
    // Lazy-load the picker's data sources once (cheap; powers both sections).
    if (activeProviders.length === 0 || comboNames.length === 0) {
      try {
        const [providersRes, combosRes] = await Promise.all([
          fetch("/api/providers", { cache: "no-store" }),
          fetch("/api/combos", { cache: "no-store" }),
        ]);
        if (providersRes.ok) {
          const data = await providersRes.json();
          setActiveProviders(data.connections || []);
        }
        if (combosRes.ok) {
          const data = await combosRes.json();
          setComboNames((data.combos || []).map((c) => c.name));
        }
      } catch { /* picker degrades to empty lists; advanced box still works */ }
    }
  };

  // ModelSelectModal hands us {value}; combos and models share the picker, so
  // the combo-name list decides which field a pick lands in. Placeholder rows
  // (custom-provider prefill) are meaningless in a whitelist — skip them.
  const handleAccessSelect = (model) => {
    const value = model?.value;
    if (!value || model?.isPlaceholder) return;
    if (comboNames.includes(value)) {
      setAllowedCombos((prev) => (prev.includes(value) ? prev : [...prev, value]));
    } else {
      setAllowedModels((prev) => (prev.includes(value) ? prev : [...prev, value]));
    }
  };

  const handleAccessDeselect = (model) => {
    const value = model?.value;
    if (!value) return;
    if (comboNames.includes(value)) {
      setAllowedCombos((prev) => prev.filter((m) => m !== value));
    } else {
      setAllowedModels((prev) => prev.filter((m) => m !== value));
    }
  };

  const handleSaveAccess = async () => {
    if (!accessModal) return;
    setAccessSaving(true);
    try {
      const patterns = allowedPatterns
        .split(/[\n,]/)
        .map((s) => s.trim())
        .filter(Boolean);
      const models = [...allowedModels, ...patterns];

      const res = await fetch(`/api/keys/${accessModal.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          allowedModels: models.length > 0 ? models : null,
          allowedCombos: allowedCombos.length > 0 ? allowedCombos : null,
        }),
      });
      if (res.ok) {
        setAccessModal(null);
        await fetchData();
      }
    } catch (error) {
      console.log("Error saving key access control:", error);
    } finally {
      setAccessSaving(false);
    }
  };

  const handleDeleteKey = async (id) => {
    setConfirmState({
      title: translate("Delete API Key"),
      message: translate("Delete this API key?"),
      onConfirm: async () => {
        setConfirmState(null);
        try {
          const res = await fetch(`/api/keys/${id}`, { method: "DELETE" });
          if (res.ok) {
            setKeys(keys.filter((k) => k.id !== id));
            setVisibleKeys(prev => {
              const next = new Set(prev);
              next.delete(id);
              return next;
            });
          }
        } catch (error) {
          console.log("Error deleting key:", error);
        }
      }
    });
  };

  const handleToggleKey = async (id, isActive) => {
    try {
      const res = await fetch(`/api/keys/${id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ isActive }),
      });
      if (res.ok) {
        setKeys(prev => prev.map(k => k.id === id ? { ...k, isActive } : k));
      }
    } catch (error) {
      console.log("Error toggling key:", error);
    }
  };

  const maskKey = (fullKey) => {
    if (!fullKey || fullKey.length <= 10) return fullKey || "";
    return fullKey.slice(0, 6) + "•".repeat(fullKey.length - 10) + fullKey.slice(-4);
  };

  const toggleKeyVisibility = (keyId) => {
    setVisibleKeys(prev => {
      const next = new Set(prev);
      if (next.has(keyId)) next.delete(keyId);
      else next.add(keyId);
      return next;
    });
  };

  const [baseUrl, setBaseUrl] = useState("/v1");

  // Hydration fix: Only access window on client side
  useEffect(() => {
    if (typeof window !== "undefined") {
      setBaseUrl(`${window.location.origin}/v1`);
    }
  }, []);

  if (loading) {
    return (
      <div className="flex flex-col gap-3">
        <CardSkeleton />
        <CardSkeleton />
      </div>
    );
  }

  const currentEndpoint = baseUrl;

  return (
    <div className="flex flex-col gap-3">
      {/* Gateway status bar: live requests / today / next reset at a glance */}
      <GatewayStatusBar />

      <ActiveModelsDigestCard keys={keys} keylessDigest={keylessDigest} />

      {/* Endpoint Card */}
      <Card>
        <h2 className="text-lg font-semibold mb-4 flex items-center gap-2">
          <span className="material-symbols-outlined text-primary">api</span>
          {translate("API Endpoint")}
        </h2>

        {/* Endpoint rows */}
        <div className="flex flex-col gap-2">
          {/* Local */}
          <EndpointRow
            label={translate("Local")}
            url={currentEndpoint}
            copyId="local_url"
            copied={copied}
            onCopy={copy}
          />
          {/* Cloudflare Tunnel */}
          <div className="flex items-center gap-2">
            <span className={`text-xs font-mono px-1.5 py-0.5 rounded shrink-0 min-w-[88px] text-center ${
              tunnelEnabled ? "bg-primary/10 text-primary" : "bg-surface-2 text-text-muted"
            }`}>Tunnel</span>
            {tunnelEnabled && !tunnelLoading && tunnelReachable ? (
              <>
                <Input value={`${tunnelPublicUrl || tunnelUrl}/v1`} readOnly className="flex-1 font-mono text-sm" />
                <button
                  onClick={() => copy(`${tunnelPublicUrl || tunnelUrl}/v1`, "tunnel_url")}
                  className="p-2 hover:bg-black/5 dark:hover:bg-white/5 rounded text-text-muted hover:text-primary transition-colors shrink-0"
                >
                  <span className="material-symbols-outlined text-[18px]">{copied === "tunnel_url" ? "check" : "content_copy"}</span>
                </button>
                <button
                  onClick={() => setShowDisableTunnelModal(true)}
                  className="p-2 hover:bg-red-500/10 rounded text-red-500 transition-colors shrink-0"
                  title={translate("Disable Tunnel")}
                >
                  <span className="material-symbols-outlined text-[18px]">power_settings_new</span>
                </button>
              </>
            ) : tunnelEnabled && !tunnelLoading && !tunnelReachable ? (
              <>
                <div className="flex-1 flex items-center gap-2 px-3 py-1.5 rounded border border-amber-300 dark:border-amber-800 bg-amber-500/5 text-sm text-amber-600 dark:text-amber-400">
                  <span className="material-symbols-outlined animate-spin text-sm">progress_activity</span>
                  {tunnelEverReachable ? translate("Tunnel reconnecting...") : translate("Tunnel checking...")}
                </div>
                <button
                  onClick={() => setShowDisableTunnelModal(true)}
                  className="p-2 hover:bg-red-500/10 rounded text-red-500 transition-colors shrink-0"
                  title={translate("Disable Tunnel")}
                >
                  <span className="material-symbols-outlined text-[18px]">power_settings_new</span>
                </button>
              </>
            ) : tunnelLoading ? (
              <>
                <div className="flex-1 flex items-center gap-2 px-3 py-1.5 rounded border border-border bg-surface text-sm text-text-muted">
                  <span className="material-symbols-outlined animate-spin text-sm">progress_activity</span>
                  {tunnelProgress || translate("Creating tunnel...")}
                </div>
                <button
                  onClick={() => { setTunnelLoading(false); setTunnelProgress(""); }}
                  className="p-2 hover:bg-red-500/10 rounded text-red-500 transition-colors shrink-0"
                  title={translate("Stop")}
                >
                  <span className="material-symbols-outlined text-[18px]">power_settings_new</span>
                </button>
              </>
            ) : tunnelStatus?.type === "error" ? (
              <>
                <div className="flex-1 flex items-center gap-2 px-3 py-1.5 rounded border border-red-300 dark:border-red-800 bg-red-500/5 text-sm text-red-600 dark:text-red-400">
                  <span className="material-symbols-outlined text-sm">error</span>
                  {tunnelStatus.message}
                </div>
                <Button size="sm" icon="cloud_upload" onClick={() => setShowEnableTunnelModal(true)}>{translate("Enable")}</Button>
              </>
            ) : tunnelChecking ? (
              <>
                <div className="flex-1 flex items-center gap-2 px-3 py-1.5 rounded border border-border bg-surface text-sm text-text-muted">
                  <span className="material-symbols-outlined animate-spin text-sm">progress_activity</span>
                  Checking...
                </div>
                <button
                  onClick={() => setTunnelChecking(false)}
                  className="p-2 hover:bg-red-500/10 rounded text-red-500 transition-colors shrink-0"
                  title={translate("Stop")}
                >
                  <span className="material-symbols-outlined text-[18px]">power_settings_new</span>
                </button>
              </>
            ) : (
              <Button
                size="sm"
                icon="cloud_upload"
                onClick={() => {
                  if (isLoginUnsafe) {
                    setTunnelStatus({ type: "error", message: `${translate("Security required")}: ${unsafeReason}` });
                    return;
                  }
                  if (!requireApiKey) {
                    setTunnelStatus({ type: "error", message: translate("Security required: Enable \"Require API key\" before activating the tunnel.") });
                    return;
                  }
                  setShowEnableTunnelModal(true);
                }}
              >{translate("Enable")}</Button>
            )}
          </div>
          {/* Tailscale */}
          <div className="flex items-center gap-2">
            <span className={`text-xs font-mono px-1.5 py-0.5 rounded shrink-0 min-w-[88px] text-center ${
              tsEnabled ? "bg-primary/10 text-primary" : "bg-surface-2 text-text-muted"
            }`}>Tailscale</span>
            {tsEnabled && !tsLoading && tsReachable ? (
              <>
                <Input value={`${tsUrl}/v1`} readOnly className="flex-1 font-mono text-sm" />
                <button
                  onClick={() => copy(`${tsUrl}/v1`, "ts_url")}
                  className="p-2 hover:bg-black/5 dark:hover:bg-white/5 rounded text-text-muted hover:text-primary transition-colors shrink-0"
                >
                  <span className="material-symbols-outlined text-[18px]">{copied === "ts_url" ? "check" : "content_copy"}</span>
                </button>
                <button
                  onClick={() => setShowDisableTsModal(true)}
                  className="p-2 hover:bg-red-500/10 rounded text-red-500 transition-colors shrink-0"
                  title={translate("Disable Tailscale")}
                >
                  <span className="material-symbols-outlined text-[18px]">power_settings_new</span>
                </button>
              </>
            ) : tsEnabled && !tsLoading && !tsReachable ? (
              <>
                <div className="flex-1 flex items-center gap-2 px-3 py-1.5 rounded border border-amber-300 dark:border-amber-800 bg-amber-500/5 text-sm text-amber-600 dark:text-amber-400">
                  <span className="material-symbols-outlined animate-spin text-sm">progress_activity</span>
                  {tsEverReachable ? translate("Tailscale reconnecting...") : translate("Tailscale checking...")}
                </div>
                <button
                  onClick={() => setShowDisableTsModal(true)}
                  className="p-2 hover:bg-red-500/10 rounded text-red-500 transition-colors shrink-0"
                  title={translate("Disable Tailscale")}
                >
                  <span className="material-symbols-outlined text-[18px]">power_settings_new</span>
                </button>
              </>
            ) : (tsLoading || tsConnecting) ? (
              <>
                <div className="flex-1 flex items-center gap-2 px-3 py-1.5 rounded border border-border bg-surface text-sm text-text-muted">
                  <span className="material-symbols-outlined animate-spin text-sm">progress_activity</span>
                  {tsProgress || translate("Connecting...")}
                </div>
                {tsAuthUrl && (
                  <Button
                    size="sm"
                    icon="open_in_new"
                    onClick={() => window.open(tsAuthUrl, "tailscale_auth", "width=600,height=700,noopener,noreferrer")}
                  >
                    {tsAuthLabel || translate("Open")}
                  </Button>
                )}
                <button
                  onClick={() => { setTsLoading(false); setTsConnecting(false); setTsProgress(""); clearUserAuth(); }}
                  className="p-2 hover:bg-red-500/10 rounded text-red-500 transition-colors shrink-0"
                  title={translate("Stop")}
                >
                  <span className="material-symbols-outlined text-[18px]">power_settings_new</span>
                </button>
              </>
            ) : tsStatus?.type === "error" ? (
              <>
                <div className="flex-1 flex items-center gap-2 px-3 py-1.5 rounded border border-red-300 dark:border-red-800 bg-red-500/5 text-sm text-red-600 dark:text-red-400">
                  <span className="material-symbols-outlined text-sm">error</span>
                  {tsStatus.message}
                </div>
                <Button size="sm" icon="vpn_lock" onClick={handleOpenTsModal}>{translate("Enable")}</Button>
              </>
            ) : (
              <Button
                size="sm"
                icon="vpn_lock"
                onClick={() => {
                  if (isLoginUnsafe) {
                    setTsStatus({ type: "error", message: `${translate("Security required")}: ${unsafeReason}` });
                    return;
                  }
                  handleOpenTsModal();
                }}
                className="bg-linear-to-r from-indigo-500 to-purple-500 hover:from-indigo-600 hover:to-purple-600 text-white!"
              >{translate("Enable")}</Button>
            )}
          </div>
        </div>

        {/* Pre-enable security gate banner */}
        {isLoginUnsafe && !tunnelEnabled && !tsEnabled && (
          <div className="mt-4">
            <SecurityWarning
              message={unsafeReason}
              action={{ label: translate("Open settings"), href: "/dashboard/profile" }}
            />
          </div>
        )}

        {/* Security warnings when tunnel or tailscale is active */}
        {(tunnelEnabled || tsEnabled) && (
          <div className="mt-4 flex flex-col gap-2">
            {!requireApiKey && (
              <SecurityWarning
                message={translate("Require API key is disabled — your endpoint is publicly accessible without authentication.")}
                action={{ label: translate("Enable"), href: "#require-api-key" }}
              />
            )}
            {(!requireLogin || !hasPassword) && (
              <SecurityWarning
                message={
                  !requireLogin
                    ? translate("Require login is disabled — anyone can access your dashboard via tunnel.")
                    : translate("No dashboard password is set — set one on the Settings page.")
                }
                action={{
                  label: !requireLogin ? translate("Enable") : translate("Change password"),
                  href: "/dashboard/profile",
                }}
              />
            )}
          </div>
        )}

        {/* Tunnel dashboard access option */}
        {(tunnelEnabled || tsEnabled) && (
          <div className="mt-4 pt-4 border-t border-border flex items-center gap-3">
            <Toggle
              checked={tunnelDashboardAccess}
              onChange={() => handleTunnelDashboardAccess(!tunnelDashboardAccess)}
            />
            <div className="flex items-center gap-1.5">
              <p className="font-medium text-sm">{translate("Allow dashboard access via tunnel")}</p>
              <Tooltip text={translate("When enabled, the dashboard can be accessed through your tunnel or Tailscale URL (login still required). When disabled, dashboard access via tunnel/Tailscale is completely blocked.")} />
            </div>
          </div>
        )}
      </Card>

      {/* API Keys */}
      <Card id="require-api-key">
        <div className="flex items-center justify-between mb-4">
          <h2 className="text-lg font-semibold flex items-center gap-2">
            <span className="material-symbols-outlined text-primary">vpn_key</span>
            {translate("API Keys")}
          </h2>
          <Button icon="add" onClick={() => setShowAddModal(true)}>
            {translate("Create Key")}
          </Button>
        </div>

        <div className="flex items-center justify-between pb-4 mb-4 border-b border-border">
          <div>
            <p className="font-medium">{translate("Require API key")}</p>
            <p className="text-sm text-text-muted">{translate("Requests without a valid key will be rejected")}</p>
          </div>
          <Toggle
            checked={requireApiKey}
            onChange={(next) => {
              if (!next) {
                // Disabling exposes the endpoint — confirm before applying.
                setConfirmState({
                  title: translate("Disable API key requirement?"),
                  message:
                    translate("Requests without a valid key will be accepted while this is off. You can re-enable it at any time."),
                  onConfirm: () => handleRequireApiKey(false),
                });
              } else {
                handleRequireApiKey(true);
              }
            }}
          />
        </div>

        {isRemoteHost && !requireApiKey && (
          <div className="mb-4 -mt-2">
            <SecurityWarning message={translate("Endpoint is exposed without an API key.")} />
          </div>
        )}

        <div className="flex items-center justify-between pb-4 mb-4 border-b border-border">
          <div>
            <p className="font-medium">{translate("Daily token limits")}</p>
            <p className="text-sm text-text-muted">{translate("Master switch for the per-key daily token caps. Turning this off stops enforcement but keeps every key's configured limit.")}</p>
          </div>
          <Toggle
            checked={dailyLimitEnabled}
            onChange={handleDailyLimitEnabled}
          />
        </div>

        {/* Experimental: key secret rotation — one compact row; the verbose
            mechanics live in the Tooltip, re-issue only exists while enabled. */}
        <div className="flex items-center justify-between py-4 mb-4 border-b border-border gap-3">
          <div className="flex items-center gap-1.5 min-w-0">
            <div className="min-w-0">
              <p className="font-medium flex items-center gap-2">
                {translate("Key secret rotation")}
                <span className="text-[10px] uppercase tracking-wide px-1.5 py-0.5 rounded bg-amber-500/10 text-amber-600 dark:text-amber-400">
                  {translate("Experimental")}
                </span>
              </p>
              <p className="text-sm text-text-muted truncate">
                {translate("Sign new keys with an auto-generated secret instead of the built-in one")}
              </p>
            </div>
            <Tooltip text={translate("When enabled, the HMAC secret used for API key CRC is auto-generated to the data directory (api-key-secret, mode 0600) — or set API_KEY_SECRET to pin your own (env always wins). Existing keys keep working only if they were issued under the same secret; enabling invalidates previously issued keys, and Re-issue all keys re-creates every stored key under the current secret so clients can be updated in one step.")} />
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {apiKeyRotation && (
              <Button
                size="xs"
                onClick={() =>
                  setConfirmState({
                    title: translate("Re-issue all API keys?"),
                    message:
                      translate("Every existing key will be replaced with a new one signed under the current secret. All clients using old keys will stop working until updated. This cannot be undone."),
                    onConfirm: handleRotateKeys,
                  })
                }
                disabled={rotatingKeys}
              >
                {rotatingKeys ? translate("Rotating…") : translate("Rotate all")}
              </Button>
            )}
            <Toggle
              checked={apiKeyRotation}
              onChange={(next) => {
                if (next) {
                  setConfirmState({
                    title: translate("Enable key secret rotation?"),
                    message:
                      translate("New keys will be signed with an auto-generated secret. Keys issued BEFORE enabling will stop validating and cannot be restored — re-create them and update every client. This cannot be undone silently."),
                    onConfirm: () => handleApiKeyRotation(true),
                  });
                } else {
                  setConfirmState({
                    title: translate("Disable key secret rotation?"),
                    message:
                      translate("New keys will be signed with the built-in secret again. Keys issued while rotation was enabled will stop validating — re-create them and update every client."),
                    onConfirm: () => handleApiKeyRotation(false),
                  });
                }
              }}
            />
          </div>
        </div>

        {keys.length === 0 ? (
          <div className="text-center py-12">
            <div className="inline-flex items-center justify-center w-16 h-16 rounded-full bg-primary/10 text-primary mb-4">
              <span className="material-symbols-outlined text-[32px]">vpn_key</span>
            </div>
            <p className="text-text-main font-medium mb-1">{translate("No API keys yet")}</p>
            <p className="text-sm text-text-muted mb-4">{translate("Create your first API key to get started")}</p>
            <Button icon="add" onClick={() => setShowAddModal(true)}>
              {translate("Create Key")}
            </Button>
          </div>
        ) : (
          <div className="flex flex-col">
            {keys.map((key) => (
              <div
                key={key.id}
                className={`group flex flex-col sm:flex-row sm:items-center justify-between py-3 gap-2 border-b border-black/[0.03] dark:border-white/[0.03] last:border-b-0 ${key.isActive === false ? "opacity-60" : ""}`}
              >
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-medium">{translateKeyName(key.name)}</p>
                  <div className="flex items-center gap-2 mt-1">
                    <code className="text-xs text-text-muted font-mono">
                      {visibleKeys.has(key.id) ? key.key : maskKey(key.key)}
                    </code>
                    <button
                      onClick={() => toggleKeyVisibility(key.id)}
                      className="p-1 hover:bg-black/5 dark:hover:bg-white/5 rounded text-text-muted hover:text-primary transition-all"
                      title={visibleKeys.has(key.id) ? translate("Hide key") : translate("Show key")}
                    >
                      <span className="material-symbols-outlined text-[14px]">
                        {visibleKeys.has(key.id) ? "visibility_off" : "visibility"}
                      </span>
                    </button>
                    <button
                      onClick={() => copy(key.key, key.id)}
                      className="p-1 hover:bg-black/5 dark:hover:bg-white/5 rounded text-text-muted hover:text-primary transition-all"
                    >
                      <span className="material-symbols-outlined text-[14px]">
                        {copied === key.id ? "check" : "content_copy"}
                      </span>
                    </button>
                  </div>
                  <p className="text-xs text-text-muted mt-1">
                    {translate("Created")} {new Date(key.createdAt).toLocaleDateString()}
                  </p>
                  {key.dailyTokenLimit ? (
                    <p className={`text-xs mt-1 ${(key.todayTokens || 0) >= key.dailyTokenLimit ? "text-red-500" : "text-text-muted"}`}>
                      {translate("Today")}: {formatTokenCount(key.todayTokens || 0)} / {formatTokenCount(key.dailyTokenLimit)} {translate("tokens")}
                      {(key.todayTokens || 0) >= key.dailyTokenLimit ? ` — ${translate("Limit reached")}` : ""}
                    </p>
                  ) : null}
                  {(key.allowedModels?.length || key.allowedCombos?.length) ? (
                    <p className="text-xs text-primary mt-1 flex items-center gap-1">
                      <span className="material-symbols-outlined text-[13px]">tune</span>
                      {translate("Allowed")}: {[
                        key.allowedModels?.length ? `${key.allowedModels.length} ${translate("models")}` : null,
                        key.allowedCombos?.length ? `${key.allowedCombos.length} ${translate("combos")}` : null,
                      ].filter(Boolean).join(" · ")}
                    </p>
                  ) : null}
                  {key.isActive === false && (
                    <p className="text-xs text-orange-500 mt-1">{translate("Paused")}</p>
                  )}
                </div>
                <div className="flex items-center gap-1.5 self-end sm:self-auto shrink-0">
                  <button
                    onClick={() => openAccessModal(key)}
                    className="p-2 hover:bg-black/5 dark:hover:bg-white/5 rounded text-text-muted hover:text-primary transition-all"
                    title={translate("Allowed Models & Combos")}
                  >
                    <span className="material-symbols-outlined text-[18px]">
                      tune
                    </span>
                  </button>
                  <button
                    onClick={() => {
                      setLimitModal(key);
                      setLimitInput(key.dailyTokenLimit ? String(key.dailyTokenLimit) : "");
                    }}
                    className="p-2 hover:bg-black/5 dark:hover:bg-white/5 rounded text-text-muted hover:text-primary transition-all"
                    title={translate("Edit Daily Token Limit")}
                  >
                    <span className="material-symbols-outlined text-[18px]">
                      {key.dailyTokenLimit ? "edit_calendar" : "calendar_month"}
                    </span>
                  </button>
                  <Toggle
                    size="sm"
                    checked={key.isActive ?? true}
                    onChange={(checked) => {
                      if (key.isActive && !checked) {
                        setConfirmState({
                          title: translate("Pause API Key"),
                          message: `${translate("Pause API key")} "${key.name}"?\n\n${translate("This key will stop working immediately but can be resumed later.")}`,
                          onConfirm: async () => {
                            setConfirmState(null);
                            handleToggleKey(key.id, checked);
                          }
                        });
                      } else {
                        handleToggleKey(key.id, checked);
                      }
                    }}
                    title={key.isActive ? translate("Pause key") : translate("Resume key")}
                  />
                  <button
                    onClick={() => handleDeleteKey(key.id)}
                    className="p-2 hover:bg-red-500/10 rounded text-red-500 opacity-100 sm:opacity-0 sm:group-hover:opacity-100 transition-all"
                  >
                    <span className="material-symbols-outlined text-[18px]">delete</span>
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </Card>

      {/* Add Key Modal */}
      <Modal
        isOpen={showAddModal}
        title={translate("Create API Key")}
        onClose={() => {
          setShowAddModal(false);
          setNewKeyName("");
          setNewKeyLimit("");
        }}
      >
        <div className="flex flex-col gap-4">
          <Input
            label={translate("Key Name")}
            value={newKeyName}
            onChange={(e) => setNewKeyName(e.target.value)}
            placeholder={translate("Production Key")}
          />
          <Input
            label={translate("Daily Token Limit")}
            type="number"
            min="0"
            value={newKeyLimit}
            onChange={(e) => setNewKeyLimit(e.target.value)}
            placeholder={translate("e.g. 100000000 — empty means unlimited")}
          />
          <div className="flex gap-2">
            <Button onClick={handleCreateKey} fullWidth disabled={!newKeyName.trim()}>
              {translate("Create")}
            </Button>
            <Button
              onClick={() => {
                setShowAddModal(false);
                setNewKeyName("");
                setNewKeyLimit("");
              }}
              variant="ghost"
              fullWidth
            >{translate("Cancel")}</Button>
          </div>
        </div>
      </Modal>

      {/* Edit Daily Token Limit Modal */}
      <Modal
        isOpen={!!limitModal}
        title={`${translate("Edit Daily Token Limit")}${limitModal ? ` — ${translateKeyName(limitModal.name)}` : ""}`}
        onClose={() => setLimitModal(null)}
      >
        <div className="flex flex-col gap-4">
          <Input
            label={translate("Daily Token Limit")}
            type="number"
            min="0"
            value={limitInput}
            onChange={(e) => setLimitInput(e.target.value)}
            placeholder={translate("e.g. 100000000 — empty means unlimited")}
            hint={translate("Leave empty to remove the limit.")}
          />
          <div className="flex gap-2">
            <Button onClick={handleSaveLimit} fullWidth disabled={limitSaving}>
              {translate("Save")}
            </Button>
            <Button onClick={() => setLimitModal(null)} variant="ghost" fullWidth>{translate("Cancel")}</Button>
          </div>
        </div>
      </Modal>

      {/* Edit Allowed Models & Combos Modal. Checkbox-first (issue: textareas
          were "复古且不友好"): concrete ids come from the same multi-select
          picker the combo editor uses; the wildcard box stays as the advanced
          escape hatch the backend matches (anthropic/*, *claude*). */}
      <Modal
        isOpen={!!accessModal}
        title={`${translate("Allowed Models & Combos")}${accessModal ? ` — ${translateKeyName(accessModal.name)}` : ""}`}
        onClose={() => setAccessModal(null)}
      >
        <div className="flex flex-col gap-4">
          <p className="text-xs text-text-muted">
            {translate("Restrict this key to specific models or combos. Leave empty for unrestricted access.")}
          </p>

          {/* Checked models */}
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between">
              <label className="text-xs font-medium text-text-muted">{translate("Allowed Models")}</label>
              <Button size="sm" variant="secondary" icon="add" onClick={() => setShowAccessSelect(true)}>
                {translate("Pick models")}
              </Button>
            </div>
            {allowedModels.length > 0 ? (
              <div className="flex flex-wrap gap-1.5 max-h-32 overflow-y-auto rounded-lg border border-border bg-surface-2 p-2">
                {allowedModels.map((m) => (
                  <span key={m} className="inline-flex items-center gap-1 rounded-full bg-primary/10 border border-primary/30 pl-2 pr-1 py-0.5 text-[11px] font-mono text-primary">
                    {m}
                    <button
                      onClick={() => setAllowedModels((prev) => prev.filter((x) => x !== m))}
                      className="rounded-full p-0.5 hover:bg-primary/20 transition-colors"
                      title={translate("Remove")}
                    >
                      <span className="material-symbols-outlined leading-none" style={{ fontSize: "12px" }}>close</span>
                    </button>
                  </span>
                ))}
              </div>
            ) : (
              <p className="text-[11px] text-text-muted italic">{translate("No models selected — unrestricted unless combos or patterns are set.")}</p>
            )}
          </div>

          {/* Checked combos */}
          <div className="flex flex-col gap-1.5">
            <label className="text-xs font-medium text-text-muted">{translate("Allowed Combos")}</label>
            {comboNames.length > 0 ? (
              <div className="flex flex-wrap gap-x-4 gap-y-1.5 rounded-lg border border-border bg-surface-2 p-2 max-h-28 overflow-y-auto">
                {comboNames.map((name) => (
                  <label key={name} className="flex items-center gap-1.5 text-xs cursor-pointer select-none">
                    <input
                      type="checkbox"
                      className="w-3.5 h-3.5 rounded border-border accent-primary cursor-pointer"
                      checked={allowedCombos.includes(name)}
                      onChange={(e) =>
                        setAllowedCombos((prev) =>
                          e.target.checked ? [...prev, name] : prev.filter((x) => x !== name)
                        )
                      }
                    />
                    <span className="font-mono">{name}</span>
                  </label>
                ))}
              </div>
            ) : (
              <p className="text-[11px] text-text-muted italic">{translate("No combos yet.")}</p>
            )}
          </div>

          {/* Advanced: wildcard patterns */}
          <details className="group">
            <summary className="cursor-pointer text-xs font-medium text-text-muted hover:text-text-main transition-colors select-none list-none flex items-center gap-1">
              <span className="material-symbols-outlined text-[14px] transition-transform group-open:rotate-90">chevron_right</span>
              {translate("Wildcard patterns (advanced)")}
            </summary>
            <div className="mt-2 flex flex-col gap-1.5">
              <textarea
                rows={2}
                value={allowedPatterns}
                onChange={(e) => setAllowedPatterns(e.target.value)}
                placeholder="anthropic/*, *claude*"
                className="w-full text-xs font-mono p-2.5 rounded-lg border border-border bg-surface-2 focus:outline-none focus:border-primary resize-y"
              />
              <p className="text-[11px] text-text-muted">
                {translate("Patterns like anthropic/* or *claude* match whole providers/families. One per line or comma-separated.")}
              </p>
            </div>
          </details>

          <div className="flex gap-2">
            <Button onClick={handleSaveAccess} fullWidth disabled={accessSaving}>
              {translate("Save")}
            </Button>
            <Button onClick={() => setAccessModal(null)} variant="ghost" fullWidth>{translate("Cancel")}</Button>
          </div>
        </div>
      </Modal>

      {/* Multi-select model picker (same component the combo editor uses:
          click to add, click again to remove; combos route to their own list
          via handleAccessSelect). */}
      {showAccessSelect && (
        <ModelSelectModal
          isOpen={showAccessSelect}
          onClose={() => setShowAccessSelect(false)}
          onSelect={handleAccessSelect}
          onDeselect={handleAccessDeselect}
          activeProviders={activeProviders}
          title={translate("Pick allowed models")}
          addedModelValues={[...allowedModels, ...allowedCombos]}
          closeOnSelect={false}
        />
      )}

      {/* Rotated Keys Modal */}
      <Modal
        isOpen={!!rotatedKeysSummary}
        title={translate("Keys Re-issued")}
        onClose={() => setRotatedKeysSummary(null)}
      >
        <div className="flex flex-col gap-4">
          <div className="bg-yellow-50 dark:bg-yellow-900/20 border border-yellow-200 dark:border-yellow-800 rounded-lg p-4">
            <p className="text-sm text-yellow-800 dark:text-yellow-200 mb-2 font-medium">
              {translate("Save these keys now — shown only once")}
            </p>
            <p className="text-sm text-yellow-700 dark:text-yellow-300">
              {translate("Old keys no longer work. Update every client with the new values below.")}
            </p>
          </div>
          <div className="flex flex-col gap-2 max-h-72 overflow-y-auto">
            {(rotatedKeysSummary?.rotated || []).map((r) => (
              <div key={r.id} className="flex flex-col gap-1">
                <p className="text-xs font-medium text-text-muted">{translateKeyName(r.name)}</p>
                <div className="flex gap-2">
                  <Input value={r.key} readOnly className="flex-1 font-mono text-xs" />
                  <Button
                    variant="secondary"
                    icon={copied === `rot_${r.id}` ? "check" : "content_copy"}
                    onClick={() => copy(r.key, `rot_${r.id}`)}
                  >
                    {copied === `rot_${r.id}` ? "Copied!" : "Copy"}
                  </Button>
                </div>
              </div>
            ))}
          </div>
          <Button onClick={() => setRotatedKeysSummary(null)} fullWidth>{translate("Done")}
          </Button>
        </div>
      </Modal>

      {/* Created Key Modal */}
      <Modal
        isOpen={!!createdKey}
        title={translate("API Key Created")}
        onClose={() => setCreatedKey(null)}
      >
        <div className="flex flex-col gap-4">
          <div className="bg-yellow-50 dark:bg-yellow-900/20 border border-yellow-200 dark:border-yellow-800 rounded-lg p-4">
            <p className="text-sm text-yellow-800 dark:text-yellow-200 mb-2 font-medium">
              {translate("Save this key now!")}
            </p>
            <p className="text-sm text-yellow-700 dark:text-yellow-300">
              {translate("This is the only time you will see this key. Store it securely.")}
            </p>
          </div>
          <div className="flex gap-2">
            <Input
              value={createdKey || ""}
              readOnly
              className="flex-1 font-mono text-sm"
            />
            <Button
              variant="secondary"
              icon={copied === "created_key" ? "check" : "content_copy"}
              onClick={() => copy(createdKey, "created_key")}
            >
              {copied === "created_key" ? translate("Copied!") : translate("Copy")}
            </Button>
          </div>
          <Button onClick={() => setCreatedKey(null)} fullWidth>{translate("Done")}
          </Button>
        </div>
      </Modal>

      {/* Enable Tunnel Modal */}
      <Modal
        isOpen={showEnableTunnelModal}
        title={translate("Enable Tunnel")}
        onClose={() => setShowEnableTunnelModal(false)}
      >
        <div className="flex flex-col gap-4">
          <div className="bg-surface-2 border border-border-subtle rounded-lg p-4">
            <div className="flex items-start gap-3">
              <span className="material-symbols-outlined text-primary">cloud_upload</span>
              <div>
                <p className="text-sm text-text-main font-medium mb-1">{translate("Cloudflare Tunnel")}</p>
                <p className="text-sm text-text-muted">{translate("Expose your local 10Router to the internet. No port forwarding, no static IP needed. Share endpoint URL with your team or use it in Cursor, Cline, and other AI tools from anywhere.")}</p>
              </div>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            {TUNNEL_BENEFITS.map((benefit) => (
              <div key={benefit.title} className="flex flex-col items-center text-center p-3 rounded-lg bg-sidebar/50">
                <span className="material-symbols-outlined text-xl text-primary mb-1">{benefit.icon}</span>
                <p className="text-xs font-semibold">{benefit.title}</p>
                <p className="text-xs text-text-muted">{benefit.desc}</p>
              </div>
            ))}
          </div>

          <p className="text-xs text-text-muted">{translate("Requires outbound port 7844 (TCP/UDP). Connection may take 10-30s.")}</p>

          <div className="flex gap-2">
            <Button onClick={handleEnableTunnel} fullWidth>
              {translate("Start Tunnel")}
            </Button>
            <Button onClick={() => setShowEnableTunnelModal(false)} variant="ghost" fullWidth>{translate("Cancel")}</Button>
          </div>
        </div>
      </Modal>

      {/* Disable Cloudflare Tunnel Modal */}
      <Modal
        isOpen={showDisableTunnelModal}
        title={translate("Disable Tunnel")}
        onClose={() => !tunnelLoading && setShowDisableTunnelModal(false)}
      >
        <div className="flex flex-col gap-4">
          <p className="text-sm text-text-muted">{translate("The Cloudflare tunnel will be disconnected. Remote access via tunnel URL will stop working.")}</p>
          <div className="flex gap-2">
            <Button onClick={handleDisableTunnel} fullWidth disabled={tunnelLoading} variant="danger">
              {tunnelLoading ? "Disabling..." : "Disable"}
            </Button>
            <Button onClick={() => setShowDisableTunnelModal(false)} variant="ghost" fullWidth disabled={tunnelLoading}>{translate("Cancel")}</Button>
          </div>
        </div>
      </Modal>

      {/* Tailscale Modal */}
      <Modal
        isOpen={showTsModal}
        title={translate("Tailscale Funnel")}
        onClose={() => { if (!tsInstalling) { setShowTsModal(false); setTsSudoPassword(""); setTsStatus(null); } }}
      >
        <div className="flex flex-col gap-4">
          {/* Checking state */}
          {tsInstalled === null && (
            <p className="text-sm text-text-muted flex items-center gap-2">
              <span className="material-symbols-outlined animate-spin text-sm">progress_activity</span>{translate("Checking...")}</p>
          )}

          {/* Not installed */}
          {tsInstalled === false && !tsInstalling && (
            <div className="flex flex-col gap-3">
              <p className="text-sm text-text-muted">Tailscale is not installed. Install it to enable Funnel.</p>
              <div className="flex gap-2">
                <Button onClick={handleInstallTailscale} fullWidth>{translate("Install Tailscale")}</Button>
                <Button onClick={() => setShowTsModal(false)} variant="ghost" fullWidth>{translate("Cancel")}</Button>
              </div>
            </div>
          )}

          {/* Installing with progress log */}
          {tsInstalling && (
            <div className="flex flex-col gap-2">
              <div className="flex items-center gap-2 text-sm text-text-muted">
                <span className="material-symbols-outlined animate-spin text-sm">progress_activity</span>
                Installing Tailscale...
              </div>
              {tsInstallLog.length > 0 && (
                <div ref={tsLogRef} className="bg-black/5 dark:bg-white/5 rounded p-2 max-h-40 overflow-y-auto font-mono text-xs text-text-muted">
                  {tsInstallLog.map((line, i) => (
                    <div key={i}>{line}</div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Installed: show Connect button */}
          {tsInstalled === true && !tsInstalling && (
            <div className="flex flex-col gap-3">
              <div className="flex items-center gap-2 text-sm text-green-600 dark:text-green-400">
                <span className="material-symbols-outlined text-[16px]">check_circle</span>
                Tailscale installed
              </div>
              <div className="flex gap-2">
                <Button
                  onClick={() => handleConnectTailscale()}
                  fullWidth
                >{translate("Connect")}</Button>
                <Button onClick={() => setShowTsModal(false)} variant="ghost" fullWidth>{translate("Cancel")}</Button>
              </div>
            </div>
          )}

          {tsStatus && <StatusAlert status={tsStatus} />}
        </div>
      </Modal>

      {/* Disable Tailscale Modal */}
      <Modal
        isOpen={showDisableTsModal}
        title={translate("Disable Tailscale")}
        onClose={() => !tsLoading && setShowDisableTsModal(false)}
      >
        <div className="flex flex-col gap-4">
          <p className="text-sm text-text-muted">Tailscale Funnel will be stopped. Remote access via Tailscale URL will stop working.</p>
          <div className="flex gap-2">
            <Button onClick={handleDisableTailscale} fullWidth disabled={tsLoading} variant="danger">
              {tsLoading ? "Disabling..." : "Disable"}
            </Button>
            <Button onClick={() => setShowDisableTsModal(false)} variant="ghost" fullWidth disabled={tsLoading}>{translate("Cancel")}</Button>
          </div>
        </div>
      </Modal>

      {/* Confirm Modal */}
      <ConfirmModal
        isOpen={!!confirmState}
        onClose={() => setConfirmState(null)}
        onConfirm={() => {
          // Close before running: several onConfirm handlers open a follow-up
          // modal (e.g. rotated-keys summary) that this dialog would cover,
          // and a still-open Confirm button invites double submits.
          const fn = confirmState?.onConfirm;
          setConfirmState(null);
          fn?.();
        }}
        title={confirmState?.title || "Confirm"}
        message={confirmState?.message}
        variant="danger"
      />
    </div>
  );
}


APIPageClient.propTypes = {
  machineId: PropTypes.string.isRequired,
};
