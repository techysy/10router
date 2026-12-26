// 请求追踪列表 API：只读进程内 prefilterTrace 环形缓冲，供「请求追踪」默认列表使用。
import { NextResponse } from "next/server";
import { getRecentTraces, MAX_PREFILTER_TRACES } from "open-sse/services/prefilterTrace.js";

// 强制按请求读取最新内存状态。
export const dynamic = "force-dynamic";

// GET：?limit=50 返回最近请求（新→旧）。
export async function GET(request) {
  try {
    // 读取数量参数并夹取到缓冲区上限。
    const { searchParams } = new URL(request.url);
    const limit = Math.max(1, Math.min(MAX_PREFILTER_TRACES, Number(searchParams.get("limit")) || 50));
    // 返回只读副本，调用方修改不会污染进程内状态。
    return NextResponse.json({ ok: true, traces: getRecentTraces(limit), max: MAX_PREFILTER_TRACES });
  } catch (error) {
    // 统一错误返回。
    return NextResponse.json({ error: error?.message || "读取最近请求失败" }, { status: 500 });
  }
}
