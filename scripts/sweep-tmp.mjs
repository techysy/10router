// 引入文件系统同步接口：列目录、删目录、读目录项
import { readdirSync, rmSync, statSync } from 'node:fs';
// 引入路径拼接与解析
import { join, resolve } from 'node:path';
// 引入系统临时目录
import { tmpdir } from 'node:os';

// 默认只清理 6 小时前的产物：正在跑的测试可能刚建目录，误删会让本轮红
const MAX_AGE_MS = 6 * 60 * 60 * 1000;

// 本仓库跑测试/打包会在 TEMP 下留下的前缀；三种来源共 765 个目录、约 522MB
const PREFIXES = ['10router-', 'optimizer-'];

// 工作区内的构建产物：都是可再生的，不入回收站直接物理删除
const WORKSPACE_DIRS = ['.next', '.next-cli-build', '.next-analyze', 'coverage', '.ui-audit', '.tmp-fpkbuild', 'desktop/dist', 'desktop/dist-flavor', 'desktop/dist2'];

// 解析 --all 与 --with-workspace 两个开关
const argv = process.argv.slice(2);
// 默认只清旧目录
let maxAgeMs = MAX_AGE_MS;
// --all 时连本轮刚建的一起清，用于收尾兜底
if (argv.includes('--all')) maxAgeMs = 0;
// 工作区产物体积大、重建慢，默认不动，需显式加开关
const withWorkspace = argv.includes('--with-workspace');

// 累加已释放字节与已删目录数，最后一行汇总
let freed = 0;
// 记录删除失败的目录，不中断整体清理
let failed = 0;

// 统计目录体积，失败时按 0 计，避免个别权限问题打断整轮
function dirSize(dir) {
  // 递归汇总文件大小
  let sum = 0;
  // 读一项就累加，异常直接跳过
  let entries = [];
  // 目录可能刚被别的进程删掉
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return 0; }
  // 逐项处理
  for (const entry of entries) {
    // 拼出子项绝对路径
    const p = join(dir, entry.name);
    // 子目录继续递归
    if (entry.isDirectory()) sum += dirSize(p);
    // 普通文件取字节数，符号链接会抛错则跳过
    else { try { sum += statSync(p).size; } catch {} }
  }
  // 返回该目录总字节
  return sum;
}

// 删除一个目录并累计释放量
function removeDir(dir) {
  // 先量体积，删后就量不到了
  const size = dirSize(dir);
  // 删除本身可能因为文件被占用失败
  try {
    // recursive + force：不抛 ENOENT，也能删只读
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    // 成功才计释放量
    freed += size;
    // 返回成功
    return true;
  } catch {
    // 失败只记数，不影响其它目录
    failed += 1;
    // 返回失败
    return false;
  }
}

// 清理 TEMP 下本仓库产生的目录
function sweepTmp() {
  // 拿到系统临时目录
  const root = tmpdir();
  // 列不出来就直接返回，不让脚本挂掉
  let entries = [];
  // TEMP 偶尔会被安全软件锁住
  try { entries = readdirSync(root, { withFileTypes: true }); } catch { return; }
  // 当前时间，用于算目录年龄
  const now = Date.now();
  // 逐个候选目录判断
  for (const entry of entries) {
    // 只看目录，跳过文件
    if (!entry.isDirectory()) continue;
    // 前缀不匹配的直接跳过，不碰别人的临时目录
    if (!PREFIXES.some((prefix) => entry.name.startsWith(prefix))) continue;
    // 拼出绝对路径
    const dir = join(root, entry.name);
    // 用创建时间做年龄判断，取不到就跳过
    let created = now;
    // stat 可能因为目录消失而失败
    try { created = statSync(dir).birthtimeMs || statSync(dir).ctimeMs; } catch { continue; }
    // 太新的目录可能是并发测试正在用
    if (now - created < maxAgeMs) continue;
    // 执行删除
    removeDir(dir);
  }
}

// 清理工作区构建产物
function sweepWorkspace() {
  // 仓库根目录：脚本位于 scripts/ 下
  const root = resolve(import.meta.dirname, '..');
  // 逐个目标删除
  for (const rel of WORKSPACE_DIRS) {
    // 拼出绝对路径
    const dir = join(root, rel);
    // 不存在就跳过
    let exists = true;
    // 用 stat 判断存在性
    try { statSync(dir); } catch { exists = false; }
    // 已不存在则不处理
    if (!exists) continue;
    // 执行删除
    removeDir(dir);
  }
}

// 先清 TEMP，任何情况下都执行
sweepTmp();
// 只有显式要求时才动工作区构建产物
if (withWorkspace) sweepWorkspace();

// 输出汇总，失败数非 0 时提示可能被占用
console.log(`[sweep] freed ${(freed / 1048576).toFixed(1)} MB${failed ? `, ${failed} dir(s) locked` : ''}`);
