import { platform, arch } from "os";

// === OS/Arch helpers (Stainless fingerprint) ===
export function mapStainlessOs() {
  switch (platform()) {
    case "darwin": return "MacOS";
    case "win32": return "Windows";
    case "linux": return "Linux";
    case "freebsd": return "FreeBSD";
    default: return `Other::${platform()}`;
  }
}

export function mapStainlessArch() {
  switch (arch()) {
    case "x64": return "x64";
    case "arm64": return "arm64";
    case "ia32": return "x86";
    default: return `other::${arch()}`;
  }
}

// Anthropic API version (single source — reused across claude-format providers/executors)
export const ANTHROPIC_API_VERSION = "2023-06-01";

// Shared Claude-compatible API headers (reused across claude-format providers)
export const CLAUDE_API_HEADERS = {
  "Anthropic-Version": ANTHROPIC_API_VERSION,
  "Anthropic-Beta": "claude-code-20250219,interleaved-thinking-2025-05-14"
};

// Claude CLI version reported by the spoofed fingerprint. Gateways reject stale
// identities (Fable 5.2 rejects < 2.1.290 with claude_code_version_too_old), so
// the version auto-tracks the npm latest at call time and falls back to a pinned
// floor when the registry is unreachable. A specific version can be forced via
// CLAUDE_CLI_VERSION (环境变量同名 pin — 设置后完全跳过跟踪）。
// (borrowed from upstream 9router v0.5.119, 2026-11-12)
const CLAUDE_CLI_VERSION_FLOOR = "2.1.353";
let claudeCliVersionCache = null; // { version, at }

function parseSemverLoose(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(String(v || "").trim());
  if (!m) return null;
  return { major: +m[1], minor: +m[2], patch: +m[3] };
}

function atLeastFloor(version) {
  const v = parseSemverLoose(version);
  const f = parseSemverLoose(CLAUDE_CLI_VERSION_FLOOR);
  if (!v || !f) return false;
  if (v.major !== f.major) return v.major > f.major;
  if (v.minor !== f.minor) return v.minor > f.minor;
  return v.patch >= f.patch;
}

async function fetchLatestCliVersion() {
  // undici 全局 fetch；5s 超时，失败静默回 floor —— 指纹探测绝不能拖慢请求。
  const res = await fetch("https://registry.npmjs.org/@anthropic-ai/claude-code/latest", { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  const version = typeof data?.version === "string" ? data.version.trim() : "";
  if (!version) throw new Error("registry response without version");
  return version;
}

// Resolved at request time (cached 6h): npm latest when reachable AND newer than
// the floor, otherwise the floor. env pin wins outright.
export async function resolveClaudeCliVersion() {
  const pin = process.env.CLAUDE_CLI_VERSION?.trim();
  if (pin) return pin;
  const now = Date.now();
  if (claudeCliVersionCache && now - claudeCliVersionCache.at < 6 * 60 * 60 * 1000) {
    return claudeCliVersionCache.version;
  }
  let version = CLAUDE_CLI_VERSION_FLOOR;
  try {
    const latest = await fetchLatestCliVersion();
    if (atLeastFloor(latest)) version = latest;
  } catch {
    // registry unreachable / malformed — floor stands (cached too, so a flaky
    // network doesn't turn every request into a 5s stall).
  }
  claudeCliVersionCache = { version, at: now };
  return version;
}

// Claude CLI version reported by the spoofed fingerprint. Bumped in lockstep with
// what upstream Claude Code ships — Opus 5.5 gateways reject older versions.
// FLOOR kept for sync-import sites (registry headers are static objects): async
// paths (quotaAutoPing, usage) call resolveClaudeCliVersion() instead.
export const CLAUDE_CLI_VERSION = CLAUDE_CLI_VERSION_FLOOR;

// Full Claude CLI fingerprint — required by providers that gate on client identity (e.g. agentrouter)
export const CLAUDE_CLI_SPOOF_HEADERS = {
  "Anthropic-Version": ANTHROPIC_API_VERSION,
  "Anthropic-Beta": "claude-code-20250219,oauth-2025-04-20,interleaved-thinking-2025-05-14,context-management-2025-06-27,prompt-caching-scope-2026-01-05,advanced-tool-use-2025-11-20,effort-2025-11-24,structured-outputs-2025-12-15,fast-mode-2026-02-01,redact-thinking-2026-02-12,token-efficient-tools-2026-03-28",
  "Anthropic-Dangerous-Direct-Browser-Access": "true",
  "User-Agent": `claude-cli/${CLAUDE_CLI_VERSION} (external, sdk-cli)`,
  "X-App": "cli",
  "X-Stainless-Helper-Method": "stream",
  "X-Stainless-Retry-Count": "0",
  "X-Stainless-Runtime-Version": "v24.14.0",
  "X-Stainless-Package-Version": "0.80.0",
  "X-Stainless-Runtime": "node",
  "X-Stainless-Lang": "js",
  "X-Stainless-Arch": mapStainlessArch(),
  "X-Stainless-Os": mapStainlessOs(),
  "X-Stainless-Timeout": "600"
};

const ANTHROPIC_BETA_BASE = [
  "claude-code-20250219",
  "oauth-2025-04-20",
  "interleaved-thinking-2025-05-14",
  "context-management-2025-06-27",
  "prompt-caching-scope-2026-01-05",
  "structured-outputs-2025-12-15",
  "fast-mode-2026-02-01",
  "redact-thinking-2026-02-12",
  "token-efficient-tools-2026-03-28",
];
const ANTHROPIC_BETA_HEAVY_AGENT = ["advanced-tool-use-2025-11-20", "effort-2025-11-24"];

const ANTHROPIC_BETA_REDACT_THINKING = "redact-thinking-2026-02-12";

// `redact-thinking` asks Anthropic to return signature-only thinking blocks —
// right for clients that never render thinking, but it blanks the summaries a
// client explicitly requested with thinking.display: "summarized".
export function wantsThinkingSummaries(body) {
  return body?.thinking?.display === "summarized";
}

// Heavy-agent beta flags are gated to opus/sonnet — cheaper models don't need them.
export function selectAnthropicBeta(model = "", body = null) {
  const flags = ANTHROPIC_BETA_BASE.filter(
    (flag) => flag !== ANTHROPIC_BETA_REDACT_THINKING || !wantsThinkingSummaries(body),
  );
  if (/^claude-(opus|sonnet)/.test(model)) flags.push(...ANTHROPIC_BETA_HEAVY_AGENT);
  return flags.join(",");
}

// 合并多来源的 anthropic-beta 旗标（去重、保序）：上游计算值 + 客户端自带的
// beta 头。客户端显式要求的 beta 特性（如 context-management）必须存活。
export function mergeAnthropicBeta(...values) {
  const flags = values.flatMap((v) => (typeof v === "string" ? v.split(",") : [])).map((f) => f.trim()).filter(Boolean);
  return [...new Set(flags)].join(",");
}

// Shared baseUrls
export const KIMI_CODING_BASE_URL = "https://api.kimi.com/coding/v1/messages";

// Default base for dynamic compat providers (openai-compatible-* / anthropic-compatible-*) when user gives no baseUrl
export const OPENAI_COMPAT_BASE = "https://api.openai.com/v1";
export const ANTHROPIC_COMPAT_BASE = "https://api.anthropic.com/v1";

// Official Antigravity IDE Desktop 2.42.0 fingerprint (2026-12-21, aligned
// with antigravity.google v2.42.0 released 2026-12-17; previously 2.32.1).
// Keep this static even when 10Router runs on Linux: the provider profile is
// intentionally matching the IDE client, not the server host.
export const ANTIGRAVITY_IDE_VERSION = "2.42.0";
export const ANTIGRAVITY_IDE_BASE_URL = "https://daily-cloudcode-pa.googleapis.com";
export const ANTIGRAVITY_IDE_USER_AGENT = `antigravity/ide/${ANTIGRAVITY_IDE_VERSION} darwin/arm64`;

// Antigravity OAuth client credentials (public CLI client — duplicated in usage.js + src/lib/oauth)
export const ANTIGRAVITY_OAUTH_CLIENT = {
  clientId: "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com",
  clientSecret: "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"
};

// Gemini (Google) OAuth client credentials (public CLI client — shared by gemini, gemini-cli, src/lib/oauth)
export const GOOGLE_OAUTH_CLIENT = {
  clientId: "681255809395-oo8ft2oprdrnp9e3aqf6av3hmdib135j.apps.googleusercontent.com",
  clientSecret: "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"
};
