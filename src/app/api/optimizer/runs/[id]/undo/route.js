// 撤销一次分析运行产生的全部请求前策略；不修改组合配置。
import { NextResponse } from "next/server";
import { undoOptimizerRun } from "@/lib/optimizer/actionsService.js";

// POST 逐项结束该运行的动作，并记录同事件用户覆盖。
export async function POST(request, context) {
  // 解析运行 ID。
  const { id } = await context.params;
  // 执行批量撤销，单项失败保留在 results 中。
  const result = await undoOptimizerRun(id);
  // 运行时策略不存在组合字段三方合并冲突。
  return NextResponse.json(result, { status: 200 });
}
