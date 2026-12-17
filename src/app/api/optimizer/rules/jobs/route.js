// 冷启动手动 job API：创建任务（后台执行）、查询任务与候选列表。
import path from "node:path";
import { NextResponse } from "next/server";
import { getDataDir } from "@/lib/dataDir.js";
import { getSettings } from "@/lib/db/repos/settingsRepo.js";
import { getConsoleLogEntries } from "@/lib/consoleLogBuffer.js";
import { runColdStartJob } from "@/lib/optimizer/coldStartJob.js";
import { listAnalysisJobs, getAnalysisJob, listRuleCandidates } from "@/lib/optimizer/analysisJobRepository.js";

// 强制按请求读取最新数据，不缓存任务与候选。
export const dynamic = "force-dynamic";

// GET：列出最近 job；传 jobId 时返回任务详情与候选列表。
export async function GET(request) {
  try {
    // 解析查询参数。
    const { searchParams } = new URL(request.url);
    const jobId = searchParams.get("jobId");
    // 指定 jobId：返回详情 + 候选。
    if (jobId) {
      // 查询任务。
      const job = await getAnalysisJob(jobId);
      if (!job) return NextResponse.json({ error: "任务不存在" }, { status: 404 });
      // 查询该任务候选（可按状态过滤）。
      const status = searchParams.get("status") || undefined;
      const candidates = await listRuleCandidates({ jobId, status, limit: searchParams.get("limit") });
      // 返回详情与候选。
      return NextResponse.json({ job, candidates });
    }
    // 无 jobId：返回最近任务列表。
    const jobs = await listAnalysisJobs({ limit: searchParams.get("limit") });
    return NextResponse.json({ jobs });
  } catch (error) {
    // 统一错误返回。
    return NextResponse.json({ error: error?.message || "读取分析任务失败" }, { status: 500 });
  }
}

// POST：创建手动冷启动 job（可指定 hours/days/供应商/模型/AI 开关），后台执行并立即返回 jobId。
export async function POST(request) {
  // 解析请求体，空体使用默认范围（最近 3 天）。
  const body = await request.json().catch(() => ({}));
  // 小时窗口 1-12，优先于天数。
  const hours = body.hours == null || body.hours === "" ? null : Number(body.hours);
  const days = body.days == null || body.days === "" ? 3 : Number(body.days);
  // 参数合法性校验。
  if (hours != null && (!Number.isInteger(hours) || hours < 1 || hours > 12)) {
    return NextResponse.json({ error: "小时范围必须是 1～12 之间的整数" }, { status: 400 });
  }
  if (!Number.isInteger(days) || days < 1 || days > 14) {
    return NextResponse.json({ error: "日志范围必须是 1～14 之间的整数" }, { status: 400 });
  }
  try {
    // 日志目录与桌面版数据目录保持一致。
    const logDir = path.join(getDataDir(), "logs");
    // 实时缓冲行：dev 模式或归档滞后时近期事件只在内存中。
    const liveLines = getConsoleLogEntries(2000).map((entry) => entry.line);
    // 读取优化器设置（用于分析模型配置）。
    const settings = (await getSettings()).autoOptimizer;
    // 创建并后台执行 job。
    const result = await runColdStartJob({
      logDir,
      hours,
      days,
      providers: Array.isArray(body.providers) ? body.providers : null,
      models: Array.isArray(body.models) ? body.models : null,
      enableAi: body.enableAi === true,
      liveLines,
      settings,
      createdBy: "manual",
      background: true,
    });
    // 已有运行中任务：409 返回现有 job。
    if (!result.ok) return NextResponse.json({ error: "已有分析任务正在运行", job: result.job || null }, { status: 409 });
    // 返回 202 与 jobId 供前端轮询。
    return NextResponse.json({ ok: true, jobId: result.jobId, status: "running" }, { status: 202 });
  } catch (error) {
    // 统一错误返回。
    return NextResponse.json({ error: error?.message || "创建分析任务失败" }, { status: 500 });
  }
}
