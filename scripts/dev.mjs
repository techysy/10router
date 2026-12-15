// 开发服务器启动器：给 dev 一个独立的构建目录，并且启动时不再删除任何目录。
//
// 之前的 `dev` 脚本是 `powershell ... Remove-Item -Recurse -Force .next ; next dev`：
//   1) 每次启动都删掉 .next，而 Next 16 的 Turbopack 开发缓存就在
//      <distDir>/dev/cache/turbopack（见 node_modules/next/dist/docs/.../turbopackFileSystemCache.md），
//      删掉后每次都是全量冷编译；
//   2) 同时删掉了 webpack 生产构建的产物和 <distDir>/cache，`next build` 之后
//      跑一次 dev 就把构建结果清了，build 的缓存告警也由此而来；
//   3) 还删掉了 Next 用来识别“已有 dev 实例”的锁，第二个 dev 进程不会被拦住，
//      两个进程会互相改写同一个 .next，表现为反复重新编译；
//   4) PowerShell 只在 Windows 可用，Linux/macOS 上这段会直接报错。
//
// 现在：dev 用 .next-dev，build 仍用 .next（custom-server / standalone 依赖它），
// 两者缓存互不相干，dev 重启可以复用上一次的编译结果。
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// 允许命令行显式覆盖；默认与生产构建目录 .next 分开。
const devDistDir = process.env.NEXT_DIST_DIR || ".next-dev";

const extraArgs = process.argv.slice(2);
const hasPort = extraArgs.some((arg) => arg === "--port" || arg.startsWith("--port="));
const args = [
  path.join(projectRoot, "node_modules", "next", "dist", "bin", "next"),
  "dev",
  ...(hasPort ? [] : ["--port", "20127"]),
  ...extraArgs,
];

console.log(`[dev] NEXT_DIST_DIR=${devDistDir}（与 next build 的 .next 隔离，启动时不删除任何缓存）`);

const child = spawn(process.execPath, args, {
  cwd: projectRoot,
  env: { ...process.env, NEXT_DIST_DIR: devDistDir },
  stdio: "inherit",
});

child.on("exit", (code, signal) => {
  // 被信号终止时用同样的信号退出，保持 npm run dev 的退出码语义。
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 0);
});
