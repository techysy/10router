// Shared model-family normalization, display labels, and vendor-logo mapping.
// Single source of truth for:
// - Usage chart aggregation (`src/lib/db/repos/usageRepo.js` -> `getChartData`)
// - Usage chart legend & tooltip (`src/app/(dashboard)/dashboard/usage/components/UsageChart.js`)
// - Usage "by model" table grouping & logos (`src/shared/components/UsageStats.js`)
// - Endpoint page active model family cards (`src/app/(dashboard)/dashboard/endpoint/EndpointPageClient.js`)
//
// Vendor logo files live under `public/providers/feige-<icon>.png` (copied from
// feige-fry-cards). Families without a feige asset (e.g. Drex) may declare an
// explicit `iconSrc` to reuse an existing `public/providers/<provider>.png`.
// Others stay `null` so callers render a neutral fallback icon instead of a
// broken image.

export const FAMILY_KIND_META = {
  decision: {
    label: "Decision",
    fallbackIcon: "psychology",
    badgeClass: "bg-primary/10 text-primary border border-primary/20",
  },
  rerank: {
    label: "Rerank",
    fallbackIcon: "sort",
    badgeClass: "bg-blue-500/10 text-blue-600 dark:text-blue-400 border border-blue-500/20",
  },
};

export function getFamilyKindMeta(kind) {
  return (kind && FAMILY_KIND_META[kind]) || null;
}

export const FAMILY_META = {
  glm: { label: "GLM", icon: "zhipu" },
  gpt: { label: "GPT", icon: "openai" },
  openai: { label: "OpenAI", icon: "openai" },
  qwen: { label: "Qwen", icon: "qwen" },
  deepseek: { label: "DeepSeek", icon: "deepseek" },
  minimax: { label: "MiniMax", icon: "minimax" },
  gemini: { label: "Gemini", icon: "gemini" },
  claude: { label: "Claude", icon: "claude" },
  kimi: { label: "Kimi", icon: "kimi", iconSrc: "/providers/kimi.png" },
  hunyuan: { label: "Hunyuan", icon: "hunyuan" },
  doubao: { label: "Doubao", icon: "doubao" },
  mimo: { label: "MiMo", icon: "xiaomimimo", iconSrc: "/providers/xiaomi-mimo.png" },
  step: { label: "Step", icon: "stepfun" },
  codebuddy: { label: "CodeBuddy", icon: "codebuddy" },
  dots: { label: "Dots", icon: "dotsstudio" },
  muse: { label: "Muse", icon: "muse" },
  ling: { label: "Ling", icon: "ling" },
  upstage: { label: "Upstage", icon: "upstage" },
  longcat: { label: "LongCat", icon: "longcat" },
  // System One decision-model families (drex.nace.ai / console.nace.ai, TypeSafe Jev, Codiv, v1m, THX-01).
  drex: { label: "Drex", icon: "drex", iconSrc: "/providers/drex.png", kind: "decision" },
  jev: { label: "Jev", icon: null, kind: "decision" },
  codiv: { label: "Codiv", icon: "codiv", iconSrc: "/providers/codiv.png", kind: "decision" },
  v1m: { label: "v1m", icon: "v1m", iconSrc: "/providers/v1m.png", kind: "decision" },
  thx: { label: "THX", icon: "thx", iconSrc: "/providers/thx.png", kind: "decision" },
  // Rerank / cross-encoder models (Cohere rerank-*, Jina jina-reranker-*, BAAI bge-reranker-*).
  rerank: { label: "Rerank", icon: null, kind: "rerank" },
  codex: { label: "Codex", icon: "openai" },
  grok: { label: "Grok", icon: "xai", iconSrc: "/providers/xai.png", iconClassName: "dark:brightness-[1.75]" },
  agnes: { label: "Agnes", icon: "agnes-ai", iconSrc: "/providers/agnes-ai.png" },
  nemotron: { label: "Nemotron", icon: "nvidia", iconSrc: "/providers/nvidia.png" },
  llama: { label: "Llama", icon: null },
  mistral: { label: "Mistral", icon: "mistral", iconSrc: "/providers/mistral.png" },
  flux: { label: "FLUX", icon: null },
  auto: { label: "Auto", icon: null },
  other: { label: "Other", icon: null },
};

// Opaque or proprietary codenames mapped to recognized product families.
// E.g. Qoder internal codenames: qfmodel/qmodel → qwen, dfmodel/dmodel → deepseek.
// 2026-11-11 gaps found in live traffic: lmodel (QoDuck) is Qoder's Qwen-family
// test model and q37fmodel is Qwen3.7-Flash — both leaked out as their own
// chart legend entries; jmodel is Step-5-Preview and folds into step.
const CODENAME_FAMILIES = [
  [/^(?:l|q(?:f|37f)?)model(?:_.*)?$/, "qwen"],
  [/^d(?:f)?model(?:_.*)?$/, "deepseek"],
  [/^kmodel(?:_.*)?$/, "kimi"],
  [/^g(?:f|m\d+)?model(?:_.*)?$/, "glm"],
  [/^mmodel(?:_.*)?$/, "minimax"],
  [/^jmodel(?:_.*)?$/, "step"],
  // Zhipu/GLM stealth preview codenames: x-preview-f-free / ox-alpha (GLM-5.3-Flash).
  [/^x-preview(?:-.*)?$/, "glm"],
  [/^ox-alpha(?:-.*)?$/, "glm"],
  [/^(?:ultimate|performance)$/, "claude"],
  [/^qwq(?:-.*)?$/, "qwen"],
  // Codiv System One model whose leading segment carries a trailing digit (jevk5-0.3).
  [/^jevk5(?:[-_].*)?$/, "codiv"],
];

// Routing prefixes prepended by aggregator/desktop gateways (AutoClaw, Z.ai,
// etc.) that precede the real product name with an underscore — e.g.
// `zai_glm-5.3-flash`, `zaicoding_glm-5.3`, `tdpsk_deepseek-v4`, `zai_auto`.
const MODEL_ROUTING_PREFIX_RE = /^(?:zai|zaicoding|tdpsk|zhipu)_/;

// Brand consolidation: different product-line prefixes or aliases of one brand
// fold into one family so charts, tables and endpoint cards show a single group
// per vendor rather than splitting StepFun into "step" + "stepaudio", Tencent
// Hunyuan into "hy" + "hunyuan", QwenWork aliases into "qwork" + "qwen",
// Zhipu/ChatGLM/ZCode into separate entries alongside "glm", Anthropic into
// "claude", or Moonshot into "kimi". Keys are post-strip segments.
const BRAND_FAMILIES = {
  stepaudio: "step",
  qwork: "qwen",
  hy: "hunyuan",
  chatglm: "glm",
  zhipu: "glm",
  zcode: "glm",
  anthropic: "claude",
  moonshot: "kimi",
  reranker: "rerank",
  // Codiv & v1m System One decision-model prefixes.
  openjev: "codiv",
  laya: "codiv",
  verdict: "codiv",
  clm: "codiv",
  clef: "codiv",
  rev: "v1m",
};

// Boundary-matched family table mirroring the feige-fry-cards vendor logos.
// Used as a fallback when the leading segment alone is not a known family
// (e.g. `custom-prefix-gemini-4` or `aws_claude_sonnet`).
export const ACTIVE_MODEL_FAMILIES = [
  ["deepseek", "deepseek", "DeepSeek"],
  ["hy", "hunyuan", "Hunyuan"],
  ["hunyuan", "hunyuan", "Hunyuan"],
  ["qwen", "qwen", "Qwen"],
  // qwork-auto is a QwenWork routing alias, not a separate product family.
  ["qwork", "qwen", "Qwen"],
  // zhipu/glm/zcode/chatglm share the official Zhipu mark and fold into GLM.
  ["zhipu", "zhipu", "GLM"],
  ["glm", "zhipu", "GLM"],
  ["zcode", "zhipu", "GLM"],
  ["chatglm", "zhipu", "GLM"],
  ["claude", "claude", "Claude"],
  ["anthropic", "claude", "Claude"],
  ["gemini", "gemini", "Gemini"],
  ["kimi", "kimi", "Kimi"],
  ["moonshot", "kimi", "Kimi"],
  ["minimax", "minimax", "MiniMax"],
  ["doubao", "doubao", "Doubao"],
  ["gpt", "openai", "GPT"],
  ["openai", "openai", "OpenAI"],
  ["codex", "openai", "Codex"],
  ["stepaudio", "stepfun", "Step"],
  ["step", "stepfun", "Step"],
  ["codebuddy", "codebuddy", "CodeBuddy"],
  ["grok", "xai", "Grok"],
  ["agnes", "agnes-ai", "Agnes"],
  ["longcat", "longcat", "LongCat"],
  ["mimo", "xiaomimimo", "MiMo"],
  ["dots", "dotsstudio", "Dots"],
  ["muse", "muse", "Muse"],
  ["ling", "ling", "Ling"],
  ["upstage", "upstage", "Upstage"],
  // System One decision-model families (Drex / Codiv / v1m / THX reuse public/providers/*.png).
  ["drex", "drex", "Drex"],
  ["jev", null, "Jev"],
  ["codiv", "codiv", "Codiv"],
  ["openjev", "codiv", "Codiv"],
  ["laya", "codiv", "Codiv"],
  ["verdict", "codiv", "Codiv"],
  ["clm", "codiv", "Codiv"],
  ["clef", "codiv", "Codiv"],
  ["v1m", "v1m", "v1m"],
  ["rev", "v1m", "v1m"],
  ["thx", "thx", "THX"],
  // Rerank / cross-encoder models (rerank-*, *-reranker-*).
  ["reranker", null, "Rerank"],
  ["rerank", null, "Rerank"],
  ["nemotron", "nvidia", "Nemotron"],
  ["llama", null, "Llama"],
  ["mistral", "mistral", "Mistral"],
  ["flux", null, "FLUX"],
];

const ACTIVE_FAMILY_MATCHERS = ACTIVE_MODEL_FAMILIES.map(([needle]) => ({
  key: BRAND_FAMILIES[needle] || needle,
  re: new RegExp(`(?:^|[^a-z])${needle}(?:[0-9.]*(?:[^a-z]|$))`),
}));

function resolveLeadingFamily(raw) {
  const noPrefix = raw.includes("/") ? raw.slice(raw.lastIndexOf("/") + 1) : raw;
  const lower = noPrefix.toLowerCase();
  // Custom-channel ids look like "<uuid>:<name>" — hex prefix catches them;
  // no length cap (real descriptive names run 25-30 chars).
  if (/^[0-9a-f]{8,}/.test(lower)) return { key: "other", isUuid: true, lower };

  for (const [pattern, family] of CODENAME_FAMILIES) {
    if (pattern.test(lower)) return { key: family, isUuid: false, lower };
  }

  // Strip gateway routing prefixes (`zai_`, `zaicoding_`, `tdpsk_`, `zhipu_`)
  // and split on `-`, `_` or `:` so ids like `zai_glm-5.3-flash`,
  // `qwen3.8_flash`, `minimax_m4` and `auto:free` resolve to their real family.
  const cleaned = lower.replace(MODEL_ROUTING_PREFIX_RE, "");
  const segs = cleaned.split(/[-_:]/);
  // Some brands attach the version DIRECTLY to the name with no separator, so it
  // lands inside segs[0] and survives the split: hy4-preview → "hy4",
  // hy3 → "hy3", qwen3.8-flash → "qwen3.8", FLUX.1-schnell → "flux.1".
  // Stripping a trailing (optional dot +) numeric run folds those into one
  // family (hunyuan / qwen / flux) — same aggregation the hyphenated form
  // already gets (gpt-6-astra → gpt). Guard keeps a purely numeric first
  // segment intact instead of collapsing it to "".
  const first = segs[0] || "other";
  const stripped = first.replace(/\.?[0-9]+(?:\.[0-9]+)*$/, "") || first;
  return { key: BRAND_FAMILIES[stripped] || stripped, isUuid: false, lower };
}

function matchBoundaryFamily(raw, display) {
  const norm = String(raw || "")
    .toLowerCase()
    .replace(/^.*[/]/, "")
    .replace(/[\s_.:/]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  const hay = display ? `${norm} ${String(display).toLowerCase()}` : norm;
  for (const { key, re } of ACTIVE_FAMILY_MATCHERS) {
    if (re.test(hay)) return key;
  }
  return null;
}

/**
 * Normalize a model id (and optional display name) to a canonical lowercase
 * family key used by UsageChart series, UsageStats table grouping, and
 * EndpointPageClient active-family cards.
 */
export function modelFamilyName(model, display) {
  const raw = String(model || "unknown");
  const primary = resolveLeadingFamily(raw);
  if (primary.isUuid) {
    if (display && String(display) !== raw) {
      const fromDisplay = resolveLeadingFamily(String(display));
      if (!fromDisplay.isUuid && FAMILY_META[fromDisplay.key]) return fromDisplay.key;
      const boundary = matchBoundaryFamily("", display);
      if (boundary) return boundary;
    }
    return "other";
  }
  if (FAMILY_META[primary.key]) return primary.key;

  const boundary = matchBoundaryFamily(raw, display);
  if (boundary) return boundary;

  if (display && String(display) !== raw) {
    const fromDisplay = resolveLeadingFamily(String(display));
    if (!fromDisplay.isUuid && FAMILY_META[fromDisplay.key]) return fromDisplay.key;
  }

  return primary.key;
}

/**
 * Display label for a canonical family key (e.g. "minimax" → "MiniMax").
 * Unknown keys pass through unchanged.
 */
export function formatFamilyLabel(family) {
  return FAMILY_META[family]?.label || String(family || "Other");
}

function resolveFamilyIconSrc(meta) {
  if (!meta) return null;
  if (meta.iconSrc) return meta.iconSrc;
  return meta.icon ? `/providers/feige-${meta.icon}.png` : null;
}

/**
 * Full family metadata for rendering table group headers and cards.
 */
export function getModelFamilyInfo(model, display) {
  const key = modelFamilyName(model, display);
  const meta = FAMILY_META[key];
  const icon = meta?.icon || null;
  const info = {
    key,
    label: meta?.label || key,
    icon,
    iconSrc: resolveFamilyIconSrc(meta),
  };
  if (meta?.iconClassName) info.iconClassName = meta.iconClassName;
  if (meta?.kind) info.kind = meta.kind;
  return info;
}

/**
 * Variant used by EndpointPageClient's ActiveModelsDigestCard: unrecognized
 * ids collapse to `{ key: "other", icon: null, label: "Other" }` instead of
 * creating ad-hoc cards for random prefixes.
 */
export function activeModelFamily(raw, display) {
  const key = modelFamilyName(raw, display);
  const meta = FAMILY_META[key];
  if (!meta || key === "other") return { key: "other", icon: null, label: "Other" };
  const result = { key, icon: meta.icon || null, label: meta.label };
  if (meta.iconSrc) result.iconSrc = meta.iconSrc;
  if (meta.iconClassName) result.iconClassName = meta.iconClassName;
  if (meta.kind) result.kind = meta.kind;
  return result;
}
