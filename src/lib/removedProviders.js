// 已整体移除的供应商（上游账号封禁，注册表里不再有 executor）。
//
// 迁移 017/018 负责清库，但历史备份、未跑迁移的库或手工改库仍可能残留行：
// 读路径统一按这组 id 兜底，避免“没有 executor 的供应商”继续出现在账号列表、
// 模型工具与路由候选里——选中它只会得到一次必然失败的调用。
//
// 放在独立模块而不是 shared/constants/providers.js：后者在测试里被大量部分
// mock（只导出 FREE_PROVIDERS/resolveProviderId），从这里取判定不会踩到 mock 缺项。
export const REMOVED_PROVIDERS = Object.freeze(["teleagent", "teleai"]);

// 判断 provider id 是否属于已移除供应商。
export function isRemovedProviderId(providerId) {
  return typeof providerId === "string" && REMOVED_PROVIDERS.includes(providerId.trim().toLowerCase());
}

// 判断 "provider/model" 是否指向已移除供应商。
export function isRemovedProviderModel(modelId) {
  if (typeof modelId !== "string") return false;
  return isRemovedProviderId(modelId.split("/")[0]);
}
