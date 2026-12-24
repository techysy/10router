// 导入 Vitest 配置定义。
import { defineConfig } from "vitest/config";
// 导入测试环境探测所需的文件系统函数。
import { existsSync, readFileSync } from "node:fs";
// 导入路径拼接函数。
import { resolve } from "path";
// 导入当前配置文件路径转换函数。
import { fileURLToPath } from "url";
// 复用 Vitest 自带 Vite 的 esbuild 转换，避免新增测试依赖。
// 直接按包名解析：npm 11 会把 vite 提升到 tests/node_modules，不再嵌套在 vitest 下。
import { transformWithEsbuild } from "vite";

// 仅在测试导入源码时转换 src 下 .js 中的 JSX。
const jsxSourcePlugin = {
  // 插件名称用于调试。
  name: "optimizer-panel-jsx-source",
  // 在 Vite 默认导入分析前执行。
  enforce: "pre",
  // 转换匹配的源码模块。
  transform(code, id) {
    // 去掉 Vite 查询参数，得到真实文件路径。
    const filename = id.split("?")[0];
    // 非 src 下的 JavaScript 保持原有处理。
    if (!filename.includes("/src/") || !filename.endsWith(".js")) return null;
    // 使用 React 自动运行时转换 JSX。
    return transformWithEsbuild(code, filename, { loader: "jsx", jsx: "automatic" });
  },
};

const __dirname = fileURLToPath(new URL(".", import.meta.url));
const repoRoot = resolve(__dirname, "..");

// Suites that can never pass on a given checkout are excluded instead of being
// left red in every run: the regression gate (tests/__baseline__) only treats
// pass→fail as a regression, so a file missing from the report is fine — but it
// must also be dropped from known-fails.txt / known-inventory.json when it stops
// running, or the gate flags it as pass→missing.
const conditionalExcludes = [];
// The cloud/ worker repo is not shipped here, so its handler suite cannot even
// import. If it ever lands locally the suite comes back on its own.
if (!existsSync(resolve(repoRoot, "cloud/src/handlers/embeddings.js"))) {
  conditionalExcludes.push("**/unit/embeddings.cloud.test.js");
}
// db-benchmark compares SQLite against the lowdb layer that the SQLite
// migration removed; it only makes sense while lowdb is a declared dependency.
const rootPkg = JSON.parse(readFileSync(resolve(repoRoot, "package.json"), "utf8"));
const declaredDeps = {
  ...rootPkg.dependencies,
  ...rootPkg.devDependencies,
  ...rootPkg.optionalDependencies,
};
if (!declaredDeps.lowdb) {
  conditionalExcludes.push("**/unit/db-benchmark.test.js");
}

export default defineConfig({
  // 启用仅针对源码 JSX 的测试转换插件。
  plugins: [jsxSourcePlugin],
  test: {
    environment: "node",
    globals: true,
    include: ["**/*.test.js"],
    // Don't scan into git worktrees nested under .claude/ — they carry their
    // own copies of the test files but lack an installed node_modules (open-sse,
    // etc.), which makes provider imports fail during collection.
    exclude: ["**/node_modules/**", "**/.claude/**", "**/dist/**", ...conditionalExcludes],
    // Allow many it.concurrent cases (real provider smoke runs ~50 providers in parallel)
    maxConcurrency: 60,
    // 重 sqlite/临时库用例要建库、跑迁移、动态 import 大模块；并行满载时 5s 默认超时
    // 会随机假失败（optimizer-acceptance / review 系列）,这里放宽到 20s，hang 死仍会被抓到。
    testTimeout: 20000,
    hookTimeout: 20000,
    // Suppress noisy console output from handlers under test
    silent: false,
  },
  resolve: {
    // Use array form so subpath aliases (e.g. "@/lib/db/index.js") resolve correctly.
    alias: [
      { find: /^open-sse\//, replacement: resolve(__dirname, "../open-sse") + "/" },
      { find: "open-sse", replacement: resolve(__dirname, "../open-sse") },
      { find: /^@\//, replacement: resolve(__dirname, "../src") + "/" },
    ],
  },
});
