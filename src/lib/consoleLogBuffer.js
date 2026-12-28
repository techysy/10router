import { EventEmitter } from "events";
import { CONSOLE_LOG_CONFIG } from "@/shared/constants/config.js";

const consoleLevels = ["log", "info", "warn", "error", "debug"];

if (!global._consoleLogBufferState) {
  global._consoleLogBufferState = {
    logs: [],
    entries: [],
    nextLogId: 1,
    patched: false,
    originals: {},
    emitter: new EventEmitter(),
  };
  global._consoleLogBufferState.emitter.setMaxListeners(50);
}

const state = global._consoleLogBufferState;

// Ensure emitter exists (handles hot reload with stale global)
if (!state.emitter) {
  state.emitter = new EventEmitter();
  state.emitter.setMaxListeners(50);
}

if (!state.pendingLines) state.pendingLines = [];
if (!state.flushTimer) state.flushTimer = null;
if (!Array.isArray(state.entries)) state.entries = state.logs.map((line, index) => ({ id: index + 1, line }));
if (!Number.isFinite(state.nextLogId)) state.nextLogId = state.entries.length + 1;

const FLUSH_INTERVAL_MS = 100;
const MAX_BATCH_LINES = 50;

function flushPendingLines() {
  state.flushTimer = null;
  if (!state.pendingLines.length) return;

  const lines = state.pendingLines.splice(0, state.pendingLines.length);
  state.emitter.emit("lines", lines);
}

function scheduleFlush() {
  if (state.flushTimer) return;
  state.flushTimer = setTimeout(flushPendingLines, FLUSH_INTERVAL_MS);
  state.flushTimer?.unref?.();
}

function toLogLine(level, args) {
  return args.map(formatArg).join(" ");
}

// Strip ANSI escape codes so terminal colors don't bleed into UI
const ANSI_RE = /\x1b\[[0-9;]*m/g;

function stripAnsi(str) {
  return str.replace(ANSI_RE, "");
}

function formatArg(arg) {
  if (typeof arg === "string") return stripAnsi(arg);
  if (arg instanceof Error) return stripAnsi(arg.stack || arg.message || String(arg));
  try {
    return stripAnsi(JSON.stringify(arg));
  } catch {
    return stripAnsi(String(arg));
  }
}

function appendLine(line) {
  // 为每行分配单调递增序号，供优化器精确清理快照。
  const id = state.nextLogId++;
  // 保存字符串日志以兼容旧读取接口。
  state.logs.push(line);
  // 同时保存内部 ID 和正文，不改变 SSE 的字符串协议。
  state.entries.push({ id, line });
  const maxLines = CONSOLE_LOG_CONFIG.bufferMaxLines || CONSOLE_LOG_CONFIG.maxLines;
  if (state.logs.length > maxLines) {
    state.logs = state.logs.slice(-maxLines);
    // 两个数组必须同步裁剪，避免序号与正文错位。
    state.entries = state.entries.slice(-maxLines);
  }
  state.pendingLines.push(line);
  if (state.pendingLines.length >= MAX_BATCH_LINES) {
    if (state.flushTimer) {
      clearTimeout(state.flushTimer);
      state.flushTimer = null;
    }
    flushPendingLines();
  } else {
    scheduleFlush();
  }
}

export function initConsoleLogCapture() {
  if (state.patched) return;

  for (const level of consoleLevels) {
    state.originals[level] = console[level];
    console[level] = (...args) => {
      appendLine(toLogLine(level, args));
      state.originals[level](...args);
    };
  }

  state.patched = true;
}

export function getConsoleLogs() {
  return state.logs;
}

export function clearConsoleLogs() {
  state.logs = [];
  // 清空时同步清空内部条目，但保留递增序号。
  state.entries = [];
  state.emitter.emit("clear");
}

// 返回带单调 ID 的日志快照，仅供服务端优化器使用。
export function getConsoleLogEntries(limit = 5000) {
  // 限制读取条数，避免一次分析复制过多内容。
  const safeLimit = Math.max(1, Math.min(20000, Number(limit) || 5000));
  // 只返回最近的指定条数，并复制对象防止调用方修改内部状态。
  return state.entries.slice(-safeLimit).map((entry) => ({ ...entry }));
}

// 按快照 ID 精确删除已分析日志，期间追加的新行不受影响。
export function removeConsoleLogEntries(ids) {
  // 空 ID 集合不执行任何操作。
  if (!Array.isArray(ids) || ids.length === 0) return { removed: 0, remaining: state.logs.length };
  // 使用数字集合进行 O(1) 匹配。
  const idSet = new Set(ids.map(Number).filter(Number.isFinite));
  // 记录删除前的条目数。
  const before = state.entries.length;
  // 保留不在删除集合中的条目。
  state.entries = state.entries.filter((entry) => !idSet.has(entry.id));
  // 根据保留条目重建旧版字符串数组，保证两个视图一致。
  state.logs = state.entries.map((entry) => entry.line);
  // 计算实际删除数量。
  const removed = before - state.entries.length;
  // 只有确实删除内容时才通知面板增量重载。
  if (removed > 0) state.emitter.emit("clear");
  // 返回删除结果供运行摘要记录。
  return { removed, remaining: state.entries.length };
}

export function getConsoleEmitter() {
  return state.emitter;
}

// 批量追加外部导入的日志行（从文件或粘贴文本）。
// 每行分配单调递增 ID，供 optimizer 按快照精确清理。
export function ingestLogLines(lines) {
  if (!Array.isArray(lines) || lines.length === 0) return 0;
  for (const line of lines) {
    // 跳过空行和非字符串；调用 appendLine 复用截断、队列和 ID 分配逻辑。
    if (typeof line !== "string" || !line) continue;
    appendLine(line);
  }
  return state.entries.length;
}
