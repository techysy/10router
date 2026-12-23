#!/usr/bin/env node
/**
 * 文档归档链接校验（模板脚本）。
 *
 * 场景：把 docs 下的一批 Markdown git mv 到归档目录时，最容易出现三类断链：
 *   A. 路径字符串引用：README / CHANGELOG 里写的仓库相对路径（docs/zh-CN/x.md）没同步；
 *   B. 指向链接：其它文档用相对路径指向被归档文件，目录深度变化后失效；
 *   C. 出链：被归档文件自己的相对链接，目录深度变化后失效（需补 ../）。
 *
 * 两种模式：
 *   --pre  归档前：建立引用图谱，逐条给出改写建议；只列清单，不判失败。
 *   --post 归档后：全局反查——旧路径零残留、文件已就位、所有相关链接仍指向同一目标；
 *         任一不满足则非 0 退出，可直接当提交前闸门。
 *
 * 判定语义（相对链接）：把链接按「归档前所在目录」解析出目标文件 oldAbs，
 * 再把目标映射到归档后应处的位置 expectedAbs（被一起归档的走映射表，其余原地不动），
 * 最后按「归档后所在目录」解析得到 actualAbs；actualAbs !== expectedAbs 即为断链。
 * 这样既能识别该补 ../ 的深度变化，也不会把原本就存在的坏链算到本次归档头上。
 *
 * 用法：
 *   node scripts/archive-doc-links.mjs --pre  --file a.md --file test-reports/b.md
 *   node scripts/archive-doc-links.mjs --post --file a.md --file test-reports/b.md
 *   npm run docs:archive -- --pre --all-md
 *
 * 默认 src=docs/zh-CN，dst=docs/zh-CN/archive，可用 --src/--dst 覆盖。
 * 退出码：0 = pre 清单完成 / post 校验通过；1 = post 存在断链或残留；2 = 参数错误。
 */
// 文件系统同步接口：读文件、列目录、判存在
import { existsSync, readFileSync, readdirSync } from "node:fs";
// 路径工具：目录名、扩展名、拼接、posix 化、相对路径、解析
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
// URL 转换：判断「直接执行」还是「被测试导入」
import { fileURLToPath } from "node:url";
// 进程对象：读取命令行参数与设置退出码
import process from "node:process";

// 仓库根：脚本位于 scripts/ 下
export const ROOT = resolve(import.meta.dirname, "..");
// 扫描时跳过的目录：依赖、构建产物、只读配置
const SKIP_DIRS = new Set([".git", "node_modules", ".next", ".next-cli-build", ".next-analyze", "coverage", ".ui-audit", ".tmp-fpkbuild", ".vscode"]);
// 顶层 dist 系列也跳过：desktop/dist、desktop/dist-flavor、desktop/dist2
const SKIP_NAMES = new Set(["dist", "dist-flavor", "dist2"]);
// 只扫描这些扩展名的文本文件，避免读二进制
const TEXT_EXTS = new Set([".md", ".js", ".mjs", ".cjs", ".json", ".html", ".css", ".txt", ".yml", ".yaml", ".sh", ".ps1"]);
// 行内链接：[text](target)
const INLINE_LINK_RE = /\[[^\]]*\]\(<?([^)\s>]+)>?(?:\s+"[^"]*")?\)/g;
// 引用式链接定义：[label]: target
const REF_DEF_RE = /^\s{0,3}\[[^\]]+\]:\s*<?([^\s>]+)>?\s*$/gm;
// HTML href 属性
const HREF_RE = /\shref="([^"]+)"/g;

// 把平台路径统一成 / 分隔，方便与文档里的写法对比
function toPosix(path) {
  // Windows 分隔符替换为 /，其它平台原样返回
  return sep === "\\" ? path.split("\\").join("/") : path;
}

// 判断路径是否位于指定目录之下
function isUnder(root, dir, absPath) {
  // 目录相对写法作为前缀
  const prefix = toPosix(relative(root, dir));
  // 逐字符比较前缀
  if (prefix === "" || prefix === "..") return false;
  // 目标先转成仓库相对写法再比较
  const rel = toPosix(relative(root, absPath));
  // 目标是目录下的路径则命中
  return rel.startsWith(`${prefix}/`);
}

// 递归列出 root 下所有可扫描文本文件
function listTextFiles(root, dir = root, out = []) {
  // 目录可能被并发删除，读失败按空处理
  let entries = [];
  // 尝试读取目录项
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  // 逐项分类处理
  for (const entry of entries) {
    // 拼出绝对路径
    const abs = join(dir, entry.name);
    // 目录：命中跳过名单则不进入
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name) || SKIP_NAMES.has(entry.name)) continue;
      // 递归收集子目录
      listTextFiles(root, abs, out);
      continue;
    }
    // 文件：只保留白名单扩展名
    if (TEXT_EXTS.has(extname(entry.name).toLowerCase())) out.push(abs);
  }
  // 返回收集结果
  return out;
}

// 从文本中提取全部链接目标（行内 / 引用式 / href）
export function collectLinks(text) {
  // 收集结果
  const links = [];
  // 三种正则共用一个收集循环
  for (const re of [INLINE_LINK_RE, REF_DEF_RE, HREF_RE]) {
    // 复位 lastIndex，正则常量可能被上一次执行污染
    re.lastIndex = 0;
    // 逐个匹配收集
    let match = re.exec(text);
    // 循环直到无匹配
    while (match) {
      // 三种写法的捕获组都在第 1 组
      links.push({ target: match[1], offset: match.index });
      // 继续找下一个
      match = re.exec(text);
    }
  }
  // 返回全部链接
  return links;
}

// 把链接目标分类并解析为绝对路径：anchor / external / root / relative
function resolveTarget(root, fromDir, target) {
  // 去掉 # 锚点与 ? 查询串后再判断
  const clean = String(target).split("#")[0].split("?")[0];
  // 纯锚点（#xxx）不需要校验
  if (!clean) return { kind: "anchor", clean: "" };
  // http(s) / mailto 等外部地址不校验
  if (/^[a-z][a-z0-9+.-]*:/i.test(clean)) return { kind: "external", clean };
  // 以 / 开头按仓库根解析，否则按所在目录解析
  const abs = clean.startsWith("/") ? join(root, clean) : resolve(fromDir, clean);
  // 返回分类结果
  return { kind: clean.startsWith("/") ? "root" : "relative", abs, clean };
}

// 计算文本内某偏移所在行号（1 起）
function lineOf(text, offset) {
  // 截取偏移前内容按换行计数
  return text.slice(0, offset).split("\n").length;
}

// 从文件文本里找出 needle 的全部出现位置（同时匹配 / 与 \ 两种写法）
function findPathOccurrences(text, repoPath) {
  // 收集 { needle, line }
  const hits = [];
  // 两种分隔符写法都查
  for (const needle of [repoPath, repoPath.split("/").join("\\")]) {
    // 起始查找下标
    let index = text.indexOf(needle);
    // 循环找完
    while (index >= 0) {
      // 记录行号
      hits.push({ needle, line: lineOf(text, index) });
      // 从下一处继续
      index = text.indexOf(needle, index + needle.length);
    }
  }
  // 返回命中
  return hits;
}

// 读取仓库文本文件全集：[{ file, text }]，读失败的按空串参与扫描
function readAllFiles(root) {
  // 收集结果
  const contents = [];
  // 逐个读取
  for (const file of listTextFiles(root)) {
    // 读取失败不中断整体
    let text = "";
    try { text = readFileSync(file, "utf8"); } catch { /* 保留空串 */ }
    // 保存 { file, text }
    contents.push({ file, text });
  }
  // 返回
  return contents;
}

// 解析待归档清单，统一成 { name, oldPath, newPath, oldRepo, newRepo }
function buildMoved(root, src, dst, names) {
  // 逐个换算绝对路径与仓库相对路径
  return names.map((name) => {
    // 归档前绝对路径
    const oldPath = join(root, src, name);
    // 归档后绝对路径
    const newPath = join(root, dst, name);
    // 仓库相对写法（posix），用于文本匹配
    const oldRepo = toPosix(join(src, name));
    // 归档后的仓库相对写法
    const newRepo = toPosix(join(dst, name));
    // 返回描述
    return { name, oldPath, newPath, oldRepo, newRepo };
  });
}

// 构造「旧绝对路径 → 新绝对路径」映射表：只含本次被归档的文件
function buildMoveMap(moved) {
  // 映射表
  const map = new Map();
  // 逐个登记
  for (const item of moved) map.set(item.oldPath, item.newPath);
  // 返回
  return map;
}

// 解析一个链接在「归档前」与「归档后」各自的落点，判断是否仍指向同一目标
// 返回 { oldAbs, expectedAbs, actualAbs, broken, kind }
function judgeLink(root, moveMap, fromDirBefore, fromDirAfter, link) {
  // 解析归档前的落点
  const before = resolveTarget(root, fromDirBefore, link.target);
  // 锚点与外部地址不参与判定
  if (before.kind === "anchor" || before.kind === "external") return null;
  // 目标若也在归档清单里，取其归档后位置
  const expectedAbs = moveMap.get(before.abs) || before.abs;
  // 解析归档后的落点
  const after = resolveTarget(root, fromDirAfter, link.target);
  // 两边落点一致即未断
  return { oldAbs: before.abs, expectedAbs, actualAbs: after.abs, broken: after.abs !== expectedAbs, kind: before.kind };
}

// 按链接类型给出改写建议：根路径写法保持根路径，相对写法从归档后所在目录算
function suggestTarget(root, dirAfter, expectedAbs, kind) {
  // 根路径写法保持根路径写法
  if (kind === "root") return `/${toPosix(relative(root, expectedAbs))}`;
  // 相对写法按归档后目录计算
  return toPosix(relative(dirAfter, expectedAbs));
}

// 归档前分析：建立引用图谱并生成改写建议；只做清单，不判失败
export function analyzePlan({ root, src, dst, names }) {
  // 统一待归档描述
  const moved = buildMoved(root, src, dst, names);
  // 旧→新路径映射
  const moveMap = buildMoveMap(moved);
  // 待归档项按绝对路径索引
  const movedByPath = new Map(moved.map((item) => [item.oldPath, item]));
  // 仓库全部文本
  const allFiles = readAllFiles(root);
  // A 类：仓库相对路径字符串引用
  const exactRefs = [];
  // B 类：指向待归档文件的链接
  const inboundLinks = [];
  // C 类：待归档文件自身的出链
  const outboundLinks = [];
  // 逐个扫描仓库文件
  for (const { file, text } of allFiles) {
    // A 类：路径字符串扫描
    for (const item of moved) {
      // 找出全部出现位置
      for (const hit of findPathOccurrences(text, item.oldRepo)) {
        // 记录引用位置与替换建议
        exactRefs.push({ file: toPosix(relative(root, file)), line: hit.line, old: item.oldRepo, suggest: item.newRepo });
      }
    }
    // B 类：链接扫描
    for (const link of collectLinks(text)) {
      // 只关心指向待归档文件的链接
      const item = movedByPath.get(resolveTarget(root, dirname(file), link.target).abs);
      // 未命中跳过
      if (!item) continue;
      // 引用文件本身也归档时，其基准目录改为归档后目录
      const selfMoved = movedByPath.has(file);
      // 归档前基准目录
      const dirBefore = dirname(file);
      // 归档后基准目录
      const dirAfter = selfMoved ? dirname(moveMap.get(file)) : dirname(file);
      // 判定链接是否仍指向同一目标
      const judged = judgeLink(root, moveMap, dirBefore, dirAfter, link);
      // 外部链接或锚点跳过
      if (!judged) continue;
      // 未断则无需改写
      if (!judged.broken) continue;
      // 计算新写法：指向同一目标的相对路径
      const suggest = suggestTarget(root, dirAfter, judged.expectedAbs, judged.kind);
      // 记录断链与建议
      inboundLinks.push({ file: toPosix(relative(root, file)), line: lineOf(text, link.offset), old: link.target, suggest });
    }
  }
  // C 类：逐个待归档文件扫描出链
  for (const item of moved) {
    // 读不到文件（尚未创建）时跳过
    let text = "";
    try { text = readFileSync(item.oldPath, "utf8"); } catch { continue; }
    // 归档前后的基准目录
    const dirBefore = dirname(item.oldPath);
    // 归档后基准目录
    const dirAfter = dirname(item.newPath);
    // 逐链接判定
    for (const link of collectLinks(text)) {
      // 判定链接是否仍指向同一目标
      const judged = judgeLink(root, moveMap, dirBefore, dirAfter, link);
      // 外部链接或锚点跳过
      if (!judged) continue;
      // 未断则无需改写
      if (!judged.broken) continue;
      // 计算新写法
      const suggest = suggestTarget(root, dirAfter, judged.expectedAbs, judged.kind);
      // 记录需要补 ../ 的出链
      outboundLinks.push({ file: item.oldRepo, line: lineOf(text, link.offset), old: link.target, suggest });
    }
  }
  // 返回三类清单
  return { moved, exactRefs, inboundLinks, outboundLinks };
}

// 归档后校验：零残留 + 就位 + 链接仍指向同一目标；返回问题清单，ok 为总闸门
export function verifyResult({ root, src, dst, names }) {
  // 统一待归档描述
  const moved = buildMoved(root, src, dst, names);
  // 待归档项按新路径索引
  const movedByNewPath = new Map(moved.map((item) => [item.newPath, item]));
  // 待归档项按旧路径索引：用于识别「链接仍指向归档前位置」
  const movedByOldPath = new Map(moved.map((item) => [item.oldPath, item]));
  // 归档文件未出现在目标位置
  const missing = [];
  // 旧路径字符串残留
  const stale = [];
  // 归档目录内的历史叙述引用（不判失败，仅提示）
  const historical = [];
  // 指向归档文件的链接断开
  const brokenInbound = [];
  // 归档文件内部链接断开
  const brokenOutbound = [];
  // 归档文件必须已在目标位置
  for (const item of moved) {
    // 不存在即记录
    if (!existsSync(item.newPath)) missing.push({ file: item.newRepo });
  }
  // 读取仓库全部文本做全局反查
  const allFiles = readAllFiles(root);
  // 归档文件自身由出链检查负责，避免同一问题被记两次
  const archivedFiles = new Set(moved.map((item) => item.newPath));
  // 归档目录（本次及历史归档区）：里面的路径串是历史叙述，不算断链
  const archiveDir = join(root, dst);
  // 逐文件检查
  for (const { file, text } of allFiles) {
    // 归档文件自身的链接改由出链检查统一判定
    const isArchived = archivedFiles.has(file);
    // 旧路径字符串零残留（/ 与 \ 两种写法）
    for (const item of moved) {
      // 找到任何一处即记录
      for (const hit of findPathOccurrences(text, item.oldRepo)) {
        // 归档目录内的引用是历史叙述，只提示不改判
        if (isUnder(root, archiveDir, file)) {
          // 归档文件自身的历史叙述另行提示
          historical.push({ file: toPosix(relative(root, file)), line: hit.line, needle: hit.needle, suggest: item.newRepo });
          continue;
        }
        // 归档目录外的引用是活链接，必须改
        stale.push({ file: toPosix(relative(root, file)), line: hit.line, needle: hit.needle, suggest: item.newRepo });
      }
    }
    // 归档文件自身的链接改由出链检查统一判定
    if (isArchived) continue;
    // 指向归档文件的链接必须仍能解析到新位置
    for (const link of collectLinks(text)) {
      // 链接当前解析到哪里
      const resolved = resolveTarget(root, dirname(file), link.target);
      // 锚点与外部地址跳过
      if (resolved.kind === "anchor" || resolved.kind === "external") continue;
      // 已指向归档后位置且文件存在：正常
      if (movedByNewPath.has(resolved.abs) && existsSync(resolved.abs)) continue;
      // 仍指向归档前位置：文件已搬走，链接失效
      const oldHit = movedByOldPath.get(resolved.abs);
      // 命中即记断链
      if (oldHit) {
        // 记录断链
        brokenInbound.push({ file: toPosix(relative(root, file)), line: lineOf(text, link.offset), target: link.target, should: oldHit.newRepo });
        continue;
      }
      // 指向归档后位置但文件不存在：由 missing 负责就位问题，此处不重复计
      if (movedByNewPath.has(resolved.abs)) continue;
      // 其它目标不在本次归档范围：跳过
    }
  }
  // 归档文件自身的出链必须仍指向同一目标
  for (const item of moved) {
    // 文件不在目标位置时由 missing 报告，这里跳过
    if (!existsSync(item.newPath)) continue;
    // 读取归档后内容
    let text = "";
    try { text = readFileSync(item.newPath, "utf8"); } catch { continue; }
    // 归档前的基准目录（文件搬走前的位置）
    const dirBefore = dirname(item.oldPath);
    // 归档后的基准目录
    const dirAfter = dirname(item.newPath);
    // 逐链接判定：链接按归档后目录解析，必须命中真实存在的文件
    for (const link of collectLinks(text)) {
      // 解析归档后的落点
      const resolved = resolveTarget(root, dirAfter, link.target);
      // 锚点与外部地址跳过
      if (resolved.kind === "anchor" || resolved.kind === "external") continue;
      // 目标真实存在：正常
      if (existsSync(resolved.abs)) continue;
      // 目标不存在：断链
      // 按归档前目录解析能命中真实文件，说明只是没补 ../，给出应指向的位置
      const beforeResolved = resolveTarget(root, dirBefore, link.target);
      // 归档前就能命中的目标即为正确落点
      const expected = beforeResolved.kind === "relative" && existsSync(beforeResolved.abs)
        ? beforeResolved.abs
        : resolved.abs;
      // 记录断链与应指向的位置
      brokenOutbound.push({ file: item.newRepo, line: lineOf(text, link.offset), target: link.target, should: toPosix(relative(root, expected)) });
    }
  }
  // 四类全空才算通过
  const ok = missing.length + stale.length + brokenInbound.length + brokenOutbound.length === 0;
  // 返回结果
  return { ok, missing, stale, historical, brokenInbound, brokenOutbound };
}

// 解析命令行参数
function parseArgs(argv) {
  // 模式：pre / post
  let mode = null;
  // 源目录（归档前所在目录）
  let src = "docs/zh-CN";
  // 目标目录（归档后所在目录）
  let dst = "docs/zh-CN/archive";
  // 待归档文件名列表（相对 src）
  const names = [];
  // 是否取 src 顶层全部 .md
  let allMd = false;
  // 逐个解析
  for (let i = 0; i < argv.length; i += 1) {
    // 当前参数
    const arg = argv[i];
    // pre 模式
    if (arg === "--pre") mode = "pre";
    // post 模式
    else if (arg === "--post") mode = "post";
    // 全部顶层 md
    else if (arg === "--all-md") allMd = true;
    // 帮助
    else if (arg === "--help" || arg === "-h") mode = "help";
    // 覆盖源目录
    else if (arg === "--src") src = argv[++i];
    // 覆盖目标目录
    else if (arg === "--dst") dst = argv[++i];
    // 追加待归档文件
    else if (arg === "--file") names.push(argv[++i]);
    // 未知参数报错
    else return { error: `未知参数：${arg}` };
  }
  // 返回解析结果
  return { mode, src, dst, names, allMd };
}

// --all-md：列出 src 顶层的全部 .md 文件名
function expandAllMd(root, src) {
  // 源目录绝对路径
  const dir = join(root, src);
  // 目录不存在直接报错
  if (!existsSync(dir)) return { error: `源目录不存在：${src}` };
  // 过滤出顶层 .md 文件名
  const names = readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".md")).map((entry) => entry.name);
  // 空目录报错，避免「无清单也通过」的错觉
  if (names.length === 0) return { error: `源目录下没有 .md 文件：${src}` };
  // 返回文件名列表
  return { names };
}

// 帮助文本
function printHelp() {
  // 输出用法
  console.log(`用法：
  node scripts/archive-doc-links.mjs --pre  --file <name> [--file ...] [--src <dir>] [--dst <dir>]
  node scripts/archive-doc-links.mjs --post --file <name> [--file ...] [--src <dir>] [--dst <dir>]
  node scripts/archive-doc-links.mjs --pre --all-md

模式：
  --pre   归档前：建立引用图谱（路径字符串 / 指向它的链接 / 它的出链）并给出改写建议
  --post  归档后：全局反查，旧路径零残留 + 文件就位 + 链接仍指向同一目标，失败非 0 退出

参数：
  --file <name>  待归档文件名，相对 --src，可多次传（支持子目录如 test-reports/x.md）
  --all-md       取 --src 顶层全部 .md，等价于逐个 --file
  --src <dir>    归档前目录，默认 docs/zh-CN
  --dst <dir>    归档后目录，默认 docs/zh-CN/archive`);
}

// 主入口
function main() {
  // 解析参数
  const parsed = parseArgs(process.argv.slice(2));
  // 参数错误统一退出码 2
  if (parsed.error) { console.error(`[archive-docs] ${parsed.error}`); process.exit(2); }
  // 帮助模式
  if (parsed.mode === "help") { printHelp(); process.exit(0); }
  // 缺模式报错
  if (!parsed.mode) { console.error("[archive-docs] 缺少 --pre 或 --post"); process.exit(2); }
  // --all-md 展开文件名
  if (parsed.allMd) {
    // 展开顶层 md
    const expanded = expandAllMd(ROOT, parsed.src);
    // 报错则退出
    if (expanded.error) { console.error(`[archive-docs] ${expanded.error}`); process.exit(2); }
    // 合并进 names
    parsed.names.push(...expanded.names);
  }
  // 没有任何文件报错
  if (parsed.names.length === 0) { console.error("[archive-docs] 未指定待归档文件：用 --file <name> 或 --all-md"); process.exit(2); }
  // pre 模式：只列清单
  if (parsed.mode === "pre") {
    // 建立引用图谱
    const plan = analyzePlan({ root: ROOT, src: parsed.src, dst: parsed.dst, names: parsed.names });
    // 打印移动映射
    for (const item of plan.moved) console.log(`[pre] ${item.oldRepo} -> ${item.newRepo}`);
    // A 类：路径字符串引用
    for (const ref of plan.exactRefs) console.log(`[pre] A 路径引用  ${ref.file}:${ref.line}  "${ref.old}" -> "${ref.suggest}"`);
    // B 类：指向归档文件的链接
    for (const ref of plan.inboundLinks) console.log(`[pre] B 指向链接  ${ref.file}:${ref.line}  "${ref.old}" -> "${ref.suggest}"`);
    // C 类：归档文件出链
    for (const ref of plan.outboundLinks) console.log(`[pre] C 出链补../  ${ref.file}:${ref.line}  "${ref.old}" -> "${ref.suggest}"`);
    // 汇总提示
    console.log(`[pre] 共 ${plan.exactRefs.length} 路径引用 / ${plan.inboundLinks.length} 指向链接 / ${plan.outboundLinks.length} 出链；git mv 后按清单改写，再跑 --post 复核`);
    // pre 永远 0 退出
    process.exit(0);
  }
  // post 模式：全局反查闸门
  const result = verifyResult({ root: ROOT, src: parsed.src, dst: parsed.dst, names: parsed.names });
  // 未就位
  for (const item of result.missing) console.error(`[post] FAIL 未就位  ${item.file}`);
  // 旧路径残留
  for (const item of result.stale) console.error(`[post] FAIL 残留  ${item.file}:${item.line}  "${item.needle}" -> "${item.suggest}"`);
  // 指向归档文件的断链
  for (const item of result.brokenInbound) console.error(`[post] FAIL 断链  ${item.file}:${item.line}  "${item.target}" 应指向 ${item.should}`);
  // 归档文件内部断链
  for (const item of result.brokenOutbound) console.error(`[post] FAIL 内链  ${item.file}:${item.line}  "${item.target}" 应指向 ${item.should}`);
  // 归档目录内的历史叙述：仅提示，不判失败
  for (const item of result.historical) console.log(`[post] 历史叙述  ${item.file}:${item.line}  "${item.needle}"（归档区内的历史引用，无需改）`);
  // 汇总
  console.log(`[post] missing=${result.missing.length} stale=${result.stale.length} brokenInbound=${result.brokenInbound.length} brokenOutbound=${result.brokenOutbound.length} historical=${result.historical.length}`);
  // 结果分支
  if (!result.ok) { console.error("[post] 存在断链或残留，禁止提交"); process.exit(1); }
  // 通过提示
  console.log("[post] PASS：旧路径零残留，全部链接可解析");
  // 正常退出
  process.exit(0);
}

// 仅直接执行时跑 CLI，被测试导入时不跑
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
