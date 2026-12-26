// 展示层通用格式化与分批工具：智能路由与模型工具共用。
// 同步评估服务端单批上限；超过时拆成多批提交。
export const SYNC_EVALUATION_BATCH_LIMIT = 200;

// 按上限切分同步评估模型列表。
export function splitEvaluationBatches(models, limit = SYNC_EVALUATION_BATCH_LIMIT) {
  // 规范化批大小，非法值回退默认上限。
  const size = Math.max(1, Number(limit) || SYNC_EVALUATION_BATCH_LIMIT);
  // 存放切分后的批次。
  const batches = [];
  // 按批大小遍历切片。
  for (let start = 0; start < models.length; start += size) {
    // 截取当前批次。
    batches.push(models.slice(start, start + size));
  }
  // 返回全部批次。
  return batches;
}

// 格式化完整时间；空值与非法值统一显示占位符。
export function formatTime(value) {
  // 空时间不做日期转换。
  if (!value) return "—";
  // 尝试解析日期。
  const date = new Date(value);
  // 非法日期统一显示占位符。
  return Number.isNaN(date.getTime()) ? "—" : date.toLocaleString("zh-CN", { hour12: false });
}

// 把毫秒时长转成简短文本，用于运行耗时展示。
export function formatDurationMs(ms) {
  // 规整为不小于 0 的整秒。
  const total = Math.max(0, Math.floor(Number(ms) / 1000) || 0);
  // 不足一分钟只显示秒。
  if (total < 60) return `${total}s`;
  // 拆分分钟与秒。
  const minutes = Math.floor(total / 60);
  // 余数秒数。
  const seconds = total % 60;
  // 不足一小时显示分钟与补零秒。
  if (minutes < 60) return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
  // 超过一小时显示小时与分钟。
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

// 格式化起止时间之间的耗时，终点缺失时按当前时间计算。
export function formatDurationBetween(startedAt, finishedAt) {
  // 解析开始时间。
  const start = Date.parse(startedAt || "");
  // 解析结束时间，缺失时回退当前时间。
  const end = Date.parse(finishedAt || "") || Date.now();
  // 开始时间非法时显示占位符。
  if (!Number.isFinite(start)) return "—";
  // 计算秒数并保证非负。
  const seconds = Math.max(0, Math.round((end - start) / 1000));
  // 不足一分钟只显示秒。
  if (seconds < 60) return `${seconds}s`;
  // 拆分分钟。
  const minutes = Math.floor(seconds / 60);
  // 不足一小时显示分钟与秒。
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  // 超过一小时显示小时与分钟。
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}
