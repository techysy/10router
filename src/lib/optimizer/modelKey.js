// 规范化模型标识，只清理空白，不擅自改变供应商或模型大小写。
export function normalizeModelKey(value) {
  // 非字符串值不能作为模型键。
  if (typeof value !== "string") return "";
  // 去除首尾空白并合并中间空白。
  return value.trim().replace(/\s+/g, "");
}

// 从候选对象中提取模型键。
export function modelKeyFromCandidate(candidate) {
  // 字符串候选直接规范化。
  if (typeof candidate === "string") return normalizeModelKey(candidate);
  // 对象候选优先使用 model 字段。
  if (candidate && typeof candidate === "object") return normalizeModelKey(candidate.model || candidate.id || candidate.name);
  // 其他类型返回空字符串。
  return "";
}
