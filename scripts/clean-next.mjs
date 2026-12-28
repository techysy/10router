// 引入 Node.js 文件系统模块
import { existsSync, rmSync } from 'node:fs';
// 引入路径解析模块
import { resolve } from 'node:path';

// 解析 .next 目录的绝对路径
const nextDir = resolve('.next');

// 检查 .next 目录是否存在
if (existsSync(nextDir)) {
  // 输出清理提示
  console.log('[clean] removing .next ...');
  // 递归强制删除 .next 目录
  rmSync(nextDir, { recursive: true, force: true });
  // 输出清理完成提示
  console.log('[clean] .next removed');
}
