// 供应商展示名解析：客户端与服务端共用，兼容注册表名称与自定义兼容节点名称。
import REGISTRY from "open-sse/providers/registry/index.js";

// 自定义兼容节点展示名缓存：由聚合接口的 providerNames 填充，键为小写。
const knownProviderNames = new Map();

// 注册自定义节点展示名映射。
export function registerProviderNames(names) {
  // 忽略非对象入参。
  if (!names || typeof names !== "object") return;
  // 逐个写入缓存。
  Object.entries(names).forEach(([key, name]) => {
    // 只缓存有值的名称，键按小写归一化。
    if (name) knownProviderNames.set(String(key).trim().toLowerCase(), name);
  });
}

// 清空自定义节点名缓存，供测试隔离使用。
export function clearProviderNames() {
  // 清空 Map。
  knownProviderNames.clear();
}

// 在注册表里按 id / alias / aliases 查供应商条目。
export function findProviderEntry(pid) {
  // 空值与全局占位符直接返回 null。
  if (!pid || pid === "__global__") return null;
  // 依次匹配正式 id、alias 与 aliases 列表。
  return REGISTRY.find((entry) => entry.id === pid || entry.alias === pid || (entry.aliases && entry.aliases.includes(pid))) || null;
}

// 供应商显示名：注册表 display.name 优先，其次自定义节点名，最后回退到 id。
export function providerDisplayName(pid) {
  // 空值与全局占位符原样返回。
  if (!pid || pid === "__global__") return pid;
  // 查询注册表条目。
  const entry = findProviderEntry(pid);
  // 注册表存在名称时优先使用。
  if (entry?.display?.name || entry?.name) return entry.display?.name || entry.name;
  // 自定义节点模型 owned_by 是前缀，按小写匹配节点名。
  const known = knownProviderNames.get(String(pid).trim().toLowerCase());
  // 命中缓存返回节点名，否则回退原 id。
  return known || pid;
}
