// TeleAgent 供应商于 2026-12-19 整体移除（迁移 017 负责清理既有库）。
//
// 但 legacy db.json 导入与备份恢复（importDb）都发生在迁移链之后：
// 如果不在这里过滤，旧文件里的 teleagent 连接/模型配置会被重新写回，
// 017 的清理成果等于白做。两边共用同一组判定，避免口径漂移。
export const REMOVED_PROVIDER = "teleagent";

export function isRemovedProvider(value) {
  return value === REMOVED_PROVIDER;
}

export function isRemovedModel(value) {
  return typeof value === "string" && value.startsWith(`${REMOVED_PROVIDER}/`);
}

// 只处理数组；null/undefined 原样返回，交给调用方保持“未限制”语义。
export function stripRemovedModels(models) {
  if (!Array.isArray(models)) return models;
  return models.filter((model) => !isRemovedModel(model));
}
