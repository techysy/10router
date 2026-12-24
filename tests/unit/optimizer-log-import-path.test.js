// 外部日志导入的路径校验：只允许数据目录 logs/ 内的 .log/.txt，且生产环境需显式开关。
// 这些用例锁定 P0：导入端点不能退化成任意宿主文件读取接口。
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// 数据目录必须先指向临时目录，再导入路由，避免读到真实安装目录。
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "optimizer-log-import-"));
const logDir = path.join(dataDir, "logs");
fs.mkdirSync(logDir, { recursive: true });
process.env.DATA_DIR = dataDir;

// NextResponse 只在真实运行时可用，这里用标准 Response 代替。
vi.mock("next/server", () => ({
  NextResponse: { json: (body, init) => Response.json(body, init) },
}));

const { POST } = await import("../../src/app/api/optimizer/logs/import/route.js");

// 构造一次导入请求。
function request(body) {
  return new Request("http://localhost/api/optimizer/logs/import", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

// 发送请求并读取状态码与响应正文。
async function post(body) {
  const response = await POST(request(body));
  return { status: response.status, payload: await response.json() };
}

describe("optimizer log import path guard", () => {
  beforeEach(() => {
    // 每个用例都从“开发环境、未设置开关”开始。
    process.env.NODE_ENV = "test";
    delete process.env.OPTIMIZER_LOG_IMPORT_ALLOW_FILE;
    delete process.env.OPTIMIZER_LOG_IMPORT_DIR;
    // 白名单内的真实日志文件。
    fs.writeFileSync(path.join(logDir, "app-2026-12-16.log"), "[OPTIMIZER] sample line\n", "utf8");
    // 数据目录内、但不在 logs/ 下的敏感文件。
    fs.writeFileSync(path.join(dataDir, "secret.txt"), "TOP_SECRET\n", "utf8");
    // 扩展名非法的真实文件，用于验证类型白名单而不是 404。
    fs.writeFileSync(path.join(logDir, "config.json"), "{}\n", "utf8");
    // 名字像日志的目录，用于验证“必须是普通文件”。
    fs.mkdirSync(path.join(logDir, "archive.log"), { recursive: true });
  });

  afterEach(() => {
    const link = path.join(logDir, "escape.log");
    if (fs.existsSync(link)) fs.unlinkSync(link);
  });

  afterAll(() => {
    process.env.NODE_ENV = "test";
    delete process.env.DATA_DIR;
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it("允许读取 logs/ 内扩展名合法的日志文件", async () => {
    const { status, payload } = await post({ path: path.join(logDir, "app-2026-12-16.log") });
    expect(status).toBe(200);
    expect(payload.imported).toBe(1);
    expect(payload.source).toContain("app-2026-12-16.log");
  });

  it("拒绝相对路径", async () => {
    const { status, payload } = await post({ path: "./logs/app-2026-12-16.log" });
    expect(status).toBe(400);
    expect(payload.error).toContain("absolute");
  });

  it("拒绝包含 .. 的遍历路径", async () => {
    // 故意不经过 path.join，保留原始 .. 片段。
    const { status } = await post({ path: `${logDir}/../secret.txt` });
    expect(status).toBe(400);
  });

  it("拒绝白名单目录之外的文件", async () => {
    const { status, payload } = await post({ path: path.join(dataDir, "secret.txt") });
    expect(status).toBe(403);
    expect(payload.error).toContain("outside the allowed log directory");
  });

  it("拒绝非日志扩展名", async () => {
    const { status, payload } = await post({ path: path.join(logDir, "config.json") });
    expect(status).toBe(400);
    expect(payload.error).toContain("unsupported file type");
  });

  it("拒绝符号链接逃逸到白名单目录之外", async () => {
    // 名字是 .log，真实落盘在 dataDir 根下（不在 logs/ 内）。
    fs.symlinkSync(path.join(dataDir, "secret.txt"), path.join(logDir, "escape.log"));
    const { status, payload } = await post({ path: path.join(logDir, "escape.log") });
    expect(status).toBe(403);
    expect(payload.error).toContain("outside the allowed log directory");
  });

  it("拒绝目录路径", async () => {
    const { status, payload } = await post({ path: path.join(logDir, "archive.log") });
    expect(status).toBe(400);
    expect(payload.error).toContain("not a regular file");
  });

  it("生产环境默认拒绝按路径读取，显式开关后才允许", async () => {
    process.env.NODE_ENV = "production";
    const denied = await post({ path: path.join(logDir, "app-2026-12-16.log") });
    expect(denied.status).toBe(403);
    expect(denied.payload.error).toContain("OPTIMIZER_LOG_IMPORT_ALLOW_FILE");
    // 粘贴文本不受该开关影响，始终可用。
    const pasted = await post({ content: "[OPTIMIZER] pasted line" });
    expect(pasted.status).toBe(200);
    // 显式开关打开后允许按路径读取。
    process.env.OPTIMIZER_LOG_IMPORT_ALLOW_FILE = "1";
    const allowed = await post({ path: path.join(logDir, "app-2026-12-16.log") });
    expect(allowed.status).toBe(200);
  });
});
