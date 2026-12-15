// 从本机按天归档日志生成只读策略建议。
import path from "node:path";
import { NextResponse } from "next/server";
import { getCombos } from "@/lib/db/repos/combosRepo.js";
import { getDataDir } from "@/lib/dataDir.js";
import { scanHistoryStrategy } from "@/lib/optimizer/historyAdvisor.js";

// 强制按请求读取最新文件，不缓存分析结果。
export const dynamic = "force-dynamic";

// 扫描最近 N 个日志日；不调用 AI、不写数据库、不删除日志。
export async function POST(request) {
  // 解析可选请求体，空请求使用最近 3 个日志日。
  let body = {};
  try { body = await request.json(); } catch {}
  // 天数必须是 1～14 的整数，非法输入直接拒绝，避免读取范围不可控。
  const days = body.days == null ? 3 : Number(body.days);
  if (!Number.isInteger(days) || days < 1 || days > 14) {
    return NextResponse.json({ error: "日志范围必须是 1～14 之间的整数" }, { status: 400 });
  }
  // 读取真实组合，确保建议只来自用户当前候选范围。
  const combos = await getCombos();
  // 日志目录与桌面版数据目录保持一致。
  const dataDir = getDataDir();
  const logDir = path.join(dataDir, "logs");
  // 执行只读扫描，不调用 AI、不写数据库、不删除日志。
  const report = await scanHistoryStrategy({ days, combos, logDir });
  // 返回实际读取目录，方便确认没有扫错数据源；不暴露文件内容。
  report.logDir = logDir;
  // 返回摘要、方法和可编辑规则草稿。
  return NextResponse.json(report);
}
