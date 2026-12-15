// 杀掉占用指定端口的进程，避免 next build 清理 .next 时因文件被锁定而 EPERM。
import { execSync } from "node:child_process";

// 从命令行参数读取端口，缺失时报错退出。
const port = process.argv[2];
if (!port || !/^\d+$/.test(port)) {
  console.error("用法: node scripts/kill-port.mjs <port>");
  process.exit(1);
}

// 查询占用指定端口的进程 PID 列表。
function pidsOnPort(targetPort) {
  // Windows 用 netstat -ano 解析最后一列 PID。
  if (process.platform === "win32") {
    const output = execSync("netstat -ano", { encoding: "utf8" });
    const pids = new Set();
    for (const line of output.split(/\r?\n/)) {
      if (!line.includes(`:${targetPort}`)) continue;
      const parts = line.trim().split(/\s+/);
      const pid = parts[parts.length - 1];
      // 只保留数字 PID，忽略 0（TIME_WAIT 等无归属项）。
      if (/^\d+$/.test(pid) && pid !== "0") pids.add(pid);
    }
    return [...pids];
  }
  // 类 Unix 用 lsof 直接取监听该端口的 PID。
  const output = execSync(`lsof -ti tcp:${targetPort} 2>/dev/null || true`, { encoding: "utf8" });
  return output.split(/\s+/).filter(Boolean);
}

// 拿到 PID 列表，逐个强杀。
const pids = pidsOnPort(port);
if (!pids.length) {
  console.log(`端口 ${port} 无占用进程`);
  process.exit(0);
}
for (const pid of pids) {
  try {
    if (process.platform === "win32") {
      execSync(`taskkill /PID ${pid} /F /T`, { stdio: "inherit" });
    } else {
      execSync(`kill -9 ${pid}`);
    }
    console.log(`已杀掉占用端口 ${port} 的进程 ${pid}`);
  } catch (error) {
    console.error(`杀掉进程 ${pid} 失败: ${error.message}`);
  }
}
