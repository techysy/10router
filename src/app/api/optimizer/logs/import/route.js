// 外部日志导入：把日志文件或粘贴文本追加到 consoleLogBuffer 供优化器分析。
// 安装版 / Electron 进程的日志不在开发进程的内存缓冲里，因此需要导入入口。
// 按路径读取默认只允许数据目录下的 logs/ 里的 .log/.txt；生产环境还要显式开关
// （OPTIMIZER_LOG_IMPORT_ALLOW_FILE=1），避免这个端点变成任意宿主文件读取接口。
import { readFile, realpath, stat } from "node:fs/promises";
// 批量追加日志到 consoleLogBuffer。
import { ingestLogLines, getConsoleLogEntries } from "@/lib/consoleLogBuffer.js";
// 数据目录：默认把可读范围限制在 <dataDir>/logs 内。
import { getDataDir } from "@/lib/dataDir.js";
// 路径解析与扩展名判断必须使用平台原生实现。
import path from "node:path";
// Next.js 原生响应。
import { NextResponse } from "next/server";

// 允许读取的最大文件字节数（5MB），防止超大日志文件卡死服务。
const MAX_FILE_BYTES = 5 * 1024 * 1024;
// 允许直接粘贴的最大字符数（2MB），同上。
const MAX_CONTENT_CHARS = 2 * 1024 * 1024;
// 单行最大长度，超过时截断，避免单行 JSON 或 base64 压垮缓冲。
const MAX_LINE_LENGTH = 4000;
// 只有日志文本才允许按路径导入，避免把任意二进制/配置读进日志缓冲。
const ALLOWED_FILE_EXTENSIONS = new Set([".log", ".txt"]);
// 额外允许的日志目录（可选，使用平台路径分隔符分隔多个目录）。
const ALLOWED_DIRS_ENV = "OPTIMIZER_LOG_IMPORT_DIR";
// 生产环境按路径导入的显式开关。
const ALLOW_FILE_ENV = "OPTIMIZER_LOG_IMPORT_ALLOW_FILE";

// 是否允许按路径读取文件：显式开关优先，未设置时仅非生产环境允许。
function isFileImportAllowed() {
  const flag = String(process.env[ALLOW_FILE_ENV] || "").trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(flag)) return true;
  if (["0", "false", "no", "off"].includes(flag)) return false;
  return process.env.NODE_ENV !== "production";
}

// 允许读取的根目录：数据目录下的 logs，以及显式配置的额外目录。
function allowedRoots() {
  const roots = [path.join(getDataDir(), "logs")];
  for (const item of String(process.env[ALLOWED_DIRS_ENV] || "").split(path.delimiter)) {
    if (item.trim()) roots.push(item.trim());
  }
  return roots;
}

// 判断 candidate 是否位于 root 之内；Windows 路径大小写不敏感。
function isInside(candidate, root) {
  const normalize = (value) => (process.platform === "win32" ? value.toLowerCase() : value);
  const target = normalize(candidate);
  const base = normalize(root);
  if (target === base) return true;
  return target.startsWith(base.endsWith(path.sep) ? base : `${base}${path.sep}`);
}

// 拒绝相对路径和任何 traversal 片段。
function hasUnsafeSegments(input) {
  if (!path.isAbsolute(input)) return true;
  return input.split(/[\\/]+/).includes("..");
}

// 扩展名白名单：只接受日志文本。
function hasAllowedExtension(input) {
  return ALLOWED_FILE_EXTENSIONS.has(path.extname(input).toLowerCase());
}

// 把请求里的路径解析成可安全读取的真实文件；任何一步失败都返回错误描述。
// 先 realpath 再比较前缀，符号链接指向白名单目录之外时同样拒绝。
async function resolveImportFile(input) {
  if (hasUnsafeSegments(input)) {
    return { status: 400, error: "unsafe path — an absolute path inside the logs directory is required" };
  }
  let real;
  try {
    // realpath 会解析符号链接，后续校验针对真实落盘路径。
    real = await realpath(input);
  } catch (err) {
    return { status: 404, error: `cannot resolve file: ${err.code || err.message}` };
  }
  // 根目录本身也可能不存在，realpath 失败时退回绝对路径比较。
  const roots = await Promise.all(allowedRoots().map(async (root) => {
    try {
      return await realpath(root);
    } catch {
      return path.resolve(root);
    }
  }));
  if (!roots.some((root) => isInside(real, root))) {
    return { status: 403, error: "path is outside the allowed log directory" };
  }
  let stats;
  try {
    stats = await stat(real);
  } catch (err) {
    return { status: 404, error: `cannot stat file: ${err.code || err.message}` };
  }
  // 只接受普通文件，避免读到目录/设备/管道。
  if (!stats.isFile()) {
    return { status: 400, error: "path is not a regular file" };
  }
  // 符号链接可能把 .log 指向任意文件，校验必须针对真实路径的扩展名。
  if (!hasAllowedExtension(real)) {
    return { status: 400, error: `unsupported file type — only ${[...ALLOWED_FILE_EXTENSIONS].join("/")} are allowed` };
  }
  if (stats.size > MAX_FILE_BYTES) {
    return { status: 413, error: `file too large (>${MAX_FILE_BYTES / 1024 / 1024}MB)` };
  }
  return { path: real, size: stats.size };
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
    const filePath = typeof body?.path === "string" ? body.path.trim() : "";
    const content = typeof body?.content === "string" ? body.content : "";
    // path 和 content 二选一，至少给一个。
    if (!filePath && !content) return NextResponse.json({ error: "path or content is required" }, { status: 400 });

    let source = "";
    let raw = "";
    // 服务端读文件：先过环境开关，再过目录/类型/大小校验。
    if (filePath) {
      if (!isFileImportAllowed()) {
        return NextResponse.json({
          error: `file import is disabled in this environment — use pasted content, or set ${ALLOW_FILE_ENV}=1`,
        }, { status: 403 });
      }
      const resolved = await resolveImportFile(filePath);
      if (resolved.error) return NextResponse.json({ error: resolved.error }, { status: resolved.status });
      const buf = await readFile(resolved.path);
      raw = buf.toString("utf8");
      source = `file: ${resolved.path}`;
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
