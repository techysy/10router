// 控制台日志快照与安全清理边界。
import { getConsoleLogEntries, removeConsoleLogEntries } from "@/lib/consoleLogBuffer.js";

// 捕获本次要分析的日志条目及单调 ID。
export function captureConsoleSnapshot(limit = 5000, deps = {}) {
  // 允许测试注入读取函数，生产默认读取内存缓冲。
  const readEntries = deps.getEntries || getConsoleLogEntries;
  // 读取最近指定条数的日志。
  const entries = readEntries(limit);
  // 返回不可变边界所需的副本和捕获时间。
  return {
    capturedAt: new Date().toISOString(),
    entries,
    ids: entries.map((entry) => entry.id),
    lines: entries.map((entry) => entry.line),
  };
}

// 摘要成功落库后，按 ID 和正文双重校验并删除本次快照。
export function cleanupAnalyzedSnapshot(snapshot, options = {}) {
  // 没有持久化确认时禁止清理。
  if (options.persisted !== true) return { status: "skipped_not_persisted", removed: 0 };
  // 没有日志时无需清理。
  if (!snapshot || !Array.isArray(snapshot.entries) || snapshot.entries.length === 0) return { status: "empty", removed: 0 };
  // 允许测试注入当前条目读取和删除函数。
  const readEntries = options.getEntries || getConsoleLogEntries;
  // 读取当前缓冲以校验快照是否仍完整。
  const current = readEntries(20000);
  // 建立 ID 到当前正文的映射。
  const currentById = new Map(current.map((entry) => [entry.id, entry.line]));
  // 逐项检查 ID 与正文是否完全匹配。
  const intact = snapshot.entries.every((entry) => currentById.has(entry.id) && currentById.get(entry.id) === entry.line);
  // 快照已被旋转或状态不一致时保留全部日志，避免误删。
  if (!intact) return { status: "skipped_snapshot_changed", removed: 0, retained: current.length };
  // 允许测试注入删除函数。
  const removeEntries = options.removeEntries || removeConsoleLogEntries;
  // 双重校验通过后只删除本次 ID，不触碰分析期间追加的新行。
  const result = removeEntries(snapshot.ids);
  // 返回已清理状态和实际删除数量。
  return { status: "cleared", removed: result.removed, remaining: result.remaining };
}
