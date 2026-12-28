// 可达性探针通过后自动解除手动禁用，让被禁用的模型可以在探针页恢复可用。
import { enableModels } from "@/lib/db/index.js";
// 模型身份拆分：兼容 provider/leaf 与 leaf 自身带斜杠的写法。
import { splitModelId } from "./modelIdentity.js";

// 探针通过后清理手动禁用记录；任何异常都不影响探针结果落库。
export async function recoverDisabledModelAfterProbe(model, providerHint = "") {
  // 模型 ID 为空时无法定位禁用项。
  if (typeof model !== "string" || !model.trim()) return;
  // 拆分完整模型 ID，得到供应商前缀与模型名。
  const identity = splitModelId(model.trim());
  // 供应商候选：目录别名优先，其次 ID 前缀。
  const providers = [...new Set([String(providerHint || "").trim(), identity.provider].filter(Boolean))];
  // 没有任何供应商信息时无法移除禁用记录。
  if (!providers.length || !identity.name) return;
  // 模型名候选同时包含原始大小写与小写形式。
  const names = [...new Set([identity.name, identity.name.toLowerCase()])];
  // 逐个供应商别名尝试移除，避免别名归一化差异导致恢复失败。
  for (const provider of providers) {
    // 启用失败不影响后续供应商别名尝试。
    await enableModels(provider, names).catch(() => {});
  }
}
