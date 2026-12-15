// 开发环境专用端点：将外部日志文件内容导入 consoleLogBuffer。
// 安装版 / Electron 进程的日志不在开发进程的内存缓冲里，
// 这里允许服务端从绝对路径读取或直接接收前端粘贴的文本，
// 统一追加到 consoleLogBuffer 供 optimizer 分析。
import { readFile } from "node:fs/promises";
// 批量追加日志到 consoleLogBuffer。
import { ingestLogLines, getConsoleLogEntries } from "@/lib/consoleLogBuffer.js";
// Next.js 原生响应。
import { NextResponse } from "next/server";

// 允许读取的最大文件字节数（5MB），防止超大日志文件卡死服务。
const MAX_FILE_BYTES = 5 * 1024 * 1024;
// 允许直接粘贴的最大字符数（2MB），同上。
const MAX_CONTENT_CHARS = 2 * 1024 * 1024;
// 单行最大长度，超过时截断，避免单行 JSON 或 base64 压垮缓冲。
const MAX_LINE_LENGTH = 4000;

// 安全路径校验：只允许 Windows 绝对路径（盘符:\）或 UNC 路径（\\server\share\...），
// 拒绝相对路径和 traversal（..），避免 API 被滥读敏感文件。
function isSafePath(input) {
  if (typeof input !== "string") return false;
  const trimmed = input.trim();
  if (!trimmed) return false;
  // 相对路径直接拒绝。
  if (trimmed.startsWith("./") || trimmed.startsWith("../") || trimmed === "." || trimmed === "..") return false;
  // 包含 traversal 片段（\\..\\ 或 /../）也拒绝。
  if (/[\\/]\.\.[\\/]/.test(trimmed)) return false;
  // 匹配 Windows 盘符绝对路径或 UNC。
  const isWindowsAbs = /^[A-Za-z]:\\[^?*"<>|]+/.test(trimmed);
  const isUnc = /^\\\\[^\\/]+\\[^?*"<>|]+/.test(trimmed);
  return isWindowsAbs || isUnc;
}

// 按换行切割字符串，每行应用长度上限，过滤空白行。
function splitAndTruncate(raw) {
  // 统一 \r\n 和 \n 分隔，保留原顺序。
  const parts = raw.split(/\r?\n/);
  const lines = [];
  for (const part of parts) {
    // 过短（全空）行跳过。
    if (!part.trim()) continue;
    // 过长行截断到 MAX_LINE_LENGTH。
    if (part.length > MAX_LINE_LENGTH) {
      lines.push(part.slice(0, MAX_LINE_LENGTH) + "…[truncated]");
    } else {
      lines.push(part);
    }
  }
  return lines;
}

export async function POST(request) {
  try {
    const body = await request.json();
    // 两种导入方式：path（服务端读文件）或 content（前端直接传内容）。
    const path = typeof body?.path === "string" ? body.path.trim() : "";
    const content = typeof body?.content === "string" ? body.content : "";
    // path 和 content 二选一，至少给一个。
    if (!path && !content) return NextResponse.json({ error: "path or content is required" }, { status: 400 });

    let source = "";
    let raw = "";
    // 服务端读文件：必须通过安全路径校验。
    if (path) {
      if (!isSafePath(path)) return NextResponse.json({ error: "unsafe path — use an absolute Windows path or UNC" }, { status: 400 });
      try {
        const stat = await import("node:fs/promises").then((fs) => fs.stat(path));
        if (stat.size > MAX_FILE_BYTES) return NextResponse.json({ error: `file too large (>${MAX_FILE_BYTES / 1024 / 1024}MB)` }, { status: 413 });
      } catch (err) {
        return NextResponse.json({ error: `cannot stat file: ${err.code || err.message}` }, { status: 404 });
      }
      const buf = await readFile(path);
      raw = buf.toString("utf8");
      source = `file: ${path}`;
    } else {
      // 直接粘贴内容：有大小上限。
      if (content.length > MAX_CONTENT_CHARS) return NextResponse.json({ error: `content too large (>${MAX_CONTENT_CHARS / 1024 / 1024}MB)` }, { status: 413 });
      raw = content;
      source = "pasted text";
    }

    // 按换行拆分并截断，空行已被丢弃。
    const lines = splitAndTruncate(raw);
    if (!lines.length) return NextResponse.json({ error: "no readable log lines found" }, { status: 400 });
    // 写入 consoleLogBuffer，每条分配单调递增 ID。
    ingestLogLines(lines);
    const bufferAfter = getConsoleLogEntries(5).length;
    return NextResponse.json({
      imported: lines.length,
      source,
      bufferTailEntries: bufferAfter,
      note: "lines appended to consoleLogBuffer — run optimizer analysis now to ingest them",
    });
  } catch (err) {
    return NextResponse.json({ error: err.message || "import failed" }, { status: 500 });
  }
}
