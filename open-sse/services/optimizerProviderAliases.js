// 优化器供应商别名归一化：日志使用 registry id，组合可能使用 uiAlias。
import REGISTRY from "../providers/registry/index.js";

// 别名 -> 规范 provider id，模块加载时构建一次。
const ALIAS_TO_ID = new Map();

// 注册单个供应商的 id、alias 和 uiAlias。
function registerProvider(provider) {
  // 忽略空注册项。
  if (!provider || typeof provider !== "object") return;
  for (const value of [provider.id, provider.alias, provider.uiAlias, ...(Array.isArray(provider.aliases) ? provider.aliases : [])]) {
    if (typeof value === "string" && value.trim()) {
      ALIAS_TO_ID.set(value.trim().toLowerCase(), provider.id);
    }
  }
}

// 初始化别名表。
for (const provider of REGISTRY) registerProvider(provider);

// 未知 provider 保留小写原值，不做臆测。
export function canonicalProviderId(value) {
  if (typeof value !== "string" || !value.trim()) return "";
  const normalized = value.trim().toLowerCase();
  return ALIAS_TO_ID.get(normalized) || normalized;
}

// 拆分并规范化模型身份；无斜杠时整体视为供应商级目标。
export function canonicalModelIdentity(model) {
  if (typeof model !== "string") return { provider: "", name: "", id: "" };
  const value = model.trim();
  const slash = value.indexOf("/");
  if (slash < 0) {
    const provider = canonicalProviderId(value);
    return { provider, name: "", id: provider };
  }
  const provider = canonicalProviderId(value.slice(0, slash));
  const name = value.slice(slash + 1);
  return { provider, name, id: `${provider}/${name}` };
}

// 比较建议目标与候选模型：供应商级建议匹配该供应商全部模型。
export function modelMatchesReference(suggestionModel, candidateModel) {
  const left = canonicalModelIdentity(suggestionModel);
  const right = canonicalModelIdentity(candidateModel);
  if (!left.provider || left.provider !== right.provider) return false;
  // 任意一侧为 provider 级引用都表示通配；否则比较模型 leaf name。
  if (!left.name || !right.name) return true;
  return left.name.toLowerCase() === right.name.toLowerCase();
}
