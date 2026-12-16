// 构建前清理 .next：Next 的 recursive-delete 会把目录 junction 当文件 unlink，Windows 上 EPERM。
// fs.rmSync 在 Windows 上碰到被占用的子目录（native binding、hash 目录并存）会直接抛 ENOTEMPTY，
// maxRetries 也救不了——遇到这种情况 fallback 到 PowerShell 的 Remove-Item，它能跳过句柄占用的文件。
import { rmSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

// 定位项目根目录下的 .next。
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const target = join(root, ".next");

// 不存在时直接结束。
if (!existsSync(target)) process.exit(0);

// 先试 Node 原生 rmSync（带重试）。
try {
  rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  console.log("已清理 .next");
  process.exit(0);
} catch (err) {
  console.warn(`[clean-next] fs.rmSync 失败（${err.code}），fallback 到 PowerShell Remove-Item`);
}

// PowerShell Remove-Item -Recurse -Force 能处理句柄占用的子目录。
const absTarget = resolve(target);
const result = spawnSync(
  "powershell.exe",
  ["-NoProfile", "-Command", `Remove-Item -LiteralPath '${absTarget}' -Recurse -Force -ErrorAction SilentlyContinue`],
  { stdio: "inherit", timeout: 30000 }
);

if (result.status === 0) {
  console.log("已清理 .next（PowerShell fallback）");
} else {
  console.warn("[clean-next] PowerShell Remove-Item 也失败了，继续 build 让 Turbopack 自己清理");
  // 不抛错，让 build 继续——Turbopack 的 recursive-delete 在 Windows 上反而更能扛。
}
