// 到期处理：只结束请求前运行时动作，不恢复或修改任何组合配置。
import { expireOptimizerActions } from "@/lib/db/repos/optimizerRepo.js";

// 将已到期的活动动作批量标记为 expired。
export async function processExpiredOptimizerActions(options = {}) {
  // 注入仓储用于测试，生产使用默认批量更新。
  const expire = options.expireOptimizerActions || expireOptimizerActions;
  // 当前时间可注入。
  const now = options.now || new Date().toISOString();
  // 返回数据库更新结果。
  return expire(now);
}
