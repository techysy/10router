// 历史扫描的日志来源：归档尾部 + 实时缓冲，history / issues 两个接口共用同一去重口径。
// custom-server 模式下同一条 console 行同时进实时缓冲和归档；dev 模式下只有实时缓冲。
// 旧实现按“归档大小 / 1KB”估算行数，归档一大就只取缓冲尾部几十行，最近几小时的
// 429（例如 Loomy/Qoder）会落在被丢掉的部分里，表现为“日志里看得到、分析里没有”。
import fs from "node:fs/promises";
import path from "node:path";

// 按天归档文件名（本地日期命名）。
export const ARCHIVE_FILE_PATTERN = /^app-\d{4}-\d{2}-\d{2}\.log$/;

// 归档尾部最多读取的字节数：要覆盖实时缓冲（默认 2000～5000 行）的整段，
// 同时不能把繁忙实例的整日归档读进内存。
export const ARCHIVE_TAIL_BYTES = 8 * 1024 * 1024;

/**
 * 读取归档文件尾部若干行，用于和实时缓冲做精确去重。
 * 文件大于上限时只读最后 maxBytes，并丢弃可能被截断的首行。
 * @param {string} filePath 归档文件路径
 * @param {number} [maxBytes] 读取上限
 * @returns {Promise<{ lines: string[], size: number, lastWriteAt: number|null }>}
 */
export async function readArchiveTailLines(filePath, maxBytes = ARCHIVE_TAIL_BYTES) {
  // 文件不存在或读不到时返回空结果，调用方按“无归档”处理。
  const stats = await fs.stat(filePath).catch(() => null);
  if (!stats || !stats.isFile() || stats.size === 0) {
    return { lines: [], size: stats?.size || 0, lastWriteAt: stats?.mtimeMs ?? null };
  }
  // 计算本次读取的起点，避免整份归档进内存。
  const limit = Math.max(1024, Number(maxBytes) || ARCHIVE_TAIL_BYTES);
  const start = Math.max(0, stats.size - limit);
  const handle = await fs.open(filePath, "r");
  try {
    const length = stats.size - start;
    const buffer = Buffer.allocUnsafe(length);
    const { bytesRead } = await handle.read(buffer, 0, length, start);
    const text = buffer.subarray(0, bytesRead).toString("utf8");
    const lines = text.split("\n");
    // 从文件中间开始读时首行可能是半行，必须丢掉，否则会和缓冲行比较失败。
    if (start > 0) lines.shift();
    return {
      lines: lines.filter((line) => line.length > 0),
      size: stats.size,
      lastWriteAt: stats.mtimeMs,
    };
  } finally {
    await handle.close();
  }
}

/**
 * 只保留归档尚未覆盖的实时缓冲行。
 * 以“缓冲里最后一条也能在归档尾部找到的行”为 watermark，其后才是新行；
 * 找不到任何重叠时按文档口径宁可重复也不丢信号（归档可能停写，缓冲才是最新的）。
 * @param {string[]} bufferLines 实时缓冲行（按时间正序）
 * @param {string[]} archiveTailLines 归档尾部行
 * @returns {string[]}
 */
export function pickUnarchivedLines(bufferLines, archiveTailLines) {
  // 只接受非空字符串，保持和解析器一致的行口径。
  const buffer = (Array.isArray(bufferLines) ? bufferLines : []).filter((line) => typeof line === "string" && line.length > 0);
  if (!buffer.length) return [];
  const tail = (Array.isArray(archiveTailLines) ? archiveTailLines : []).filter((line) => typeof line === "string" && line.length > 0);
  // 没有归档：缓冲就是唯一来源。
  if (!tail.length) return buffer;
  const archived = new Set(tail);
  // 从尾部往回找最后一条已归档行，它之后的缓冲行都还没落盘。
  for (let index = buffer.length - 1; index >= 0; index -= 1) {
    if (archived.has(buffer[index])) return buffer.slice(index + 1);
  }
  // 尾部窗口内没有任何重叠：无法证明缓冲已被归档覆盖（归档停写或缓冲更新），
  // 保留完整缓冲；重复计数只会放大阈值，丢信号会让用户看不到真实限流。
  return buffer;
}

/**
 * 统一的历史日志入口：定位最新归档、读取尾部、去重实时缓冲。
 * @param {{ logDir: string, bufferLines?: string[], maxBytes?: number }} options
 * @returns {Promise<{ liveLines: string[], archiveFile: string|null, archiveLastWriteAt: number|null, archiveLineCount: number }>}
 */
export async function collectHistoryLogInputs({ logDir, bufferLines = [], maxBytes = ARCHIVE_TAIL_BYTES } = {}) {
  // 缓冲行先做一次类型收敛，避免把非字符串带进解析器。
  const buffer = (Array.isArray(bufferLines) ? bufferLines : []).filter((line) => typeof line === "string" && line.length > 0);
  // 目录不存在（未启用归档）时只返回实时缓冲。
  const names = await fs.readdir(logDir).catch(() => []);
  const archiveNames = names.filter((name) => ARCHIVE_FILE_PATTERN.test(name)).sort();
  const archiveFile = archiveNames[archiveNames.length - 1] || null;
  if (!archiveFile) {
    return { liveLines: buffer, archiveFile: null, archiveLastWriteAt: null, archiveLineCount: 0 };
  }
  const archive = await readArchiveTailLines(path.join(logDir, archiveFile), maxBytes);
  return {
    liveLines: pickUnarchivedLines(buffer, archive.lines),
    archiveFile,
    archiveLastWriteAt: archive.lastWriteAt,
    archiveLineCount: archive.lines.length,
  };
}
