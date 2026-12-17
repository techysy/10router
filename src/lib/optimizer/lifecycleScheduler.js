// 规则生命周期调度：统一接管到期归档，后续衰减与命中刷盘在此扩展。
import { expireOptimizerActions } from "@/lib/db/repos/optimizerRepo.js";

// 执行一次到期规则归档；到期的 candidate 动作统一归档为 archived(expired)。
export async function expireRules(options = {}) {
  // 注入批量到期函数用于测试，生产使用仓库实现。
  const expire = options.expireOptimizerActions || expireOptimizerActions;
  // 当前时间可注入，保证测试可控。
  const now = options.now || new Date().toISOString();
  // 返回数据库更新结果。
  return expire(now);
}
