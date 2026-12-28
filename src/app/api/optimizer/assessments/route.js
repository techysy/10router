// 模型能力评估查询与清理接口。
import { NextResponse } from "next/server";
import { clearOptimizerAssessments, getLatestOptimizerAssessments, listOptimizerAssessments } from "@/lib/db/index.js";

// 返回最新评估或指定运行的历史记录。
export async function GET(request) {
  // 读取查询参数。
  const { searchParams } = new URL(request.url);
  // 有 runId 时查询该运行全部记录，否则返回每模型每能力最新结果。
  const assessments = searchParams.get("runId")
    ? await listOptimizerAssessments({ runId: searchParams.get("runId"), limit: 1000 })
    : await getLatestOptimizerAssessments();
  // 返回列表。
  return NextResponse.json({ assessments });
}

// 清空评估历史，可选 model 参数只清理一个模型。
export async function DELETE(request) {
  // 读取可选模型参数。
  const { searchParams } = new URL(request.url);
  // 执行清理。
  const result = await clearOptimizerAssessments(searchParams.get("model"));
  // 返回删除结果。
  return NextResponse.json(result);
}
