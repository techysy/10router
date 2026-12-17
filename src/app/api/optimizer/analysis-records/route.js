// 分析记录查询 API：按来源/job/trace/签名/结果查询逐条日志的分析终态与原因。
import { NextResponse } from "next/server";
import { listAnalysisRecords, countAnalysisRecords, summarizeAnalysisRecords } from "@/lib/optimizer/analysisRecordRepository.js";

// 强制按请求读取最新记录，不走缓存。
export const dynamic = "force-dynamic";

// GET：返回记录列表、总数与结果聚合。
export async function GET(request) {
  try {
    // 解析查询参数。
    const { searchParams } = new URL(request.url);
    // 支持的过滤条件。
    const filters = {
      source: searchParams.get("source") || undefined,
      jobId: searchParams.get("jobId") || undefined,
      traceId: searchParams.get("traceId") || undefined,
      signature: searchParams.get("signature") || undefined,
      result: searchParams.get("result") || undefined,
      entryFingerprint: searchParams.get("entryFingerprint") || undefined,
      limit: searchParams.get("limit") || undefined,
      offset: searchParams.get("offset") || undefined,
    };
    // 并行查询列表、总数与结果聚合。
    const [records, total, summary] = await Promise.all([
      listAnalysisRecords(filters),
      countAnalysisRecords(filters),
      summarizeAnalysisRecords(filters),
    ]);
    // 返回固定结构，空结果也是数组。
    return NextResponse.json({ records, total, summary, filters });
  } catch (error) {
    // 查询失败返回可读错误。
    return NextResponse.json({ error: error?.message || "分析记录查询失败" }, { status: 500 });
  }
}
