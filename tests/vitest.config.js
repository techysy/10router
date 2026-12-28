// 导入 Vitest 配置定义。
import { defineConfig } from "vitest/config";
// 导入测试环境探测所需的文件系统函数。
import { existsSync, readFileSync } from "node:fs";
// 导入路径拼接函数。
import { resolve } from "path";
// 导入当前配置文件路径转换函数。
import { fileURLToPath } from "url";

// 仅在测试导入新面板（优化器 / 模型工具）源码时按需转换 src 下 .js 中的 JSX。
const PANEL_JSX_SOURCE_PREFIXES = [
  "/src/app/(dashboard)/dashboard/optimizer/",
  "/src/app/(dashboard)/dashboard/model-tools/",
  "/src/app/(dashboard)/dashboard/console-log/",
  "/src/shared/components/",
];

// 懒加载 Vite 自带的转换器：只有面板测试真正导入 JSX 源码时才加载，
// 不新增 tests/package.json 依赖，也不让其它测试文件在导入阶段受它影响。
let transformPromise = null;
function loadJsxTransform() {
  if (!transformPromise) {
    transformPromise = import("vite").then((vite) => {
      // Vite 8+ 提供 transformWithOxc；旧版本退回随 Vite 一起安装的 esbuild 转换。
      if (typeof vite.transformWithOxc === "function") {
        return (code, filename) => vite.transformWithOxc(code, filename, { lang: "jsx", jsx: { runtime: "automatic" } });
      }
      return (code, filename) => vite.transformWithEsbuild(code, filename, { loader: "jsx", jsx: "automatic" });
    });
  }
  return transformPromise;
}

// 只在面板源码的 .js 文件上启用 JSX 转换。
const jsxSourcePlugin = {
  // 插件名称用于调试。
  name: "optimizer-panel-jsx-source",
  // 在 Vite 默认导入分析前执行。
  enforce: "pre",
  // 转换匹配的源码模块。
  async transform(code, id) {
    // 去掉 Vite 查询参数，得到真实文件路径并统一分隔符。
    const filename = id.split("?")[0].replace(/\\/g, "/");
    // 非面板源码的 JavaScript 保持原有处理。
    if (!filename.endsWith(".js")) return null;
    if (!PANEL_JSX_SOURCE_PREFIXES.some((prefix) => filename.includes(prefix))) return null;
    // 使用 React 自动运行时转换 JSX。
    const transformJsx = await loadJsxTransform();
    return transformJsx(code, filename);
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
  // 启用仅针对面板源码 JSX 的测试转换插件。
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
    // 默认保持 Vitest 的 5s；重 sqlite/临时库用例在各自测试文件/用例上显式放宽。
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
