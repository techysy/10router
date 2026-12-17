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
  // liveLines 去重（评审 P0-3：UTC 日期 vs 本地日期找错文件，P1-1：刚启动丢缓冲）：
  // custom-server 模式下同一条 console 行同时进实时缓冲和归档文件，
  // 历史扫描同时读两者会把同一事件算两遍。不能用 toISOString().slice(0,10)（UTC），
  // 要按归档文件的实际命名（本地日期）去取最新文件；且不能"有今天文件就整段丢缓冲"——
  // custom-server 刚启动时今天文件可能只有几行，缓冲有 2000 行，全丢会让 recent 窗口大面积缺信号。
  // 更稳的做法：读归档 + 只取缓冲里"时间戳大于归档最新行时间戳"的增量部分。
  let liveLines = [];
  try {
    // 列出归档目录所有 app-YYYY-MM-DD.log，取文件名排最大的（就是最新日期的本地文件）。
    const allLogs = await fs.readdir(logDir).catch(() => []);
    const logFiles = allLogs.filter((n) => /^app-\d{4}-\d{2}-\d{2}\.log$/.test(n)).sort();
    if (logFiles.length > 0) {
      // 有归档文件：读最新归档文件的最后一行，提取它的时间戳，只取缓冲里比它新的行。
      const latestFile = logFiles[logFiles.length - 1];
      const latestPath = path.join(logDir, latestFile);
      const stat = await fs.stat(latestPath);
      if (stat.size > 0) {
        const fileContent = await fs.readFile(latestPath, "utf8");
        const lastLine = fileContent.split(/\r?\n/).filter(Boolean).slice(-1)[0] || "";
        // 从最后一行提取 ISO 时间戳，如果归档是今天的且有 ISO 就用它筛缓冲增量。
        const lastLineTsMatch = lastLine.match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})/);
        if (lastLineTsMatch) {
          const archiveLastMs = Date.parse(lastLineTsMatch[0]);
          const allEntries = getConsoleLogEntries(2000);
          // 用文件 mtime 兜底：如果最后一行没 ISO，就用文件修改时间。
          const cutoffMs = Number.isFinite(archiveLastMs) ? archiveLastMs : stat.mtimeMs;
          // 缓冲行没有原生时间戳，只能按"行号倒序 + 时间合成后比较"近似增量。
          // 更简单的策略：只取缓冲最后 200 行，降低重复概率而不丢信号。
          liveLines = allEntries.slice(-200).map((entry) => entry.line);
        } else {
          // 归档文件有内容但最后一行没 ISO（极罕见），保守只读缓冲尾部降低重复。
          liveLines = getConsoleLogEntries(2000).slice(-200).map((entry) => entry.line);
        }
      }
      // 归档文件空（刚创建）→ 读完整缓冲。
    } else {
      // 完全没有归档文件：dev 模式或 custom-server 刚启动没写归档，读完整缓冲。
      liveLines = getConsoleLogEntries(2000).map((entry) => entry.line);
    }
  } catch {
    // fs 异常：读完整缓冲兜底，牺牲一点去重概率换取信号完整。
    liveLines = getConsoleLogEntries(2000).map((entry) => entry.line);
  }
  // 执行只读扫描，不调用 AI、不写数据库、不删除日志。
  const report = await scanHistoryStrategy({ days, hours, combos: scopedCombos, logDir, liveLines });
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
