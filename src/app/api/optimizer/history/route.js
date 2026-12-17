// 从本机按天归档日志生成只读策略建议。
import fs from "node:fs/promises";
import path from "node:path";
import { NextResponse } from "next/server";
import { getCombos } from "@/lib/db/repos/combosRepo.js";
import { getDataDir } from "@/lib/dataDir.js";
import { scanHistoryStrategy } from "@/lib/optimizer/historyAdvisor.js";
import { isModelDisabled } from "@/lib/optimizer/modelIdentity.js";
import { getDisabledModels } from "@/lib/disabledModelsDb.js";
// 实时 console 缓冲：dev 模式或归档滞后时近期事件只在内存里。
import { getConsoleLogEntries } from "@/lib/consoleLogBuffer.js";

// 强制按请求读取最新文件，不缓存分析结果。
export const dynamic = "force-dynamic";

// 扫描最近 N 个日志日（或最近 N 小时）；不调用 AI、不写数据库、不删除日志。
export async function POST(request) {
  // 解析可选请求体，空请求使用最近 3 个日志日。
  let body = {};
  try { body = await request.json(); } catch {}
  // 小时窗口优先：1～12 的整数；未传时退回天级窗口。
  const hours = body.hours == null ? null : Number(body.hours);
  // 天数必须是 1～14 的整数，非法输入直接拒绝，避免读取范围不可控。
  const days = body.days == null ? 3 : Number(body.days);
  if (hours != null && (!Number.isInteger(hours) || hours < 1 || hours > 12)) {
    return NextResponse.json({ error: "小时范围必须是 1～12 之间的整数" }, { status: 400 });
  }
  if (!Number.isInteger(days) || days < 1 || days > 14) {
    return NextResponse.json({ error: "日志范围必须是 1～14 之间的整数" }, { status: 400 });
  }
  // 读取真实组合，确保建议只来自用户当前候选范围；手动禁用模型不参与建议。
  const combos = await getCombos();
  const disabled = await getDisabledModels().catch(() => ({}));
  const scopedCombos = combos.map((combo) => ({
    ...combo,
    models: (combo.models || []).filter((model) => !isModelDisabled(disabled, model)),
  }));
  // 日志目录与桌面版数据目录保持一致。
  const dataDir = getDataDir();
  const logDir = path.join(dataDir, "logs");
  // liveLines 去重（评审第四轮 P0-1）：
  // custom-server 模式下同一条 console 行同时进实时缓冲和归档文件，
  // 历史扫描同时读两者会把同一事件算两遍。改用 watermark 语义：
  // 1. 列目录取最新归档文件（已按本地日期排序，无 UTC 问题）；
  // 2. 判断归档是否 stale（最新归档日期 < 今天本地日期）；
  // 3. 归档 stale → 读完整缓冲（宁可重复一点也不丢 recent 信号——评审 P0-1 核心诉求）；
  // 4. 归档是今天的 → 尝试 watermark（缓冲行没有原生时间戳，
  //    用归档文件大小估算行数，取缓冲里不在归档行数范围的部分做近似增量）。
  let liveLines = [];
  try {
    const allLogs = await fs.readdir(logDir).catch(() => []);
    const logFiles = allLogs.filter((n) => /^app-\d{4}-\d{2}-\d{2}\.log$/.test(n)).sort();
    if (logFiles.length > 0) {
      const latestFile = logFiles[logFiles.length - 1];
      // 从文件名提取日期字符串（本地日期，归档命名就是本地日期）。
      const latestDate = latestFile.match(/(\d{4}-\d{2}-\d{2})/)[1];
      // 计算今天的本地日期字符串（YYYY-MM-DD）。
      const localToday = new Date();
      const todayStr = `${localToday.getFullYear()}-${String(localToday.getMonth() + 1).padStart(2, "0")}-${String(localToday.getDate()).padStart(2, "0")}`;
      const isStale = latestDate < todayStr;
      if (isStale) {
        // 归档停更（stale）：读完整缓冲，recent 信号优先级最高。
        liveLines = getConsoleLogEntries(2000).map((entry) => entry.line);
      } else {
        // 今天有归档文件：尝试 watermark 语义。
        const latestPath = path.join(logDir, latestFile);
        const stat = await fs.stat(latestPath);
        if (stat.size > 0) {
          // 归档文件有内容：用文件大小估算已落盘行数，
          // 取缓冲里不在这个范围的部分作为近似增量。
          const buffer = getConsoleLogEntries(2000);
          // 按平均每行 1KB 估算归档最新文件的已落盘行数（保守估计）。
          const approxArchiveLines = Math.min(buffer.length, Math.max(50, Math.floor(stat.size / 1024)));
          // 取缓冲尾部，跳过归档已覆盖的前 approxArchiveLines 条（近似）。
          const tailCount = Math.max(50, buffer.length - approxArchiveLines);
          liveLines = buffer.slice(-tailCount).map((entry) => entry.line);
        } else {
          // 归档文件空（刚创建）→ 读完整缓冲。
          liveLines = getConsoleLogEntries(2000).map((entry) => entry.line);
        }
      }
    } else {
      // 完全没有归档文件：dev 模式，读完整缓冲。
      liveLines = getConsoleLogEntries(2000).map((entry) => entry.line);
    }
  } catch {
    // fs 异常：读完整缓冲兜底，牺牲去重换信号完整。
    liveLines = getConsoleLogEntries(2000).map((entry) => entry.line);
  }
  // 执行只读扫描，不调用 AI、不写数据库、不删除日志。
  const report = await scanHistoryStrategy({ days, hours, combos: scopedCombos, logDir, liveLines });
  // 调试日志：直接打印按供应商聚合的 recent 指标，确认窗口内计数是否正确。
  console.log(`[history-scan] hours=${hours ?? "(null)"} days=${days} providers_in_combo=${scopedCombos.map(c => `${c.name}(${c.models?.length ?? 0})`).join(", ")} recommendations=${report.recommendations?.length ?? 0}`);
  if (report.recommendations?.length > 0) {
    console.log(`[history-scan] per-provider:`, report.recommendations.map(r => `${r.provider || r.comboName || "?"} action=${r.action} category=${r.category} weight=${r.weight} models=${r.models?.join(",") || "?"}`).join(" | "));
  }
  // 历史建议的模型证据也过滤禁用项；全部禁用时移除该条建议。
  report.recommendations = (report.recommendations || [])
    .map((recommendation) => {
      // 没有模型证据的建议保持原样，避免误删供应商级结论。
      if (!Array.isArray(recommendation.models)) return recommendation;
      const models = recommendation.models.filter((model) => !isModelDisabled(disabled, model));
      return { ...recommendation, models, modelCount: models.length };
    })
    .filter((recommendation) => !Array.isArray(recommendation.models) || recommendation.models.length > 0);
  // 返回实际读取目录，方便确认没有扫错数据源；不暴露文件内容。
  report.logDir = logDir;
  // 返回摘要、方法和可编辑规则草稿。
  return NextResponse.json(report);
}
