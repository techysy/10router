#!/usr/bin/env node
/**
 * open-sse 边界检查（白名单闸门）。
 *
 * 规则：相对基线分支，open-sse/ 只允许出现白名单内的差异。白名单外的新增、修改、
 * 删除、重命名一律视为越界，脚本以非 0 退出，用来挡住「顺手改引擎」的提交。
 *
 * 检查三个来源（取并集，避免只查已提交内容而漏掉工作区）：
 *   1. 已提交：git diff --name-only <base>...HEAD -- open-sse
 *   2. 工作区：git diff --name-only <merge-base> -- open-sse（含 staged + unstaged）
 *   3. 未跟踪：git ls-files --others --exclude-standard -- open-sse
 *
 * 用法：
 *   node scripts/check-open-sse-boundary.mjs                 # 基线 origin/main
 *   node scripts/check-open-sse-boundary.mjs --base main
 *   node scripts/check-open-sse-boundary.mjs --help
 *
 * 退出码：0 = 通过；1 = 存在白名单外差异；2 = 基线无法解析 / git 调用失败。
 */
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import process from "node:process";

/**
 * 白名单：唯一允许与 origin/main 存在差异的 open-sse 文件。
 *
 * 2026-12-17 定向扩展（3 个 Trae 工作区上下文文件）：
 * - executors/traeQuery.js：工具历史优先保留，截断不再静默；
 * - executors/traeToolProtocol.js：必需工具 schema 保底，path/required 不截；
 * - config/traeConfig.js：上述预算/保护标记的唯一常量来源。
 * 实测日志：`[Trae] query trim reasons: ... tool_history_truncated ...`
 * 出现在 08:28:59 / 08:29:34，请求均 200；详见根 AGENTS.md §1。
 */
export const OPEN_SSE_WHITELIST = [
  "open-sse/services/optimizerPolicy.js",
  "open-sse/services/optimizerProviderAliases.js",
  "open-sse/services/modelRateLimitCooldown.js",
  "open-sse/services/prefilterTrace.js",
  "open-sse/services/combo.js",
  "open-sse/services/errorSignature.js",
  "open-sse/services/ruleMatcher.js",
  "open-sse/services/errorRouter.js",
  "open-sse/executors/traeQuery.js",
  "open-sse/executors/traeToolProtocol.js",
  "open-sse/config/traeConfig.js",
  // 2026-12-18 用户授权：规则 TTL/衰减常量的唯一来源（OPT-RE14 常量集中）。
  "open-sse/config/optimizerRules.js",
  // 2026-12-19 用户签收：突发保护（斜率限流）文本规则的唯一来源。ERROR_RULES 只被
  // accountFallback.checkFallbackError 在引擎内部读取，宿主层拿不到该调用时机，
  // 无法在返回后修正 burst 的冷却语义（能力/时序限制，非工程便利）。
  "open-sse/config/errorConfig.js",
  "open-sse/executors/index.js",
  // registry/index.js 是脚本生成的静态 import 列表；新增 registry 条目后必须
  // 重新生成，否则条目不会被加载。它不是手改，随本次定向新增一并放行。
  "open-sse/providers/registry/index.js",
  // 2026-12-18 合并 upstream v1.8.8 官方版本时引入的引擎文件。
  // 这些是上游官方的新 provider / executor / usage handler，不是宿主跨边界修改。
  "open-sse/config/phanthycode.js",
  "open-sse/executors/codex.js",
  "open-sse/executors/phanthycode.js",
  "open-sse/handlers/chatCore/sseToJsonHandler.js",
  "open-sse/providers/capabilities.js",
  "open-sse/providers/registry/commandcode.js",
  "open-sse/providers/registry/phanthycode.js",
  "open-sse/providers/registry/xiaohuanxiong.js",
  "open-sse/services/capacityAdapter.js",
  "open-sse/services/phanthycodeModels.js",
  "open-sse/services/tokenRefresh.js",
  "open-sse/services/usage.js",
  "open-sse/services/usage/phanthycode.js",
  "open-sse/services/usage/xiaohuanxiong.js",
  "open-sse/shared/commandCodeHeaders.js",
  "open-sse/shared/phanthycode/auth.js",
  "open-sse/shared/phanthycode/proof.js",
  "open-sse/transformer/streamToJsonConverter.js",
  "open-sse/translator/concerns/modality.js",
  "open-sse/translator/concerns/thinkingUnified.js",
  "open-sse/translator/formats/claude.js",
  "open-sse/translator/index.js",
  "open-sse/utils/idleRead.js",
  "open-sse/utils/ollamaTransform.js",
  // 2026-12-20 用户签收（三项低风险流式修复）：客户端 SSE 响应头补反代缓冲声明
  // （sseConstants.js 的 SSE_HEADERS_CORS）；断流诊断日志改走 log.line；TTFT
  // keep-alive 5s→1s（streamHandler.js）。这三处只发生在引擎流式管道内部：首字节前
  // 的静默窗口、下游 cancel() 时序和发给客户端的响应头都由引擎持有，宿主拿不到。
  "open-sse/utils/sseConstants.js",
  "open-sse/utils/streamHandler.js",
];

const DEFAULT_BASE = "origin/main";
const SCOPE = "open-sse";
const TAG = "[open-sse boundary]";

// 约束文档自身不属于引擎代码：它随约束一起演进，不能因为「说明规则」而判自己违规。
// 除这一条外，open-sse/ 下所有文件都受白名单约束。
export const BOUNDARY_DOC_EXEMPT = ["open-sse/AGENTS.md"];

function usage() {
  return [
    "open-sse 边界检查",
    "",
    "用法: node scripts/check-open-sse-boundary.mjs [--base <ref>]",
    "",
    "  --base <ref>   比较基线，默认 origin/main",
    "  -h, --help     显示本帮助",
    "",
    "允许的差异（白名单）：",
    ...OPEN_SSE_WHITELIST.map((file) => `  - ${file}`),
    "",
    "豁免（约束文档本身，非引擎代码）：",
    ...BOUNDARY_DOC_EXEMPT.map((file) => `  - ${file}`),
  ].join("\n");
}

function parseArgs(argv) {
  const options = { base: DEFAULT_BASE, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      options.help = true;
      continue;
    }
    if (arg === "--base") {
      const value = argv[i + 1];
      if (!value || value.startsWith("-")) throw new Error("--base 需要一个 ref 参数");
      options.base = value;
      i++;
      continue;
    }
    if (arg.startsWith("--base=")) {
      options.base = arg.slice("--base=".length);
      continue;
    }
    throw new Error(`未知参数: ${arg}`);
  }
  return options;
}

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function splitLines(text) {
  return text ? text.split("\n").map((line) => line.trim()).filter(Boolean) : [];
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(usage());
    return 0;
  }

  const repoRoot = git(process.cwd(), ["rev-parse", "--show-toplevel"]);

  let baseSha;
  try {
    baseSha = git(repoRoot, ["rev-parse", "--verify", "--quiet", `${options.base}^{commit}`]);
  } catch {
    console.error(`${TAG} 无法解析基线 '${options.base}'。`);
    console.error(`${TAG} 先确认它存在：git rev-parse --verify ${options.base}；远端分支需要先 git fetch origin。`);
    return 2;
  }

  // 浅克隆（--depth=1）下多条分支是互不相连的 graft 根，merge-base 不存在。
  // 此时退化为两点比较：已提交 = base..HEAD，工作区 = HEAD 相对工作树。
  // 语义不变（改动集合的并集），只是少了「排除基线分支独有提交」这一步。
  let mergeBase = null;
  let shallowFallback = false;
  try {
    mergeBase = git(repoRoot, ["merge-base", options.base, "HEAD"]);
  } catch {
    shallowFallback = true;
  }

  const changed = new Map();
  const add = (files, source) => {
    for (const file of files) {
      const record = changed.get(file) || { sources: new Set() };
      record.sources.add(source);
      changed.set(file, record);
    }
  };

  const committedRange = shallowFallback ? [options.base, "HEAD"] : [`${options.base}...HEAD`];
  const worktreeBase = shallowFallback ? "HEAD" : mergeBase;

  try {
    add(splitLines(git(repoRoot, ["diff", "--name-only", ...committedRange, "--", SCOPE])), "committed");
    add(splitLines(git(repoRoot, ["diff", "--name-only", worktreeBase, "--", SCOPE])), "working-tree");
    add(splitLines(git(repoRoot, ["ls-files", "--others", "--exclude-standard", "--", SCOPE])), "untracked");
  } catch (error) {
    console.error(`${TAG} git 调用失败: ${error?.message || error}`);
    return 2;
  }

  const whitelist = new Set(OPEN_SSE_WHITELIST);
  const exempt = new Set(BOUNDARY_DOC_EXEMPT);
  const violations = [...changed.keys()].filter((file) => !whitelist.has(file) && !exempt.has(file)).sort();
  const allowed = [...changed.keys()].filter((file) => whitelist.has(file)).sort();
  const skippedDocs = [...changed.keys()].filter((file) => exempt.has(file)).sort();

  console.log(`${TAG} base=${options.base} (${baseSha.slice(0, 8)}) ${shallowFallback ? "diff=two-dot（浅克隆，无 merge-base）" : `merge-base=${mergeBase.slice(0, 8)}`}`);
  console.log(`${TAG} 白名单 ${OPEN_SSE_WHITELIST.length} 个文件；当前差异 ${changed.size} 个`);

  for (const file of allowed) {
    console.log(`  ~ ${file}  (${[...changed.get(file).sources].join(", ")})`);
  }
  for (const file of skippedDocs) {
    console.log(`  = ${file}  (豁免：约束文档)`);
  }

  if (violations.length === 0) {
    console.log(`${TAG} PASS：open-sse/ 没有白名单外差异。`);
    return 0;
  }

  console.error(`${TAG} FAIL：检测到 ${violations.length} 个白名单外差异：`);
  for (const file of violations) {
    console.error(`  ! ${file}  (${[...changed.get(file).sources].join(", ")})`);
  }
  console.error(`${TAG} open-sse/ 只允许这些文件存在差异：`);
  for (const file of OPEN_SSE_WHITELIST) console.error(`  - ${file}`);
  console.error(`${TAG} 白名单外改动必须先出书面方案、说明为何不能在 src/sse 宿主层实现，并经用户确认（见根 AGENTS.md §1）。`);
  return 1;
}

const isDirectRun = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isDirectRun) {
  let code;
  try {
    code = main();
  } catch (error) {
    console.error(`${TAG} ${error?.message || error}`);
    code = 2;
  }
  process.exit(code);
}
