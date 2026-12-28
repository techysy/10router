// 限制画像解析：只读宿主设置与名称关键词，不维护任何内置数值表；未配置即不设上限。
import { normalizeRateLimitProvider } from "open-sse/services/modelRateLimitCooldown.js";

// 关键词匹配：free 作为独立词元出现（free / :free / -free / _free / 空格分隔），避免误伤普通单词。
const KEYWORD_FREE_RE = /(?:^|[^a-z0-9])free(?:$|[^a-z0-9])/i;

// 第 3 步支持实现的速率指标；tpm 暂不支持，归一化时直接忽略。
const SUPPORTED_METRICS = new Set(["rpm", "concurrency"]);

// rpm 未填窗口时默认 60 秒。
const DEFAULT_RPM_WINDOW_MS = 60_000;

// 规范化画像键：供应商键归一到正式 provider id，模型键保留 "provider/model" 形式。
export function normalizeProfileKey(key = "") {
  // 非字符串或空值直接返回空串。
  const text = String(key || "").trim();
  // 空值不合法。
  if (!text) return "";
  // 找到第一个斜杠，区分供应商键与模型键。
  const slash = text.indexOf("/");
  // 无斜杠时整体作为供应商 id 规范化。
  if (slash < 0) return normalizeRateLimitProvider(text);
  // 斜杠前作为供应商段。
  const providerPart = text.slice(0, slash).trim();
  // 斜杠后完整保留模型段（可能自身带斜杠）。
  const modelPart = text.slice(slash + 1).trim();
  // 规范化供应商段。
  const provider = normalizeRateLimitProvider(providerPart);
  // 任一段缺失都视为非法键。
  if (!provider || !modelPart) return "";
  // 返回规范化的模型画像键。
  return `${provider}/${modelPart}`;
}

// 判断模型名称是否命中 free 关键词（仅作免费提示，不自动限速）。
export function isKeywordFreeModel(model = "") {
  // 非字符串或空值不命中。
  if (typeof model !== "string" || !model.trim()) return false;
  // 对完整 "provider/model" 做词边界匹配。
  return KEYWORD_FREE_RE.test(model);
}

// 规范化单条限制；非法或暂不支持的条目返回 null。
export function normalizeLimitEntry(raw) {
  // 非对象直接丢弃。
  if (!raw || typeof raw !== "object") return null;
  // type 只接受 rate，quota 由后续额度逻辑单独处理，这里忽略。
  if (raw.type !== "rate") return null;
  // 指标名统一小写。
  const metric = String(raw.metric || "").trim().toLowerCase();
  // 不支持的指标（例如 tpm）直接忽略。
  if (!SUPPORTED_METRICS.has(metric)) return null;
  // 数值必须为正数。
  const value = Number(raw.value);
  // 非正数或非法值丢弃。
  if (!Number.isFinite(value) || value <= 0) return null;
  // 并发限制不需要窗口。
  const windowMs = metric === "rpm"
    ? (Number(raw.windowMs) > 0 ? Math.round(Number(raw.windowMs)) : DEFAULT_RPM_WINDOW_MS)
    : 0;
  // 返回规范化限制条目，整数化数值。
  return { type: "rate", metric, value: Math.max(1, Math.floor(value)), windowMs };
}

// 规范化整份 limitProfiles 设置；键统一为规范化 provider 或 provider/model。
export function normalizeLimitProfiles(raw) {
  // 非对象按空配置处理。
  const source = raw && typeof raw === "object" ? raw : {};
  // 保存规范化结果。
  const out = {};
  // 遍历每条画像。
  for (const [key, profile] of Object.entries(source)) {
    // 规范化键。
    const normalizedKey = normalizeProfileKey(key);
    // 非法键或非对象画像跳过。
    if (!normalizedKey || !profile || typeof profile !== "object") continue;
    // 逐条规范化限制并丢弃非法项。
    const limits = (Array.isArray(profile.limits) ? profile.limits : [])
      .map(normalizeLimitEntry)
      .filter(Boolean);
    // 写入规范化画像；来源固定为用户配置。
    out[normalizedKey] = {
      billingMode: profile.billingMode === "free" ? "free" : "paid",
      limits,
      source: "user",
    };
  }
  // 返回规范化后的画像表。
  return out;
}

// 解析模型适用的限制列表；每条附加 layer 用于决定计数桶粒度。
export function resolveLimitsForModel(model = "", profiles = {}) {
  // 规范化画像表，兼容调用方直接传入未规范化设置。
  const normalizedProfiles = normalizeLimitProfiles(profiles);
  // 规范化供应商 id。
  const provider = normalizeRateLimitProvider(model);
  // 没有供应商时无法匹配任何画像。
  if (!provider) return [];
  // 规范化完整模型键。
  const modelKey = normalizeProfileKey(model);
  // 模型级画像优先（键包含斜杠）。
  const modelProfile = modelKey && modelKey.includes("/") ? normalizedProfiles[modelKey] : null;
  // 模型级命中时按模型独立桶返回。
  if (modelProfile) return modelProfile.limits.map((limit) => ({ ...limit, layer: "model" }));
  // 供应商级画像按共享桶返回。
  const providerProfile = normalizedProfiles[provider];
  // 命中供应商级画像时返回限制列表。
  if (providerProfile) return providerProfile.limits.map((limit) => ({ ...limit, layer: "provider" }));
  // 未配置画像时不设上限；free 关键词只作提示，不在此处自动限速。
  return [];
}
