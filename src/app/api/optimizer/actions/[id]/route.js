// 单个优化动作的提前恢复与撤销接口。
import { NextResponse } from "next/server";
import { releaseOptimizerAction, undoOptimizerAction } from "@/lib/optimizer/actionsService.js";

// PATCH { mode: "release" | "undo" } 只结束请求前策略。
export async function PATCH(request, context) {
  // 解析动态路由参数。
  const { id } = await context.params;
  // 解析操作模式，默认撤销。
  let body = {};
  try { body = await request.json(); } catch {}
  // 提前恢复与撤销都会记录用户覆盖，且不会回滚组合配置。
  const result = body.mode === "release"
    ? await releaseOptimizerAction(id)
    : await undoOptimizerAction(id);
  // 不存在或状态不允许时返回对应错误。
  if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status || 400 });
  // 返回运行时动作状态。
  return NextResponse.json(result);
}
