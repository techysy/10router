// 规则候选 API：列出候选、批量确认启用或驳回（用户勾选后入库）。
import { NextResponse } from "next/server";
import { listRuleCandidates } from "@/lib/optimizer/analysisJobRepository.js";
import { approveRuleCandidate, rejectRuleCandidate } from "@/lib/optimizer/ruleCandidateService.js";
import { refreshOptimizerRuntime } from "@/sse/services/optimizerRuntime.js";

// 强制按请求读取最新数据。
export const dynamic = "force-dynamic";

// GET：按 jobId/status 查询候选列表。
export async function GET(request) {
  try {
    // 解析查询参数。
    const { searchParams } = new URL(request.url);
    // 查询候选。
    const candidates = await listRuleCandidates({
      jobId: searchParams.get("jobId") || undefined,
      status: searchParams.get("status") || undefined,
      limit: searchParams.get("limit"),
    });
    // 返回候选列表。
    return NextResponse.json({ candidates });
  } catch (error) {
    // 统一错误返回。
    return NextResponse.json({ error: error?.message || "读取候选规则失败" }, { status: 500 });
  }
}

// POST：批量确认或驳回候选；body: { ids: string[], action: "approve" | "reject" }。
export async function POST(request) {
  try {
    // 解析请求体。
    const body = await request.json().catch(() => ({}));
    // 支持单个 id 或 ids 数组。
    const ids = Array.isArray(body.ids) ? body.ids : body.id ? [body.id] : [];
    // 动作校验。
    const action = body.action === "reject" ? "reject" : "approve";
    if (!ids.length) return NextResponse.json({ error: "ids 不能为空" }, { status: 400 });
    // 逐条处理并收集结果。
    const results = [];
    for (const id of ids) {
      // 确认或驳回。
      const result = action === "reject" ? await rejectRuleCandidate(id) : await approveRuleCandidate(id);
      // 记录结果（成功/失败原因）。
      results.push({ candidateId: id, ...result });
    }
    // 汇总成功数量。
    const succeeded = results.filter((item) => item.ok).length;
    // 有成功确认时异步刷新运行时快照。
    if (succeeded > 0) refreshOptimizerRuntime({ force: true }).catch(() => {});
    // 返回结果列表。
    return NextResponse.json({ ok: succeeded === results.length, action, succeeded, total: results.length, results });
  } catch (error) {
    // 统一错误返回。
    return NextResponse.json({ error: error?.message || "处理候选规则失败" }, { status: 500 });
  }
}
