// 智能路由与模型工具 GET 聚合共用：供应商账号聚合与模型清单构建。
import { buildModelsList } from "@/app/api/v1/models/route.js";
import { generateComboPreview } from "@/lib/optimizer/comboGenerator.js";
import { isModelDisabled, modelLeafName } from "@/lib/optimizer/modelIdentity.js";
import { buildBusynessMap } from "@/lib/optimizer/modelBusyness.js";
import { canonicalProviderId } from "@/lib/optimizer/providerAliases.js";

// 聚合已配置供应商账号与展示名，返回 providers 列表和自定义节点名映射。
export function buildProviderAccounts({ connections, nodes, filterRemovedProviders = false }) {
  // 自定义节点展示名索引：同时覆盖节点 ID 与模型前缀。
  const nodeNames = new Map();
  // 遍历自定义兼容节点。
  for (const node of nodes || []) {
    // 没有名称的节点不参与展示名映射。
    if (!node || !node.name) continue;
    // 节点 ID 作为连接 provider 的键。
    if (node.id) nodeNames.set(String(node.id).trim().toLowerCase(), node.name);
    // 前缀作为模型 owned_by 的键。
    if (node.prefix) nodeNames.set(String(node.prefix).trim().toLowerCase(), node.name);
  }
  // 按供应商聚合账号数量。
  const providerAccountMap = new Map();
  // 遍历已配置连接。
  for (const connection of connections || []) {
    // 启用过滤时跳过停用/已下架的旧连接（避免历史残留污染模型工具的屏蔽列表）。
    if (filterRemovedProviders && (connection.isActive === false || connection.isActive === 0)) continue;
    // 归一化连接上的 provider 字段。
    const provider = typeof connection.provider === "string" ? connection.provider.trim().toLowerCase() : "";
    // 忽略空 provider。
    if (!provider) continue;
    // 读取或初始化当前供应商聚合项。
    const current = providerAccountMap.get(provider) || { provider, accounts: 0, name: "" };
    // 累加账号数量。
    current.accounts += 1;
    // 写回聚合表。
    providerAccountMap.set(provider, current);
  }
  // 为已配置供应商补上自定义节点展示名。
  for (const [providerKey, entry] of providerAccountMap) {
    // 查询节点名映射。
    const name = nodeNames.get(providerKey);
    // 命中时覆盖展示名。
    if (name) entry.name = name;
  }
  // 按展示名稳定排序。
  const providers = [...providerAccountMap.values()]
    .sort((left, right) => String(left.name || left.provider).localeCompare(String(right.name || right.provider)));
  // 返回供应商列表和节点名映射（供前端解析自定义模型展示名）。
  return { providers, providerNames: Object.fromEntries(nodeNames) };
}

// 构建面板模型清单：合并可路由目录与组合旧成员，附带技能标签与可选繁忙度。
export async function buildDashboardModels({ combos, assessments, disabled, filterRemoved = false, includeBusyness = false }) {
  // 读取当前可路由模型目录，跳过实时抓取避免阻塞响应。
  const catalog = await buildModelsList(["llm"], { skipDynamicFetch: true }).catch(() => []);
  // 只保留具体模型，避免把组合自身当成面板成员。
  const catalogModels = catalog.filter((model) => model?.id && model.owned_by !== "combo");
  // 当前可路由供应商集合（用于识别已下架供应商的残留旧成员）。
  const catalogProviders = new Set();
  for (const model of catalogModels) {
    const raw = String(model.owned_by || model.id.split("/")[0] || "").trim().toLowerCase();
    if (!raw) continue;
    catalogProviders.add(raw);
    const canonical = canonicalProviderId(raw);
    if (canonical) catalogProviders.add(canonical);
  }
  // 已有组合名集合：嵌套组合引用不是具体模型，绝不能当成供应商前缀拼进模型清单。
  const comboNameSet = new Set((combos || []).map((combo) => String(combo?.name || "").trim().toLowerCase()).filter(Boolean));
  // 复用组合生成器的证据汇总，为每个模型生成技能标签。
  const capabilityPreview = generateComboPreview({
    models: catalogModels.map((model) => ({ id: model.id, provider: model.owned_by, capabilities: model.capabilities, catalogCapabilities: model.capabilities })),
    assessments,
    catalogCapabilities: Object.fromEntries(catalogModels.map((model) => [model.id, model.capabilities || {}])),
    extraMembers: "all",
    existingNames: combos.map((combo) => combo.name),
  });
  // 按完整模型 ID 建立技能索引。
  const skillsByModel = new Map(capabilityPreview.reasons.map((reason) => [reason.model, reason.skills]));
  // 可路由目录 ID 集合，用于识别不可路由旧成员。
  const catalogIds = new Set(catalogModels.map((model) => model.id));
  // 聚合目录模型与授权组合成员。
  const modelMap = new Map();
  // 先加入当前可路由目录模型。
  for (const model of catalogModels) modelMap.set(model.id, model);
  // 再补充组合中的旧成员，确保界面能解释其不可用状态（跳过嵌套组合与无前缀项）。
  for (const combo of combos) {
    // 遍历组合成员。
    for (const id of combo.models || []) {
      if (!id || typeof id !== "string") continue;
      const trimmed = id.trim();
      // 跳过嵌套组合引用或不含供应商前缀的裸名称。
      if (!trimmed.includes("/") || comboNameSet.has(trimmed.toLowerCase())) continue;
      const rawPrefix = trimmed.split("/")[0].trim().toLowerCase();
      // 启用过滤时跳过目录中已完全不存在的已下架供应商残留（如 zcode-free）。
      if (filterRemoved && !catalogProviders.has(rawPrefix) && !catalogProviders.has(canonicalProviderId(rawPrefix))) continue;
      // 目录中不存在时补一个不可路由占位项。
      if (!modelMap.has(trimmed)) modelMap.set(trimmed, { id: trimmed, owned_by: trimmed.split("/")[0], capabilities: null, notRoutable: true });
    }
  }
  // 按需构建繁忙度索引（含当前活跃冷却）。
  const busynessMap = includeBusyness ? buildBusynessMap([...modelMap.keys()], { includeCooldown: true }) : null;
  // 输出面板所需的模型视图。
  return [...modelMap.values()].map((model) => ({
    id: model.id,
    name: model.name || model.id.split("/").pop(),
    provider: model.owned_by || model.id.split("/")[0],
    capabilities: model.capabilities || null,
    leafName: modelLeafName(model.id),
    disabled: model.notRoutable === true || !catalogIds.has(model.id) || isModelDisabled(disabled, model.id, model.owned_by),
    notRoutable: model.notRoutable === true || !catalogIds.has(model.id),
    skills: skillsByModel.get(model.id) || [],
    ...(includeBusyness ? { busyness: busynessMap.get(model.id) || null } : {}),
  }));
}
