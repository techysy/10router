// 取消正在运行的后台评估任务；只停止未完成的模型，已完成结果保留。
import { NextResponse } from "next/server";
import { cancelEvaluationTask } from "@/lib/optimizer/evaluationTasks.js";

export async function POST(request, context) {
  // Next.js 16 的动态路由参数是 Promise。
  const { id } = await context.params;
  // 只有当前活动任务可以取消。
  if (!cancelEvaluationTask(id)) {
    return NextResponse.json({ error: "评估任务未在运行" }, { status: 409 });
  }
  // 返回已接受取消；任务会在当前批次结束后落库为 interrupted。
  return NextResponse.json({ ok: true, id });
}
