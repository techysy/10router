// 优化运行摘要列表与全部清理接口。
import { NextResponse } from "next/server";
import { clearOptimizerRuns, listOptimizerRuns } from "@/lib/db/index.js";

// 返回最近运行摘要，支持 type 和 limit 查询参数。
export async function GET(request) {
  // 从请求 URL 读取分页和类型参数。
  const { searchParams } = new URL(request.url);
  // 查询运行列表，数据库异常由统一错误响应处理。
  const runs = await listOptimizerRuns({
    type: searchParams.get("type") || undefined,
    limit: Number(searchParams.get("limit")) || 50,
  });
  // 返回 JSON 列表。
  return NextResponse.json({ runs });
}

// 清空运行摘要；只删除摘要，不撤销已执行动作。
export async function DELETE(request) {
  // 可选 type=analysis 用于限定清理范围。
  const { searchParams } = new URL(request.url);
  // 执行摘要清理。
  const result = await clearOptimizerRuns(searchParams.get("type") || null);
  // 返回删除结果。
  return NextResponse.json(result);
}
