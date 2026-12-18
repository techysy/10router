// 分析记录查询/清空 API：按来源/job/trace/签名/结果查询逐条日志的分析终态与原因。
import { NextResponse } from "next/server";
import { listAnalysisRecords, countAnalysisRecords, summarizeAnalysisRecords, clearAnalysisRecords } from "@/lib/optimizer/analysisRecordRepository.js";

// 强制按请求读取最新记录，不走缓存。
export const dynamic = "force-dynamic";

// 从查询参数解析过滤条件；results 支持逗号分隔的多结果分组。
function parseFilters(searchParams) {
  const results = (searchParams.get("results") || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  return {
    source: searchParams.get("source") || undefined,
    jobId: searchParams.get("jobId") || undefined,
    traceId: searchParams.get("traceId") || undefined,
    signature: searchParams.get("signature") || undefined,
    result: searchParams.get("result") || undefined,
    results: results.length ? results : undefined,
    entryFingerprint: searchParams.get("entryFingerprint") || undefined,
    limit: searchParams.get("limit") || undefined,
    offset: searchParams.get("offset") || undefined,
  };
}

// GET：返回记录列表、总数与结果聚合。
export async function GET(request) {
  try {
    // 解析查询参数。
    const { searchParams } = new URL(request.url);
    const filters = parseFilters(searchParams);
    // 汇总 chip 需要“不受 result 分组影响”的计数，避免点一个 chip 后其他 chip 全变 0。
    const summaryFilters = { ...filters };
    delete summaryFilters.results;
    const [records, total, summary, summaryAll] = await Promise.all([
      listAnalysisRecords(filters),
      countAnalysisRecords(filters),
      summarizeAnalysisRecords(filters),
      summarizeAnalysisRecords(summaryFilters),
    ]);
    // 返回固定结构，空结果也是数组。
    return NextResponse.json({ records, total, summary, summaryAll, filters });
  } catch (error) {
    // 查询失败返回可读错误。
    return NextResponse.json({ error: error?.message || "分析记录查询失败" }, { status: 500 });
  }
}

// DELETE：清空当前筛选条件下的分析记录，只影响 optimizerAnalysisRecords。
export async function DELETE(request) {
  try {
    // 解析查询参数；limit/offset 不参与删除条件。
    const { searchParams } = new URL(request.url);
    const filters = parseFilters(searchParams);
    delete filters.limit;
    delete filters.offset;
    // 执行删除并返回影响行数。
    const deleted = await clearAnalysisRecords(filters);
    return NextResponse.json({ ok: true, deleted });
  } catch (error) {
    // 删除失败返回可读错误。
    return NextResponse.json({ error: error?.message || "清空分析记录失败" }, { status: 500 });
  }
}
