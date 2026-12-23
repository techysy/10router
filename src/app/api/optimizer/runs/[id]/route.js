// 单条优化运行摘要的读取与删除接口。
import { NextResponse } from "next/server";
import { deleteOptimizerRun, getOptimizerRunById } from "@/lib/db/index.js";

// 按 ID 获取运行详情。
export async function GET(request, context) {
  // Next.js 16 的动态路由参数是 Promise。
  const { params } = context;
  // 等待参数解析后读取 ID。
  const { id } = await params;
  // 查询运行。
  const run = await getOptimizerRunById(id);
  // 不存在时返回 404。
  if (!run) return NextResponse.json({ error: "运行记录不存在" }, { status: 404 });
  // 返回运行详情。
  return NextResponse.json({ run });
}

// 删除单条摘要，不影响关联动作审计。
export async function DELETE(request, context) {
  // 解析动态路由参数。
  const { id } = await context.params;
  // 先确认记录存在，避免把无效删除当作成功。
  const run = await getOptimizerRunById(id);
  // 不存在时返回 404。
  if (!run) return NextResponse.json({ error: "运行记录不存在" }, { status: 404 });
  // 删除运行摘要。
  await deleteOptimizerRun(id);
  // 返回成功标识。
  return NextResponse.json({ ok: true, id });
}
