// 从本机按天归档日志生成只读策略建议。
import path from "node:path";
import { NextResponse } from "next/server";
import { getCombos } from "@/lib/db/repos/combosRepo.js";
import { getDataDir } from "@/lib/dataDir.js";
import { scanHistoryStrategy } from "@/lib/optimizer/historyAdvisor.js";
import { isModelDisabled } from "@/lib/optimizer/modelIdentity.js";
import { collectHistoryLogInputs } from "@/lib/optimizer/historyLogSource.js";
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
  // 实时缓冲与归档统一去重（historyLogSource）：
  // custom-server 模式下同一条 console 行同时进缓冲和归档，读两遍会把同一事件算两次；
  // dev 模式或归档停写时又只有缓冲里有最近事件。旧实现按“归档大小 / 1KB”估算已落盘
  // 行数，归档一大就只保留缓冲尾部几十行，最近几小时的 429 会整段丢失。
  // 现在以归档尾部最后一条重叠行为 watermark：重叠之后的行才计入，找不到重叠时保留完整缓冲。
  const { liveLines, archiveFile, archiveLastWriteAt } = await collectHistoryLogInputs({
    logDir,
    bufferLines: getConsoleLogEntries(2000).map((entry) => entry.line),
  });
  // 执行只读扫描，不调用 AI、不写数据库、不删除日志。
  const report = await scanHistoryStrategy({ days, hours, combos: scopedCombos, logDir, liveLines });
  // 归档来源信息随报告返回，面板据此解释“最近窗口为什么没有历史信号”。
  report.archiveFile = archiveFile;
  report.archiveLastWriteAt = Number.isFinite(archiveLastWriteAt) ? new Date(archiveLastWriteAt).toISOString() : null;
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
