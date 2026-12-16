// 删 .next + node_modules 后用 lock 文件重装
import { existsSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";

const root = resolve(process.cwd());
// 先删
for (const rel of [".next", ".next-dev", "node_modules", "tests/node_modules"]) {
  const abs = resolve(root, rel);
  if (existsSync(abs)) {
    try { rmSync(abs, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 }); } catch {}
  }
}
console.log("已清理");
// 用 lock 文件重装
const r = spawnSync("npm.cmd", ["install", "--no-audit", "--no-fund", "--loglevel=error"], {
  cwd: root, stdio: "inherit", timeout: 600000, shell: true
});
process.exit(r.status ?? 1);
