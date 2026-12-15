// 优化器供应商身份归一化：日志使用 registry id，组合可能使用 uiAlias。
import REGISTRY from "open-sse/providers/registry/index.js";

// 别名 -> 规范 provider id，模块加载时构建一次。
const ALIAS_TO_ID = new Map();

// 注册一个供应商的所有可用名称。
function registerProvider(provider) {
  // 空条目直接跳过。
  if (!provider || typeof provider !== "object") return;
  // 主 id、alias、uiAlias 和 aliases 数组都指向同一个规范 id。
  for (const value of [provider.id, provider.alias, provider.uiAlias, ...(Array.isArray(provider.aliases) ? provider.aliases : [])]) {
    // 只接受非空字符串。
    if (typeof value === "string" && value.trim()) ALIAS_TO_ID.set(value.trim().toLowerCase(), provider.id);
  }
}

// 构建完整别名表。
for (const provider of REGISTRY) registerProvider(provider);

// 把任意 provider 写法转为 registry id；未知名称保持小写原值，避免臆造映射。
export function canonicalProviderId(value) {
  // 非字符串或空值返回空串。
  if (typeof value !== "string" || !value.trim()) return "";
  const normalized = value.trim().toLowerCase();
  return ALIAS_TO_ID.get(normalized) || normalized;
}

// 读取一个完整模型 ID 的规范 provider 与模型名。
export function canonicalModelIdentity(model) {
  // 非字符串返回空身份。
  if (typeof model !== "string") return { provider: "", name: "", id: "" };
  const value = model.trim();
  const slash = value.indexOf("/");
  // 没有斜杠时整体视为 provider（供应商级建议）。
  if (slash < 0) {
    const provider = canonicalProviderId(value);
    return { provider, name: "", id: provider };
  }
  const provider = canonicalProviderId(value.slice(0, slash));
  const name = value.slice(slash + 1);
  return { provider, name, id: `${provider}/${name}` };
}

// 判断日志建议模型是否命中组合成员：先比较完整 ID，再比较规范 provider + 模型名。
export function modelMatchesReference(suggestionModel, comboModel) {
  const left = canonicalModelIdentity(suggestionModel);
  const right = canonicalModelIdentity(comboModel);
  // 双方都必须有 provider。
  if (!left.provider || !right.provider) return false;
  // provider 不同必然不匹配。
  if (left.provider !== right.provider) return false;
  // 任意一侧是供应商级引用时都视为该 provider 的通配授权；两侧都是模型时比较 leaf name。
  if (!left.name || !right.name) return true;
  return left.name.toLowerCase() === right.name.toLowerCase();
}
