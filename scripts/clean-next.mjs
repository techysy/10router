// 构建前清理 .next：Next 的 recursive-delete 会把目录 junction 当文件 unlink，Windows 上 EPERM。
import { rmSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

// 定位项目根目录下的 .next。
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const target = join(root, ".next");

// 不存在时直接结束。
if (!existsSync(target)) process.exit(0);

// 递归删除，重试以应对偶发的句柄占用。
rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
console.log("已清理 .next");
