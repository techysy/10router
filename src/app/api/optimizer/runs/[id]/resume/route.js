// 继续一条中断的评估任务：只重跑 stats.pending 中的模型，已完成结果不重跑。
import { NextResponse } from "next/server";
import { getSettings } from "@/lib/db/repos/settingsRepo.js";
import { resumeInterruptedEvaluationRun } from "@/lib/optimizer/evaluationTasks.js";

export async function POST(request, context) {
  // Next.js 16 的动态路由参数是 Promise。
  const { id } = await context.params;
  // 读取最新设置，任务使用与手动评估一致的探针参数。
  const settings = (await getSettings()).autoOptimizer;
  const result = await resumeInterruptedEvaluationRun(id, { settings });
  // 记录不存在。
  if (!result.found) return NextResponse.json({ error: "运行记录不存在" }, { status: 404 });
  // 只有评估运行可以继续。
  if (result.invalid) return NextResponse.json({ error: "该运行不是模型评估" }, { status: 400 });
  // 没有未完成模型时明确提示，不创建空任务。
  if (result.empty) return NextResponse.json({ error: "没有未完成的模型" }, { status: 409 });
  // 已有任务运行时返回冲突并带上正在运行的 runId。
  if (result.conflict) {
    return NextResponse.json({ error: "已有评估任务正在运行", runId: result.runId || null }, { status: 409 });
  }
  // 立即返回新任务的 runId，前端轮询进度即可。
  return NextResponse.json({ runId: result.runId, run: result.run, total: result.total, status: "running" }, { status: 202 });
}
