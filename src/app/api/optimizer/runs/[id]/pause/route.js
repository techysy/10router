// 暂停正在运行的后台评估任务：不再领取新模型，当前在途模型完成后落库为 interrupted（paused）。
import { NextResponse } from "next/server";
import { pauseEvaluationTask } from "@/lib/optimizer/evaluationTasks.js";

export async function POST(request, context) {
  // Next.js 16 的动态路由参数是 Promise。
  const { id } = await context.params;
  // 只有当前活动任务可以暂停。
  if (!pauseEvaluationTask(id)) {
    return NextResponse.json({ error: "评估任务未在运行" }, { status: 409 });
  }
  // 返回已接受暂停；任务会在当前在途模型结束后落库为 interrupted（statusReason=paused）。
  return NextResponse.json({ ok: true, id, status: "pausing" });
}
