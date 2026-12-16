// 前置过滤解释的最近记录接口；只读进程内 trace，不写数据库或供应商配置。
import { NextResponse } from "next/server";
import { getRecentTraces } from "open-sse/services/prefilterTrace.js";

// 强制动态响应：trace 随请求变化，不能被缓存。
export const dynamic = "force-dynamic";

// 返回最近的 trace（新→旧），limit 由调用方指定并自动夹取到安全范围。
export async function GET(request) {
  const { searchParams } = new URL(request.url);
  // Number(undefined) 为 NaN，回退到默认 20 条。
  const limit = Number(searchParams.get("limit")) || 20;
  return NextResponse.json({ traces: getRecentTraces(limit), serverTime: Date.now() });
}
