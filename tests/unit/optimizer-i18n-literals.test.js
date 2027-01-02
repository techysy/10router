import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// 优化器文案归位防回潮：literals 只允许保留公共模块使用的 key，
// 优化器专用 key 必须位于 public/i18n/optimizer，且不能依赖 literals 兜底。

// tests/unit -> 仓库根目录。
const ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const LITERALS_DIR = path.join(ROOT, "public/i18n/literals");
const OPTIMIZER_DIR = path.join(ROOT, "public/i18n/optimizer");
const OPTIMIZER_CLIENT = path.join(ROOT, "src/app/(dashboard)/dashboard/optimizer/OptimizerClient.js");
// v1.8.7 的 literals key 快照固化在仓内，CI 的浅克隆和没有 tag 的检出
// 都不影响基线比较，也不再需要联网或本地 git 引用。
const BASELINE_LOCALES = readJson(path.join(ROOT, "tests/__fixtures__/optimizer-i18n-literals-v1.8.7.json")).locales;

// 已迁移到 optimizer 词典的优化器专用 key（Enabled 与公共页面共用，保留在 literals）。
const MIGRATED_EXCLUSIVE = [
  "AI suggestion",
  "All capabilities",
  "Balanced: rep + 2 distinct backups",
  "Completed",
  "Continue observing",
  "Default option balancing provider coverage, failover, and decision cost.",
  "Demote",
  "Exclude from primary",
  "Fail",
  "Full: rep + 5 distinct backups",
  "General Settings",
  "High confidence",
  "Live rate limit",
  "Log-generated",
  "Minimal decision input; ensures one available entry per provider.",
  "Minimal: per-provider rep only",
  "More candidates; decision complexity grows with larger input.",
  "Observe first",
  "Observe only",
  "PDF",
  "Pass",
  "Possibly interrupted",
  "Prefer",
  "Rate-limit analysis",
  "Realtime rule",
  "Reference",
  "Request Policies",
  "Run Logs",
  "Strong evidence",
  "Structured output",
  "Text",
  "The creation list was adjusted manually; the provider count and decision cost below are recalculated from the current selection, and the final creation follows the selected list.",
  "Tool calls",
  "Undo this run's request policies",
  "Use only when explicitly needed; no de-duplication or count trimming.",
  "Video input",
  "applied",
  "lines",
  "results",
  "suggestions",
];

// 已按 i18n-key-migration.csv 迁移到 model-tools 的词条，必须从 optimizer 词典删除。
const MOVED_TO_MODEL_TOOLS = [
  "Assessment reference",
  "Capability probe",
  "Catalog support",
  "Combo generation",
  "High cost",
  "Low cost",
  "Medium cost",
  "Model Tools",
  "Score",
  "Shared from same leaf",
  "Structured",
  "Verified probe",
  "hidden",
];



// 相对 v1.8.7 允许留在 literals 的公共文案 key。
const PUBLIC_LITERAL_ALLOWLIST = [
  "About",
  "About CreditDaddy",
  // 设置页（/dashboard/profile）2 Tab 分组标签公共文案 key。
  "General",
  "Security & Login",
  "Settings sections",
  "Active model families (24h)",
  // origin/main 在 v1.8.7 之后新增的公共文案 key（网关路径提示、默认 Thinking 档位说明）。
  "Getting a 404? The path must keep its brand segment (e.g. /gateway/minimax/v1/messages or /gateway/trae/v1/messages) — CreditDaddy serves only the branded endpoints, and a build older than the rename still serves the old /gateway/v1/messages, so upgrade CreditDaddy rather than editing this field.",
  "Default thinking level for requests that do not set one. To force a level, copy the model name with its (level) suffix.",
  "Added",
  "Audio",
  "Audio input",
  "Combo",
  "Combo name already exists",
  "Custom Providers",
  "CreditDaddy",
  "CreditDaddy is a companion app for AI coding accounts: multi-account management and daily credit claiming.",
  // 以下为 origin/main 在 v1.8.7 之后新增的公共文案 key（桌面壳更新提示、CodeBuddy 11128 诊断开关、供应商前缀冲突）。
  "Please sign in to update via the desktop shell.",
  "Only the desktop install (tray shell) can take over from here — download the installer from the release page instead.",
  "Diagnostics",
  "CodeBuddy 11128 request-shape log",
  "When a CodeBuddy 11128 (unapproved channel) hits, log one redacted shape line — counts, field names and a structural hash; never message text, tool schemas, headers or credentials. Hot-switchable, no restart needed.",
  "Currently ON via environment variable DEBUG_CB_REQUEST_SHAPE — turning the toggle off here won't disable it until the env var is removed.",
  "Error toggling CodeBuddy 11128 request-shape log:",
  "Prefix conflict",
  "Prefix \"{prefix}\" collides with built-in provider \"{conflict}\". Models under this prefix are routed to the built-in provider, not to this node — rename the prefix to use it.",
  "Enabled",
  "Error toggling Xiaohuanxiong auto daily points:",
  "Expires",
  "External App",
  "Failed",
  "Generated",
  "Healthy",
  "Imported",
  "Just now",
  "Last 7 days",
  "Minimum plan",
  "Plan tier",
  "Includes",
  "Current plan",
  // 提示词 Token 硬上限设置页公共文案 key。
  "Auto",
  "Request Limits",
  "Prompt token hard limit",
  "Checked after auto-compaction. Leave blank for auto (follows model context window, 200,000 minimum), enter 0 to disable, or set a fixed token cap.",
  "Enter a non-negative integer, 0 to disable, or leave blank for auto",
  "Prompt token hard limit reset to auto",
  "Prompt token hard limit disabled",
  "Prompt token hard limit saved",
  "Failed to save prompt token hard limit",
  // 设置页（/dashboard/profile）路由策略、SSO 与相邻主卡片公共文案 key。
  "Fill First (Use in order)",
  "Combo Sticky Window",
  "Minutes a combo keeps answering with the same model before rotating (idle time between requests)",
  "Combo Sticky Limit",
  "Max consecutive calls per combo model (0 = no cap, window only)",
  "Optional SSO via Okta, Entra ID, Keycloak, or OIDC",
  "SAML 2.0 SSO active",
  "OIDC SSO active",
  "Password + SAML 2.0 active",
  "Password + OIDC active",
  "SSO Protocol",
  "Show costs in local currency (¥/NT$/₩/₫); off → $",
  "Large numbers as 亿/万 (zh) or M/B (en); off → full numbers",
  "Record request details for inspection in the logs view",
  "Remote Mode",
  "Local Mode - All data stored on your machine",
  // fnOS 控制台合并管理面板相关公共文案 key。
  "Console",
  "Live server console output and fnOS management panel",
  "Loading management panel...",
  "Management Panel",
  "New version",
  "Open in new window",
  "Sign in required for Management Panel",
  "The fnOS management panel can restart and upgrade the server, so it always requires a signed-in session even when dashboard login is turned off.",
  "Sign in to continue",
  "fnOS Management Panel is only available on fpk installations.",
  "Go to Console to update",
  "New version available:",
  "Update",
  "Enable {tier} & below",
  "Only {tier} & below",
  "Disable {tier} & above",
  "Failed to update plan tier models",
  "Model mode",
  "Standard",
  "Free / Promo",
  "Discount",
  "Current mode",
  "Enable {mode}",
  "Only {mode}",
  "Disable {mode}",
  "Open CreditDaddy",
  "QR code for sign-in",
  "Request failed",
  "Removed / Unnamed",
  "Scan the QR code below to authorize:",
  "Select all",
  "High ban risk: Sign in with your own PhanthyCode account via OAuth (the same public phanthy-code-cli client). Community reports show accounts using third-party/proxy clients may be suspended immediately (upstream reference plugin magpie-PhanthyCode is no longer public). Implicit daily login check-in has been disabled in 10Router to reduce risk — quota checks are now read-only. Proceed at your own risk; refresh tokens rotate on every use, so this gateway must be the only refresher (do not sign the same account into the official client at the same time).",
  "Source",
  "Unknown",
  "Unknown Provider",
  "Other",
  "Unknown action",
  "Usage by Provider",
  "Video",
  "Vision",
  "Xiaohuanxiong auto daily points",
  "models",
  "providers",
  // 以下为 origin/main 在分支之后新增的公共文案 key（签到状态卡、实验性页面、胶囊布局、供应商显示名等）。
  "Fetch Xiaohuanxiong Models",
  "Urgent",
  "Attention",
  "Promo",
  "New feature",
  "Note",
  "Daily check-in / credit claim",
  "Standalone switches",
  "Independent switches that are not tied to a daily check-in",
  "Auto-claim the SenseTime Raccoon daily points (no-CAPTCHA direct path only; accounts needing the slider CAPTCHA are marked for manual claim on the connection card)",
  "Credentials",
  "Campaign reward",
  "Daily sign-in",
  "the account checks in; the scheduler posts the sign-in endpoint",
  "Granted daily, nothing to press",
  "the provider grants the points on login or through a daily activity claim",
  "{on} of {total} enabled",
  "Frequency limit reached. Resets at {time}.",
  "Frequency limit reached. Please try another model for now.",
  "Capsule-style dashboard",
  "Appearance",
  "Use the floating capsule layout — rounded floating sidebar, pill-shaped navigation, soft canvas. Turn this off to go back to the classic layout.",
  "CodeBuddy Intl auto daily check-in",
  "Automatically check in CodeBuddy international accounts daily (retries all day until confirmed)",
  "No CodeBuddy Intl connections to check in",
  "CodeBuddy Intl auto-checks in daily (retries all day until confirmed)",
  "Today's check-in status",
  "Accounts tracked",
  "{count} disabled included",
  "Last run",
  "Loading check-in status...",
  "Refresh status",
  "Run pending or failed check-ins for enabled automations",
  "Running...",
  "Run pending",
  "Checked in",
  "Already done",
  "Pending",
  "Need CAPTCHA",
  "Auth cooling",
  "Bind WeChat",
  "No activity",
  "Needs attention",
  "Hide empty items",
  "Show empty items",
  "No check-in items match the current filter.",
  "Auto ON",
  "Auto OFF",
  "{count} disabled",
  "{count} need attention",
  "Run pending accounts for this provider",
  "Collapse accounts",
  "Expand accounts",
  "Paused from inference routing, still checked in daily",
  "Failed to load check-in status",
  "Failed to run check-in",
  "MiniMax Code",
  "Trae CN",
  "AutoClaw",
  "Lingxi",
  "QuWork",
  "LobsterAI",
  "CodeBuddy CN",
  "CodeBuddy Intl",
  "Meoo",
  "Qoder",
  "Xiaohuanxiong",
  "CodeBuddy CN compensation",
  // 其它公共模块（实验性签到卡、自建供应商/组合面板等）在 v1.8.7 之后新增的公共文案 key；
  // 都不属于优化器词典，登记为公共 key。
  "Add Model to Combo",
  "Add Provider",
  "Add {kind} Model",
  "All clear",
  "All done",
  "All types",
  "Already claimed today",
  "Attention / issues",
  "Auto check-in",
  "Auto grant",
  "Auto-prefixed with \"{prefix}\".",
  "Automatically claim Loomy 2.0 daily check-in points (checks auth/points-summary first, never blind-claims; marks need_captcha when security verification is required)",
  "Automatically claim daily campaign credits for Qoder and Qoder CN accounts (international requires device risk identity and is limited to one claim per device per day)",
  "Beta toggles for provider tools, daily check-ins, and token saving",
  "CAPTCHA {count}",
  "Capabilities",
  "Check SenseTime Raccoon daily points status (accounts requiring slider CAPTCHA are marked need_captcha for manual completion on the connection card)",
  "Check-in progress",
  "Checked in {ok} · Already {already}",
  "Claim",
  "Claim completed",
  "Claim failed: {reason}",
  "Claimed: {count}",
  "Clear decision model (falls back to normal order)",
  "Clear filters",
  "Click to disable auto check-in",
  "Click to enable auto check-in",
  "Collapse",
  "Collapse list",
  "Combo Name",
  "Complete CAPTCHA in ZCode client or CreditDaddy",
  "Complete the slider check in the popup window to finish claiming.",
  "Completed today",
  "Completion rate {rate}%",
  "Compress prompts and outputs to save tokens",
  "Compression",
  "Controlled in Standalone switches below",
  "Cooling {count}",
  "Copy combo name",
  "Create Combo",
  "Credits today",
  "Decision",
  "Decision mode is off (COMBO_ROUTER_DECISION_MODE); the router model was not called",
  "Diagnose",
  "Diagnose Combo",
  "Diagnose candidate filtering & routing order",
  "Diagnosis failed",
  "Discover and direct-claim ZCode campaign packages without CAPTCHA (covers CN and international accounts with a ZCode JWT; marks need_captcha when verification is required — finish manually in ZCode client or CreditDaddy). ZCode Free proxy lines are excluded.",
  "Dismiss",
  "Drag to reorder",
  "Dry-run Router",
  "Edit Combo",
  "Effective order",
  "Enter a sample user prompt to inspect routing order...",
  "Expand list",
  "Failed to save",
  "Failed to save combo",
  "Failed to update auto check-in setting",
  "Failed to update combo strategy",
  "Failed {count}",
  "Filtered out",
  "Loomy",
  "Models",
  "Name is required",
  "No accounts tracked yet",
  "No active campaigns",
  "No decision model set — the combo falls back to the normal order",
  "No eligible accounts",
  "No enabled candidates remain",
  "No issues",
  "No models added yet",
  "No new credits yet",
  "No providers yet.",
  "No provider usage recorded yet.",
  "Only letters, numbers, -, _ and .",
  "Only letters, numbers, -, _ and . allowed",
  "Pending activation",
  "Pending {count}",
  "Pending {pending} · Failed {failed}",
  "Pick the decision model that selects the answering member",
  "Pick the model that fuses panel answers",
  "Popup blocked by browser. Please allow popups and try again, or verify on the provider page.",
  "Preview candidates",
  "Progress",
  "Rerank",
  "Reset judge to Auto",
  "Recheck",
  "Remaining credits",
  "Retry",
  "Retry check-in",
  "Rotate providers across requests instead of strict fallback order.",
  "Router picked",
  "Run",
  "Run campaign claim manually",
  "Sample prompt (optional)",
  "Select Judge Model",
  "Shared Jina token pool (10M free starter tokens, non-commercial). Reuses jina-ai API key if configured. s.jina.ai bills min 10K tokens/query; jina-ocr-v1 bills 40x tokens (off by default, budget-capped).",
  "Show more ({count})",
  "Strategy",
  "Text To Speech",
  "Text to Image",
  "Today's check-in status / daily check-in",
  "Token Saver",
  "Top: {name} +{amount}",
  "Tried in order (top-down) or rotated when round-robin is on.",
  "Type",
  "Verification cancelled",
  "Verification failed",
  "Verification required ({count})",
  "Verify manually",
  "View details",
  "WeChat {count}",
  "Web Fetch",
  "Web Search",
  "ZCode auto campaign claim",
  "ZCode campaign reward",
  "combo-disabled",
  "conf",
  "cooled",
  "duplicate",
  "fallback",
  "fusion",
  "global",
  "global-disabled",
  "next",
  "round-robin",
  "router",
  "session-round-robin",
  "{count} active channels",
  "{time} arrives",
  // 云端备份模块新增公共文案（zh-CN / zh-TW）
  "API Keys page: copy the sb_secret_... row under Secret keys, not the Publishable key above",
  "Access mode",
  "Account ID: the 32-char hex string right after dash.cloudflare.com/ in the address bar",
  "Auto backup interval (minutes)",
  "Back up all enabled",
  "Back up now",
  "Back up your database configuration to your own cloud storage",
  "Backup history",
  "Backup status",
  "Backup",
  "Blank = disabled (1-4320)",
  "Clear history",
  "Click your avatar (top right) → My Profile → API Tokens → Create Token → Create Custom Token, and name it e.g. `10router-d1-sync`.",
  "Cloud Backup",
  "Cloud backup completed",
  "Cloud backup settings saved",
  "Configured provider",
  "Continue to summary → Create Token, then copy it immediately — the full token is shown only once — and paste it into API Token.",
  "Copy SQL",
  "Copy failed — select and copy the SQL manually",
  "Copy the Database URL from the database overview — it looks like `libsql://<name>-<org>.turso.io` — and paste it into Database URL.",
  "Copy the Project URL — it is `https://<project-ref>.supabase.co`, where `<project-ref>` is the id in the address bar (`supabase.com/dashboard/project/<project-ref>/...`); or click the green `Connect` button on the project home.",
  "Create a database: Dashboard → Create Database (pick the region closest to you), or run `turso db create 10router-backup`.",
  "Create a project in the organization (pick the region closest to you, e.g. Singapore / Tokyo) and wait until its status turns `Healthy`.",
  "Create a token: run `turso db tokens create 10router-backup`, or create one in the dashboard, then paste it into Auth Token.",
  "Create an organization at https://supabase.com — the onboarding questionnaire doesn't affect the free plan, just keep Plan = `Free`.",
  "Create organization: the questionnaire is optional, keep Plan = Free",
  "Create the table in Supabase SQL Editor first. Backups contain plaintext credentials — use the secret key (sb_secret_... or legacy service_role) and never expose sync_blob to anon.",
  "Free plan: 500 MB database with unlimited API requests, but projects pause after 7 days of inactivity — restore the project before the next backup. Keep sync_blob closed to anon access.",
  "Hide SQL",
  "Hide tutorial",
  "How to set up Cloudflare D1",
  "How to set up Supabase",
  "How to set up Turso",
  "In the permission groups expand Developer Platform (开发人员平台), find `D1` and check `Edit` (it already includes read). Also deploying a proxy Worker? The `Edit Cloudflare Workers` preset (13 permissions) covers D1 too. Account Resources: Include → your own account.",
  "Last backup",
  "Last result",
  "Loading…",
  "Local configuration will be overwritten by the cloud snapshot (the cloud backup connection itself is kept). Continue?",
  "Log in at https://dash.cloudflare.com — your Account ID is the 32-char hex string right after `dash.cloudflare.com/` in the address bar (or the right sidebar's Account ID field; or run `npx wrangler whoami`).",
  "Never",
  "No backup records yet",
  "No domain needed: 10router calls the D1 REST API on `api.cloudflare.com` directly, so manual or low-frequency scheduled sync works without a Worker or CORS setup.",
  "Not configured",
  "Only see legacy keys? Legacy API keys retire in early 2027 — click `View legacy API keys` and copy the `service_role` key instead, never the `anon` key (the snapshot contains plaintext credentials).",
  "Open Project Settings → `API Keys` and scroll to the `Secret keys` section: click the eye icon to reveal, then copy the `sb_secret_...` value (the copy button copies the full key) into API Key. Do not use the `Publishable key` (`sb_publishable_...`) above it — that is a public client key and cannot write here.",
  "Open Storage & Databases (存储和数据库) → D1 SQL Database in the left sidebar. No database yet? Click Create Database first (pick the region closest to you), then open the database detail page and copy its Database ID. Can't find the menu? Search `D1` in the top quick-search box.",
  "Open the left-nav `SQL Editor`, paste the table SQL below and click `Run`. It creates `public.sync_blob`, grants it to `service_role` and turns on RLS (no anon policy). If a backup fails with 403 permission denied, run it again — the GRANT statement is what fixes it.",
  "Or pick the 编辑 Cloudflare Workers preset (13 permissions, includes D1)",
  "Permission groups: expand 开发人员平台 → D1 → Edit",
  "Project home: Status Healthy, Project URL and the green Connect button",
  "Reads and writes through the Cloudflare D1 REST API; the sync_blob table is created automatically (apiToken needs D1 edit permission).",
  "Restore from cloud",
  "Restore",
  "Restored from cloud backup",
  "Restoring overwrites local configuration with the cloud snapshot, which contains plaintext provider credentials — keep the cloud database private. A local safety backup is created first.",
  "Runs in the background while 10Router is running",
  "Save settings",
  "Save settings, turn on Enable, then click Back up now. The `sync_blob` table is created automatically on the first backup.",
  "Save settings, turn on Enable, then click Back up now.",
  "Saved — leave blank to keep",
  "Setup tutorial",
  "Sign up / sign in at https://app.turso.tech (or install the Turso CLI and run `turso auth signup`).",
  "Some connections could not be decrypted; their credentials were uploaded as ciphertext.",
  "Succeeded",
  "Table SQL (run in Supabase SQL Editor)",
  "Table SQL copied",
  "Table SQL",
  "The cloud snapshot contains provider credentials in readable form — keep your cloud storage private.",
  "The snapshot contains plaintext provider credentials — keep this cloud database private and never share it.",
  "The token is shown only once. Account ID identifies your account while Database ID identifies one D1 database — don't mix them up. Free tier: 5 GB storage, 5M row reads / 100K row writes per day. Large snapshots are split into 64 KB chunks, so every SQL statement stays under D1's 100 KB single-query limit.",
  "Tokens are shown only once — keep them like a password. Free plan: 5 GB storage, 500M row reads / 10M row writes per month, 3 GB sync traffic, and databases never sleep — plenty for config snapshots (a few hundred KB).",
  "Uses Turso's SQL over HTTP API; the sync_blob table is created automatically.",
  "chunk(s)",
  // 更新日志弹窗重构新增的公共文案 key（zh-CN / zh-TW）
  "Bundled copy",
  "Collapse all",
  "Current",
  "Expand all",
  "Full CHANGELOG.md",
  "Latest",
  "No changelog entries available.",
  "Online latest",
  "Show full text",
  "Show remaining ({count})",
  "{count} items",
];


// 已从 literals 删除的废弃/非文案 key。
const DELETED_KEYS = [
  "(same-name models tested separately)",
  ", skipping",
  "; ",
  "; each model runs at most four short probes and consumes real model usage. Continue?",
  "Adapter candidates only",
  "Auto Optimizer",
  "Available models",
  "Back to provider list",
  "Click \"Generate Policy Suggestions\" above or add a rule manually.",
  "Code",
  "Combo members only",
  "Combos + adapters",
  "Composite",
  "Evaluate every provider fully",
  "Evaluate selected models fully",
  "Exclude entirely during cooldown; respects upstream Retry-After",
  "Fallback-only when alternatives exist; still used if all fail",
  "Full evaluation sends up to four short probes to each of",
  "Increase ranking weight for matching models; higher number = earlier",
  "Lower ranking weight; higher number = later",
  "No reachability data yet. Select models and click \"Evaluate\".",
  "Picks models by assessment score and drafts three tiers: minimal, balanced, full. Preview never writes to the database; only \"Create\" saves.",
  "Preview is generated after choosing a tier. It never writes to the database until you click \"Create\".",
  "Rate limit",
  "Record hit without changing order",
  "Records a rule match without changing candidate order",
  "This provider has been removed from 10Router (upstream account banned, chat gateway and check-in are both unavailable). Old connections and model configurations were cleaned up automatically during upgrade; historical usage records are kept for reconciliation.",
  "models separately and consumes real model usage. Continue?",
  "models will be tested",
  "skipping",
];

const LOCALES = fs.readdirSync(LITERALS_DIR).filter((file) => file.endsWith(".json")).map((file) => file.slice(0, -5)).sort();
const PUBLIC_LITERAL_SET = new Set(PUBLIC_LITERAL_ALLOWLIST);

// 读取本地词典文件。
function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

describe("optimizer i18n literals baseline guard", () => {
  it("literals 相对 v1.8.7 只新增公共文案 key", () => {
    const unexpected = [];
    for (const locale of LOCALES) {
      const baseKeys = BASELINE_LOCALES[locale];
      expect(Array.isArray(baseKeys), `${locale} 缺少 v1.8.7 基线`).toBe(true);
      const base = new Set(baseKeys);
      const current = readJson(path.join(LITERALS_DIR, `${locale}.json`));
      for (const key of Object.keys(current)) {
        if (base.has(key)) continue;
        if (!PUBLIC_LITERAL_SET.has(key)) unexpected.push(`${locale}: ${key}`);
      }
    }
    // 新增 key 必须全部来自公共模块白名单，不能出现优化器专用 key。
    expect(unexpected).toEqual([]);
  });

  it("优化器专用 key 已全部移入 optimizer 词典且不再留在 literals", () => {
    const leftInLiterals = [];
    const missingInOptimizer = [];
    for (const locale of LOCALES) {
      const literals = readJson(path.join(LITERALS_DIR, `${locale}.json`));
      const optimizer = readJson(path.join(OPTIMIZER_DIR, `${locale}.json`));
      for (const key of MIGRATED_EXCLUSIVE) {
        if (key in literals) leftInLiterals.push(`${locale}: ${key}`);
        if (!(key in optimizer)) missingInOptimizer.push(`${locale}: ${key}`);
      }
    }
    expect(leftInLiterals).toEqual([]);
    expect(missingInOptimizer).toEqual([]);
  });

  it("已删除的废弃 key 不再出现在 literals", () => {
    const leftovers = [];
    for (const locale of LOCALES) {
      const literals = readJson(path.join(LITERALS_DIR, `${locale}.json`));
      for (const key of DELETED_KEYS) {
        if (key in literals) leftovers.push(`${locale}: ${key}`);
      }
    }
    expect(leftovers).toEqual([]);
  });

  it("optimizer 词典不再包含旧模块名 Auto Optimizer", () => {
    const leftovers = [];
    for (const locale of LOCALES) {
      const optimizer = readJson(path.join(OPTIMIZER_DIR, `${locale}.json`));
      if ("Auto Optimizer" in optimizer) leftovers.push(locale);
    }
    expect(leftovers).toEqual([]);
  });

  it("已迁移到 model-tools 的 key 不再留在 optimizer 词典", () => {
    const leftovers = [];
    for (const locale of LOCALES) {
      const optimizer = readJson(path.join(OPTIMIZER_DIR, `${locale}.json`));
      for (const key of MOVED_TO_MODEL_TOOLS) {
        if (key in optimizer) leftovers.push(`${locale}: ${key}`);
      }
    }
    expect(leftovers).toEqual([]);
  });

  it("zh-TW / ja 覆盖 zh-CN 的 optimizer 键集", () => {    const source = readJson(path.join(OPTIMIZER_DIR, "zh-CN.json"));
    for (const locale of ["zh-TW", "ja"]) {
      const target = readJson(path.join(OPTIMIZER_DIR, `${locale}.json`));
      const missing = Object.keys(source).filter((key) => !(key in target));
      expect(missing, `${locale} 缺少 ${missing.length} 个 key`).toEqual([]);
    }
  });

  it("优化器组件通过 translate 引用的静态 key 在 zh-CN 源词典中存在", () => {
    const source = fs.readFileSync(OPTIMIZER_CLIENT, "utf8");
    const keys = new Set();
    // 只提取双引号静态 key；变量和模板拼接不在这里断言。
    const pattern = /translate(?:Template)?\(\s*"((?:[^"\\]|\\.)*)"/g;
    let match;
    while ((match = pattern.exec(source))) keys.add(JSON.parse(`"${match[1]}"`));
    const dictionary = readJson(path.join(OPTIMIZER_DIR, "zh-CN.json"));
    const missing = [...keys].filter((key) => !(key in dictionary));
    expect(missing).toEqual([]);
  });
});
