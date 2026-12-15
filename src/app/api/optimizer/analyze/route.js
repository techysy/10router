// 立即分析日志并可选应用安全建议。
import { NextResponse } from "next/server";
import { executeOptimizerAnalysis } from "@/lib/optimizer/analysisRunner.js";

// 手动分析入口，与后台定时任务共享互斥锁。
export async function POST(request) {
  // 解析可选请求体，空 body 使用默认行为。
  let body = {};
  try { body = await request.json(); } catch {}
  // 执行共享分析任务。
  const result = await executeOptimizerAnalysis({ force: body.force === true, apply: body.apply });
  // 返回对应 HTTP 状态和结果。
  return NextResponse.json(result, { status: result.status || 200 });
}
