import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

// 开发期“缓存一直失效、反复编译”的回归闸门。
//
// 起因：`dev` 脚本是 `powershell ... Remove-Item -Recurse -Force .next ; next dev`。
// Turbopack 的开发缓存位于 <distDir>/dev/cache（Next 16 默认开启
// turbopackFileSystemCacheForDev），webpack 的生产产物与缓存在 <distDir>/cache；
// 每次启动前删掉 .next 等于把两者和 Next 的 dev 实例锁一起清空，所以每次
// `npm run dev` 都是全量冷编译，且第二个 dev 进程不再被拦住、两个进程会互相
// 改写同一个目录。
//
// 现在 dev 走 scripts/dev.mjs，使用 .next-dev，生产构建仍是 .next。
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

describe("dev 与 build 的构建目录必须隔离", () => {
  const pkg = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  const devLauncher = readFileSync(path.join(repoRoot, "scripts", "dev.mjs"), "utf8");
  // 注释里会引用旧的删除命令，判断“会不会删目录”只看可执行代码。
  const devLauncherCode = devLauncher
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");

  it("dev 脚本不再删除 .next", () => {
    for (const name of ["dev", "dev:webpack"]) {
      expect(pkg.scripts[name], `${name} 必须存在`).toBeTruthy();
      expect(pkg.scripts[name]).not.toMatch(/Remove-Item|rm\s+-rf|rimraf|rmSync/);
    }
  });

  it("dev 走启动器并默认使用 .next-dev，生产构建仍是 .next", () => {
    expect(pkg.scripts.dev).toContain("scripts/dev.mjs");
    expect(devLauncher).toContain('".next-dev"');
    expect(devLauncher).toMatch(/NEXT_DIST_DIR/);
    // 启动器自己不能清理任何目录，否则缓存又会失效。
    expect(devLauncherCode).not.toMatch(/rmSync|rm\s+-rf|Remove-Item/);
  });

  it("watcher 忽略运行期目录、SQLite 文件和所有 .next* 构建目录", async () => {
    const { default: config } = await import("../../next.config.mjs");
    const webpackConfig = config.webpack(
      { resolve: { fallback: {} }, watchOptions: {} },
      { isServer: true },
    );
    const { ignored } = webpackConfig.watchOptions;
    const pattern = ignored instanceof RegExp ? ignored : new RegExp(String(ignored));

    // 运行期写入：open-sse 请求日志、translator 存档、仓库内的 DATA_DIR。
    expect(pattern.test("/repo/logs/app-2026-12-15.log")).toBe(true);
    expect(pattern.test("/repo/data/db/data.sqlite")).toBe(true);
    expect(pattern.test("/repo/data/db/data.sqlite-wal")).toBe(true);
    // 两种构建目录（dev 与 build）都不能触发重新编译。
    expect(pattern.test("/repo/.next-dev/dev/cache/turbopack")).toBe(true);
    expect(pattern.test("/repo/.next/cache/webpack")).toBe(true);
    // 源码不能被误伤。
    expect(pattern.test("/repo/src/app/page.js")).toBe(false);
    expect(pattern.test("/repo/src/lib/db/paths.js")).toBe(false);
  });
});
