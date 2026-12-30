"use client";

import { useCallback, useEffect, useState } from "react";
import { Button, Card, ConfirmModal, Input, Toggle } from "@/shared/components";
import { onLocaleChange, translate } from "@/i18n/runtime";
import { SUPABASE_TABLE_SQL } from "@/lib/cloudBackup/constants.js";

// 云端备份：三个云端可各自独立启用、独立配置与定时，备份同一份整库配置快照
// （与「下载备份」同源），恢复时选择来源云端。
const PROVIDER_ORDER = ["turso", "cloudflare", "supabase"];

const PROVIDER_META = {
  turso: {
    label: "Turso",
    icon: "database",
    help: "Uses Turso's SQL over HTTP API; the sync_blob table is created automatically.",
    fields: [
      { key: "tursoUrl", label: "Database URL", placeholder: "libsql://your-db.turso.io" },
      { key: "token", label: "Auth Token", placeholder: "eyJ...", secret: true },
    ],
    tutorial: {
      title: "How to set up Turso",
      steps: [
        "Sign up / sign in at https://app.turso.tech (or install the Turso CLI and run `turso auth signup`).",
        "Create a database: Dashboard → Create Database (pick the region closest to you), or run `turso db create 10router-backup`.",
        "Copy the Database URL from the database overview — it looks like `libsql://<name>-<org>.turso.io` — and paste it into Database URL.",
        "Create a token: run `turso db tokens create 10router-backup`, or create one in the dashboard, then paste it into Auth Token.",
        "Save settings, turn on Enable, then click Back up now. The `sync_blob` table is created automatically on the first backup.",
      ],
      note: "Tokens are shown only once — keep them like a password. Free plan: 5 GB storage, 500M row reads / 10M row writes per month, 3 GB sync traffic, and databases never sleep — plenty for config snapshots (a few hundred KB).",
    },
  },
  cloudflare: {
    label: "Cloudflare D1",
    icon: "cloud",
    help: "Reads and writes through the Cloudflare D1 REST API; the sync_blob table is created automatically (apiToken needs D1 edit permission).",
    fields: [
      { key: "accountId", label: "Account ID", placeholder: "Cloudflare Account ID" },
      { key: "databaseId", label: "Database ID", placeholder: "D1 Database ID" },
      { key: "apiToken", label: "API Token", placeholder: "D1 编辑权限的 API Token", secret: true },
    ],
    tutorial: {
      title: "How to set up Cloudflare D1",
      steps: [
        {
          text: "Log in at https://dash.cloudflare.com — your Account ID is the 32-char hex string right after `dash.cloudflare.com/` in the address bar (or the right sidebar's Account ID field; or run `npx wrangler whoami`).",
          images: [{ src: "/cloud-backup/d1-account-id.jpg", caption: "Account ID: the 32-char hex string right after dash.cloudflare.com/ in the address bar" }],
        },
        "Open Storage & Databases (存储和数据库) → D1 SQL Database in the left sidebar. No database yet? Click Create Database first (pick the region closest to you), then open the database detail page and copy its Database ID. Can't find the menu? Search `D1` in the top quick-search box.",
        "Click your avatar (top right) → My Profile → API Tokens → Create Token → Create Custom Token, and name it e.g. `10router-d1-sync`.",
        {
          text: "In the permission groups expand Developer Platform (开发人员平台), find `D1` and check `Edit` (it already includes read). Also deploying a proxy Worker? The `Edit Cloudflare Workers` preset (13 permissions) covers D1 too. Account Resources: Include → your own account.",
          images: [
            { src: "/cloud-backup/d1-token-permissions.jpg", caption: "Permission groups: expand 开发人员平台 → D1 → Edit" },
            { src: "/cloud-backup/d1-token-presets.jpg", caption: "Or pick the 编辑 Cloudflare Workers preset (13 permissions, includes D1)" },
          ],
        },
        "Continue to summary → Create Token, then copy it immediately — the full token is shown only once — and paste it into API Token.",
        "No domain needed: 10router calls the D1 REST API on `api.cloudflare.com` directly, so manual or low-frequency scheduled sync works without a Worker or CORS setup.",
      ],
      note: "The token is shown only once. Account ID identifies your account while Database ID identifies one D1 database — don't mix them up. Free tier: 5 GB storage, 5M row reads / 100K row writes per day. Large snapshots are split into 64 KB chunks, so every SQL statement stays under D1's 100 KB single-query limit.",
    },
  },
  supabase: {
    label: "Supabase",
    icon: "bolt",
    help: "Create the table in Supabase SQL Editor first. Backups contain plaintext credentials — use the secret key (sb_secret_... or legacy service_role) and never expose sync_blob to anon.",
    fields: [
      { key: "supabaseUrl", label: "Project URL", placeholder: "https://xxxxx.supabase.co" },
      { key: "apiKey", label: "API Key (secret key)", placeholder: "sb_secret_... / service_role key", secret: true },
    ],
    tutorial: {
      title: "How to set up Supabase",
      steps: [
        {
          text: "Create an organization at https://supabase.com — the onboarding questionnaire doesn't affect the free plan, just keep Plan = `Free`.",
          images: [{ src: "/cloud-backup/supabase-create-org.jpg", caption: "Create organization: the questionnaire is optional, keep Plan = Free" }],
        },
        {
          text: "Create a project in the organization (pick the region closest to you, e.g. Singapore / Tokyo) and wait until its status turns `Healthy`.",
          images: [{ src: "/cloud-backup/supabase-project-home.jpg", caption: "Project home: Status Healthy, Project URL and the green Connect button" }],
        },
        "Open the left-nav `SQL Editor`, paste the table SQL below and click `Run`. It creates `public.sync_blob`, grants it to `service_role` and turns on RLS (no anon policy). If a backup fails with 403 permission denied, run it again — the GRANT statement is what fixes it.",
        "Copy the Project URL — it is `https://<project-ref>.supabase.co`, where `<project-ref>` is the id in the address bar (`supabase.com/dashboard/project/<project-ref>/...`); or click the green `Connect` button on the project home.",
        {
          text: "Open Project Settings → `API Keys` and scroll to the `Secret keys` section: click the eye icon to reveal, then copy the `sb_secret_...` value (the copy button copies the full key) into API Key. Do not use the `Publishable key` (`sb_publishable_...`) above it — that is a public client key and cannot write here.",
          images: [{ src: "/cloud-backup/supabase-secret-key.jpg", caption: "API Keys page: copy the sb_secret_... row under Secret keys, not the Publishable key above" }],
        },
        "Only see legacy keys? Legacy API keys retire in early 2027 — click `View legacy API keys` and copy the `service_role` key instead, never the `anon` key (the snapshot contains plaintext credentials).",
        "Save settings, turn on Enable, then click Back up now.",
      ],
      note: "Free plan: 500 MB database with unlimited API requests, but projects pause after 7 days of inactivity — restore the project before the next backup. Keep sync_blob closed to anon access.",
    },
  },
};

// 把含 `code` 的句子渲染成带内联代码的文字。
function renderWithCode(text) {
  return text.split(/(`[^`]+`)/g).map((part, i) =>
    part.startsWith("`") && part.endsWith("`")
      ? <code key={i} className="px-1 py-0.5 rounded bg-surface-2 text-text-main font-mono">{part.slice(1, -1)}</code>
      : <span key={i}>{part}</span>
  );
}

function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return "-";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

function formatTime(iso) {
  if (!iso) return "-";
  try {
    return new Date(iso).toLocaleString("zh-CN", { hour12: false });
  } catch {
    return iso;
  }
}

function buildForms(providers = []) {
  const byName = new Map(providers.map((p) => [p.provider, p]));
  const next = {};
  for (const name of PROVIDER_ORDER) {
    const st = byName.get(name);
    const config = st?.config || {};
    const fields = {};
    for (const field of PROVIDER_META[name].fields) {
      // 密钥回显为 ***，输入框留空表示不修改已保存密钥。
      fields[field.key] = field.secret && config[field.key] === "***" ? "" : (config[field.key] || "");
    }
    next[name] = {
      enabled: Boolean(st?.enabled),
      configured: Boolean(st?.config && Object.keys(st.config).length > 0),
      config: fields,
      intervalMin: st?.interval_min ?? "",
      last_backup_at: st?.last_backup_at || null,
      last_status: st?.last_status || "",
      last_error: st?.last_error || "",
    };
  }
  return next;
}

export default function CloudBackupClient() {
  const [forms, setForms] = useState(() => buildForms([]));
  const [running, setRunning] = useState(false);
  const [savingProvider, setSavingProvider] = useState("");
  const [restoringProvider, setRestoringProvider] = useState("");
  const [restoring, setRestoring] = useState(false);
  const [status, setStatus] = useState({ type: "", message: "" });
  const [logs, setLogs] = useState([]);
  const [logsLoading, setLogsLoading] = useState(false);
  const [remoteRunning, setRemoteRunning] = useState(false);
  const [sqlOpen, setSqlOpen] = useState(false);
  const [tutorialOpen, setTutorialOpen] = useState("");
  const [, setLocaleTick] = useState(0);

  useEffect(() => onLocaleChange(() => setLocaleTick((v) => v + 1)), []);

  const loadLogs = useCallback(async () => {
    setLogsLoading(true);
    try {
      const res = await fetch("/api/cloud-backup/log?limit=30");
      const data = await res.json().catch(() => ({}));
      if (res.ok) setLogs(Array.isArray(data.logs) ? data.logs : []);
    } catch { /* 记录加载失败不影响主流程 */ } finally {
      setLogsLoading(false);
    }
  }, []);

  const loadState = useCallback(async (showError = true) => {
    try {
      const res = await fetch("/api/cloud-backup");
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Failed to load cloud backup state");
      setForms(buildForms(data.providers || []));
      setRemoteRunning(Boolean(data.running));
      return data;
    } catch (err) {
      if (showError) setStatus({ type: "error", message: err.message || "Failed to load cloud backup state" });
      return null;
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    loadState();
    loadLogs();
  }, [loadState, loadLogs]);

  const updateForm = (provider, patch) => {
    setForms((prev) => ({ ...prev, [provider]: { ...prev[provider], ...patch } }));
  };

  const updateField = (provider, key, value) => {
    setForms((prev) => ({
      ...prev,
      [provider]: {
        ...prev[provider],
        config: { ...prev[provider].config, [key]: value },
      },
    }));
  };

  const saveProvider = async (provider, overrides = {}) => {
    const form = { ...forms[provider], ...overrides };
    setSavingProvider(provider);
    setStatus({ type: "", message: "" });
    try {
      const res = await fetch("/api/cloud-backup", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          provider,
          config: form.config,
          enabled: form.enabled,
          intervalMin: form.intervalMin === "" ? null : Number(form.intervalMin),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Failed to save cloud backup config");
      setForms(buildForms(data.providers || []));
      setStatus({ type: "success", message: translate("Cloud backup settings saved") });
      return true;
    } catch (err) {
      setStatus({ type: "error", message: err.message || "Failed to save cloud backup config" });
      return false;
    } finally {
      setSavingProvider("");
    }
  };

  const handleRemove = async (provider) => {
    setSavingProvider(provider);
    setStatus({ type: "", message: "" });
    try {
      const res = await fetch(`/api/cloud-backup?provider=${encodeURIComponent(provider)}`, { method: "DELETE" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Failed to remove cloud backup config");
      setForms(buildForms(data.providers || []));
    } catch (err) {
      setStatus({ type: "error", message: err.message || "Failed to remove cloud backup config" });
    } finally {
      setSavingProvider("");
    }
  };

  const handleRun = async (provider = "") => {
    setRunning(true);
    setStatus({ type: "", message: "" });
    try {
      const res = await fetch("/api/cloud-backup/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(provider ? { provider } : {}),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Failed to run cloud backup");
      const results = Array.isArray(data.results) ? data.results : [];
      const lines = results.map((r) => {
        const label = PROVIDER_META[r.provider]?.label || r.provider;
        return r.ok
          ? `${label}: ${formatBytes(r.size_bytes)} · ${r.chunks} ${translate("chunk(s)")} · ${r.duration_ms} ms`
          : `${label}: ${r.error || translate("Failed")}`;
      });
      let message = `${translate("Cloud backup completed")} · ${lines.join(" | ")}`;
      if (data.credential_errors > 0) {
        message += ` — ${translate("Some connections could not be decrypted; their credentials were uploaded as ciphertext.")} (${data.credential_errors})`;
      }
      setStatus({ type: data.success ? "success" : "error", message });
      await loadState(false);
      await loadLogs();
    } catch (err) {
      setStatus({ type: "error", message: err.message || "Failed to run cloud backup" });
      await loadLogs();
    } finally {
      setRunning(false);
    }
  };

  const handleRestore = async () => {
    if (!restoringProvider) return;
    setRestoring(true);
    setStatus({ type: "", message: "" });
    try {
      const res = await fetch("/api/cloud-backup/restore", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: restoringProvider, confirm: true }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Failed to restore cloud backup");
      setStatus({
        type: "success",
        message: `${translate("Restored from cloud backup")} · ${PROVIDER_META[restoringProvider]?.label || restoringProvider} · ${formatBytes(data.size_bytes)} · ${formatTime(data.created_at)}`,
      });
      setRestoringProvider("");
      await loadState(false);
      await loadLogs();
    } catch (err) {
      setStatus({ type: "error", message: err.message || "Failed to restore cloud backup" });
      setRestoringProvider("");
      await loadLogs();
    } finally {
      setRestoring(false);
    }
  };

  const handleClearLogs = async () => {
    try {
      const res = await fetch("/api/cloud-backup/log", { method: "DELETE" });
      if (res.ok) setLogs([]);
    } catch { /* ignore */ }
  };

  const copySql = async () => {
    try {
      await navigator.clipboard.writeText(SUPABASE_TABLE_SQL);
      setStatus({ type: "success", message: translate("Table SQL copied") });
    } catch {
      setStatus({ type: "error", message: translate("Copy failed — select and copy the SQL manually") });
    }
  };

  const busy = running || restoring || remoteRunning;
  const enabledCount = PROVIDER_ORDER.filter((p) => forms[p]?.enabled).length;

  return (
    <div className="max-w-5xl mx-auto px-4 sm:px-0">
      <div className="flex flex-col gap-6">
        <Card>
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
            <div className="flex items-center gap-3 sm:gap-4">
              <div className="size-10 sm:size-12 rounded-lg bg-sky-500/10 text-sky-500 flex items-center justify-center shrink-0">
                <span className="material-symbols-outlined text-xl sm:text-2xl">cloud_upload</span>
              </div>
              <div>
                <h2 className="text-lg sm:text-xl font-semibold">{translate("Cloud Backup")}</h2>
                <p className="text-sm text-text-muted">
                  {translate("Back up your database configuration to your own cloud storage")}
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <Button variant="ghost" size="sm" icon="refresh" onClick={() => { loadState(); loadLogs(); }} loading={logsLoading}>
                {translate("Refresh")}
              </Button>
              <Button
                variant="success"
                size="sm"
                icon="cloud_upload"
                onClick={() => handleRun()}
                loading={running}
                disabled={busy || enabledCount === 0}
              >
                {translate("Back up all enabled")}
              </Button>
            </div>
          </div>
          <p className="text-xs text-amber-600 dark:text-amber-400 mt-3">
            {translate("The cloud snapshot contains provider credentials in readable form — keep your cloud storage private.")}
          </p>
          {status.message && (
            <p className={`text-sm mt-3 ${status.type === "error" ? "text-red-500" : "text-green-600 dark:text-green-400"}`}>
              {status.message}
            </p>
          )}
        </Card>

        <div className="flex flex-col gap-4">
          {PROVIDER_ORDER.map((provider) => {
            const meta = PROVIDER_META[provider];
            const form = forms[provider];
            const saving = savingProvider === provider;
            const configured = form.configured;
            return (
              <Card key={provider} className="p-4 sm:p-5">
                <div className="flex flex-col lg:flex-row lg:items-stretch gap-4 lg:gap-6">
                  {/* 左侧：provider 身份 + 启停 + 上次结果 */}
                  <div className="lg:w-56 lg:shrink-0 flex flex-col gap-3">
                    <div className="flex items-center gap-2.5">
                      <span className="size-9 rounded-lg bg-sky-500/10 text-sky-500 flex items-center justify-center shrink-0">
                        <span className="material-symbols-outlined text-lg">{meta.icon}</span>
                      </span>
                      <h3 className="text-base font-semibold whitespace-nowrap">{meta.label}</h3>
                    </div>
                    <div>
                      <Toggle
                        size="sm"
                        checked={form.enabled}
                        disabled={busy || saving}
                        onChange={(enabled) => saveProvider(provider, { enabled })}
                        label={translate("Enable")}
                      />
                    </div>
                    <div className="flex flex-col gap-1 text-xs text-text-muted">
                      <div className="flex items-center justify-between gap-2">
                        <span className="whitespace-nowrap">{translate("Last backup")}</span>
                        <span className="text-right">{form.last_backup_at ? formatTime(form.last_backup_at) : translate("Never")}</span>
                      </div>
                      <div className="flex items-center justify-between gap-2">
                        <span className="whitespace-nowrap">{translate("Last result")}</span>
                        <span className={form.last_status === "ok" ? "text-green-600 dark:text-green-400" : form.last_status === "error" ? "text-red-500" : ""}>
                          {form.last_status === "ok" ? translate("Succeeded") : form.last_status === "error" ? translate("Failed") : "-"}
                        </span>
                      </div>
                      {form.last_error && <p className="text-red-500 break-all">{form.last_error}</p>}
                    </div>
                  </div>

                  {/* 右侧：配置字段 + 说明/教程 + 操作按钮 */}
                  <div className="flex-1 min-w-0 flex flex-col gap-3 lg:border-l lg:border-border lg:pl-6">
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      {meta.fields.map((field) => {
                        const secretSaved = field.secret && form.config[field.key] === "***";
                        return (
                          <Input
                            key={field.key}
                            label={field.label}
                            type={field.secret ? "password" : "text"}
                            value={form.config[field.key] || ""}
                            onChange={(e) => updateField(provider, field.key, e.target.value)}
                            placeholder={secretSaved ? translate("Saved — leave blank to keep") : field.placeholder}
                            autoComplete="off"
                          />
                        );
                      })}
                      <Input
                        label={translate("Auto backup interval (minutes)")}
                        type="number"
                        min={1}
                        max={4320}
                        value={form.intervalMin}
                        onChange={(e) => updateForm(provider, { intervalMin: e.target.value })}
                        placeholder={translate("Blank = disabled (1-4320)")}
                      />
                    </div>

                    <p className="text-xs text-text-muted">{translate(meta.help)}</p>

                    {/* 三家卡片统一醒目警示：快照含明文供应商凭据，云端库必须私有。 */}
                    <p className="flex items-start gap-1.5 text-xs text-amber-600 dark:text-amber-400">
                      <span className="material-symbols-outlined text-[16px] leading-none shrink-0">warning</span>
                      <span>{translate("The snapshot contains plaintext provider credentials — keep this cloud database private and never share it.")}</span>
                    </p>

                    {provider === "supabase" && (
                      <div className="flex flex-col gap-2">
                        <div className="flex items-center gap-2">
                          <Button variant="ghost" size="xs" icon="code" onClick={() => setSqlOpen((v) => !v)}>
                            {sqlOpen ? translate("Hide SQL") : translate("Table SQL")}
                          </Button>
                          <Button variant="ghost" size="xs" icon="content_copy" onClick={copySql}>
                            {translate("Copy SQL")}
                          </Button>
                        </div>
                        {sqlOpen && (
                          <pre className="text-xs p-3 rounded-lg bg-bg border border-border overflow-auto max-h-32 whitespace-pre-wrap break-all">{SUPABASE_TABLE_SQL}</pre>
                        )}
                      </div>
                    )}

                    <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-border">
                      <Button
                        variant={tutorialOpen === provider ? "secondary" : "outline"}
                        size="sm"
                        icon="menu_book"
                        onClick={() => setTutorialOpen((v) => (v === provider ? "" : provider))}
                      >
                        {tutorialOpen === provider ? translate("Hide tutorial") : translate("Setup tutorial")}
                      </Button>
                      <Button variant="secondary" size="sm" icon="save" onClick={() => saveProvider(provider)} loading={saving} disabled={busy}>
                        {translate("Save settings")}
                      </Button>
                      <Button
                        variant="success"
                        size="sm"
                        icon="cloud_upload"
                        onClick={() => handleRun(provider)}
                        loading={running}
                        disabled={busy || !configured}
                      >
                        {translate("Back up now")}
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        icon="cloud_download"
                        onClick={() => setRestoringProvider(provider)}
                        loading={restoring}
                        disabled={busy || !configured}
                      >
                        {translate("Restore")}
                      </Button>
                      {configured && (
                        <Button variant="ghost" size="sm" icon="delete" onClick={() => handleRemove(provider)} disabled={busy || saving}>
                          {translate("Remove")}
                        </Button>
                      )}
                    </div>
                  </div>
                </div>

                {tutorialOpen === provider && (
                  <div className="mt-4 pt-4 border-t border-border">
                    <h4 className="text-sm font-semibold mb-2 flex items-center gap-1.5">
                      <span className="material-symbols-outlined text-sky-500 text-[18px]">menu_book</span>
                      {translate(meta.tutorial.title)}
                    </h4>
                    <ol className="list-decimal pl-5 space-y-2.5 text-xs text-text-main">
                      {meta.tutorial.steps.map((step, idx) => {
                        const text = typeof step === "string" ? step : step.text;
                        const images = typeof step === "string" ? [] : (step.images || []);
                        return (
                          <li key={idx} className="leading-relaxed">
                            {renderWithCode(translate(text))}
                            {images.length > 0 && (
                              <div className="mt-2 flex flex-wrap items-start gap-3">
                                {images.map((img) => (
                                  <figure key={img.src} className="m-0">
                                    <a href={img.src} target="_blank" rel="noreferrer">
                                      {/* eslint-disable-next-line @next/next/no-img-element */}
                                      <img
                                        src={img.src}
                                        alt={translate(img.caption)}
                                        loading="lazy"
                                        decoding="async"
                                        className="block w-[340px] max-w-full rounded-lg border border-border hover:opacity-90"
                                      />
                                    </a>
                                    <figcaption className="mt-1 text-[11px] text-text-muted">{translate(img.caption)}</figcaption>
                                  </figure>
                                ))}
                              </div>
                            )}
                          </li>
                        );
                      })}
                    </ol>
                    <p className="mt-2.5 text-xs text-amber-600 dark:text-amber-400">{translate(meta.tutorial.note)}</p>
                  </div>
                )}
              </Card>
            );
          })}
        </div>

        <Card>
          <div className="flex items-center justify-between mb-3">
            <h3 className="text-base sm:text-lg font-semibold">{translate("Backup history")}</h3>
            {logs.length > 0 && (
              <Button variant="ghost" size="sm" icon="delete" onClick={handleClearLogs}>
                {translate("Clear history")}
              </Button>
            )}
          </div>
          {logsLoading && logs.length === 0 ? (
            <p className="text-sm text-text-muted">{translate("Loading…")}</p>
          ) : logs.length === 0 ? (
            <p className="text-sm text-text-muted">{translate("No backup records yet")}</p>
          ) : (
            <div className="flex flex-col gap-2">
              {logs.map((log) => (
                <div key={log.id} className="flex flex-col gap-1 p-3 rounded-lg bg-bg border border-border text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-sm">
                      {log.action === "restore" ? translate("Restore") : translate("Backup")}
                      <span className="ml-2 text-text-muted font-normal">{PROVIDER_META[log.provider]?.label || log.provider}</span>
                    </span>
                    <span className={log.status === "ok" ? "text-green-600 dark:text-green-400" : "text-red-500"}>
                      {log.status === "ok" ? translate("Succeeded") : translate("Failed")}
                    </span>
                  </div>
                  <div className="flex flex-wrap gap-x-3 gap-y-1 text-text-muted">
                    <span>{formatTime(log.started_at)}</span>
                    {log.size_bytes != null && <span>{formatBytes(log.size_bytes)}</span>}
                    {log.chunks != null && <span>{log.chunks} {translate("chunk(s)")}</span>}
                    {log.duration_ms != null && <span>{log.duration_ms} ms</span>}
                  </div>
                  {log.error && <p className="text-red-500 break-all">{log.error}</p>}
                </div>
              ))}
            </div>
          )}
        </Card>
      </div>

      <ConfirmModal
        isOpen={Boolean(restoringProvider)}
        onClose={() => { if (!restoring) setRestoringProvider(""); }}
        onConfirm={handleRestore}
        title={translate("Restore from cloud")}
        message={(
          <>
            <span>{`${PROVIDER_META[restoringProvider]?.label || restoringProvider} — ${translate("Local configuration will be overwritten by the cloud snapshot (the cloud backup connection itself is kept). Continue?")}`}</span>
            <span className="mt-2 flex items-start gap-1.5 text-amber-600 dark:text-amber-400">
              <span className="material-symbols-outlined text-[16px] leading-none shrink-0">warning</span>
              <span>{translate("Restoring overwrites local configuration with the cloud snapshot, which contains plaintext provider credentials — keep the cloud database private. A local safety backup is created first.")}</span>
            </span>
          </>
        )}
        confirmText={translate("Restore")}
        cancelText={translate("Cancel")}
        variant="danger"
        loading={restoring}
      />
    </div>
  );
}
