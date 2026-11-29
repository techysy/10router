// Provider icon paths under /public/providers.
// Alias related brands; session-cache 404s so one miss never spams again.

const ICON_ALIASES = {
  "perplexity-agent": "perplexity",
  "gitlab-duo": "gitlab",
  "vercel-ai-gateway": "vercel",
  "b.ai": "bai",
  "b-ai": "bai",
  "siliconflow-cn": "siliconflow",
  "longcat-intl": "longcat",
  "stepfun-cn": "stepfun",
  "stepfun-plan": "stepfun",
  "stepfun-plan-cn": "stepfun",
  "step-cn": "stepfun",
  "stepp-cn": "stepfun",
  "stepp": "stepfun",
  "step": "stepfun",
  "sfp-cn": "stepfun",
  "sfp": "stepfun",
  "sfpcn": "stepfun",
  "sf-cn": "stepfun",
  "sfcn": "stepfun",
  "sf": "stepfun",
  "step-plan-cn": "stepfun",
  "step-plan": "stepfun",
  // 阿里云百炼家族：Token Plan / Coding / Studio × 国际/国内，共用官方 SVG
  // 国际站用 Model Studio 英文 wordmark，国内站用百炼 wordmark——两套品牌标识不同
  "alitp-intl": "alitp-intl",
  "alims-intl": "alitp-intl",
  "alicode-intl": "alitp-intl",
  "alitp-cn": "alitp",
  alims: "alitp",
  alicode: "alitp",
  // trae / trae-cn 与 trae-free 同一张官方白标（用户口径：trae-free 那张就对）
  "trae": "trae-free",
  "trae-cn": "trae-free",
  // Web-cookie variants ride their brand's existing mark
  "deepseek-web": "deepseek",
  "muse-web": "muse",
  "gemini-web": "gemini",
  "chatgpt-web": "openai",
  orcaterm: "tencent",
  // ZCode 国内线与 zcode-free 是同一家 ZCode 品牌（zcode.z.ai），共用一张官方标
  "zcode-cn": "zcode-free",
  // AutoClaw 两线**不共用**品牌标：官方就是两套设计——国际站 autoglm.ai 挂
  // 白底黑 α（favicon-oversea.svg），国内站 autoglm.zhipuai.cn 挂橙底米白 α
  // （favicon.svg 内嵌 512px）。各自取各自的图，别再 autoclaw-cn → autoclaw 借标。
  // DuMate 有官方专属标（public/providers/dumate.png，DuMate 控制台
  // channelLogo 裁出的笑脸）——不再借用通用百度标。
};

// Providers whose asset ships as SVG (everything else is .png).
const ICON_EXTENSIONS = {
  bai: ".svg",
  // 官方百炼 wordmark 只有 SVG（docs.bailian.console.aliyun.com/logo/）
  // numes 官方 favicon.svg（assets.numes.ai）自带 prefers-color-scheme 双色适配
  numes: ".svg",
};

// Runtime only — first 404 remembers id for the whole session
const failedIds = new Set();

function normalizeId(providerId) {
  if (!providerId || typeof providerId !== "string") return "";
  return providerId.trim().toLowerCase();
}

/** Resolve icon file id (after alias). Empty if previously failed this session. */
export function resolveProviderIconId(providerId) {
  const id = normalizeId(providerId);
  if (!id) return "";
  if (failedIds.has(id)) return "";
  const aliased = ICON_ALIASES[id] || id;
  if (failedIds.has(aliased)) return "";
  return aliased;
}

/** `/providers/{id}.png` (or .svg per ICON_EXTENSIONS) or null when previously failed. */
export function getProviderIconSrc(providerId) {
  const id = resolveProviderIconId(providerId);
  if (!id) return null;
  return `/providers/${id}${ICON_EXTENSIONS[id] || ".png"}`;
}

/** Call from img onError so later mounts skip the request. */
export function markProviderIconMissing(providerId) {
  const id = normalizeId(providerId);
  if (id) failedIds.add(id);
  const aliased = ICON_ALIASES[id];
  if (aliased) failedIds.add(aliased);
}

/**
 * Compatible nodes (openai/anthropic-compatible) can declare 官网地址 — derive
 * the site favicon so a custom endpoint shows its real brand instead of the
 * generic oai/anthropic glyph. Null when the URL is unusable.
 */
export function getCompatibleNodeFaviconSrc(website) {
  if (typeof website !== "string" || !website.trim()) return null;
  try {
    const u = new URL(website.trim());
    if (!/^https?:$/.test(u.protocol)) return null;
    return `${u.origin}/favicon.ico`;
  } catch {
    return null;
  }
}
