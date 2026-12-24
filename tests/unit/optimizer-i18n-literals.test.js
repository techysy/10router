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
  "Pending",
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
  "Active model families (24h)",
  "Added",
  "Audio",
  "Audio input",
  "Combo",
  "Combo name already exists",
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
  "Failed",
  "Generated",
  "Healthy",
  "Imported",
  "Just now",
  "Last 7 days",
  "Open CreditDaddy",
  "Request failed",
  "Select all",
  "Sign in with your own PhanthyCode account via OAuth (the same public phanthy-code-cli client). Using a third-party client may violate PhanthyCode's terms and can get the account banned — proceed at your own risk. Refresh tokens rotate on every use, so this gateway must be the only refresher for the connection: do not sign the same account into the official client at the same time.",
  "Source",
  "Unknown",
  "Unknown action",
  "Video",
  "Vision",
  "Xiaohuanxiong auto daily points",
  "models",
  "providers",
  // 以下为 upstream/main 在 v1.8.7 之后新增的公共文案 key（悬浮胶囊/实验性设置、CodeBuddy 国际站签到与频率限流提示）。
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
  "CreditDaddy group",
  "CodeBuddy Intl auto daily check-in",
  "Automatically check in CodeBuddy international accounts daily (retries all day until confirmed)",
  "No CodeBuddy Intl connections to check in",
  "CodeBuddy Intl auto-checks in daily (retries all day until confirmed)",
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
