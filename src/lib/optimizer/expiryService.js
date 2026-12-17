// 到期处理已由生命周期调度统一接管；此模块保留兼容导出，避免调用方与测试改动。
import { expireRules } from "./lifecycleScheduler.js";

// 将已到期动作归档；保留原函数名供既有调度与测试注入使用。
export async function processExpiredOptimizerActions(options = {}) {
  // 转发到统一的生命周期调度器。
  return expireRules(options);
}
